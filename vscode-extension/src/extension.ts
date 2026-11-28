import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import * as vscode from 'vscode';
import { parseChecks, type CheckCommand } from './appServer';
import { GitRepository } from './git';
import { requireSupportedGit } from './gitTransport';
import {
  GitLabClient, issueUrl, mrUrl, normalizeBaseUrl, selectColumns,
  type BoardList, type BoardSettings, type Issue, type IssueCard,
} from './gitlab';
import { RunManager, safeError, type CheckSelection, type RunContext, type WorkspaceChecks } from './runner';
import { RunStore, type Run } from './runStore';

const prefix = 'symphonyGitLabBoard.';
const connectionKey = 'gitlab-board';
const codexKey = 'codex-executable';
const checksKey = 'verification-commands';

type Connection = BoardSettings & { secretKey: string };
type ListItem = { kind: 'list'; list: BoardList; revision: number };
type CardItem = { kind: 'issue'; list: ListItem; issue: IssueCard };
type MoreItem = { kind: 'more'; list: ListItem; cursor: string };
type BoardItem = ListItem | CardItem | MoreItem | { kind: 'message'; text: string };
type LoadedCards = { items: IssueCard[]; next?: string; seen: Set<string> };

const statuses: Record<Run['status'], string> = {
  active: '執行中', complete: '待人工審查', failed: '失敗', interrupted: '中斷',
};

class IssueTree implements vscode.TreeDataProvider<BoardItem> {
  private readonly changed = new vscode.EventEmitter<BoardItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private revision = 0;
  private request = new AbortController();
  private readonly pages = new Map<string, Promise<LoadedCards>>();
  private root?: Promise<BoardItem[]>;
  private readonly loading = new Set<Promise<LoadedCards>>();

  constructor(private readonly connection: () => Connection | undefined,
    private readonly client: (settings: Connection) => Promise<GitLabClient>) {}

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
    this.changed.fire(undefined);
  }

  isCurrent(node: CardItem | ListItem): boolean {
    return (node.kind === 'list' ? node.revision : node.list.revision) === this.revision;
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
    const ready = node.list.list.id === this.connection()?.ready && state === 'opened' && confidential === false;
    const item = new vscode.TreeItem('#' + node.issue.iid + ' ' + node.issue.title);
    item.id = node.list.list.id + '/' + node.issue.iid;
    item.iconPath = new vscode.ThemeIcon(confidential === true ? 'lock' : state === 'opened' ? 'issues' : 'issue-closed');
    if (confidential !== false) item.description = confidential ? '機密 Issue' : '機密狀態未確認';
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
          return lists.map(list => ({ kind: 'list', list, revision }));
        });
        const children = await this.root;
        return signal.aborted ? [] : children;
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
      if (signal.aborted) return [];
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
      if (loaded.next !== node.cursor || signal.aborted) return;
      const client = await this.client(settings);
      const page = await client.cards(settings, id, node.cursor, signal);
      if (signal.aborted) return;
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
    item.description = statuses[run.status];
    item.tooltip = run.log.at(-1) ?? statuses[run.status];
    item.iconPath = new vscode.ThemeIcon(run.status === 'complete' ? 'git-pull-request'
      : run.status === 'failed' ? 'error' : run.status === 'interrupted' ? 'debug-pause' : 'sync~spin');
    item.contextValue = [
      'symphonyRun',
      this.manager?.isCancellable(run) ? 'cancellable' : '',
      run.status === 'failed' || run.status === 'interrupted' ? 'retryable' : '',
      run.mr || run.unverifiedMr ? 'hasMr' : '',
      run.base && run.phase !== 'prepare' ? 'hasRepo' : '',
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
  private configuring = false;
  private selectingCodex?: Promise<string | undefined>;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.board = new IssueTree(() => this.connection(), async settings => (await this.session(settings)).client);
    const storage = context.storageUri;
    if (this.isLocal() && storage?.scheme === 'file') {
      this.manager = new RunManager(new RunStore(storage.fsPath), () => this.runs.refresh(),
        message => this.output.appendLine(message), undefined, () => this.board.refresh());
    }
    this.runs = new RunTree(this.manager);
    const issueView = vscode.window.createTreeView(prefix + 'issues', { treeDataProvider: this.board });
    const runView = vscode.window.createTreeView(prefix + 'runs', { treeDataProvider: this.runs });
    context.subscriptions.push(this.board, this.runs, this.output, issueView, runView);
    this.command('configure', () => this.configure());
    this.command('configureCodex', () => this.configureCodex());
    this.command('configureChecks', () => this.configureChecks());
    this.command('refresh', () => this.refresh());
    this.command('run', (node?: CardItem) => this.start(node));
    this.command('cancel', (run?: Run) => { if (run?.id) this.manager?.cancel(run.id); });
    this.command('retry', (run?: Run) => this.retry(run));
    this.command('more', (node?: MoreItem) => { if (node?.kind === 'more') return this.board.more(node); });
    this.command('openIssue', (node?: CardItem) => {
      const connection = this.connection();
      if (connection && node?.kind === 'issue' && this.board.isCurrent(node)) {
        return vscode.env.openExternal(vscode.Uri.parse(issueUrl(connection, node.issue.iid)));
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
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(this.manager!.store.repo(run.id, run.checkout)), true);
      }
    });
    this.command('openLog', async (node?: Run) => {
      const run = await this.readRun(node);
      if (run) {
        const content = run.log.join('\n') + (run.summary ? '\n\n本機實作摘要\n\n' + run.summary : '');
        await this.showText(content, 'plaintext');
      }
    });
    this.command('openDiff', async (node?: Run) => {
      const run = await this.readRun(node);
      if (!run?.base || run.phase === 'prepare') return;
      const repo = new GitRepository(this.manager!.store.repo(run.id, run.checkout), await requireSupportedGit());
      await this.showText(await repo.diff(run.base, run.head, AbortSignal.timeout(30_000)), 'diff');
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
    return this.context.workspaceState.get<Connection>(connectionKey);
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
      const baseUrl = await vscode.window.showInputBox({
        title: 'GitLab HTTPS 站台', value: previous?.baseUrl, ignoreFocusOut: true,
        validateInput: value => { try { normalizeBaseUrl(value); } catch (error) { return safeError(error); } },
      });
      if (baseUrl === undefined) return;
      const project = await vscode.window.showInputBox({
        title: 'GitLab 專案 ID 或完整路徑', value: previous?.projectPath, placeHolder: 'group/project', ignoreFocusOut: true,
      });
      if (project === undefined) return;
      const input = await vscode.window.showInputBox({ title: '具 api 範圍的 GitLab Personal Access Token',
        password: true, ignoreFocusOut: true });
      if (input === undefined) return;
      const token = input.trim();
      const client = new GitLabClient(baseUrl, token);
      const connection = await client.connect(project);
      const boards = await client.boards(connection);
      if (!boards.length) throw new Error('GitLab 專案尚無 Issue Board，請先在 GitLab 開啟專案看板。');
      const picked = await vscode.window.showQuickPick(boards.map(board => ({ label: board.name, board })),
        { title: '選擇 Issue Board', ignoreFocusOut: true });
      if (!picked) return;
      const lists = await client.lists({ ...connection, board: picked.board });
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
      const settings: Connection = { ...connection, board: picked.board, ready: ready.list.id, progress: progress.list.id,
        review: review.list.id, secretKey: 'gitlab-pat/' + randomUUID() };
      selectColumns(settings, lists);
      const release = await manager.store.lock();
      try {
        await this.context.secrets.store(settings.secretKey, token);
        try { await this.context.workspaceState.update(connectionKey, settings); }
        catch (error) {
          await Promise.resolve(this.context.secrets.delete(settings.secretKey)).catch(() => undefined);
          throw error;
        }
        if (previous) await Promise.resolve(this.context.secrets.delete(previous.secretKey)).catch(() => undefined);
      } finally {
        await release();
      }
      await this.updateConnectionContext();
      this.board.refresh();
    } finally {
      this.configuring = false;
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

  private async executionContext(): Promise<RunContext> {
    const settings = this.connection();
    if (!settings) throw new Error('請先設定 GitLab 專案看板。');
    const { secretKey, ...connection } = settings;
    return {
      settings: connection, ...await this.session(settings),
      codex: async () => this.context.globalState.get<string>(codexKey) ?? await this.configureCodex(),
      workspaceChecks: () => this.workspaceChecks(),
      loadChecks: async (id, approvalId) => {
        const raw = await this.context.secrets.get('verification-run/' + id);
        if (raw === undefined) return;
        try {
          const entry = JSON.parse(raw) as { approvalId: string; commands: unknown; extra?: unknown };
          if (entry.approvalId === approvalId) {
            return { commands: parseChecks(entry.commands), extra: parseChecks(entry.extra ?? []) };
          }
        } catch {
          // A missing or unreadable snapshot requires a fresh selection.
        }
      },
      saveChecks: async (id, approvalId, checks) => {
        await this.context.secrets.store('verification-run/' + id, JSON.stringify({ approvalId, ...checks }));
      },
      confirmChecks: (issue, required, extra, signal) => this.confirmChecks(connection, issue, required, extra, signal),
    };
  }

  private async start(node?: CardItem): Promise<void> {
    const manager = this.requireLocal();
    if (this.configuring) throw new Error('請完成 GitLab 看板設定後再執行。');
    if (node?.kind !== 'issue' || !this.board.isCurrent(node) || node.list.list.id !== this.connection()?.ready) {
      throw new Error('請從目前看板的待辦欄位選擇 Issue。');
    }
    if (node.issue.confidential !== false) throw new Error('請在 GitLab 開啟並確認此 Issue 的機密狀態。');
    const context = await this.executionContext();
    const run = await manager.start(context, node.issue);
    if (run.status === 'complete') return;
    void vscode.window.showInformationMessage('請從執行紀錄查看 #' + run.iid + ' 的結果或重試。');
  }

  private async retry(node?: Run): Promise<void> {
    const manager = this.requireLocal();
    if (this.configuring) throw new Error('請完成 GitLab 看板設定後再重試。');
    const run = await this.readRun(node);
    if (!run || run.status === 'complete') return;
    const context = await this.executionContext();
    context.confirmMissing = async kind => {
      const label = kind === 'workpad' ? 'Workpad 留言' : 'Draft MR';
      const repeat = '確認後重新送出';
      const response = await vscode.window.showWarningMessage('GitLab 尚未找到前次請求的' + label + '。請先確認遠端未建立。',
        { modal: true }, repeat);
      return response === repeat;
    };
    await manager.retry(context, run.id);
  }

  private async readRun(node?: Run): Promise<Run | undefined> {
    if (!node?.id) return undefined;
    return this.requireLocal().store.get(node.id);
  }

  private async showText(content: string, language: string): Promise<void> {
    const document = await vscode.workspace.openTextDocument({ content, language });
    await vscode.window.showTextDocument(document, { preview: true });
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
