import { createHash, randomUUID } from 'node:crypto';
import { openCodex, parseChecks, type CheckCommand, type CodexSession } from './appServer';
import { CandidateChangedError, GitRepository, RedInputsError } from './git';
import { requireSupportedGit } from './gitTransport';
import {
  cloneUrl, GitLabHttpError, hasLegacyVerificationTail, isRejectedWrite, issueUrl, mrUrl, selectColumns, withVerification,
  workpadBody, type BoardSettings, type GitLabClient, type Issue, type IssueCard, type MergeRequest,
  type WriteState, type WriteStateFields,
} from './gitlab';
import { RunStore, WorkspaceBusyError, type CheckApproval, type Run, type RunWorkflow } from './runStore';
import {
  normalizeIssue, phaseChecks, planningPrompt, planSchema, readPhasePlan, renderWorkflow, uniqueChecks, withinPaths, workflowPath,
  WorkflowError, type PlanSnapshot,
} from './workflow';

type GitLab = Pick<GitLabClient, 'userId' | 'project' | 'lists' | 'contains' | 'issue' | 'readWriteState' | 'move'
  | 'workpad' | 'createWorkpad' | 'updateWorkpad' | 'branch'
  | 'findMr' | 'mergeRequest' | 'createMr' | 'updateMrDescription'>;
type Repository = Pick<GitRepository, 'pinnedBase' | 'pin' | 'checkout' | 'stage' | 'recoverCommit' | 'committedTree'
  | 'commit' | 'push' | 'snapshot' | 'baseTree' | 'readWorkflow' | 'hasTree' | 'keepTree' | 'changedPaths' | 'testFingerprint'>;
type Agent = Pick<CodexSession, 'plan' | 'implement' | 'check' | 'observe' | 'close' | 'lastSessionId'>;
type CreateKind = NonNullable<Run['pendingCreate']>;
type Column = 'ready' | 'progress' | 'review';
type PhaseTurn = (instruction: string, validateCandidate?: () => Promise<void>) => Promise<void>;
class PhaseEvidenceError extends Error {}
export interface CheckSelection {
  mode: CheckApproval['mode'];
  commands: CheckCommand[];
}

export interface WorkspaceChecks {
  revision: string;
  commands: CheckCommand[];
}

interface SavedChecks {
  commands: CheckCommand[];
  extra: CheckCommand[];
}

export interface RunContext {
  settings: BoardSettings;
  token: string;
  client: GitLab;
  codex: () => Promise<string | undefined>;
  workspaceChecks: () => Promise<WorkspaceChecks>;
  loadChecks: (runId: string, approvalId: string) => Promise<SavedChecks | undefined>;
  saveChecks: (runId: string, approvalId: string, checks: SavedChecks) => Promise<void>;
  confirmChecks: (issue: Issue, required: CheckCommand[], extra: CheckCommand[],
    signal: AbortSignal) => Promise<CheckSelection | undefined>;
  confirmMissing?: (kind: CreateKind) => Promise<boolean>;
  workflowPath: string;
  loadPlan: (runId: string, planId: string) => Promise<PlanSnapshot | undefined>;
  savePlan: (runId: string, planId: string, plan: PlanSnapshot) => Promise<void>;
}

export type RunAction = { kind: 'approvePhase'; board: boolean }
  | { kind: 'reconcileHandoff'; confirmed: boolean }
  | { kind: 'acceptPhase' | 'rejectPhase' | 'approveDelivery' | 'replan' | 'restart' };

interface Services {
  git: (directory: string, signal: AbortSignal) => Promise<Repository>;
  codex: (executable: string, directory: string, signal: AbortSignal) => Promise<Agent>;
}

const defaults: Services = {
  git: async (directory, signal) => new GitRepository(directory, await requireSupportedGit(signal)),
  codex: openCodex,
};

interface Operation {
  key: string;
  cancel: AbortController;
  promise?: Promise<Run>;
  run?: Run;
  verifying?: boolean;
}

export function canCancel(run: Run, verifying = false): boolean {
  return run.status === 'active'
    && (verifying || ['prepare', 'enter', 'workpad', 'implement', 'verify', 'commit', 'push'].includes(run.phase));
}

function newWorkflow(path: string): RunWorkflow {
  return { path, state: 'plan', attempt: -1, phaseIndex: 0, plans: [], accepted: [], events: [] };
}

export function needsBoardApproval(run: Run): boolean {
  const identity = run.workflow?.plans.at(-1)?.issueDigest;
  return !identity || run.workflow?.boardApproval !== boardBinding(run, identity);
}

export function canRestart(run: Run): boolean {
  if (!run.workflow || run.pendingMove || run.pendingCreate || run.head || run.mr || run.unverifiedMr) return false;
  return run.workflow.state === 'handoff'
    || (!run.workflow.started && !run.note && (run.phase === 'prepare' || run.phase === 'enter'));
}

function scope(settings: BoardSettings): string {
  return JSON.stringify([settings.baseUrl, settings.projectId, settings.projectPath, settings.userId, settings.board.id]);
}

function sameColumns(left: BoardSettings, right: BoardSettings): boolean {
  return left.ready === right.ready && left.progress === right.progress && left.review === right.review;
}

function boardBinding(run: Run, identity: string): string {
  const { settings } = run;
  return JSON.stringify([scope(settings), settings.ready, settings.progress, settings.review, identity]);
}

function canRebind(run: Run): boolean {
  return (run.phase === 'prepare' || run.phase === 'enter') && !run.pendingMove
    && !run.pendingCreate && !run.note && !run.mr && !run.head;
}

function upgrade(run: Run): void {
  if (run.version !== 1) return;
  run.version = 2;
  run.log = [];
  run.summary = undefined;
}

function issueDigest(issue: Pick<Issue, 'title' | 'description'>): string {
  return createHash('sha256').update(JSON.stringify([issue.title, issue.description])).digest('hex');
}

function expectOpenIssue(issue: IssueCard): void {
  if (issue.confidential === true) throw new Error('機密 Issue 請在 GitLab 開啟並處理。');
  if (issue.confidential !== false) throw new Error('無法確認 Issue 的機密狀態，請在 GitLab 查看。');
  if (issue.state !== 'opened') throw new Error('Issue 已關閉。');
}

function isOnlyIn(position: Pick<WriteState, Column>, column: Column): boolean {
  return position[column] && Number(position.ready) + Number(position.progress) + Number(position.review) === 1;
}

function withoutLegacyWorkpadState(body: string, run: Run, issueReference: string): string {
  const lineEnding = body.match(/\r?\n/)?.[0] ?? '\n';
  const blankLine = lineEnding.repeat(2);
  const header = workpadBody('').trimEnd().replace(/\n/g, lineEnding);
  const prefix = header + blankLine;
  if (!body.startsWith(prefix)) return body;
  const content = body.slice(prefix.length);

  const progress = '處理中' + blankLine;
  if (content.startsWith(progress)) {
    const status = content.slice(progress.length).split(/\r?\n/, 1)[0];
    if (status === '分支：' + run.branch || status === '本次執行已中斷。' || status === '本次執行暫停，請在 VS Code 查看執行紀錄。'
      || /^本機驗證 (?:check-\d+|git-diff) 失敗（退出碼 -?\d+）。$/.test(status)) {
      return header + content.slice(progress.length + status.length);
    }
    return body;
  }

  // Older Workpads put the Draft MR link before the Issue reference and verification text.
  const iid = Number(/^已建立 \[Draft MR !([1-9]\d*)\]\(/.exec(content)?.[1]);
  if (!Number.isSafeInteger(iid)) return body;
  const mr = '已建立 [Draft MR !' + iid + '](' + mrUrl(run.settings, iid) + ')' + blankLine;
  if (!content.startsWith(mr)) return body;
  const remaining = content.slice(mr.length);
  return remaining === issueReference || remaining.startsWith(issueReference + blankLine) ? prefix + remaining : body;
}

function verified(run: Run): boolean {
  return Boolean(run.tree && run.approval && run.verifiedFor === run.approval.id
    && run.checks.at(-1)?.id === 'git-diff' && run.checks.every(check => check.status === 'passed' && check.exitCode === 0));
}

function validSelection(mode: CheckSelection['mode'], commands: CheckCommand[]): boolean {
  return mode === 'git-only' ? commands.length === 0 : mode === 'commands' && commands.length > 0;
}

export function safeError(error: unknown, token?: string): string {
  return redact(error instanceof Error ? error.message : '本次執行遇到未預期的錯誤。', token).slice(0, 2000);
}

function redact(value: string, token?: string): string {
  if (!token) return value;
  return [token, Buffer.from('oauth2:' + token).toString('base64')]
    .reduce((text, secret) => text.split(secret).join('[已隱藏]'), value);
}

export class RunManager {
  private active?: Operation;
  private disposed = false;

  constructor(readonly store: RunStore, private readonly changed: () => void = () => undefined,
    private readonly progress: (message: string) => void = () => undefined, private readonly services: Services = defaults,
    private readonly issueChanged: () => void = () => undefined) {}

  get busy(): boolean { return this.active !== undefined; }

  isCancellable(run: Run): boolean { return this.active?.run?.id === run.id && canCancel(run, this.active.verifying); }

  async recover(): Promise<void> {
    if (this.busy || this.disposed) return;
    const release = await this.store.lock().catch(error => {
      if (!(error instanceof WorkspaceBusyError)) throw error;
      return undefined;
    });
    if (!release) return;
    try {
      for (const run of await this.store.list()) {
        if (run.status !== 'active') continue;
        upgrade(run);
        run.status = 'interrupted';
        await this.save(run, 'VS Code 已重新開啟，可手動重試此執行。');
      }
    } finally {
      await release();
    }
  }

  start(context: RunContext, card: IssueCard): Promise<Run> {
    const key = scope(context.settings) + '#' + card.iid;
    if (this.active?.key === key && this.active.promise) return this.active.promise;
    return this.schedule(key, context, async () => {
      const previous = (await this.store.list()).find(run => run.iid === card.iid
        && run.status !== 'complete' && run.status !== 'superseded'
        && scope(run.settings) === scope(context.settings));
      if (previous) {
        if (canRebind(previous) && previous.status !== 'waiting') {
          this.rebind(previous, context);
          return { run: previous, start: true };
        }
        if (previous.status === 'active') {
          previous.status = 'interrupted';
          await this.save(previous, '前一執行已中斷。請使用重試繼續。');
        }
        return { run: previous, start: false };
      }
      if (card.state !== 'opened' || !Number.isSafeInteger(card.iid) || card.iid < 1) {
        throw new Error('請從待辦欄位選擇開啟中的 Issue。');
      }
      return { run: this.newRun(context, card), start: true };
    });
  }

  retry(context: RunContext, id: string): Promise<Run> {
    return this.schedule(id, context, async () => {
      const run = await this.boundRun(context, id);
      this.rebind(run, context);
      return { run, start: run.status === 'failed' || run.status === 'interrupted' || run.status === 'active' };
    });
  }

  act(context: RunContext, id: string, revision: string, action: RunAction): Promise<Run> {
    return this.schedule(id, context, async () => {
      const run = await this.boundRun(context, id);
      if (!run.workflow || run.revision !== revision || run.status === 'complete' || run.status === 'superseded') {
        throw new Error('執行紀錄已變更，請重新開啟目前的階段。');
      }
      const expected = action.kind === 'approvePhase' ? 'phaseApproval'
        : action.kind === 'approveDelivery' ? 'deliveryApproval'
          : action.kind === 'acceptPhase' || action.kind === 'rejectPhase' ? 'phaseReview'
            : action.kind === 'reconcileHandoff' ? 'handoff' : undefined;
      if (expected && run.workflow.state !== expected) throw new Error('目前階段無法執行此核准操作。');
      this.rebind(run, context);
      if (action.kind !== 'restart') return { run, start: true };
      if (!canRestart(run)) throw new Error('此執行須先確認現有的提交或 GitLab 狀態。');
      const signal = AbortSignal.timeout(30_000);
      const issue = await this.readIssue(run, context, signal);
      if (!isOnlyIn(await this.position(run, context, signal, issueDigest(issue)), 'ready')) {
        throw new Error('只有待辦欄位的 Issue 可以從最新基準重新開始。');
      }
      const next = this.newRun(context, issue);
      run.status = 'superseded';
      await this.save(run, '保留此紀錄，從最新基準另開執行。');
      return { run: next, start: true };
    }, action.kind === 'restart' ? undefined : action);
  }

  private newRun(context: RunContext, card: IssueCard): Run {
    const id = randomUUID();
    return { version: 3, id, iid: card.iid, title: card.title, settings: context.settings,
      branch: 'symphony/issue-' + card.iid + '-' + id, status: 'active', phase: 'prepare', checks: [],
      workflow: newWorkflow(workflowPath(context.workflowPath)), updatedAt: new Date().toISOString(), log: [] };
  }

  private async boundRun(context: RunContext, id: string): Promise<Run> {
    const run = await this.store.get(id);
    if (scope(run.settings) !== scope(context.settings)) {
      throw new Error('此執行使用不同的 GitLab 帳號、專案或看板。請恢復原設定後重試。');
    }
    return run;
  }

  private rebind(run: Run, context: RunContext): void {
    if (!canRebind(run) || sameColumns(run.settings, context.settings)) return;
    run.settings = context.settings;
    if (run.workflow && run.workflow.state !== 'handoff') {
      run.workflow.boardApproval = undefined;
      run.workflow.phaseApproval = undefined;
      run.workflow.state = 'plan';
    }
  }

  cancel(id: string): void {
    const current = this.active;
    if (current?.run?.id === id && canCancel(current.run, current.verifying)) current.cancel.abort();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.active?.cancel.abort();
    await this.active?.promise?.catch(() => undefined);
  }

  private schedule(key: string, context: RunContext, load: () => Promise<{ run: Run; start: boolean }>,
    action?: RunAction): Promise<Run> {
    if (this.active || this.disposed) return Promise.reject(new WorkspaceBusyError());
    const operation: Operation = { key, cancel: new AbortController() };
    this.active = operation;
    operation.promise = (async () => {
      let release: (() => Promise<void>) | undefined;
      try {
        release = await this.store.lock();
        const { run, start } = await load();
        if (!start) return run;
        operation.run = run;
        const retrying = run.status === 'failed' || run.status === 'interrupted';
        upgrade(run);
        run.status = 'active';
        await this.save(run, '開始執行 #' + run.iid + '。');
        return await this.execute(run, context, operation, retrying, action);
      } finally {
        try { await release?.(); }
        finally {
          this.active = undefined;
          this.changed();
        }
      }
    })();
    return operation.promise;
  }

  private async execute(run: Run, context: RunContext, operation: Operation, retrying: boolean, action?: RunAction): Promise<Run> {
    const { client, token } = context;
    const signal = operation.cancel.signal;
    let agent: Agent | undefined;
    let repo: Repository | undefined;
    let approved = false;
    const directory = () => this.store.checkedRepo(run.id, run.checkout);
    const repository = async () => repo ??= await this.services.git(await directory(), signal);
    const appServer = async () => {
      if (!agent) {
        const executable = await context.codex();
        signal.throwIfAborted();
        if (!executable) throw new Error('請先選擇已登入的 Windows Codex CLI。');
        agent = await this.services.codex(executable, await directory(), signal);
      }
      return agent;
    };
    const inProgress = async () => { await this.expectProgress(run, context, signal); };
    try {
      const [user, project] = await Promise.all([
        client.userId(signal), client.project(run.settings.projectId, signal),
      ]);
      if (user !== run.settings.userId) throw new Error('GitLab PAT 所屬帳號已變更。');
      if (project.archived) throw new Error('GitLab 專案已封存。');
      const url = cloneUrl(run.settings, project);
      const issue = await this.readIssue(run, context, signal);
      if (!run.head && run.phase === 'commit' && run.tree) {
        run.head = await (await repository()).recoverCommit(run.base!, run.branch, run.tree, run.id, signal);
        if (run.head) {
          run.phase = 'push';
          await this.save(run, '已找回同一提交 ' + run.head + '。');
        }
      }
      const legacy = !run.workflow;
      if (legacy) {
        const workflow = newWorkflow(run.head ? 'WORKFLOW.md' : workflowPath(context.workflowPath));
        run.version = 3;
        run.workflow = workflow;
        if (run.head) {
          workflow.state = 'verifyDelivery';
          workflow.committedRecovery = true;
          if (run.phase === 'commit' || run.phase === 'verify') run.phase = 'push';
        }
        await this.save(run, '已載入舊執行。先前未記錄的階段證據不可用。');
      }
      const flow = run.workflow!;
      if (run.phase === 'prepare') {
        const position = await this.position(run, context, signal, issueDigest(issue));
        if (!isOnlyIn(position, 'ready')) throw new Error('Issue 已離開待辦欄位，請重新整理看板。');
        run.target ??= project.defaultBranch;
        if (!run.target) throw new Error('GitLab 專案須有可擷取的預設分支。');
        repo = await this.prepare(run, url, run.target, token, signal);
        run.phase = 'enter';
        await this.save(run, '隔離工作目錄已就緒。');
      }
      const planned = flow.plans.at(-1);
      if (action?.kind === 'replan' && (run.head || flow.state === 'handoff')) {
        throw new Error('請從執行紀錄接續原提交或查看 GitLab 連結。');
      }
      if (flow.state === 'handoff') {
        if (action?.kind === 'reconcileHandoff') return this.reconcileHandoff(run, context, issue, action.confirmed, signal);
        return this.wait(run);
      }
      if (flow.state === 'plan' || action?.kind === 'replan'
        || (!run.head && planned && planned.issueDigest !== issueDigest(issue))) {
        flow.state = 'plan';
        return await this.planRun(run, context, issue, await repository(), appServer, signal);
      }

      if (flow.state === 'phaseReview') {
        if (action?.kind !== 'acceptPhase' && action?.kind !== 'rejectPhase') return this.wait(run);
        return await this.reviewPhase(run, context, await repository(), action.kind === 'acceptPhase', signal);
      }
      if (flow.state === 'phaseApproval' && (action?.kind !== 'approvePhase' || (needsBoardApproval(run) && !action.board))) {
        return this.wait(run);
      }
      if (flow.state === 'deliveryApproval' && action?.kind !== 'approveDelivery') return this.wait(run);
      const remoteHead = run.head ? await client.branch(run.settings.projectId, run.branch, signal) : undefined;
      if (run.head && (remoteHead !== undefined || run.phase !== 'push') && remoteHead !== run.head) {
        throw new Error('遠端功能分支的提交已變更或遺失。');
      }
      const editChecks = retrying && run.checks.some(check => check.status === 'failed');
      const commands = await this.approveChecks(run, context, issue, signal, editChecks);
      const verify = async () => {
        operation.verifying = true;
        this.changed();
        try {
          if (this.deliveryPosition(run, await this.position(run, context, signal)) === 'review') {
            this.deliveryPosition(run, await this.authorizedWriteState(run, context, this.deliveryFields(run), signal));
          }
          await this.verifyCandidate(run, await repository(), commands, appServer, signal);
          this.deliveryPosition(run, await this.position(run, context, signal));
          flow.verification = randomUUID();
          await this.audit(run, '整體驗證通過 · ' + flow.verification + ' · ' + run.tree);
        } finally {
          await agent?.close();
          agent = undefined;
          operation.verifying = false;
          this.changed();
        }
      };

      if (flow.state === 'phaseApproval' && action?.kind === 'approvePhase') {
        const git = await repository();
        if (!await this.previewMatches(run, git, signal)) {
          return await this.refreshPhasePreview(run, git, signal, '預覽之後檔案已變更，請重新核准此階段。');
        }
        await this.checkPhasePosition(run, context, signal);
        if (action.board) {
          flow.boardApproval = boardBinding(run, issueDigest(issue));
          await this.audit(run, '已同意將 Issue 移到處理中及更新此執行的 Workpad。');
        }
        flow.phaseApproval = { plan: planned!.id, index: flow.phaseIndex, checks: run.approval!.id, tree: flow.preview! };
        flow.state = 'runPhase';
        await this.audit(run, '已核准階段 ' + (flow.phaseIndex + 1) + ' · ' + planned!.id);
      }
      if (flow.state === 'runPhase') {
        const phaseApproval = flow.phaseApproval;
        if (!planned || phaseApproval?.plan !== planned.id || phaseApproval.index !== flow.phaseIndex) {
          return await this.refreshPhasePreview(run, await repository(), signal, '階段核准已失效。');
        }
        const plan = await context.loadPlan(run.id, planned.id);
        const git = await repository();
        if (!phaseApproval.tree || !await git.hasTree(phaseApproval.tree, signal)) {
          return await this.refreshPhasePreview(run, git, signal, '階段核准的起始快照無法讀取，請重新核准。');
        }
        if (!plan?.phases[flow.phaseIndex] || !flow.baseline || !await git.hasTree(flow.baseline, signal)
          || !await this.acceptedPhasesPresent(run, git, plan, flow.phaseIndex, signal)) {
          return this.requireNewPlan(run);
        }
        phaseApproval.checks = run.approval!.id;
        approved = true;
        await this.checkPhasePosition(run, context, signal);
        await this.beginPhase(run, context, git, appServer, signal);
        const turn = this.phaseTurn(run, context, git, plan, appServer, signal);
        if (run.phase === 'implement') await this.implementPhase(run, context, git, plan, appServer, turn, signal);
        const check = () => this.verifyPhase(run, context, git, plan, appServer, signal);
        const stage = plan.phases[flow.phaseIndex];
        if (stage.refactor && !flow.refactored) {
          if (!flow.green) {
            flow.green = await check();
            await this.audit(run, '已保存重構前 Green · ' + flow.green);
          }
          await this.refactorPhase(run, git, plan, turn, signal);
        }
        const candidate = await check();
        if (!flow.green) {
          flow.green = candidate;
          await this.audit(run, '已保留核准計畫的最小 Green 變更。');
        }
        if (flow.phaseIndex === planned.phases - 1) {
          await verify();
          if (candidate !== run.tree) throw new CandidateChangedError();
        }
        flow.preview = candidate;
        flow.state = 'phaseReview';
        return await this.wait(run, '階段驗證完成，請審查固定版本的差異與證據。');
      }

      if (flow.state === 'deliver' || flow.state === 'deliveryApproval') {
        const git = await repository();
        if (!flow.committedRecovery && (!planned || !await this.deliveryPhaseEvidencePresent(run, context, git, signal))) {
          if (!run.head) return this.requireNewPlan(run);
          flow.committedRecovery = true;
          flow.state = 'verifyDelivery';
          await this.audit(run, '階段證據遺失，改為重驗已記錄的提交。');
        }
        const valid = verified(run) && flow.verification && run.tree && await git.hasTree(run.tree, signal);
        const tree = valid ? await this.candidateTree(run, git, signal) : undefined;
        if (!valid || tree !== run.tree) {
          if (!run.head) return await this.refreshPhasePreview(run, git, signal, '候選或驗證已變更，請重新核准驗證。');
          flow.state = 'verifyDelivery';
        }
      }
      if (flow.state === 'deliver' && retrying && run.phase === 'push' && remoteHead === undefined) flow.state = 'verifyDelivery';
      if (flow.state === 'verifyDelivery') {
        flow.delivery = undefined;
        await verify();
        flow.preview = run.tree;
        flow.state = 'deliveryApproval';
        return await this.wait(run, '已重驗紀錄中的提交，請審查並核准接續交付。');
      }
      if (flow.state === 'deliveryApproval') {
        flow.delivery = { tree: run.tree!, checks: run.approval!.id, verification: flow.verification! };
        flow.state = 'deliver';
        await this.audit(run, '已核准交付 · ' + flow.verification + ' · ' + run.tree);
      }
      await this.requireWrite(run, context, 'delivery');
      if (run.phase === 'commit') {
        await inProgress();
        await this.requireWrite(run, context, 'delivery');
        signal.throwIfAborted();
        run.head = await (await repository()).commit(run.base!, run.branch, run.tree!, run.id, run.iid, signal);
        run.phase = 'push';
        await this.save(run, '已記錄驗證過的提交 ' + run.head + '。');
      }
      if (run.phase === 'push') {
        await inProgress();
        const existing = await client.branch(run.settings.projectId, run.branch, signal);
        if (existing === undefined) {
          const git = await repository();
          await this.save(run, '推送已驗證的功能分支。');
          await git.push(url, run.branch, run.head!, token, signal, async () => {
            await inProgress();
            await this.requireWrite(run, context, 'delivery');
          });
          await this.verifyRemoteHead(run, client, signal);
        } else this.expectRemoteHead(run, existing);
        run.phase = 'mr';
        await this.save(run, '已核對遠端功能分支提交。');
      }
      if (run.phase === 'mr') {
        const beforeMr = async () => {
          this.requireProgress(await this.authorizedWriteState(run, context, { branch: run.branch }, signal));
          await this.requireWrite(run, context, 'delivery');
        };
        await beforeMr();
        const mr = await this.getOrCreate(run, context, 'mr',
          () => this.findDraft(run, client, signal),
          () => client.createMr(run.settings, run.branch, run.target!, 'Draft: Symphony #' + run.iid, '', signal),
          beforeMr, signal, run.unverifiedMr !== undefined);
        try {
          this.verifyMr(run, mr);
          this.requireProgress(await this.authorizedWriteState(run, context, { branch: run.branch, mr: mr.iid }, signal));
        } catch (error) {
          run.unverifiedMr = mr.iid;
          throw new Error(safeError(error, token) + ' ' + mrUrl(run.settings, mr.iid));
        }
        run.mr = mr.iid;
        run.unverifiedMr = undefined;
        run.pendingCreate = undefined;
        run.phase = 'finishWorkpad';
        await this.save(run, '已確認 Draft MR !' + mr.iid + '。');
      }
      if (run.phase === 'finishWorkpad' || run.phase === 'review') {
        await this.syncVerification(run, context, signal);
        if (run.phase === 'finishWorkpad') {
          run.phase = 'review';
          await this.save(run, '已同步 Workpad 與 Draft MR 的本機驗證結果。');
        }
        await this.move(run, context, 'progress', 'review', signal);
        run.phase = 'complete';
        run.status = 'complete';
        await this.audit(run, '已交付 Draft MR，Issue 已進入待審欄位。');
      }
    } catch (error) {
      if (error instanceof CandidateChangedError || error instanceof PhaseEvidenceError || error instanceof RedInputsError) {
        run.tree = undefined;
        run.verifiedFor = undefined;
        if (run.workflow && !run.head) {
          try { return await this.refreshPhasePreview(run, await repository(), signal, error.message); }
          catch { /* The next action must recheck the checkout. */ }
        }
      }
      if (error instanceof WorkflowError && run.workflow?.state === 'plan' && !canRestart(run)) {
        run.workflow.state = 'handoff';
        return await this.wait(run, safeError(error, token) + '。可開啟隔離 Repo 或 GitLab 接續處理。');
      }
      const message = signal.aborted ? '本次執行已中斷，可手動重試。' : safeError(error, token);
      run.status = signal.aborted ? 'interrupted' : 'failed';
      const session = run.workflow?.state === 'plan' ? agent?.lastSessionId : undefined;
      await this.audit(run, message, session);
      if (approved && run.note && !this.disposed && ['implement', 'verify'].includes(run.phase)) {
        const updateSignal = AbortSignal.timeout(12_000);
        const failed = run.checks.find(check => check.status === 'failed');
        const status = signal.aborted ? '本次執行已中斷。'
          : failed?.exitCode !== undefined ? '本機驗證 ' + failed.id + ' 失敗（退出碼 ' + failed.exitCode + '）。'
            : '本次執行暫停，請在 VS Code 查看執行紀錄。';
        try {
          await this.syncWorkpadStatus(run, context, run.note, status, updateSignal);
        } catch {
          await this.save(run, 'Workpad 的狀態尚未同步，請查看本機紀錄。');
        }
      }
    } finally {
      await agent?.close();
    }
    return run;
  }

  private async beginPhase(run: Run, context: RunContext, git: Repository, appServer: () => Promise<Agent>,
    signal: AbortSignal): Promise<void> {
    const { client } = context;
    const approvedTree = run.workflow!.phaseApproval!.tree;
    const assertApprovedTree = () => this.expectPhaseTree(run, git, approvedTree, signal);
    if (run.phase === 'enter' || run.phase === 'workpad') await appServer();
    if (run.phase === 'enter') {
      await assertApprovedTree();
      await this.move(run, context, 'ready', 'progress', signal, assertApprovedTree);
      run.phase = 'workpad';
      await this.save(run, '已將 Issue 移至處理中。');
    }
    if (run.phase === 'workpad') {
      await this.expectProgress(run, context, signal);
      await assertApprovedTree();
      const status = '分支：' + run.branch;
      const note = await this.getOrCreate(run, context, 'workpad', async () => {
        const found = await client.workpad(run.settings, run.iid, signal);
        if (run.note && found?.id !== run.note) throw new Error('GitLab 上的 Workpad 已變更。');
        return found;
      }, () => client.createWorkpad(run.settings, run.iid,
        this.workpadWithState(run, workpadBody('').trimEnd(), '處理中\n\n' + status), signal), async () => {
        this.requireProgress(await this.authorizedWriteState(run, context, {}, signal));
        await this.requireWrite(run, context, 'board');
        await assertApprovedTree();
      }, signal);
      run.note = note.id;
      run.pendingCreate = undefined;
      await this.save(run);
      await this.syncWorkpadStatus(run, context, note.id, status, signal, assertApprovedTree);
      run.phase = 'implement';
      await this.save(run, '已同步 Codex Workpad。');
    }
  }

  private async planRun(run: Run, context: RunContext, issue: Issue, git: Repository,
    appServer: () => Promise<Agent>, signal: AbortSignal): Promise<Run> {
    const flow = run.workflow!;
    const identity = issueDigest(issue);
    await this.checkPhasePosition(run, context, signal, identity);
    const base = await git.baseTree(run.base!, signal);
    const before = await this.candidateTree(run, git, signal);
    const snapshot = normalizeIssue(run.settings, issue);
    const prompt = planningPrompt(await this.workflowPrompt(run, git, snapshot, signal), before !== base);
    const agent = await appServer();
    const output = await agent.plan(async () => {
      await this.checkPhasePosition(run, context, signal, identity);
      return prompt;
    }, planSchema, signal, this.progress);
    if (before !== await this.candidateTree(run, git, signal)) throw new Error('規劃期間的工作目錄已變更，請重試規劃。');
    const plan = readPhasePlan(output);
    const id = randomUUID();
    await git.keepTree(base, signal);
    await git.keepTree(before, signal);
    await context.savePlan(run.id, id, { ...plan, issue: snapshot });
    flow.plans.push({ id, issueDigest: identity, phases: plan.phases.length });
    flow.state = 'phaseApproval';
    flow.phaseIndex = 0;
    flow.accepted = [];
    flow.baseline = base;
    flow.preview = before;
    flow.phaseApproval = undefined;
    flow.red = undefined;
    flow.prepared = undefined;
    flow.implemented = undefined;
    flow.green = undefined;
    flow.refactored = undefined;
    flow.verification = undefined;
    flow.delivery = undefined;
    run.tree = undefined;
    run.verifiedFor = undefined;
    run.checks = [];
    run.title = issue.title;
    if (run.phase !== 'enter' && run.phase !== 'workpad') run.phase = run.note ? 'implement' : 'workpad';
    return this.wait(run, '已建立唯讀計畫 · ' + id, agent.lastSessionId);
  }

  private async reconcileHandoff(run: Run, context: RunContext, issue: Issue, confirmed: boolean,
    signal: AbortSignal): Promise<Run> {
    const position = await this.position(run, context, signal, issueDigest(issue));
    const ready = isOnlyIn(position, 'ready');
    if (run.pendingMove === 'progress' && (isOnlyIn(position, 'progress') || (ready && confirmed))) {
      run.pendingMove = undefined;
    }
    if (run.pendingCreate === 'workpad') {
      const note = await context.client.workpad(run.settings, run.iid, signal);
      if (note && (!run.note || run.note === note.id)) {
        run.note = note.id;
        run.pendingCreate = undefined;
      } else if (!note && ready && confirmed) {
        run.pendingCreate = undefined;
      }
    }
    if (run.pendingCreate || run.pendingMove) return this.wait(run, '仍有待確認的 GitLab 寫入，請在 GitLab 查證。');
    return this.wait(run, ready ? '已確認舊執行狀態，可從最新基準另開。' : '已確認舊執行狀態，可在 GitLab 接手。');
  }

  private async workflowPrompt(run: Run, git: Repository, issue: PlanSnapshot['issue'], signal: AbortSignal): Promise<string> {
    const flow = run.workflow!;
    const source = await git.readWorkflow(run.base!, flow.path, signal);
    if (source === undefined) throw new WorkflowError('missing_workflow_file', '固定基準找不到工作流程檔案 ' + flow.path);
    const prompt = await renderWorkflow(source, issue, flow.attempt < 0 ? null : flow.attempt + 1);
    flow.attempt++;
    await this.save(run);
    return prompt;
  }

  private async checkPhasePosition(run: Run, context: RunContext, signal: AbortSignal, identity?: string): Promise<void> {
    const position = await this.position(run, context, signal, identity);
    if (run.phase === 'enter' && isOnlyIn(position, 'ready')) return;
    if (run.phase === 'enter' && run.pendingMove !== 'progress') throw new Error('Issue 已離開待辦欄位。');
    this.requireProgress(position);
  }

  private async candidateTree(run: Run, git: Repository, signal: AbortSignal): Promise<string> {
    return run.head ? git.committedTree(run.base!, run.branch, run.head, signal) : git.snapshot(run.base!, run.branch, signal);
  }

  private async previewMatches(run: Run, git: Repository, signal: AbortSignal): Promise<boolean> {
    const preview = run.workflow!.preview;
    return Boolean(preview && await git.hasTree(preview, signal) && await this.candidateTree(run, git, signal) === preview);
  }

  private async refreshPhasePreview(run: Run, git: Repository, signal: AbortSignal, message: string): Promise<Run> {
    const flow = run.workflow!;
    const tree = await this.candidateTree(run, git, signal);
    await git.keepTree(tree, signal);
    flow.state = 'phaseApproval';
    flow.preview = tree;
    flow.accepted = flow.accepted.slice(0, flow.phaseIndex);
    flow.phaseApproval = undefined;
    flow.verification = undefined;
    flow.delivery = undefined;
    run.verifiedFor = undefined;
    if (!flow.refactored) flow.green = undefined;
    if (flow.implemented) {
      flow.implemented = tree;
      run.phase = 'verify';
    } else if (!['enter', 'workpad'].includes(run.phase)) {
      run.phase = 'implement';
    }
    return this.wait(run, message);
  }

  private async reviewPhase(run: Run, context: RunContext, git: Repository, accept: boolean, signal: AbortSignal): Promise<Run> {
    const flow = run.workflow!;
    const reference = flow.plans.at(-1);
    const plan = reference && await context.loadPlan(run.id, reference.id);
    const phase = plan?.phases[flow.phaseIndex];
    if (!plan || !phase || !await this.acceptedPhasesPresent(run, git, plan, flow.phaseIndex, signal)) {
      return this.requireNewPlan(run);
    }
    const final = flow.phaseIndex === plan.phases.length - 1;
    await this.expectProgress(run, context, signal);
    if (!flow.baseline || !await git.hasTree(flow.baseline, signal) || !flow.green || !await git.hasTree(flow.green, signal)) {
      return this.requireNewPlan(run);
    }
    if (!await this.previewMatches(run, git, signal)
      || (phase.red && !await this.redMatches(run, git, flow.preview!, phase.red.inputs, signal))
      || (final && (!verified(run) || !await this.checksCurrent(run, context) || !flow.verification))) {
      return this.refreshPhasePreview(run, git, signal, '候選或驗證已變更，請重新核准驗證。');
    }
    if (!accept) {
      flow.implemented = undefined;
      flow.green = undefined;
      flow.refactored = undefined;
      return this.refreshPhasePreview(run, git, signal, '已退回同階段修正，請重新核准。');
    }
    flow.accepted.push({ tree: flow.preview!, baseline: flow.baseline, red: flow.red?.tree, green: flow.green });
    const accepted = '已接受階段 ' + (flow.phaseIndex + 1) + ' · ' + flow.preview;
    if (final) {
      flow.state = 'deliveryApproval';
      run.phase = 'commit';
      return this.wait(run, accepted + '。請另行核准交付。');
    }
    flow.baseline = flow.preview;
    flow.phaseIndex++;
    flow.phaseApproval = undefined;
    flow.red = undefined;
    flow.prepared = undefined;
    flow.implemented = undefined;
    flow.green = undefined;
    flow.refactored = undefined;
    flow.state = 'phaseApproval';
    run.phase = 'implement';
    return this.wait(run, accepted + '。請核准下一階段後開始。');
  }

  private async acceptedPhasesPresent(run: Run, git: Repository, plan: PlanSnapshot, count: number,
    signal: AbortSignal): Promise<boolean> {
    const flow = run.workflow!;
    if (plan.phases.length !== flow.plans.at(-1)?.phases || flow.accepted.length !== count) return false;
    let previous: string | undefined;
    for (const [index, phase] of flow.accepted.entries()) {
      if (previous && phase.baseline !== previous) return false;
      const trees = [phase.baseline, phase.tree, phase.green];
      if (plan.phases[index].red) {
        if (!phase.red) return false;
        trees.push(phase.red);
      }
      for (const tree of new Set(trees)) {
        if (!tree || !await git.hasTree(tree, signal)) return false;
      }
      previous = phase.tree;
    }
    return true;
  }

  private async deliveryPhaseEvidencePresent(run: Run, context: RunContext, git: Repository, signal: AbortSignal): Promise<boolean> {
    const flow = run.workflow!;
    const reference = flow.plans.at(-1);
    const plan = reference && await context.loadPlan(run.id, reference.id);
    return Boolean(plan && flow.accepted.at(-1)?.tree === run.tree
      && await this.acceptedPhasesPresent(run, git, plan, plan.phases.length, signal));
  }

  private async requireNewPlan(run: Run): Promise<Run> {
    const flow = run.workflow!;
    flow.state = 'plan';
    flow.phaseApproval = undefined;
    flow.delivery = undefined;
    run.verifiedFor = undefined;
    return this.wait(run, '計畫或階段證據無法讀取，請重新規劃。');
  }

  private phaseTurn(run: Run, context: RunContext, git: Repository, plan: PlanSnapshot,
    appServer: () => Promise<Agent>, signal: AbortSignal): PhaseTurn {
    const flow = run.workflow!;
    const phase = plan.phases[flow.phaseIndex];
    let nextTurn = false;
    return async (instruction, validateCandidate) => {
      const intro = nextTurn ? '' : await this.workflowPrompt(run, git, plan.issue, signal) + '\n\n'
        + 'Approved phase ' + (flow.phaseIndex + 1) + ': ' + phase.title + '\n' + phase.objective
        + '\nAllowed paths: ' + phase.paths.join(', ') + '\nAcceptance: ' + phase.acceptance.join('\n')
        + '\nPrior phase evidence: ' + flow.events.slice(-8).join('\n') + '\n\n';
      flow.started = true;
      await this.save(run);
      const agent = await appServer();
      const report = await agent.implement(async () => {
        await this.expectProgress(run, context, signal);
        await validateCandidate?.();
        return intro + instruction + '\nReport material decisions, changes and limitations without secrets or raw command output.'
          + ' The extension manages Git history, verification evidence and GitLab writes.';
      }, signal, this.progress).catch(async (error: unknown) => {
        if (agent.lastSessionId) {
          await this.audit(run, 'Codex 階段回合未完成 · ' + this.phaseReference(flow), agent.lastSessionId);
        }
        throw error;
      });
      nextTurn = true;
      run.summary = redact(report.summary, context.token).slice(0, 4000);
      await this.audit(run, 'Codex 階段回合 · ' + (flow.phaseIndex + 1) + ' · ' + report.outcome, agent.lastSessionId,
        'Codex 摘要 · ' + run.summary);
      if (report.outcome !== 'ready') throw new Error('Codex 回報受阻，請查看本機實作摘要。');
    };
  }

  private async implementPhase(run: Run, context: RunContext, git: Repository, plan: PlanSnapshot,
    appServer: () => Promise<Agent>, turn: PhaseTurn, signal: AbortSignal): Promise<void> {
    const flow = run.workflow!;
    const phase = plan.phases[flow.phaseIndex];
    const approval = flow.phaseApproval!;
    let current = approval.tree;
    if (!flow.baseline || !await git.hasTree(flow.baseline, signal)) {
      throw new PhaseEvidenceError('上一階段的固定 Git tree 已遺失，請重新規劃。');
    }
    await this.expectPhaseTree(run, git, current, signal);
    await this.checkPaths(git, flow.baseline, current, phase.paths, signal);
    const validateCandidate = () => this.expectPhaseTree(run, git, current, signal);
    const red = phase.red;
    if (red && !await this.redMatches(run, git, current, red.inputs, signal)) {
      await this.checkPaths(git, flow.baseline, current, red.inputs, signal);
      if (red.prepare && flow.prepared !== current) {
        await turn('Prepare only the approved failing tests and test fixtures under these paths: ' + red.inputs.join(', ')
          + '. Leave production behavior unchanged. Make the test report this literal signal: ' + red.marker, validateCandidate);
        current = await this.candidateTree(run, git, signal);
        await this.checkPaths(git, flow.baseline, current, red.inputs, signal);
        await git.keepTree(current, signal);
        flow.prepared = current;
        approval.tree = current;
        await this.save(run);
      }
      const agent = await appServer();
      await this.expectProgress(run, context, signal);
      const fingerprint = await git.testFingerprint(current, red.inputs, signal);
      await validateCandidate();
      const result = await agent.observe(red.command, signal).catch(() => {
        signal.throwIfAborted();
        throw new Error('Red 命令未完成，請查看核准的驗證設定。');
      });
      if (current !== await this.candidateTree(run, git, signal)) throw new CandidateChangedError();
      if (fingerprint !== await git.testFingerprint(current, red.inputs, signal)) {
        throw new PhaseEvidenceError('Red 執行期間的測試輸入已變更，請重新核准。');
      }
      const matched = result.exitCode === red.exitCode && (result.stdout + '\n' + result.stderr).includes(red.marker);
      if (!matched) {
        await this.audit(run, 'Red 未取得預期證據 · ' + this.phaseReference(flow) + ' · 退出碼 ' + result.exitCode);
        throw new Error('Red 未觀察到核准的退出碼及測試訊號。');
      }
      await git.keepTree(current, signal);
      flow.red = { tree: current, fingerprint };
      await this.audit(run, 'Red 已觀察預期失敗 · ' + this.phaseReference(flow) + ' · 退出碼 ' + result.exitCode + ' · ' + current);
    }
    if (!red) await this.audit(run, '已核准略過 Red · ' + this.phaseReference(flow));

    await turn('Implement or repair only the approved phase. Preserve the Red test inputs and make the smallest Green change. Leave refactoring for a separate turn.',
      async () => {
        if (red) await this.expectRedEvidence(run, git, current, red.inputs, signal);
        await validateCandidate();
      });
    flow.implemented = await this.candidateTree(run, git, signal);
    await git.keepTree(flow.implemented, signal);
    run.phase = 'verify';
    await this.save(run, 'Codex 回合已完成，開始驗證候選變更。');
  }

  private async refactorPhase(run: Run, git: Repository, plan: PlanSnapshot,
    turn: PhaseTurn, signal: AbortSignal): Promise<void> {
    const flow = run.workflow!;
    const phase = plan.phases[flow.phaseIndex];
    if (!flow.baseline || !flow.green || !await git.hasTree(flow.green, signal)) {
      throw new PhaseEvidenceError('重構前的 Green 證據已遺失，請重新核准。');
    }
    const green = flow.green;
    const validateCandidate = async () => {
      if (phase.red) await this.expectRedEvidence(run, git, green, phase.red.inputs, signal);
      await this.expectPhaseTree(run, git, green, signal, '重構前的候選已變更，請重新核准並驗證。');
    };
    await validateCandidate();
    await this.checkPaths(git, flow.baseline, green, phase.paths, signal);
    await turn('The extension observed Green on ' + green + '. Apply only the approved behavior-preserving refactor: '
      + phase.refactor + '. Preserve the Red test inputs and the accepted behavior.', validateCandidate);
    flow.implemented = await this.candidateTree(run, git, signal);
    await git.keepTree(flow.implemented, signal);
    flow.refactored = true;
    await this.audit(run, '已保存重構候選 · ' + this.phaseReference(flow) + ' · ' + flow.implemented);
  }

  private async verifyPhase(run: Run, context: RunContext, git: Repository, plan: PlanSnapshot,
    appServer: () => Promise<Agent>, signal: AbortSignal): Promise<string> {
    const flow = run.workflow!;
    const phase = plan.phases[flow.phaseIndex];
    const tree = await this.candidateTree(run, git, signal);
    if (tree !== flow.implemented || !await git.hasTree(tree, signal)) throw new CandidateChangedError();
    if (!flow.baseline || !await git.hasTree(flow.baseline, signal)) {
      throw new PhaseEvidenceError('上一階段的固定 Git tree 已遺失，請重新規劃。');
    }
    await this.checkPaths(git, flow.baseline, tree, phase.paths, signal);
    const red = phase.red;
    const commands = phaseChecks(phase);
    for (const [index, command] of commands.entries()) {
      const agent = await appServer();
      await this.expectProgress(run, context, signal);
      if (red) await this.expectRedEvidence(run, git, tree, red.inputs, signal);
      await this.expectPhaseTree(run, git, tree, signal);
      const code = await agent.check(command, signal).catch(() => {
        signal.throwIfAborted();
        throw new Error('階段檢查 ' + (index + 1) + ' 未完成。');
      });
      await this.audit(run, (flow.refactored ? '重構後' : 'Green') + ' 檢查 · '
        + this.phaseReference(flow) + ' · 命令 ' + (index + 1) + ' · 退出碼 ' + code);
      if (code !== 0) throw new Error('階段驗證未通過，請查看執行紀錄。');
      if (tree !== await this.candidateTree(run, git, signal)) throw new CandidateChangedError();
    }
    if (red) await this.expectRedEvidence(run, git, tree, red.inputs, signal);
    await this.expectProgress(run, context, signal);
    await this.audit(run, '階段範圍與 Git tree 驗證通過 · ' + tree);
    return tree;
  }

  private phaseReference(flow: RunWorkflow): string {
    return flow.plans.at(-1)!.id + ' · 階段 ' + (flow.phaseIndex + 1);
  }

  private async redMatches(run: Run, git: Repository, tree: string, paths: string[], signal: AbortSignal): Promise<boolean> {
    const red = run.workflow!.red;
    return Boolean(red && await git.hasTree(red.tree, signal)
      && await git.testFingerprint(tree, paths, signal) === red.fingerprint);
  }

  private async expectRedEvidence(run: Run, git: Repository, tree: string, paths: string[], signal: AbortSignal): Promise<void> {
    if (!await this.redMatches(run, git, tree, paths, signal)) {
      throw new PhaseEvidenceError('Red 的測試輸入或前置證據已變更，請恢復核准的測試或重新規劃。');
    }
  }

  private async expectPhaseTree(run: Run, git: Repository, expected: string, signal: AbortSignal,
    message = '階段執行前的候選已變更，請重新核准。'): Promise<void> {
    if (await this.candidateTree(run, git, signal) !== expected) throw new PhaseEvidenceError(message);
  }

  private async checkPaths(git: Repository, from: string, to: string, paths: string[], signal: AbortSignal): Promise<void> {
    const changed = await git.changedPaths(from, to, signal);
    if (changed.some(path => !withinPaths(path, paths))) throw new PhaseEvidenceError('Git 差異超出本次核准的階段或測試路徑。');
  }

  private async checksCurrent(run: Run, context: RunContext): Promise<boolean> {
    const approval = run.approval;
    if (!approval || approval.workspaceRevision !== (await context.workspaceChecks()).revision) return false;
    const saved = await context.loadChecks(run.id, approval.id);
    return Boolean(saved && validSelection(approval.mode, saved.commands));
  }

  private async requireWrite(run: Run, context: RunContext, kind: 'board' | 'delivery'): Promise<void> {
    const flow = run.workflow;
    const delivery = flow?.delivery;
    const allowed = kind === 'board'
      ? flow?.state === 'runPhase' && run.approval && flow.boardApproval === boardBinding(run, run.approval.issueDigest)
        && flow.phaseApproval?.checks === run.approval?.id
      : flow?.state === 'deliver' && verified(run) && delivery && delivery.tree === run.tree
        && delivery.verification === flow.verification && delivery.checks === run.approval?.id;
    if (!allowed || !await this.checksCurrent(run, context)) throw new Error('寫入核准或驗證版本已失效，請重新核准。');
  }

  private async wait(run: Run, message?: string, session?: string): Promise<Run> {
    run.status = 'waiting';
    if (message) await this.audit(run, message, session);
    else await this.save(run);
    return run;
  }

  private async audit(run: Run, message: string, session?: string, detail?: string): Promise<void> {
    const context = 'issue_id=' + run.settings.projectId + ':' + run.iid + ' issue_identifier=#' + run.iid
      + (session ? ' session_id=' + session : '');
    run.workflow?.events.push(new Date().toISOString() + ' ' + context + ' ' + message + (detail ? '\n' + detail : ''));
    await this.save(run, message);
  }

  private async prepare(run: Run, url: string, target: string, token: string, signal: AbortSignal): Promise<Repository> {
    // Keep the fetched objects available across process exits and discardable checkout attempts.
    if (!run.base) {
      const previous = await this.services.git(await this.store.checkedRepo(run.id, run.checkout), signal);
      const base = await previous.pinnedBase(signal);
      if (base) {
        run.base = base;
        run.baseCheckout = run.checkout;
        await this.save(run, '已恢復基準提交 ' + base + '。');
      }
    }
    const pinned = run.base ? { path: await this.store.checkedRepo(run.id, run.baseCheckout), sha: run.base } : undefined;
    run.checkout = randomUUID();
    await this.save(run, pinned ? '從已固定的 Git 基準準備新工作目錄。' : '擷取 GitLab 預設分支。');
    const repo = await this.services.git(await this.store.checkedRepo(run.id, run.checkout), signal);
    const base = await repo.pin(url, target, run.branch, token, signal, pinned);
    if (!pinned) {
      run.base = base;
      run.baseCheckout = run.checkout;
      await this.save(run, '已固定基準提交 ' + base + '。');
    }
    await repo.checkout(base, run.branch, signal);
    return repo;
  }

  private async approveChecks(run: Run, context: RunContext, issue: Issue, signal: AbortSignal,
    edit: boolean): Promise<CheckCommand[]> {
    const digest = issueDigest(issue);
    const workspace = await context.workspaceChecks();
    const required = new Set(workspace.commands.map(command => JSON.stringify(command)));
    const includesRequired = (commands: CheckCommand[]) => {
      const selected = new Set(commands.map(command => JSON.stringify(command)));
      return [...required].every(command => selected.has(command));
    };
    const previous = run.approval && await context.loadChecks(run.id, run.approval.id);
    if (!edit && previous && run.approval?.issueDigest === digest && run.approval.workspaceRevision === workspace.revision
        && validSelection(run.approval.mode, previous.commands) && includesRequired(previous.commands)) {
      return uniqueChecks(previous.commands);
    }

    const selected = await context.confirmChecks(issue, workspace.commands, previous?.extra ?? [], signal);
    signal.throwIfAborted();
    if (!selected) throw new Error('請先確認此 Issue 的必跑檢查，再重試。');
    const commands = uniqueChecks(parseChecks(selected.commands));
    if (!validSelection(selected.mode, commands)) throw new Error('請確認至少一組本機驗證命令，或明確選擇只做 Git 差異檢查。');
    if (!includesRequired(commands)) throw new Error('請保留工作區已設定的必跑命令。');
    const id = randomUUID();
    const previousExtra = new Set(previous?.extra.map(command => JSON.stringify(command)));
    const extra = commands.filter(command => {
      const key = JSON.stringify(command);
      return previousExtra.has(key) || !required.has(key);
    });
    await context.saveChecks(run.id, id, { commands, extra });
    run.approval = { id, issueDigest: digest, workspaceRevision: workspace.revision, mode: selected.mode };
    run.verifiedFor = undefined;
    run.checks = [];
    run.title = issue.title;
    await this.save(run, '已確認此 Issue 的本機驗證要求。');
    return commands;
  }

  private async verifyCandidate(run: Run, repo: Repository, commands: CheckCommand[],
    appServer: () => Promise<Agent>, signal: AbortSignal): Promise<void> {
    const tree = () => run.head
      ? repo.committedTree(run.base!, run.branch, run.head, signal)
      : repo.stage(run.base!, run.branch, signal);
    run.checks = [];
    run.verifiedFor = undefined;
    await this.save(run, '開始本機驗證。');
    const before = await tree();
    if (run.head && before !== run.tree) throw new Error('本機提交與此任務記錄的 Git 內容不符。');
    const agent = commands.length ? await appServer() : undefined;
    for (const [index, command] of commands.entries()) {
      const id = 'check-' + (index + 1);
      let exitCode: number;
      try {
        exitCode = await agent!.check(command, signal);
      } catch {
        run.checks.push({ id, status: 'failed' });
        signal.throwIfAborted();
        await this.audit(run, '整體驗證 · ' + run.approval!.id + ' · ' + id + ' · 未完成');
        throw new Error('本機驗證 ' + id + ' 未完成。');
      }
      run.checks.push({ id, status: exitCode === 0 ? 'passed' : 'failed', exitCode });
      await this.audit(run, '整體驗證 · ' + run.approval!.id + ' · ' + id + ' · 退出碼 ' + exitCode);
      if (exitCode !== 0) throw new Error('本機驗證 ' + id + ' 失敗（退出碼 ' + exitCode + '）。');
    }
    const after = await tree();
    if (before !== after) throw new Error('本機驗證期間的待提交內容已變更，請確認變更後重試。');
    await repo.keepTree(after, signal);
    run.checks.push({ id: 'git-diff', status: 'passed', exitCode: 0 });
    run.tree = after;
    run.verifiedFor = run.approval!.id;
    await this.save(run);
  }

  private async readIssue(run: Run, context: RunContext, signal: AbortSignal): Promise<Issue> {
    const issue = await context.client.issue(run.settings.projectId, run.iid, signal);
    expectOpenIssue(issue);
    return issue;
  }

  private expectApprovedIssue(run: Run, issue: Pick<Issue, 'title' | 'description'>, identity = run.approval?.issueDigest): void {
    if (issueDigest(issue) !== identity) {
      throw new Error('Issue 的標題或描述已變更，請重試並重新確認必跑檢查。');
    }
  }

  private async position(run: Run, context: RunContext, signal: AbortSignal, identity?: string) {
    const { client } = context;
    const lists = await client.lists(run.settings, signal);
    const columns = (() => {
      try { return selectColumns(run.settings, lists); }
      catch (error) {
        if (sameColumns(run.settings, context.settings)) throw error;
        throw new Error('原欄位已變更。此執行已有 GitLab 寫入或待確認請求，請在 GitLab 核對原欄位。');
      }
    })();
    const [ready, progress, review] = await Promise.all(
      [columns.ready, columns.progress, columns.review].map(list => client.contains(run.settings, list.id, run.iid, signal)));
    const issue = await this.readIssue(run, context, signal);
    this.expectApprovedIssue(run, issue, identity);
    return { issue, columns, ready, progress, review };
  }

  private async expectProgress(run: Run, context: RunContext, signal: AbortSignal): Promise<Issue> {
    const position = await this.position(run, context, signal);
    this.requireProgress(position);
    return position.issue;
  }

  private requireProgress(position: Pick<WriteState, Column>): void {
    if (!isOnlyIn(position, 'progress')) {
      throw new Error('Issue 已離開此執行預期的處理中欄位。');
    }
  }

  private deliveryPosition(run: Run, position: Pick<WriteState, Column>): 'progress' | 'review' {
    if (run.phase === 'review' && run.pendingMove === 'review' && isOnlyIn(position, 'review')) return 'review';
    this.requireProgress(position);
    return 'progress';
  }

  private async authorizedWriteState(run: Run, context: RunContext, fields: WriteStateFields,
    signal: AbortSignal): Promise<WriteState> {
    const state = await context.client.readWriteState(run.settings, run.iid, fields, signal);
    expectOpenIssue(state.issue);
    this.expectApprovedIssue(run, state.issue);
    if (fields.branch !== undefined) this.expectRemoteHead(run, state.head);
    if (fields.mr !== undefined) {
      if (state.mr?.iid !== fields.mr) throw new Error('GitLab 上的 Draft MR 已變更。');
      this.verifyMr(run, state.mr);
    }
    if (fields.note !== undefined && state.note?.id !== fields.note) throw new Error('GitLab 上的 Workpad 已變更。');
    return state;
  }

  private async move(run: Run, context: RunContext, from: 'ready' | 'progress', to: 'progress' | 'review', signal: AbortSignal,
    assertCandidate?: () => Promise<void>) {
    const fields = to === 'review' ? this.deliveryFields(run) : {};
    const position = await this.authorizedWriteState(run, context, fields, signal);
    const previous = run.pendingMove;
    if (previous === to && isOnlyIn(position, to)) {
      if (to === 'review') this.expectSyncedVerification(run, position);
      run.pendingMove = undefined;
      this.issueChanged();
      return;
    }
    if (!isOnlyIn(position, from)) {
      throw new Error('Issue 已移出預期欄位，請先確認看板狀態。');
    }
    run.pendingMove = to;
    await this.save(run);
    let latest: WriteState;
    try {
      latest = await this.authorizedWriteState(run, context, fields, signal);
      if (!isOnlyIn(latest, from)) throw new Error('Issue 已移出預期欄位，請先確認看板狀態。');
      if (to === 'review') this.expectSyncedVerification(run, latest);
      await this.requireWrite(run, context, to === 'review' ? 'delivery' : 'board');
      if (assertCandidate) await assertCandidate();
      signal.throwIfAborted();
    } catch (error) {
      run.pendingMove = previous;
      throw error;
    }
    await context.client.move(run.settings, run.iid, latest.columns[from], latest.columns[to], signal);
    const moved = await this.authorizedWriteState(run, context, fields, signal);
    if (!isOnlyIn(moved, to)) {
      throw new Error('GitLab 看板尚未反映預期的欄位變更。');
    }
    if (to === 'review') this.expectSyncedVerification(run, moved);
    run.pendingMove = undefined;
    this.issueChanged();
  }

  private async getOrCreate<T>(run: Run, context: RunContext, kind: CreateKind,
    lookup: () => Promise<T | undefined>, create: () => Promise<T>, beforeWrite: () => Promise<void>,
    signal: AbortSignal, observed = false): Promise<T> {
    const existing = await lookup();
    if (existing) return existing;
    const previous = run.pendingCreate;
    if (previous === kind || observed) {
      if (!await context.confirmMissing?.(kind)) throw new Error('GitLab 建立請求的結果尚未確認。');
      signal.throwIfAborted();
      const found = await lookup();
      if (found) return found;
    }
    run.pendingCreate = kind;
    await this.save(run);
    try {
      await beforeWrite();
      signal.throwIfAborted();
    } catch (error) {
      run.pendingCreate = previous;
      throw error;
    }
    try {
      return await create();
    } catch (error) {
      if (isRejectedWrite(error)) {
        run.pendingCreate = previous;
        await this.save(run);
      }
      throw error;
    }
  }

  private async verifyRemoteHead(run: Run, client: GitLab, signal: AbortSignal): Promise<void> {
    this.expectRemoteHead(run, await client.branch(run.settings.projectId, run.branch, signal));
  }

  private expectRemoteHead(run: Run, head: string | undefined): void {
    if (!run.head || head !== run.head) {
      throw new Error('GitLab 功能分支與已驗證的提交不符。');
    }
  }

  private async findDraft(run: Run, client: GitLab, signal: AbortSignal): Promise<MergeRequest | undefined> {
    if (run.unverifiedMr !== undefined) {
      try {
        return await client.mergeRequest(run.settings, run.unverifiedMr, signal);
      } catch (error) {
        if (!(error instanceof GitLabHttpError) || error.status !== 404) throw error;
      }
    }
    return client.findMr(run.settings, run.branch, run.target!, signal);
  }

  private verifyMr(run: Run, mr: MergeRequest): void {
    const { projectId } = run.settings;
    if (mr.sourceProject !== projectId || mr.targetProject !== projectId || mr.source !== run.branch
        || mr.target !== run.target || !run.head || mr.sha !== run.head || mr.state !== 'opened' || !mr.draft) {
      throw new Error('GitLab MR 的分支、提交或 Draft 狀態與執行紀錄不符。');
    }
  }

  private deliveryFields(run: Run): Required<WriteStateFields> {
    if (!run.mr) throw new Error('執行紀錄缺少 Draft MR 的編號。');
    if (!run.note) throw new Error('執行紀錄缺少 Workpad 的編號。');
    return { branch: run.branch, mr: run.mr, note: run.note };
  }

  private async syncWorkpadStatus(run: Run, context: RunContext, id: number, status: string, signal: AbortSignal,
    assertCandidate?: () => Promise<void>): Promise<void> {
    const state = await this.authorizedWriteState(run, context, { note: id }, signal);
    this.requireProgress(state);
    const note = state.note!;
    const body = this.workpadWithState(run, note.body, '處理中\n\n' + status);
    await this.requireWrite(run, context, 'board');
    if (assertCandidate) await assertCandidate();
    signal.throwIfAborted();
    await context.client.updateWorkpad(run.settings, run.iid, note, body, signal);
  }

  private async syncVerification(run: Run, context: RunContext, signal: AbortSignal): Promise<void> {
    const { client } = context;
    const fields = this.deliveryFields(run);
    const initial = await this.authorizedWriteState(run, context, fields, signal);
    this.deliveryPosition(run, initial);
    const mr = initial.mr!;
    const description = this.mrDescription(run, mr.description);
    if (description !== mr.description) {
      await this.requireWrite(run, context, 'delivery');
      signal.throwIfAborted();
      this.verifyMr(run, await client.updateMrDescription(run.settings, mr.iid, description, signal));
    }
    const latest = await this.authorizedWriteState(run, context, fields, signal);
    this.deliveryPosition(run, latest);
    const note = latest.note!;
    await this.requireWrite(run, context, 'delivery');
    signal.throwIfAborted();
    await client.updateWorkpad(run.settings, run.iid, note, this.workpadVerification(run, note.body), signal);
    const reference = this.issueReference(run);
    const notice = 'GitLab 上仍有舊版驗證文字，請在 MR 或 Workpad 核對。';
    if ((hasLegacyVerificationTail(mr.description, reference) || hasLegacyVerificationTail(note.body, reference))
        && !run.log.some(entry => entry.endsWith(notice))) {
      await this.save(run, notice);
    }
  }

  private mrDescription(run: Run, current: string): string {
    const reference = this.issueReference(run);
    const proof = this.verification(run);
    const description = withVerification(current, proof, reference);
    return description.split(/\r?\n/).includes(reference) ? description
      : withVerification(current, proof + '\n\n' + reference, reference);
  }

  private workpadVerification(run: Run, current: string): string {
    const reference = this.issueReference(run);
    const iid = run.mr!;
    const link = '[Draft MR !' + iid + '](' + mrUrl(run.settings, iid) + ')';
    const text = this.verification(run) + '\n\n' + reference + ' · ' + link;
    return this.workpadWithState(run, current, text);
  }

  private workpadWithState(run: Run, current: string, text: string): string {
    const reference = this.issueReference(run);
    return withVerification(withoutLegacyWorkpadState(current, run, reference), text, reference);
  }

  private expectSyncedVerification(run: Run, state: WriteState): void {
    const mr = state.mr!;
    const note = state.note!;
    if (this.mrDescription(run, mr.description) !== mr.description || this.workpadVerification(run, note.body) !== note.body) {
      throw new Error('GitLab 上的本機驗證結果已變更，請重試以同步最新紀錄。');
    }
  }

  private issueReference(run: Run): string {
    return 'Issue [#' + run.iid + '](' + issueUrl(run.settings, run.iid) + ')';
  }

  private verification(run: Run): string {
    const checks = run.checks.map(check => '- ' + check.id + ' · 退出碼 ' + check.exitCode).join('\n');
    return '### 最新本機驗證\n\n提交 \x60' + run.head + '\x60\n\n本機驗證通過\n\n' + checks;
  }

  private async save(run: Run, message?: string): Promise<void> {
    run.updatedAt = new Date().toISOString();
    if (run.version === 3) run.revision = randomUUID();
    if (message) {
      run.log.push(run.updatedAt + ' ' + message);
      if (run.log.length > 250) run.log.shift();
    }
    await this.store.save(run);
    if (message && !this.disposed) this.progress(message);
    this.changed();
  }
}
