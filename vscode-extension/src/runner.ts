import { createHash, randomUUID } from 'node:crypto';
import { openCodex, parseChecks, type CheckCommand, type CodexSession } from './appServer';
import { CandidateChangedError, GitRepository } from './git';
import { requireSupportedGit } from './gitTransport';
import {
  cloneUrl, GitLabHttpError, hasLegacyVerificationTail, isRejectedWrite, issueUrl, mrUrl, selectColumns, withVerification,
  workpadBody, type BoardSettings, type GitLabClient, type Issue, type IssueCard, type MergeRequest,
  type WriteState, type WriteStateFields,
} from './gitlab';
import { RunStore, WorkspaceBusyError, type CheckApproval, type Run } from './runStore';

type GitLab = Pick<GitLabClient, 'userId' | 'project' | 'lists' | 'contains' | 'issue' | 'readWriteState' | 'move'
  | 'workpad' | 'createWorkpad' | 'updateWorkpad' | 'branch'
  | 'findMr' | 'mergeRequest' | 'createMr' | 'updateMrDescription'>;
type Repository = Pick<GitRepository, 'pinnedBase' | 'pin' | 'checkout' | 'stage' | 'recoverCommit' | 'committedTree' | 'commit' | 'push'>;
type Agent = Pick<CodexSession, 'implement' | 'check' | 'close'>;
type CreateKind = NonNullable<Run['pendingCreate']>;
type Column = 'ready' | 'progress' | 'review';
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
}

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

function scope(settings: BoardSettings): string {
  return JSON.stringify([settings.baseUrl, settings.projectId, settings.projectPath, settings.userId, settings.board.id]);
}

function sameColumns(left: BoardSettings, right: BoardSettings): boolean {
  return left.ready === right.ready && left.progress === right.progress && left.review === right.review;
}

function canRebind(run: Run): boolean {
  return (run.phase === 'prepare' || run.phase === 'enter') && !run.pendingMove
    && !run.pendingCreate && !run.note && !run.mr && !run.head;
}

function upgrade(run: Run): void {
  if (run.version === 2) return;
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

function uniqueChecks(commands: CheckCommand[]): CheckCommand[] {
  return [...new Map(commands.map(command => [JSON.stringify(command), command])).values()];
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
      const previous = (await this.store.list()).find(run => run.iid === card.iid && run.status !== 'complete'
        && scope(run.settings) === scope(context.settings));
      if (previous) {
        if (canRebind(previous)) {
          previous.settings = context.settings;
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
      const id = randomUUID();
      const run: Run = {
        version: 2, id, iid: card.iid, title: card.title, settings: context.settings,
        branch: 'symphony/issue-' + card.iid + '-' + id, status: 'active', phase: 'prepare',
        checks: [], updatedAt: new Date().toISOString(), log: [],
      };
      return { run, start: true };
    });
  }

  retry(context: RunContext, id: string): Promise<Run> {
    return this.schedule(id, context, async () => {
      const run = await this.store.get(id);
      if (scope(run.settings) !== scope(context.settings)) {
        throw new Error('此執行使用不同的 GitLab 帳號、專案或看板。請恢復原設定後重試。');
      }
      if (canRebind(run)) run.settings = context.settings;
      return { run, start: run.status !== 'complete' };
    });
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

  private schedule(key: string, context: RunContext, load: () => Promise<{ run: Run; start: boolean }>): Promise<Run> {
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
        const editChecks = run.phase === 'verify' || run.checks.some(check => check.status === 'failed');
        upgrade(run);
        run.status = 'active';
        await this.save(run, '開始執行 #' + run.iid + '。');
        return await this.execute(run, context, operation, editChecks);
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

  private async execute(run: Run, context: RunContext, operation: Operation, editChecks: boolean): Promise<Run> {
    const { client, token } = context;
    const signal = operation.cancel.signal;
    let agent: Agent | undefined;
    let repo: Repository | undefined;
    let approved = false;
    let verifiedThisAttempt = false;
    const directory = () => this.store.repo(run.id, run.checkout);
    const repository = async () => repo ??= await this.services.git(directory(), signal);
    const appServer = async () => {
      if (!agent) {
        const executable = await context.codex();
        signal.throwIfAborted();
        if (!executable) throw new Error('請先選擇已登入的 Windows Codex CLI。');
        agent = await this.services.codex(executable, directory(), signal);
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
      const commands = await this.approveChecks(run, context, issue, signal, editChecks);
      approved = true;
      const verify = async () => {
        operation.verifying = true;
        this.changed();
        try {
          if (this.deliveryPosition(run, await this.position(run, context, signal)) === 'review') {
            this.deliveryPosition(run, await this.authorizedWriteState(run, context, this.deliveryFields(run), signal));
          }
          await this.verifyCandidate(run, await repository(), commands, appServer, signal);
          verifiedThisAttempt = true;
        } finally {
          await agent?.close();
          agent = undefined;
          operation.verifying = false;
          this.changed();
        }
      };

      if (run.phase === 'prepare') {
        const { ready, progress, review } = await this.position(run, context, signal);
        if (!ready || progress || review) throw new Error('Issue 已離開待辦欄位，請重新整理看板。');
        run.target ??= project.defaultBranch;
        if (!run.target) throw new Error('GitLab 專案須有可擷取的預設分支。');
        repo = await this.prepare(run, url, run.target, token, signal);
        run.phase = 'enter';
        await this.save(run, '隔離工作目錄已就緒。');
      }
      if (['enter', 'workpad', 'implement'].includes(run.phase)) await appServer();
      if (run.phase === 'enter') {
        await this.move(run, context, 'ready', 'progress', signal);
        run.phase = 'workpad';
        await this.save(run, '已將 Issue 移至處理中。');
      }
      if (run.phase === 'workpad') {
        await inProgress();
        const status = '分支：' + run.branch;
        const note = await this.getOrCreate(run, context, 'workpad', async () => {
          const found = await client.workpad(run.settings, run.iid, signal);
          if (run.note && found?.id !== run.note) throw new Error('GitLab 上的 Workpad 已變更。');
          return found;
        }, () => client.createWorkpad(run.settings, run.iid,
          this.workpadWithState(run, workpadBody('').trimEnd(), '處理中\n\n' + status), signal), async () => {
          this.requireProgress(await this.authorizedWriteState(run, context, {}, signal));
        }, signal);
        run.note = note.id;
        run.pendingCreate = undefined;
        await this.save(run);
        await this.syncWorkpadStatus(run, context, note.id, status, signal);
        run.phase = 'implement';
        await this.save(run, '已同步 Codex Workpad。');
      }
      if (run.phase === 'implement') {
        await this.save(run, 'Codex 開始在隔離 Repo 實作。');
        const report = await agent!.implement(async () => this.prompt(run, await this.expectProgress(run, context, signal)),
          signal, this.progress);
        run.summary = redact(report.summary, token).slice(0, 4000);
        if (report.outcome !== 'ready') throw new Error('Codex 回報受阻，請在 VS Code 查看實作摘要。');
        run.phase = 'verify';
        await this.save(run, 'Codex 回合已完成，開始驗證候選變更。');
      }
      if (run.phase === 'verify' || (run.phase === 'commit' && !verified(run))) {
        // Recover a commit created just before the previous host stopped.
        if (run.phase === 'commit' && run.tree) {
          run.head ??= await (await repository()).recoverCommit(run.base!, run.branch, run.tree, run.id, signal);
        }
        await verify();
        run.phase = run.head ? 'push' : 'commit';
        await this.save(run, '已驗證候選 Git 內容。');
      }
      if (run.phase === 'commit') {
        await inProgress();
        signal.throwIfAborted();
        run.head = await (await repository()).commit(run.base!, run.branch, run.tree!, run.id, run.iid, signal);
        run.phase = 'push';
        await this.save(run, '已記錄驗證過的提交 ' + run.head + '。');
      }
      if (run.phase === 'push') {
        await inProgress();
        const existing = await client.branch(run.settings.projectId, run.branch, signal);
        if (existing === undefined) {
          if (!verifiedThisAttempt) await verify();
          const git = await repository();
          await this.save(run, '推送已驗證的功能分支。');
          await git.push(url, run.branch, run.head!, token, signal, inProgress);
          await this.verifyRemoteHead(run, client, signal);
        } else if (existing !== run.head) throw new Error('遠端功能分支的提交已變更。');
        run.phase = 'mr';
        await this.save(run, '已核對遠端功能分支提交。');
      }
      if (['mr', 'finishWorkpad', 'review'].includes(run.phase) && !verified(run)) {
        await verify();
      }
      if (run.phase === 'mr') {
        const beforeMr = async () => {
          this.requireProgress(await this.authorizedWriteState(run, context, { branch: run.branch }, signal));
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
        await this.save(run, '已交付 Draft MR，Issue 已進入待審欄位。');
      }
    } catch (error) {
      if (error instanceof CandidateChangedError) {
        run.phase = 'verify';
        run.tree = undefined;
        run.verifiedFor = undefined;
      }
      const message = signal.aborted ? '本次執行已中斷，可手動重試。' : safeError(error, token);
      run.status = signal.aborted ? 'interrupted' : 'failed';
      await this.save(run, message);
      if (approved && run.note && !this.disposed && ['implement', 'verify', 'commit'].includes(run.phase)) {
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

  private async prepare(run: Run, url: string, target: string, token: string, signal: AbortSignal): Promise<Repository> {
    // Keep the fetched objects available across process exits and discardable checkout attempts.
    if (!run.base) {
      const previous = await this.services.git(this.store.repo(run.id, run.checkout), signal);
      const base = await previous.pinnedBase(signal);
      if (base) {
        run.base = base;
        run.baseCheckout = run.checkout;
        await this.save(run, '已恢復基準提交 ' + base + '。');
      }
    }
    const pinned = run.base ? { path: this.store.repo(run.id, run.baseCheckout), sha: run.base } : undefined;
    run.checkout = randomUUID();
    await this.save(run, pinned ? '從已固定的 Git 基準準備新工作目錄。' : '擷取 GitLab 預設分支。');
    const repo = await this.services.git(this.store.repo(run.id, run.checkout), signal);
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
        throw new Error('本機驗證 ' + id + ' 未完成。');
      }
      run.checks.push({ id, status: exitCode === 0 ? 'passed' : 'failed', exitCode });
      if (exitCode !== 0) throw new Error('本機驗證 ' + id + ' 失敗（退出碼 ' + exitCode + '）。');
      await this.save(run, '本機驗證 ' + id + ' 通過。');
    }
    const after = await tree();
    if (before !== after) throw new Error('本機驗證期間的待提交內容已變更，請確認變更後重試。');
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

  private expectApprovedIssue(run: Run, issue: Pick<Issue, 'title' | 'description'>): void {
    if (issueDigest(issue) !== run.approval?.issueDigest) {
      throw new Error('Issue 的標題或描述已變更，請重試並重新確認必跑檢查。');
    }
  }

  private async position(run: Run, context: RunContext, signal: AbortSignal) {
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
    this.expectApprovedIssue(run, issue);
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

  private async move(run: Run, context: RunContext, from: 'ready' | 'progress', to: 'progress' | 'review', signal: AbortSignal) {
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

  private async syncWorkpadStatus(run: Run, context: RunContext, id: number, status: string, signal: AbortSignal): Promise<void> {
    const state = await this.authorizedWriteState(run, context, { note: id }, signal);
    this.requireProgress(state);
    const note = state.note!;
    const body = this.workpadWithState(run, note.body, '處理中\n\n' + status);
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
      signal.throwIfAborted();
      this.verifyMr(run, await client.updateMrDescription(run.settings, mr.iid, description, signal));
    }
    const latest = await this.authorizedWriteState(run, context, fields, signal);
    this.deliveryPosition(run, latest);
    const note = latest.note!;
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

  private prompt(run: Run, issue: Issue): string {
    return [
      'Implement the selected GitLab issue in this isolated Git repository. Follow this repository’s instructions.',
      'Keep repository history and GitLab publication under the control of the extension.',
      'Read the project and issue acceptance criteria, implement the requested change, and verify it locally.',
      'The extension independently runs the operator-approved checks against the final changes.',
      'Return blocked and explain any unmet acceptance requirement. Include the implementation and validation outcome in your local summary.',
      'Issue #' + issue.iid + ': ' + issue.title,
      'URL: ' + issueUrl(run.settings, issue.iid),
      'Labels: ' + issue.labels.join(', '),
      'Issue description:',
      issue.description,
    ].join('\n\n');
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
    if (message) {
      run.log.push(run.updatedAt + ' ' + message);
      if (run.log.length > 250) run.log.shift();
    }
    await this.store.save(run);
    if (message && !this.disposed) this.progress(message);
    this.changed();
  }
}
