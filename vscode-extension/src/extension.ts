import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import * as vscode from 'vscode';
import { parseChecks, type CheckCommand } from './appServer';
import { GitRepository } from './git';
import { requireSupportedGit } from './gitTransport';
import {
  cloneUrl, GitLabClient, issueUrl, mrUrl, normalizeBaseUrl, selectColumns,
  type BoardList, type BoardSettings, type Issue, type WorkGroup, type WorkKind,
} from './gitlab';
import { canRestart, needsBoardApproval, RunManager, safeError, type CheckSelection, type RunAction, type RunContext,
  type WorkspaceChecks } from './runner';
import { RunStore, type Run } from './runStore';
import { phaseChecks, type PlanSnapshot } from './workflow';
import { Workbench } from './workbench';
import { defaults, workKey, workNumber, WorkItems, WorkTree, type WorkPreferences, type WorkReference } from './workItems';

const prefix = 'symphonyGitLabBoard.';
const legacyKey = 'gitlab-board';
const workspaceKey = 'gitlab-group-workspace';
const codexKey = 'codex-executable';
const checksKey = 'verification-commands';
const previewScheme = 'symphony-run';

type Login = Pick<BoardSettings, 'baseUrl' | 'userId'> & { secretKey: string };
type Legacy = BoardSettings & { secretKey: string; group?: WorkGroup };
type Settings = {
  login?: Login;
  groups: Partial<Record<string, WorkGroup>>;
  boards: Partial<Record<string, BoardSettings>>;
};
type BoardProject = Pick<BoardSettings, 'baseUrl' | 'userId' | 'projectId' | 'projectPath'>;

function accountKey(login: Pick<Login, 'baseUrl' | 'userId'>): string {
  return JSON.stringify([login.baseUrl, login.userId]);
}

function boardKey(settings: Pick<BoardProject, 'baseUrl' | 'userId' | 'projectId'>): string {
  return JSON.stringify([settings.baseUrl, settings.userId, settings.projectId]);
}

function chosenGroup(settings: Settings): WorkGroup | undefined {
  return settings.login && settings.groups[accountKey(settings.login)];
}

function preferencesKey(login: Login, group: WorkGroup): string {
  return 'gitlab-group-work/' + JSON.stringify([login.baseUrl, login.userId, group.id]);
}

function legacyPreferencesKey(settings: BoardSettings, kind: WorkKind): string {
  const scope = [settings.baseUrl, settings.userId, settings.projectId];
  if (kind === 'issue') scope.push(settings.board.id);
  return 'gitlab-board-last-' + kind + '/' + JSON.stringify(scope);
}

function migrate(legacy: Legacy | undefined): Settings {
  if (!legacy) return { groups: {}, boards: {} };
  const { secretKey, group, ...board } = legacy;
  const login = { baseUrl: board.baseUrl, userId: board.userId, secretKey };
  return { login, groups: group ? { [accountKey(login)]: group } : {}, boards: { [boardKey(board)]: board } };
}

async function readGitLab<T>(title: string, read: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true },
    async (_progress, cancellation) => {
      const controller = new AbortController();
      const listener = cancellation.onCancellationRequested(() => controller.abort());
      try {
        if (cancellation.isCancellationRequested) return;
        const data = await read(controller.signal);
        return controller.signal.aborted ? undefined : data;
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        listener.dispose();
      }
    });
}

const statuses: Record<Run['status'], string> = {
  active: '執行中', complete: '待人工審查', failed: '失敗', interrupted: '中斷', waiting: '等待操作', superseded: '已有新執行',
};

function runStatus(run: Run): string {
  if (run.status !== 'waiting') return statuses[run.status];
  switch (run.workflow?.state) {
    case 'phaseApproval': return '待核准階段 ' + (run.workflow.phaseIndex + 1);
    case 'phaseReview': return '待審查階段 ' + (run.workflow.phaseIndex + 1);
    case 'deliveryApproval': return '待核准交付';
    case 'handoff': return '待人工接手';
    default: return statuses.waiting;
  }
}

function fixedPreview(run: Run): string | undefined {
  const flow = run.workflow;
  if (flow?.state === 'phaseApproval' || flow?.state === 'phaseReview' || flow?.state === 'deliveryApproval') {
    return flow.preview;
  }
}

class RunTree implements vscode.TreeDataProvider<Run> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly manager?: RunManager) {}
  refresh(): void { this.changed.fire(); }
  dispose(): void { this.changed.dispose(); }
  getChildren(node?: Run): Promise<Run[]> { return node || !this.manager ? Promise.resolve([]) : this.manager.store.list(); }

  getTreeItem(run: Run): vscode.TreeItem {
    const item = new vscode.TreeItem('#' + run.iid + ' ' + run.title);
    item.id = run.id;
    item.description = run.settings.projectPath + ' · ' + runStatus(run);
    item.tooltip = run.log.at(-1) ?? runStatus(run);
    item.iconPath = new vscode.ThemeIcon(run.status === 'complete' ? 'git-pull-request'
      : run.status === 'failed' ? 'error' : run.status === 'active' ? 'sync~spin' : 'debug-pause');
    item.contextValue = [
      'symphonyRun',
      this.manager?.isCancellable(run) ? 'cancellable' : '',
      run.status === 'failed' || run.status === 'interrupted' ? 'retryable' : '',
      run.mr || run.unverifiedMr ? 'hasMr' : '',
      run.base && run.phase !== 'prepare' ? 'hasRepo' : '',
      run.workflow ? 'hasWorkflow' : '',
      run.workflow && ['waiting', 'failed', 'interrupted'].includes(run.status) ? 'workflowAction' : '',
    ].join(' ');
    item.command = { command: prefix + 'openLog', title: '開啟執行紀錄', arguments: [run] };
    return item;
  }
}

class BoardExtension {
  private readonly output = vscode.window.createOutputChannel('Symphony GitLab Board');
  private readonly work: WorkItems;
  private readonly workbench: Workbench;
  private readonly runs: RunTree;
  private readonly manager?: RunManager;
  private readonly previews = new Map<string, string>();
  private readonly pendingPreferences = new Map<string, WorkPreferences>();
  private readonly legacy?: Legacy;
  private settings: Settings;
  private durable?: Settings;
  private settingsWrite = Promise.resolve();
  private preferencesWrite = Promise.resolve();
  private connecting = false;
  private choosingGroup = false;
  private preparingIssue = false;
  private finding?: number;
  private selectingCodex?: Promise<string | undefined>;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.legacy = context.workspaceState.get<Legacy>(legacyKey);
    this.durable = context.workspaceState.get<Settings>(workspaceKey);
    this.settings = this.durable ?? migrate(this.legacy);
    this.work = new WorkItems(preferences => this.savePreferences(preferences), group => this.verifyStoredGroup(group));
    this.workbench = new Workbench(context.extensionUri, this.work, {
      connected: () => Boolean(this.login()),
      connect: () => this.configure(),
      selectGroup: () => this.selectGroup(),
      run: (revision, configureBoard) => this.start(revision, configureBoard),
      external: revision => this.openItemInGitLab(revision),
    });
    this.bindGroup(false);
    const storage = context.storageUri;
    if (this.isLocal() && storage?.scheme === 'file') {
      this.manager = new RunManager(new RunStore(storage.fsPath), () => this.runs.refresh(),
        message => this.output.appendLine(message), undefined, () => this.work.invalidate());
    }
    this.runs = new RunTree(this.manager);
    const issueView = vscode.window.createTreeView(prefix + 'issues', { treeDataProvider: new WorkTree(this.work, prefix) });
    const runView = vscode.window.createTreeView(prefix + 'runs', { treeDataProvider: this.runs });
    issueView.description = this.work.group?.fullPath;
    context.subscriptions.push(this.workbench, this.work, this.runs, this.output, issueView, runView,
      this.work.onDidChange(() => { issueView.description = this.work.group?.fullPath; }),
      issueView.onDidChangeVisibility(({ visible }) => {
        if (visible) {
          void this.work.load('issue', 'reenter');
          void this.work.load('mr', 'reenter');
          void this.work.restoreFilters();
        }
      }));
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(previewScheme, {
      provideTextDocumentContent: uri => this.previews.get(uri.toString()) ?? '',
    }), vscode.workspace.onDidCloseTextDocument(document => {
      if (document.uri.scheme === previewScheme) this.previews.delete(document.uri.toString());
    }));
    this.command('configure', () => this.configure());
    this.command('selectGroup', () => this.selectGroup());
    this.command('openWorkbench', () => this.workbench.show());
    this.command('findWorkItem', () => this.findWorkItems());
    this.command('selectMr', () => this.findWorkItems('mr'));
    this.command('openWorkItem', (ref?: WorkReference) => { if (ref) return this.workbench.openItem(ref); });
    this.command('configureCodex', () => this.configureCodex());
    this.command('configureChecks', () => this.configureChecks());
    this.command('refresh', () => this.refresh());
    this.command('run', (revision?: number) => { if (typeof revision === 'number') return this.start(revision); });
    this.command('cancel', (run?: Run) => { if (run?.id) this.manager?.cancel(run.id); });
    this.command('retry', (run?: Run) => this.retry(run));
    this.command('advanceWorkflow', (run?: Run) => this.advanceWorkflow(run));
    this.command('more', async (node?: { section: WorkKind; action: 'next' | 'retry' | 'board'; revision: number }) => {
      if (node?.revision === this.work.revision && node.action === 'board') return this.work.moreMembership();
      if (node?.revision === this.work.revision && (node.section === 'issue' || node.section === 'mr')
        && (node.action === 'next' || node.action === 'retry')) await this.work.load(node.section, node.action);
    });
    this.command('openIssue', async (node?: Run) => {
      const run = await this.readRun(node);
      if (run) await vscode.env.openExternal(vscode.Uri.parse(issueUrl(run.settings, run.iid)));
    });
    this.command('openMr', async (node?: Run) => {
      const run = await this.readRun(node);
      const mr = run?.mr ?? run?.unverifiedMr;
      if (run && mr) await vscode.env.openExternal(vscode.Uri.parse(mrUrl(run.settings, mr)));
    });
    this.command('openRepo', async (node?: Run) => {
      const run = await this.readRun(node);
      if (run?.base && run.phase !== 'prepare') {
        const path = await this.manager!.store.checkedRepo(run.id, run.checkout);
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(path), true);
      }
    });
    this.command('openLog', async (node?: Run) => {
      const run = await this.readRun(node);
      if (run) {
        await this.openRunRecord(run);
      }
    });
    this.command('openDiff', async (node?: Run) => {
      const run = await this.readRun(node);
      if (!run?.base || run.phase === 'prepare') return;
      const path = await this.manager!.store.checkedRepo(run.id, run.checkout);
      const repo = new GitRepository(path, await requireSupportedGit());
      const signal = AbortSignal.timeout(30_000);
      const flow = run.workflow;
      const snapshot = fixedPreview(run);
      const base = flow?.state === 'phaseApproval' || flow?.state === 'phaseReview' ? flow.baseline : undefined;
      const current = snapshot ?? (run.head ? undefined : await repo.snapshot(run.base, run.branch, signal));
      const diff = current ? await repo.treeDiff(base ?? await repo.baseTree(run.base, signal), current, signal)
        : await repo.diff(run.base, run.head, signal);
      await this.showText(diff, '變更 #' + run.iid + '.diff');
    });
  }

  async initialize(): Promise<void> {
    await this.updateConnectionContext();
    if (this.manager && !this.durable && this.legacy) {
      try { await this.saveSettings(settings => settings); }
      catch (error) { this.output.appendLine(safeError(error)); }
    }
    try { await this.manager?.recover(); }
    catch (error) { this.output.appendLine(safeError(error)); }
  }

  async dispose(): Promise<void> {
    await this.manager?.dispose();
    await Promise.all([this.settingsWrite, this.preferencesWrite]);
  }

  private isLocal(): boolean {
    return process.platform === 'win32' && !vscode.env.remoteName && vscode.workspace.isTrusted
      && (vscode.workspace.workspaceFolders?.every(folder => folder.uri.scheme === 'file') ?? false);
  }

  private requireLocal(): RunManager {
    if (!this.manager || !this.isLocal()) throw new Error('請在 Windows 桌面版 VS Code 開啟受信任的本機資料夾。');
    return this.manager;
  }

  private login(): Login | undefined { return this.isLocal() ? this.settings.login : undefined; }

  private async session(login: Login): Promise<{ token: string; client: GitLabClient }> {
    const token = await this.context.secrets.get(login.secretKey);
    if (!token) throw new Error('請重新設定 GitLab PAT。');
    return { token, client: new GitLabClient(login.baseUrl, token) };
  }

  private async updateConnectionContext(): Promise<void> {
    await vscode.commands.executeCommand('setContext', prefix + 'connected', Boolean(this.login()));
    await vscode.commands.executeCommand('setContext', prefix + 'groupSelected', Boolean(this.work.group));
  }

  private bindGroup(checked: boolean): void {
    const login = this.login();
    const group = chosenGroup(this.settings);
    if (!login || !group) {
      this.work.setGroup();
      return;
    }
    const key = preferencesKey(login, group);
    const prefs = this.pendingPreferences.get(key) ?? this.context.workspaceState.get<WorkPreferences>(key);
    this.work.setGroup({ group, userId: login.userId, checked, client: async () => (await this.session(login)).client },
      { ...defaults(), ...prefs });
    if (checked) void this.restoreOldSelections(login, group);
  }

  private verifyStoredGroup(group: WorkGroup): void {
    const login = this.login();
    if (!login) return;
    const saved = chosenGroup(this.settings);
    if (saved?.id === group.id && saved.fullPath !== group.fullPath) {
      void this.saveSettings(settings => {
        if (settings.login !== login || chosenGroup(settings) !== saved) return;
        return { ...settings, groups: { ...settings.groups, [accountKey(login)]: group } };
      }).catch(error => { void vscode.window.showWarningMessage(safeError(error)); });
    }
    void this.restoreOldSelections(login, group);
  }

  private async restoreOldSelections(login: Login, group: WorkGroup): Promise<void> {
    const old = this.legacy;
    if (!old || accountKey(old) !== accountKey(login) || !old.projectPath.startsWith(group.fullPath + '/')) return;
    const existing = this.context.workspaceState.get<WorkPreferences>(preferencesKey(login, group));
    const oldIssue = this.context.workspaceState.get<number>(legacyPreferencesKey(old, 'issue'));
    const oldMr = this.context.workspaceState.get<number>(legacyPreferencesKey(old, 'mr'));
    if (!((oldIssue && !existing?.lastIssue) || (oldMr && !existing?.lastMr))) return;
    const revision = this.work.revision;
    try {
      const { client } = await this.session(login);
      const project = await client.project(old.projectId);
      if (project.id === old.projectId && project.path === old.projectPath && revision === this.work.revision
        && login === this.login()) {
        this.work.restoreLast(old.projectId, oldIssue, oldMr);
      }
    } catch (error) { this.output.appendLine(safeError(error)); }
  }

  private savePreferences(preferences: WorkPreferences): void {
    const login = this.login();
    const group = this.work.group;
    if (!login || !group) return;
    const key = preferencesKey(login, group);
    this.pendingPreferences.set(key, preferences);
    this.preferencesWrite = this.preferencesWrite.then(async () => {
      const previous = this.context.workspaceState.get<WorkPreferences>(key);
      try { await this.context.workspaceState.update(key, preferences); }
      catch {
        await Promise.resolve(this.context.workspaceState.update(key, previous)).catch(() => undefined);
        void vscode.window.showWarningMessage('無法記住 GitLab Group 的篩選或上次選取。');
      } finally {
        if (this.pendingPreferences.get(key) === preferences) this.pendingPreferences.delete(key);
      }
    });
  }

  private command<Args extends unknown[]>(name: string, handler: (...args: Args) => unknown): void {
    const disposable = vscode.commands.registerCommand(prefix + name, async (...args: Args) => {
      try { return await handler(...args); }
      catch (error) { void vscode.window.showErrorMessage(safeError(error)); }
    });
    this.context.subscriptions.push(disposable);
  }

  private saveSettings(nextSettings: (settings: Settings) => Settings | undefined, token?: string,
    checkedGroup = false): Promise<boolean> {
    const write = this.settingsWrite.then(async () => {
      const previous = this.settings;
      const next = nextSettings(previous);
      if (!next) return false;
      const secret = token !== undefined ? next.login?.secretKey : undefined;
      if (secret && token !== undefined) await this.context.secrets.store(secret, token);
      try { await this.context.workspaceState.update(workspaceKey, next); }
      catch (error) {
        // The Memento can expose the new value before the backing storage acknowledges it.
        try { await this.context.workspaceState.update(workspaceKey, this.durable); }
        catch { throw new Error('無法儲存或回復 GitLab 設定。已保留 PAT，請重新連線。'); }
        if (secret) await Promise.resolve(this.context.secrets.delete(secret)).catch(() => undefined);
        throw error;
      }
      this.durable = this.settings = next;
      const group = chosenGroup(next);
      if (next.login !== previous.login || group?.id !== this.work.group?.id || group?.fullPath !== this.work.group?.fullPath) {
        this.bindGroup(checkedGroup);
        await this.updateConnectionContext();
      }
      if (secret && previous.login) await Promise.resolve(this.context.secrets.delete(previous.login.secretKey)).catch(() => undefined);
      return true;
    });
    this.settingsWrite = write.then(() => undefined, () => undefined);
    return write;
  }

  private async configure(): Promise<void> {
    const manager = this.requireLocal();
    if (this.connecting || manager.busy) throw new Error('請在目前操作完成後再連線 GitLab。');
    this.connecting = true;
    try {
      const previous = this.login();
      const address = await vscode.window.showInputBox({
        title: 'GitLab 站台網址（HTTP 或 HTTPS）', value: previous?.baseUrl, ignoreFocusOut: true,
        placeHolder: 'https://gitlab.example.com 或 http://gitlab.example.test:8929/gitlab',
        validateInput: value => { try { normalizeBaseUrl(value); } catch (error) { return safeError(error); } },
      });
      if (address === undefined) return;
      const baseUrl = normalizeBaseUrl(address);
      const savedPat = previous?.baseUrl === baseUrl ? await this.context.secrets.get(previous.secretKey) : undefined;
      let token: string | undefined;
      if (savedPat) {
        const reuse = '沿用已儲存 PAT';
        const action = await vscode.window.showQuickPick([reuse, '輸入新 PAT'], { title: 'GitLab PAT', ignoreFocusOut: true });
        if (!action) return;
        if (action === reuse) token = savedPat;
      }
      if (token === undefined) {
        const input = await vscode.window.showInputBox({
          title: '具 api 範圍的 GitLab Personal Access Token', password: true, ignoreFocusOut: true,
          prompt: baseUrl.startsWith('http://') ? 'HTTP 會以未加密的連線傳送權杖。' : undefined,
        });
        if (input === undefined) return;
        token = input.trim();
      }
      const client = new GitLabClient(baseUrl, token);
      const userId = await readGitLab('驗證 GitLab PAT', signal => client.userId(signal));
      if (userId === undefined) return;
      const login = { baseUrl, userId, secretKey: 'gitlab-pat/' + randomUUID() };
      const release = await manager.store.lock();
      try {
        await this.saveSettings(settings => settings.login === previous ? { ...settings, login } : undefined, token);
      } finally {
        await release();
      }
    } finally {
      this.connecting = false;
    }
  }

  private async selectGroup(): Promise<void> {
    const login = this.login();
    if (!login) throw new Error('請先連線 GitLab。');
    if (this.choosingGroup) return;
    this.choosingGroup = true;
    try {
      const { client } = await this.session(login);
      if (this.login() !== login) return;
      const groups = await readGitLab('載入 GitLab Group', signal => client.listGroups(signal));
      if (!groups || this.login() !== login) return;
      if (!groups.length) {
        void vscode.window.showInformationMessage('此帳號沒有可選擇的 GitLab Group。');
        return;
      }
      const selected = await vscode.window.showQuickPick(groups.map(group => ({
        label: group.fullPath, description: group.name, group,
        detail: group.id === this.work.group?.id ? '上次選取' : undefined,
      })), { title: '選擇 GitLab Group', matchOnDescription: true, ignoreFocusOut: true });
      if (!selected || this.login() !== login) return;
      const group: WorkGroup = { id: selected.group.id, fullPath: selected.group.fullPath };
      await this.saveSettings(settings => {
        if (settings.login !== login || (this.work.group?.id === group.id && this.work.group.fullPath === group.fullPath)) return;
        return { ...settings, groups: { ...settings.groups, [accountKey(login)]: group } };
      }, undefined, true);
    } finally {
      this.choosingGroup = false;
    }
  }

  private async findWorkItems(only?: WorkKind): Promise<void> {
    if (!this.work.group) throw new Error('請先選擇 GitLab Group。');
    const groupRevision = this.work.groupRevision;
    if (this.finding === groupRevision) return;
    this.finding = groupRevision;
    const kinds: WorkKind[] = only ? [only] : ['issue', 'mr'];
    try {
      await Promise.all(kinds.map(kind => this.work.load(kind, 'reenter')));
      if (this.work.groupRevision !== groupRevision) return;
      if (only !== 'mr') await this.work.restoreFilters();
      if (this.work.groupRevision !== groupRevision) return;
      const revision = this.work.revision;
      while (revision === this.work.revision) {
        const rows = kinds.flatMap(kind => this.work.items(kind));
        const title = only === 'mr' ? '選擇 Merge Request' : '尋找 Issue 或 MR';
        const choices: (vscode.QuickPickItem & { ref?: WorkReference; more?: WorkKind; board?: boolean; retry?: boolean })[] =
          rows.map(item => ({ label: workNumber(item) + ' ' + item.title, description: item.projectPath,
            detail: this.work.last(item) ? '上次選取' : undefined, ref: { key: workKey(item), revision } }));
        for (const kind of kinds) {
          const { next, error } = this.work.section(kind);
          if (next || error) choices.push({
            label: (error ? '重試載入 ' : '載入更多 ') + (kind === 'issue' ? 'Issue' : 'MR'),
            detail: error, alwaysShow: true, more: kind, retry: Boolean(error),
          });
        }
        if (only !== 'mr' && this.work.moreBoard) choices.push({
          label: this.work.boardError ? '重試載入看板' : '繼續載入看板', detail: this.work.boardError,
          alwaysShow: true, board: true,
        });
        if (!choices.length) {
          void vscode.window.showInformationMessage('目前已載入的資料沒有符合條件的項目。');
          return;
        }
        const picked = await vscode.window.showQuickPick(choices, {
          title, placeHolder: '搜尋已載入的 ' + rows.length + ' 個項目', matchOnDescription: true, ignoreFocusOut: true,
        });
        if (!picked || revision !== this.work.revision) return;
        if (picked.ref) return this.workbench.openItem(picked.ref);
        if (picked.more) await this.work.load(picked.more, picked.retry ? 'retry' : 'next');
        if (picked.board) await this.work.moreMembership();
      }
    } finally {
      if (this.finding === groupRevision) this.finding = undefined;
    }
  }

  private async openItemInGitLab(revision: number): Promise<void> {
    const login = this.login();
    const group = this.work.group;
    const selected = this.work.currentSelection(revision);
    if (!login || !group || !selected?.resolved) return;
    const { item, controller } = selected;
    try {
      const { client } = await this.session(login);
      const { project } = await client.groupWorkDetail(group, item, controller.signal);
      if (login !== this.login() || this.work.currentSelection(revision) !== selected) return;
      const connection = { baseUrl: login.baseUrl, userId: login.userId, projectId: project.id, projectPath: project.path };
      const url = item.kind === 'issue' ? issueUrl(connection, item.iid) : mrUrl(connection, item.iid);
      await vscode.env.openExternal(vscode.Uri.parse(url));
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
  }

  private configureCodex(): Promise<string | undefined> {
    this.requireLocal();
    this.selectingCodex ??= this.pickCodex().finally(() => { this.selectingCodex = undefined; });
    return this.selectingCodex;
  }

  private async pickCodex(): Promise<string | undefined> {
    const files = await vscode.window.showOpenDialog({ title: '選擇已登入的原生 codex.exe',
      openLabel: '使用此 Codex CLI', canSelectMany: false, filters: { 'Windows 可執行檔': ['exe'] } });
    const selected = files?.[0];
    if (!selected) return;
    if (selected.scheme !== 'file' || extname(selected.fsPath).toLowerCase() !== '.exe') {
      throw new Error('請選擇本機原生 Codex CLI 執行檔。');
    }
    await this.context.globalState.update(codexKey, selected.fsPath);
    return selected.fsPath;
  }

  private async configureChecks(): Promise<void> {
    const release = await this.requireLocal().store.lock();
    try {
      const current = await this.workspaceChecks();
      const raw = await vscode.window.showInputBox({
        title: '工作區必跑驗證命令',
        prompt: '填入 JSON 參數陣列，例如 [["node","--test"]]。執行時可依 Issue 補充。',
        value: JSON.stringify(current.commands),
        ignoreFocusOut: true,
        validateInput: value => { try { this.checks(value); } catch (error) { return safeError(error); } },
      });
      if (raw === undefined) return;
      const commands = this.checks(raw);
      if (JSON.stringify(commands) !== JSON.stringify(current.commands)) {
        await this.context.secrets.store(this.workspaceChecksKey(), JSON.stringify({ revision: randomUUID(), commands }));
      }
    } finally {
      await release();
    }
  }

  private workspaceChecksKey(): string {
    const workspace = this.context.storageUri!.fsPath.toLowerCase();
    return 'verification-workspace/' + createHash('sha256').update(workspace).digest('hex');
  }

  private async workspaceChecks(): Promise<WorkspaceChecks> {
    const key = this.workspaceChecksKey();
    const raw = await this.context.secrets.get(key);
    const legacy = this.context.workspaceState.get<unknown>(checksKey);
    let value: unknown;
    try { value = raw === undefined ? legacy ?? [] : JSON.parse(raw); }
    catch { throw new Error('無法讀取工作區必跑驗證命令。'); }
    let record: WorkspaceChecks;
    if (Array.isArray(value)) {
      record = { revision: randomUUID(), commands: parseChecks(value) };
      await this.context.secrets.store(key, JSON.stringify(record));
    } else {
      const stored = value as { revision?: unknown; commands?: unknown } | null;
      if (typeof stored?.revision !== 'string' || !stored.revision) throw new Error('無法讀取工作區必跑驗證命令。');
      record = { revision: stored.revision, commands: parseChecks(stored.commands) };
    }
    if (legacy !== undefined) await this.context.workspaceState.update(checksKey, undefined);
    return record;
  }

  private async confirmChecks(settings: BoardSettings, issue: Issue, defaults: CheckCommand[], extra: CheckCommand[],
    signal: AbortSignal): Promise<CheckSelection | undefined> {
    signal.throwIfAborted();
    const required = new Set(defaults.map(command => JSON.stringify(command)));
    const commands = [...new Map([...defaults, ...extra].map(command => [JSON.stringify(command), command])).values()];
    const selectedCommands = (raw: string) => {
      const parsed = this.checks(raw);
      if (!parsed.length) throw new Error('請輸入至少一組必跑命令。');
      const selected = new Set(parsed.map(command => JSON.stringify(command)));
      if ([...required].some(command => !selected.has(command))) throw new Error('請保留工作區已設定的必跑命令。');
      return parsed;
    };
    const title = '#' + issue.iid + ' ' + issue.title;
    const choices: { label: string; mode: CheckSelection['mode'] | 'open'; detail?: string }[] = [
      { label: '確認並補充必跑命令', mode: 'commands', detail: '涵蓋工作區和此 Issue 的所有驗收檢查。' },
      { label: '在 GitLab 核對 Issue 的驗收要求', mode: 'open' },
    ];
    if (!defaults.length) {
      choices.push({ label: '只做 Git 差異檢查', mode: 'git-only', detail: '確認此專案與 Issue 的變更僅需 Git 差異檢查。' });
    }
    const cancellation = new vscode.CancellationTokenSource();
    const cancel = () => cancellation.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      const options = { title, placeHolder: '請核對 Issue 的驗收要求並確認本機驗證方式。', ignoreFocusOut: true };
      let choice = await vscode.window.showQuickPick(choices, options, cancellation.token);
      while (choice?.mode === 'open') {
        await vscode.env.openExternal(vscode.Uri.parse(issueUrl(settings, issue.iid)));
        choice = await vscode.window.showQuickPick(choices, options, cancellation.token);
      }
      if (!choice) return;
      if (choice.mode === 'git-only') return { mode: 'git-only', commands: [] };
      const raw = await vscode.window.showInputBox({
        title,
        prompt: '輸入必跑命令的 JSON 參數陣列，並保留工作區已設定的必跑命令。',
        value: JSON.stringify(commands),
        ignoreFocusOut: true,
        validateInput: value => {
          try { selectedCommands(value); } catch (error) { return safeError(error); }
        },
      }, cancellation.token);
      if (raw !== undefined) return { mode: 'commands', commands: selectedCommands(raw) };
    } finally {
      signal.removeEventListener('abort', cancel);
      cancellation.dispose();
    }
  }

  private checks(raw: string): CheckCommand[] {
    let value: unknown;
    try { value = JSON.parse(raw.trim() || '[]'); }
    catch { throw new Error('請輸入由命令參數陣列組成的 JSON，例如 [["node","--test"]]。'); }
    return parseChecks(value);
  }

  private async refresh(): Promise<void> {
    await this.manager?.recover();
    this.runs.refresh();
    await Promise.all([this.work.load('issue', 'refresh'), this.work.load('mr', 'refresh')]);
    await this.work.restoreFilters();
  }

  private loginFor(settings: BoardProject): Login {
    const login = this.login();
    if (!login || accountKey(login) !== accountKey(settings)) {
      throw new Error('請連線到此執行原本的 GitLab 站台與帳號。');
    }
    return login;
  }

  private settingsForRun(run: Run): BoardSettings {
    const saved = this.settings.boards[boardKey(run.settings)];
    return saved?.board.id === run.settings.board.id && saved.projectPath === run.settings.projectPath ? saved : run.settings;
  }

  private async executionContext(connection: BoardSettings, login: Login): Promise<RunContext> {
    return {
      settings: connection, ...await this.session(login),
      codex: async () => this.context.globalState.get<string>(codexKey) ?? await this.configureCodex(),
      workspaceChecks: () => this.workspaceChecks(),
      loadChecks: (id, approvalId) => this.loadChecks(id, approvalId),
      saveChecks: async (id, approvalId, checks) => {
        await this.context.secrets.store('verification-run/' + id + '/' + approvalId, JSON.stringify({ approvalId, ...checks }));
      },
      confirmChecks: (issue, required, extra, signal) => this.confirmChecks(connection, issue, required, extra, signal),
      confirmMissing: async kind => {
        const label = kind === 'workpad' ? 'Workpad 留言' : 'Draft MR';
        const repeat = '確認後重新送出';
        const response = await vscode.window.showWarningMessage('GitLab 尚未找到前次請求的' + label + '。請先確認遠端未建立。',
          { modal: true }, repeat);
        return response === repeat;
      },
      workflowPath: vscode.workspace.getConfiguration('symphonyGitLabBoard').get<string>('workflowPath', 'WORKFLOW.md'),
      loadPlan: (id, planId) => this.loadPlan(id, planId),
      savePlan: async (id, planId, plan) => {
        await this.context.secrets.store('workflow-plan/' + id + '/' + planId, JSON.stringify(plan));
      },
    };
  }

  private async loadChecks(id: string, approvalId: string) {
    const key = 'verification-run/' + id;
    const raw = await this.context.secrets.get(key + '/' + approvalId) ?? await this.context.secrets.get(key);
    if (raw === undefined) return;
    try {
      const entry = JSON.parse(raw) as { approvalId: string; commands: unknown; extra?: unknown };
      if (entry.approvalId === approvalId) return { commands: parseChecks(entry.commands), extra: parseChecks(entry.extra ?? []) };
    } catch {
      // Reapproval can recover a missing or unreadable verification snapshot.
    }
  }

  private async loadPlan(id: string, planId: string): Promise<PlanSnapshot | undefined> {
    const raw = await this.context.secrets.get('workflow-plan/' + id + '/' + planId);
    if (raw === undefined) return;
    try {
      const plan = JSON.parse(raw) as PlanSnapshot;
      if (Array.isArray(plan.phases) && plan.phases.length && plan.issue) return plan;
    } catch {
      // The run can be replanned without recovering an unreadable proposal.
    }
  }

  private async advanceWorkflow(node?: Run): Promise<void> {
    const manager = this.requireLocal();
    const run = await this.readRun(node);
    if (!run?.workflow || !run.revision || run.status === 'complete' || run.status === 'superseded') return;
    if (this.connecting || manager.busy) throw new Error('請等目前的工作區操作完成。');
    const login = this.loginFor(run.settings);
    const choices: (vscode.QuickPickItem & { action: RunAction })[] = [];
    const state = run.workflow.state;
    if (state === 'phaseApproval') {
      choices.push({ label: '核准並執行此階段', action: { kind: 'approvePhase', board: false } });
    } else if (state === 'phaseReview') {
      choices.push({ label: '接受此階段', action: { kind: 'acceptPhase' } },
        { label: '退回此階段修正', action: { kind: 'rejectPhase' } });
    } else if (state === 'deliveryApproval') {
      choices.push({ label: '核准交付', detail: '提交、推送、更新 Draft MR 與 Workpad，並移到待審。',
        action: { kind: 'approveDelivery' } });
    }
    if (!run.head && state !== 'handoff') {
      choices.push({ label: '依固定基準重新規劃', action: { kind: 'replan' } });
    }
    if (state === 'handoff' && (run.pendingMove || run.pendingCreate)) {
      choices.push({ label: '查詢前次 GitLab 寫入', action: { kind: 'reconcileHandoff', confirmed: false } },
        { label: '已在 GitLab 確認前次寫入', action: { kind: 'reconcileHandoff', confirmed: true } });
    }
    if (canRestart(run)) choices.push({ label: '從最新基準另開執行', action: { kind: 'restart' } });
    if (!choices.length) {
      void vscode.window.showInformationMessage('可開啟隔離 Repo、Draft MR 或 Issue 查看目前狀態。');
      return;
    }
    await this.openRunRecord(run);
    const choice = await vscode.window.showQuickPick(choices, { title: '#' + run.iid + ' ' + runStatus(run), ignoreFocusOut: true });
    if (!choice) return;
    if (choice.action.kind === 'approvePhase' && needsBoardApproval(run)) {
      const allow = '同意寫入 GitLab';
      const response = await vscode.window.showWarningMessage(
        '允許將 #' + run.iid + ' 移到處理中，並建立或更新此執行的 Workpad 狀態？', { modal: true }, allow);
      if (response !== allow) return;
      choice.action.board = true;
    }
    const context = await this.executionContext(this.settingsForRun(run), login);
    if (this.connecting || login !== this.login()) throw new Error('GitLab 連線已變更，請重新開啟執行紀錄。');
    await manager.act(context, run.id, run.revision, choice.action);
  }

  private async openRunRecord(run: Run): Promise<void> {
    const flow = run.workflow;
    const lines = ['# #' + run.iid + ' ' + run.title, runStatus(run), 'Issue ' + issueUrl(run.settings, run.iid)];
    if (run.note) lines.push('Workpad ' + issueUrl(run.settings, run.iid) + '#note_' + run.note);
    if (flow) {
      lines.push('工作流程 ' + flow.path + ' · 基準 ' + (run.base ?? '準備中'));
      const snapshot = fixedPreview(run);
      if (snapshot) lines.push('固定 Git tree ' + snapshot + '。用「開啟變更」查看差異。');
      for (const version of [...flow.plans].reverse()) {
        const plan = await this.loadPlan(run.id, version.id);
        lines.push('', '## 計畫 ' + version.id, plan?.summary ?? '計畫快照無法讀取。');
        for (const [index, phase] of (plan?.phases ?? []).entries()) {
          lines.push('', '### ' + (index + 1) + '. ' + phase.title, phase.objective,
            '路徑 ' + phase.paths.join(', '), ...phase.acceptance.map(item => '- ' + item));
          lines.push(phase.red
            ? 'Red ' + JSON.stringify(phase.red.command) + ' · 退出碼 ' + phase.red.exitCode + ' · ' + phase.red.marker
            : 'Red 理由 ' + phase.redReason);
          if (phase.red) lines.push('測試輸入 ' + phase.red.inputs.join(', '));
          if (phase.refactor) lines.push('重構 ' + phase.refactor);
          for (const [check, argv] of phaseChecks(phase).entries()) {
            lines.push('Green／重構後命令 ' + (check + 1) + ' ' + JSON.stringify(argv));
          }
        }
      }
      const approvals = new Set(flow.events.flatMap(event => /整體驗證 · ([a-f0-9-]+) ·/.exec(event)?.[1] ?? []));
      if (run.approval) approvals.add(run.approval.id);
      for (const id of approvals) {
        const selected = await this.loadChecks(run.id, id);
        lines.push('', '## 整體驗證命令 ' + id, selected ? JSON.stringify(selected.commands) : '命令快照無法讀取。');
      }
      lines.push('', '## 階段證據與審查', ...flow.events);
    }
    if (run.summary) lines.push('', '## 本機實作摘要', run.summary);
    lines.push('', '## 進度', ...run.log);
    await this.showText(lines.join('\n'), '執行紀錄 #' + run.iid + '.md');
  }

  private async chooseBoard(client: GitLabClient, connection: BoardProject, valid: () => boolean,
    signal: AbortSignal): Promise<BoardSettings | undefined> {
    const previous = this.settings.boards[boardKey(connection)];
    const boards = await readGitLab('載入 Issue Board', cancel => client.boards(connection, AbortSignal.any([signal, cancel])));
    if (!boards || !valid()) return;
    if (!boards.length) throw new Error('GitLab 專案尚無 Issue Board，請先在 GitLab 開啟專案看板。');
    const picked = await vscode.window.showQuickPick(boards.map(board => ({
      label: board.name, board, detail: board.id === previous?.board.id ? '目前設定' : undefined,
    })), { title: '選擇 Issue Board', matchOnDescription: true, ignoreFocusOut: true });
    if (!picked || !valid()) return;
    const lists = await readGitLab('載入看板欄位', cancel =>
      client.lists({ ...connection, board: picked.board }, AbortSignal.any([signal, cancel])));
    if (!lists || !valid()) return;
    const labels = lists.filter(list => list.kind === 'label');
    if (labels.length < 2 || lists.filter(list => list.kind !== 'closed').length < 3) {
      throw new Error('看板需要一個待辦欄位，以及兩個不同的標籤欄位供處理中及待審使用。');
    }
    const pick = (title: string, choices: BoardList[], old?: string) => vscode.window.showQuickPick(
      choices.map(list => ({ label: list.title, list, detail: list.id === old ? '目前設定' : undefined })),
      { title, ignoreFocusOut: true });
    const ready = await pick('選擇待辦欄位', lists.filter(list => list.kind !== 'closed'), previous?.ready);
    if (!ready || !valid()) return;
    const progress = await pick('選擇處理中欄位', labels.filter(list => list.id !== ready.list.id), previous?.progress);
    if (!progress || !valid()) return;
    const review = await pick('選擇待人工審查欄位',
      labels.filter(list => list.id !== ready.list.id && list.id !== progress.list.id), previous?.review);
    if (!review || !valid()) return;
    const settings: BoardSettings = {
      ...connection, board: picked.board, ready: ready.list.id, progress: progress.list.id, review: review.list.id,
    };
    selectColumns(settings, lists);
    const release = await this.requireLocal().store.lock();
    try {
      if (!await this.saveSettings(state => valid() ? { ...state, boards: { ...state.boards, [boardKey(settings)]: settings } } : undefined)) return;
      if (valid()) return settings;
    } finally {
      await release();
    }
  }

  private async start(revision: number, configureBoard = false): Promise<void> {
    const manager = this.requireLocal();
    if (this.connecting || this.preparingIssue || manager.busy) throw new Error('請等目前的工作區操作完成。');
    const login = this.login();
    const group = this.work.group;
    const selected = this.work.currentSelection(revision);
    if (!login || !group || selected?.item.kind !== 'issue' || !selected.resolved || selected.preview) return;
    const { item, controller } = selected;
    const valid = () => this.login() === login && this.work.currentSelection(revision) === selected && !this.connecting;
    this.preparingIssue = true;
    try {
      const { client } = await this.session(login);
      if (!valid()) return;
      const checked = await readGitLab('確認 GitLab 專案與 Issue', signal =>
        client.groupWorkDetail(group, item, AbortSignal.any([signal, controller.signal])));
      if (!checked || !valid()) return;
      const { detail, project } = checked;
      if (project.archived) throw new Error('GitLab 專案已封存。');
      if (detail.kind !== 'issue') return;
      if (!configureBoard && (detail.state !== 'opened' || detail.confidential !== false)) {
        throw new Error('請選擇開啟且確認為非機密的 Issue。');
      }
      const connection = { baseUrl: login.baseUrl, userId: login.userId, projectId: project.id, projectPath: project.path };
      cloneUrl(connection, project);
      let settings = this.settings.boards[boardKey(connection)];
      if (configureBoard || !settings || settings.projectPath !== project.path) {
        settings = await this.chooseBoard(client, connection, valid, controller.signal);
      }
      if (!settings || !valid()) return;
      if (configureBoard) {
        void vscode.window.showInformationMessage('已儲存 ' + project.path + ' 的 Symphony 看板。');
        return;
      }
      const board = settings;
      const position = await readGitLab('核對 Issue 待辦欄位', signal =>
        client.readWriteState(board, item.iid, {}, AbortSignal.any([signal, controller.signal])));
      if (!position || !valid()) return;
      if (!position.ready || position.progress || position.review || position.issue.state !== 'opened'
        || position.issue.confidential !== false) {
        throw new Error('請選擇只在待辦欄位、開啟且確認為非機密的 Issue。');
      }
      const context = await this.executionContext(board, login);
      if (!valid()) return;
      const run = await manager.start(context, position.issue);
      if (run.status !== 'complete') {
        void vscode.window.showInformationMessage('請從執行紀錄查看 ' + project.path + ' #' + item.iid + ' 的結果或重試。');
      }
    } catch (error) {
      if (valid()) throw error;
    } finally {
      this.preparingIssue = false;
    }
  }

  private async retry(node?: Run): Promise<void> {
    const manager = this.requireLocal();
    if (this.connecting) throw new Error('請完成 GitLab 連線後再重試。');
    const run = await this.readRun(node);
    if (!run || run.status === 'complete') return;
    const login = this.loginFor(run.settings);
    const context = await this.executionContext(this.settingsForRun(run), login);
    if (this.connecting || login !== this.login()) throw new Error('GitLab 連線已變更，請重新開啟執行紀錄。');
    await manager.retry(context, run.id);
  }

  private async readRun(node?: Run): Promise<Run | undefined> {
    if (!node?.id) return undefined;
    return this.requireLocal().store.get(node.id);
  }

  private async showText(content: string, title: string): Promise<void> {
    const uri = vscode.Uri.from({ scheme: previewScheme, path: '/' + title, query: randomUUID() });
    this.previews.set(uri.toString(), content);
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document, { preview: true });
    } catch (error) {
      this.previews.delete(uri.toString());
      throw error;
    }
  }
}

let extension: BoardExtension | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  extension = new BoardExtension(context);
  await extension.initialize();
}

export function deactivate(): Promise<void> | undefined {
  return extension?.dispose();
}
