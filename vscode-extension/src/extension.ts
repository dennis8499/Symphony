import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import * as vscode from 'vscode';
import { parseChecks, type CheckCommand } from './appServer';
import { GitRepository } from './git';
import { requireSupportedGit } from './gitTransport';
import {
  cloneUrl, GitLabClient, issueUrl, mrUrl, normalizeBaseUrl, selectColumns,
  type BoardList, type BoardSettings, type GitLabGroup, type Issue, type IssueCard, type Page,
} from './gitlab';
import { canRestart, needsBoardApproval, RunManager, safeError, type CheckSelection, type RunAction, type RunContext,
  type WorkspaceChecks } from './runner';
import { RunStore, type Run } from './runStore';
import { phaseChecks, type PlanSnapshot } from './workflow';

const prefix = 'symphonyGitLabBoard.';
const connectionKey = 'gitlab-board';
const codexKey = 'codex-executable';
const checksKey = 'verification-commands';
const previewScheme = 'symphony-run';

type Connection = BoardSettings & { secretKey: string; group?: Pick<GitLabGroup, 'id' | 'fullPath'> };
type ListItem = { kind: 'list'; list: BoardList; revision: number; generation: string };
type CardItem = { kind: 'issue'; list: ListItem; issue: IssueCard };
type MoreItem = { kind: 'more'; list: ListItem; cursor: string };
type BoardItem = ListItem | CardItem | MoreItem | { kind: 'message'; text: string };
type LoadedCards = { items: IssueCard[]; next?: string; seen: Set<string> };

function selectionKey(settings: BoardSettings, kind: 'issue' | 'mr'): string {
  const scope = [settings.baseUrl, settings.userId, settings.projectId];
  if (kind === 'issue') scope.push(settings.board.id);
  return 'gitlab-board-last-' + kind + '/' + JSON.stringify(scope);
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

class IssueTree implements vscode.TreeDataProvider<BoardItem> {
  private readonly changed = new vscode.EventEmitter<BoardItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private revision = 0;
  private request = new AbortController();
  private readonly pages = new Map<string, Promise<LoadedCards>>();
  private root?: Promise<BoardItem[]>;
  private readonly loading = new Set<Promise<LoadedCards>>();

  constructor(private readonly connection: () => Connection | undefined,
    private readonly client: (settings: Connection) => Promise<GitLabClient>,
    private readonly lastIssue: (settings: Connection) => number | undefined) {}

  dispose(): void {
    this.request.abort();
    this.changed.dispose();
  }

  refresh(): void {
    this.request.abort();
    this.request = new AbortController();
    this.revision++;
    this.root = undefined;
    this.pages.clear();
    this.redraw();
  }

  redraw(): void { this.changed.fire(undefined); }

  isCurrent(node: CardItem | ListItem): boolean {
    const list = node.kind === 'list' ? node : node.list;
    return list.revision === this.revision && list.generation === this.connection()?.secretKey;
  }

  getTreeItem(node: BoardItem): vscode.TreeItem {
    if (node.kind === 'message') return new vscode.TreeItem(node.text);
    if (node.kind === 'list') {
      const item = new vscode.TreeItem(node.list.title, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = node.list.id;
      return item;
    }
    if (node.kind === 'more') {
      const item = new vscode.TreeItem('載入更多 Issue');
      item.command = { command: prefix + 'more', title: '載入更多 Issue', arguments: [node] };
      return item;
    }
    const { confidential, state } = node.issue;
    const settings = this.connection();
    const current = settings !== undefined && this.isCurrent(node);
    const ready = current && node.list.list.id === settings.ready && state === 'opened' && confidential === false;
    const item = new vscode.TreeItem('#' + node.issue.iid + ' ' + node.issue.title);
    item.id = node.list.list.id + '/' + node.issue.iid;
    item.iconPath = new vscode.ThemeIcon(confidential === true ? 'lock' : state === 'opened' ? 'issues' : 'issue-closed');
    if (confidential !== false) item.description = confidential ? '機密 Issue' : '機密狀態未確認';
    if (current && this.lastIssue(settings) === node.issue.iid) {
      item.description = item.description ? item.description + ' · 上次選取' : '上次選取';
    }
    item.contextValue = ready ? 'symphonyReadyIssue' : 'symphonyIssue';
    item.command = { command: prefix + 'openIssue', title: '在 GitLab 開啟 Issue', arguments: [node] };
    return item;
  }

  async getChildren(node?: BoardItem): Promise<BoardItem[]> {
    const settings = this.connection();
    if (!settings) return [];
    const signal = this.request.signal;
    try {
      if (!node) {
        const revision = this.revision;
        this.root ??= this.client(settings).then(async client => {
          const lists = await client.lists(settings, signal);
          selectColumns(settings, lists);
          return lists.map(list => ({ kind: 'list', list, revision, generation: settings.secretKey }));
        });
        const children = await this.root;
        return signal.aborted || settings.secretKey !== this.connection()?.secretKey ? [] : children;
      }
      if (node.kind !== 'list' || !this.isCurrent(node)) return [];
      const id = node.list.id;
      if (!this.pages.has(id)) {
        this.pages.set(id, this.client(settings).then(async client => {
          const data = await client.cards(settings, id, undefined, signal);
          return { ...data, seen: new Set() };
        }));
      }
      const { items, next } = await this.pages.get(id)!;
      if (signal.aborted || !this.isCurrent(node)) return [];
      const children: BoardItem[] = items.map(issue => ({ kind: 'issue', list: node, issue }));
      if (next) children.push({ kind: 'more', list: node, cursor: next });
      if (!children.length) children.push({ kind: 'message', text: '此欄位沒有 Issue。' });
      return children;
    } catch (error) {
      return signal.aborted ? [] : [{ kind: 'message', text: safeError(error) }];
    }
  }

  async more(node: MoreItem): Promise<void> {
    const settings = this.connection();
    if (!settings || !this.isCurrent(node.list)) return;
    const id = node.list.list.id;
    const previous = this.pages.get(id);
    if (!previous || this.loading.has(previous)) return;
    this.loading.add(previous);
    const signal = this.request.signal;
    try {
      const loaded = await previous;
      if (loaded.next !== node.cursor || signal.aborted || !this.isCurrent(node.list)) return;
      const client = await this.client(settings);
      if (signal.aborted || !this.isCurrent(node.list)) return;
      const page = await client.cards(settings, id, node.cursor, signal);
      if (signal.aborted || !this.isCurrent(node.list)) return;
      const seen = new Set(loaded.seen).add(node.cursor);
      if (page.next && seen.has(page.next)) throw new Error('GitLab 回傳重複的分頁游標，請重新整理看板。');
      const items = [...new Map([...loaded.items, ...page.items].map(issue => [issue.iid, issue])).values()];
      this.pages.set(id, Promise.resolve({ items, next: page.next, seen }));
      this.changed.fire(node.list);
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      this.loading.delete(previous);
    }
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
    item.description = runStatus(run);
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
  private readonly board: IssueTree;
  private readonly runs: RunTree;
  private readonly manager?: RunManager;
  private readonly previews = new Map<string, string>();
  private activeConnection?: Connection;
  private configuring = false;
  private selectingMrFor?: string;
  private selectionWrite = Promise.resolve();
  private selectingCodex?: Promise<string | undefined>;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.activeConnection = context.workspaceState.get<Connection>(connectionKey);
    this.board = new IssueTree(() => this.connection(), async settings => (await this.session(settings)).client,
      settings => context.workspaceState.get<number>(selectionKey(settings, 'issue')));
    const storage = context.storageUri;
    if (this.isLocal() && storage?.scheme === 'file') {
      this.manager = new RunManager(new RunStore(storage.fsPath), () => this.runs.refresh(),
        message => this.output.appendLine(message), undefined, () => this.board.refresh());
    }
    this.runs = new RunTree(this.manager);
    const issueView = vscode.window.createTreeView(prefix + 'issues', { treeDataProvider: this.board });
    const runView = vscode.window.createTreeView(prefix + 'runs', { treeDataProvider: this.runs });
    context.subscriptions.push(this.board, this.runs, this.output, issueView, runView);
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(previewScheme, {
      provideTextDocumentContent: uri => this.previews.get(uri.toString()) ?? '',
    }), vscode.workspace.onDidCloseTextDocument(document => {
      if (document.uri.scheme === previewScheme) this.previews.delete(document.uri.toString());
    }));
    this.command('configure', () => this.configure());
    this.command('selectMr', () => this.selectMr());
    this.command('configureCodex', () => this.configureCodex());
    this.command('configureChecks', () => this.configureChecks());
    this.command('refresh', () => this.refresh());
    this.command('run', (node?: CardItem) => this.start(node));
    this.command('cancel', (run?: Run) => { if (run?.id) this.manager?.cancel(run.id); });
    this.command('retry', (run?: Run) => this.retry(run));
    this.command('advanceWorkflow', (run?: Run) => this.advanceWorkflow(run));
    this.command('more', (node?: MoreItem) => { if (node?.kind === 'more') return this.board.more(node); });
    this.command('openIssue', async (node?: CardItem | Run) => {
      if (node && 'branch' in node) {
        const run = await this.readRun(node);
        if (run) await vscode.env.openExternal(vscode.Uri.parse(issueUrl(run.settings, run.iid)));
        return;
      }
      const connection = this.connection();
      if (connection && node?.kind === 'issue' && this.board.isCurrent(node)) {
        const selection = this.rememberIssue(connection, node);
        try { return await vscode.env.openExternal(vscode.Uri.parse(issueUrl(connection, node.issue.iid))); }
        finally { await selection; }
      }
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
    try { await this.manager?.recover(); }
    catch (error) { this.output.appendLine(safeError(error)); }
  }

  dispose(): Promise<void> { return this.manager?.dispose() ?? Promise.resolve(); }

  private isLocal(): boolean {
    return process.platform === 'win32' && !vscode.env.remoteName && vscode.workspace.isTrusted
      && (vscode.workspace.workspaceFolders?.every(folder => folder.uri.scheme === 'file') ?? false);
  }

  private requireLocal(): RunManager {
    if (!this.manager || !this.isLocal()) throw new Error('請在 Windows 桌面版 VS Code 開啟受信任的本機資料夾。');
    return this.manager;
  }

  private connection(): Connection | undefined {
    if (!this.isLocal()) return undefined;
    return this.activeConnection;
  }

  private async session(settings: Connection): Promise<{ token: string; client: GitLabClient }> {
    const token = await this.context.secrets.get(settings.secretKey);
    if (!token) throw new Error('請重新設定 GitLab PAT。');
    return { token, client: new GitLabClient(settings.baseUrl, token) };
  }

  private async updateConnectionContext(): Promise<void> {
    await vscode.commands.executeCommand('setContext', prefix + 'connected', Boolean(this.connection()));
  }

  private command<Args extends unknown[]>(name: string, handler: (...args: Args) => unknown): void {
    const disposable = vscode.commands.registerCommand(prefix + name, async (...args: Args) => {
      try { return await handler(...args); }
      catch (error) { void vscode.window.showErrorMessage(safeError(error)); }
    });
    this.context.subscriptions.push(disposable);
  }

  private async configure(): Promise<void> {
    const manager = this.requireLocal();
    if (this.configuring || manager.busy) throw new Error('請在目前操作完成後再設定 GitLab 看板。');
    this.configuring = true;
    try {
      const previous = this.connection();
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
      const prior = previous?.baseUrl === baseUrl && previous.userId === userId ? previous : undefined;
      const groups = await readGitLab('載入 GitLab Group', signal => client.listGroups(signal));
      if (!groups) return;
      if (!groups.length) {
        void vscode.window.showInformationMessage('此帳號沒有可選擇的 GitLab Group。');
        return;
      }
      const selectedGroup = await vscode.window.showQuickPick(groups.map(group => ({
        label: group.fullPath, description: group.name, group,
        detail: group.id === prior?.group?.id ? '上次選取' : undefined,
      })), { title: '選擇 GitLab Group', matchOnDescription: true, ignoreFocusOut: true });
      if (!selectedGroup) return;
      const { id: groupId, fullPath } = selectedGroup.group;
      const inGroup = (path: string) => path.startsWith(fullPath + '/');
      const project = await this.pickDirectory('選擇 GitLab Repo', '此 Group 沒有可選擇的 Repo。',
        async (cursor, signal) => {
          const page = await client.listGroupProjectsPage(groupId, cursor, signal);
          return { ...page, items: page.items.filter(item => inGroup(item.path)) };
        },
        item => ({ id: item.id, label: item.path, detail: item.id === prior?.projectId ? '上次選取' : undefined }));
      if (!project) return;
      const details = await readGitLab('驗證 GitLab 專案', signal => client.project(project.id, signal));
      if (!details) return;
      if (details.id !== project.id || details.path !== project.path || !inGroup(details.path)) {
        throw new Error('GitLab 專案已變更，請重新選擇 Repo。');
      }
      const connection = { baseUrl, projectId: details.id, projectPath: details.path, userId };
      cloneUrl(connection, details);
      const boards = await readGitLab('載入 Issue Board', signal => client.boards(connection, signal));
      if (!boards) return;
      if (!boards.length) throw new Error('GitLab 專案尚無 Issue Board，請先在 GitLab 開啟專案看板。');
      const picked = await vscode.window.showQuickPick(boards.map(board => ({ label: board.name, board })),
        { title: '選擇 Issue Board', ignoreFocusOut: true });
      if (!picked) return;
      const lists = await readGitLab('載入看板欄位', signal => client.lists({ ...connection, board: picked.board }, signal));
      if (!lists) return;
      const labels = lists.filter(list => list.kind === 'label');
      if (labels.length < 2 || lists.filter(list => list.kind !== 'closed').length < 3) {
        throw new Error('看板需要可選的待辦欄位，以及兩個不同的標籤欄位供處理中及待審使用。');
      }
      const pick = (title: string, options: BoardList[]) =>
        vscode.window.showQuickPick(options.map(list => ({ label: list.title, list })), { title, ignoreFocusOut: true });
      const ready = await pick('選擇待辦欄位', lists.filter(list => list.kind !== 'closed'));
      if (!ready) return;
      const progress = await pick('選擇處理中欄位', labels.filter(list => list.id !== ready.list.id));
      if (!progress) return;
      const review = await pick('選擇待人工審查欄位',
        labels.filter(list => list.id !== ready.list.id && list.id !== progress.list.id));
      if (!review) return;
      const settings: Connection = { ...connection, group: { id: groupId, fullPath }, board: picked.board,
        ready: ready.list.id, progress: progress.list.id,
        review: review.list.id, secretKey: 'gitlab-pat/' + randomUUID() };
      selectColumns(settings, lists);
      await this.saveConnection(manager, previous, settings, token);
      await this.updateConnectionContext();
    } finally {
      this.configuring = false;
    }
  }

  private async saveConnection(manager: RunManager, previous: Connection | undefined, settings: Connection,
    token: string): Promise<void> {
    const release = await manager.store.lock();
    try {
      await this.context.secrets.store(settings.secretKey, token);
      try { await this.context.workspaceState.update(connectionKey, settings); }
      catch (error) {
        // Memento exposes its new value before the backing storage confirms the write.
        try { await this.context.workspaceState.update(connectionKey, previous); }
        catch { throw new Error('無法儲存或回復 GitLab 看板設定。已保留 PAT，請重新設定看板。'); }
        await Promise.resolve(this.context.secrets.delete(settings.secretKey)).catch(() => undefined);
        throw error;
      }
      this.activeConnection = settings;
      this.board.refresh();
      if (previous) await Promise.resolve(this.context.secrets.delete(previous.secretKey)).catch(() => undefined);
    } finally {
      await release();
    }
  }

  private async pickDirectory<T>(title: string, emptyMessage: string,
    read: (cursor: string | undefined, signal: AbortSignal) => Promise<Page<T>>,
    describe: (value: T) => vscode.QuickPickItem & { id: number },
    current = () => true): Promise<T | undefined> {
    const items = new Map<number, vscode.QuickPickItem & { value: T }>();
    let cursor: string | undefined;
    while (current()) {
      const page: Page<T> | undefined = await readGitLab(title, signal => read(cursor, signal));
      if (!page || !current()) return;
      for (const value of page.items) {
        const { id, ...item } = describe(value);
        items.set(id, { ...item, value });
      }
      const choices: (vscode.QuickPickItem & { value?: T })[] = [...items.values()];
      if (page.next) choices.push({ label: '載入更多', alwaysShow: true });
      if (!choices.length) {
        void vscode.window.showInformationMessage(emptyMessage);
        return;
      }
      const picked = await vscode.window.showQuickPick(choices, { title, matchOnDescription: true, ignoreFocusOut: true });
      if (!picked || !current()) return;
      if (picked.value !== undefined) return picked.value;
      cursor = page.next;
    }
  }

  private async selectMr(): Promise<void> {
    const settings = this.connection();
    if (!settings) throw new Error('請先設定 GitLab 專案看板。');
    const generation = settings.secretKey;
    if (this.selectingMrFor === generation) return;
    this.selectingMrFor = generation;
    const current = () => generation === this.connection()?.secretKey;
    try {
      const { client } = await this.session(settings);
      if (!current()) return;
      const key = selectionKey(settings, 'mr');
      const latest = this.context.workspaceState.get<number>(key);
      const picked = await this.pickDirectory('選擇 Merge Request', '此 Repo 沒有可選擇的 Merge Request。',
        (cursor, signal) => client.listProjectMergeRequestsPage(settings.projectId, cursor, signal),
        item => ({ id: item.iid, label: '!' + item.iid + ' ' + item.title, description: item.state,
          detail: item.iid === latest ? '上次選取' : undefined }), current);
      // A board update can complete in the same storage batch as the selection.
      if (picked && await this.saveSelection(key, picked.iid, current) && current()) {
        void vscode.window.showInformationMessage('已選取 Merge Request !' + picked.iid + '。');
      }
    } catch (error) {
      if (current()) throw error;
    } finally {
      if (this.selectingMrFor === generation) this.selectingMrFor = undefined;
    }
  }

  private saveSelection(key: string, iid: number, current: () => boolean): Promise<boolean> {
    const saving = this.selectionWrite.then(async () => {
      if (!current()) return false;
      const previous = this.context.workspaceState.get<number>(key);
      try { await this.context.workspaceState.update(key, iid); }
      catch {
        await Promise.resolve(this.context.workspaceState.update(key, previous)).catch(() => undefined);
        throw new Error('無法記住上次選取的項目。');
      }
      return current();
    });
    this.selectionWrite = saving.then(() => undefined, () => undefined);
    return saving;
  }

  private async rememberIssue(settings: Connection, node: CardItem): Promise<void> {
    try {
      if (await this.saveSelection(selectionKey(settings, 'issue'), node.issue.iid, () => this.board.isCurrent(node))) {
        this.board.redraw();
      }
    } catch (error) {
      void vscode.window.showWarningMessage(safeError(error));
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
    this.board.refresh();
    this.runs.refresh();
  }

  private async executionContext(settings = this.connection()): Promise<RunContext> {
    if (!settings) throw new Error('請先設定 GitLab 專案看板。');
    const { secretKey, group, ...connection } = settings;
    return {
      settings: connection, ...await this.session(settings),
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
    if (this.configuring || manager.busy) throw new Error('請等目前的工作區操作完成。');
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
    await manager.act(await this.executionContext(), run.id, run.revision, choice.action);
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

  private async start(node?: CardItem): Promise<void> {
    const manager = this.requireLocal();
    if (this.configuring) throw new Error('請完成 GitLab 看板設定後再執行。');
    const settings = this.connection();
    if (!settings || node?.kind !== 'issue' || !this.board.isCurrent(node)
      || node.list.list.id !== settings.ready || node.issue.state !== 'opened') {
      throw new Error('請從目前看板的待辦欄位選擇 Issue。');
    }
    if (node.issue.confidential !== false) throw new Error('請在 GitLab 開啟並確認此 Issue 的機密狀態。');
    const context = await this.executionContext(settings);
    if (this.configuring || !this.board.isCurrent(node)) throw new Error('請從目前看板的待辦欄位重新選擇 Issue。');
    const selection = this.rememberIssue(settings, node);
    try {
      const run = await manager.start(context, node.issue);
      if (run.status === 'complete') return;
      void vscode.window.showInformationMessage('請從執行紀錄查看 #' + run.iid + ' 的結果或重試。');
    } finally {
      await selection;
    }
  }

  private async retry(node?: Run): Promise<void> {
    const manager = this.requireLocal();
    if (this.configuring) throw new Error('請完成 GitLab 看板設定後再重試。');
    const run = await this.readRun(node);
    if (!run || run.status === 'complete') return;
    await manager.retry(await this.executionContext(), run.id);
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
