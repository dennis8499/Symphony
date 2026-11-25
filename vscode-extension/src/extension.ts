import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import * as vscode from 'vscode';
import { validateCodex } from './appServer';
import { connect, listMergeRequests, normalizeBaseUrl, validateGit, type Connection, type MergeRequest } from './gitlab';
import { ReviewQueue, sameConnection, type JobState, type ReviewEnvironment, type ReviewJob } from './jobs';
import { validateInstallation, type Reviewer } from './reviewer';

const prefix = 'symphonyGitLab.';
const connectionKey = 'gitlabConnection';
const toolsKey = 'reviewEnvironment';

interface SavedConnection extends Connection {
  secretKey: string;
}

type MrRow = { kind: 'mr'; item: MergeRequest } | { kind: 'next'; page: number };

const states: Record<JobState, { label: string; icon: string }> = {
  queued: { label: '排隊中', icon: 'clock' },
  preparing: { label: '準備中', icon: 'sync~spin' },
  running: { label: '審查中', icon: 'sync~spin' },
  cancelling: { label: '停止中', icon: 'sync~spin' },
  completed: { label: '完成', icon: 'pass' },
  partial: { label: '有待確認項目', icon: 'warning' },
  blocked: { label: '受阻', icon: 'error' },
  interrupted: { label: '已中斷', icon: 'debug-pause' },
  cancelled: { label: '已取消', icon: 'circle-slash' },
  failed: { label: '失敗', icon: 'error' },
};

function showError(error: unknown): void {
  const text = error instanceof Error ? error.message : String(error);
  void vscode.window.showErrorMessage(`Symphony GitLab · ${text.split(/\r?\n/)[0].slice(0, 450)}`);
}

async function firstExisting(paths: string[]): Promise<string | undefined> {
  for (const file of paths) {
    try {
      await access(file);
      return file;
    } catch {
      // Probe the next candidate.
    }
  }
}

async function pickExecutable(name: string, previous?: string): Promise<string | undefined> {
  const candidates = (process.env.PATH ?? '').split(delimiter).map(value => value.trim().replace(/^"|"$/g, ''));
  const found = previous ?? await firstExisting(candidates.filter(isAbsolute).map(value => join(value, name)));
  const options: vscode.OpenDialogOptions = {
    canSelectMany: false, filters: { 'Windows 執行檔': ['exe'] },
    title: `選擇 ${name}`, openLabel: '使用此執行檔',
    ...(found ? { defaultUri: vscode.Uri.file(found) } : {}),
  };
  if (found) {
    const choice = await vscode.window.showQuickPick(['使用偵測到的執行檔', '選擇其他執行檔'], { title: name, placeHolder: found });
    if (!choice) return;
    if (choice === '使用偵測到的執行檔') return found;
  }
  return (await vscode.window.showOpenDialog(options))?.[0]?.fsPath;
}

class Sidebar {
  private readonly mrEvents = new vscode.EventEmitter<MrRow | undefined>();
  private readonly jobEvents = new vscode.EventEmitter<ReviewJob | undefined>();
  private readonly mrView: vscode.TreeView<MrRow>;
  private readonly jobView: vscode.TreeView<ReviewJob>;
  private rows: MrRow[] = [];
  private listedConnection?: Connection;
  private loading?: AbortController;
  private loaded = false;
  private queue?: ReviewQueue;
  private queueInit?: Promise<ReviewQueue>;
  private configuring = false;
  private configuringTools = false;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.mrView = vscode.window.createTreeView(prefix + 'mergeRequests', {
      treeDataProvider: {
        onDidChangeTreeData: this.mrEvents.event,
        getChildren: () => this.rows,
        getTreeItem: row => this.mrItem(row),
      },
    });
    this.jobView = vscode.window.createTreeView(prefix + 'reviews', {
      treeDataProvider: {
        onDidChangeTreeData: this.jobEvents.event,
        getChildren: () => [...(this.queue?.list() ?? [])],
        getTreeItem: job => this.jobItem(job),
      },
    });
    context.subscriptions.push(this.mrEvents, this.jobEvents, this.mrView, this.jobView);
    context.subscriptions.push(this.mrView.onDidChangeVisibility(event => {
      if (event.visible && !this.loaded && !this.loading) void this.refresh();
    }));
    context.subscriptions.push(this.jobView.onDidChangeVisibility(event => {
      if (event.visible) this.showJobs();
    }));
    context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void this.refresh();
      if (this.jobView.visible) this.showJobs();
    }));

    this.command('configure', () => this.configure());
    this.command('configureTools', () => this.configureTools());
    this.command('refresh', () => this.refresh());
    this.command('loadMore', (page: number) => this.refresh(page));
    this.command('openMr', (row?: MrRow) => this.openMr(row));
    this.command('mergeReview', (row?: MrRow) => this.start('merge-reviewer', row));
    this.command('releaseReview', (row?: MrRow) => this.start('release-reviewer', row));
    this.command('cancel', async (job?: ReviewJob) => { if (job) await (await this.getQueue()).cancel(job.id); });
    this.command('resume', async (job?: ReviewJob) => {
      if (!job) return;
      const queue = await this.getQueue();
      await queue.resume(job.id, this.context.globalState.get<ReviewEnvironment>(toolsKey)?.codex);
    });
    this.command('openReport', (job?: ReviewJob) => this.openReport(job));
    this.command('refreshJobs', () => this.showJobs());
    void this.updateConnectionContext();
    if (this.mrView.visible) void this.refresh();
    if (this.jobView.visible) this.showJobs();
  }

  private command<T extends unknown[]>(name: string, action: (...args: T) => unknown): void {
    this.context.subscriptions.push(vscode.commands.registerCommand(prefix + name, async (...args: T) => {
      try {
        await action(...args);
      } catch (error) {
        showError(error);
      }
    }));
  }

  private connection(): SavedConnection | undefined {
    return this.context.workspaceState.get<SavedConnection>(connectionKey);
  }

  private requireWorkspace(): vscode.Uri {
    if (process.platform !== 'win32') throw new Error('背景審查支援 Windows 本機工作區。');
    if (!vscode.workspace.isTrusted) throw new Error('請先信任此 VS Code 工作區。');
    const storage = this.context.storageUri;
    if (storage?.scheme !== 'file' || vscode.workspace.workspaceFolders?.some(folder => folder.uri.scheme !== 'file')) {
      throw new Error('請先在 VS Code 開啟一個本機資料夾。');
    }
    return storage;
  }

  private async tokenFor(expected: Connection): Promise<string> {
    const connection = this.connection();
    if (!connection || !sameConnection(connection, expected)) throw new Error('GitLab 帳號或專案已變更。請從目前清單重新啟動。');
    const token = await this.context.secrets.get(connection.secretKey);
    if (!token) throw new Error('找不到 GitLab Token。請重新設定連線。');
    return token;
  }

  private updateConnectionContext(): Thenable<unknown> {
    return vscode.commands.executeCommand('setContext', prefix + 'connected', !!this.connection());
  }

  private async configure(): Promise<void> {
    this.requireWorkspace();
    if (this.configuring) return;
    this.configuring = true;
    try {
      const previous = this.connection();
      const site = await vscode.window.showInputBox({
        title: 'GitLab 站台', prompt: '輸入 HTTPS 站台網址，包含自架站台的子路徑。', value: previous?.baseUrl, ignoreFocusOut: true,
        validateInput: input => { try { normalizeBaseUrl(input); } catch (error) { return (error as Error).message; } },
      });
      if (!site) return;
      const project = await vscode.window.showInputBox({
        title: 'GitLab 專案', prompt: '輸入 namespace/project 或數字專案 ID。', value: previous?.projectPath, ignoreFocusOut: true,
      });
      if (!project?.trim()) return;
      const token = await vscode.window.showInputBox({ title: 'GitLab Personal Access Token', prompt: 'Token 需要 read_api 與 read_repository。', password: true, ignoreFocusOut: true });
      if (!token?.trim()) return;
      const connected = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '正在驗證 GitLab 連線' },
        () => connect(normalizeBaseUrl(site), project.trim(), token.trim()));
      const secretKey = prefix + randomUUID();
      await this.context.secrets.store(secretKey, token.trim());
      try {
        await this.context.workspaceState.update(connectionKey, { ...connected, secretKey });
      } catch (error) {
        await this.context.secrets.delete(secretKey);
        throw error;
      }
      if (previous) await this.context.secrets.delete(previous.secretKey);
      await this.updateConnectionContext();
      await this.refresh();
    } finally {
      this.configuring = false;
    }
  }

  private async configureTools(): Promise<ReviewEnvironment | undefined> {
    this.requireWorkspace();
    if (this.configuringTools) return;
    this.configuringTools = true;
    try {
      const previous = this.context.globalState.get<ReviewEnvironment>(toolsKey);
      const roots = (vscode.workspace.workspaceFolders ?? []).flatMap(folder => [folder.uri.fsPath, dirname(folder.uri.fsPath)]);
      const candidate = await firstExisting(roots.map(root => join(root, '.gitlab-workspace', 'tool-manifests', 'workflow-kit.json')));
      let installRoot = previous?.installRoot ?? (candidate ? dirname(dirname(dirname(candidate))) : undefined);
      if (installRoot) {
        const choice = await vscode.window.showQuickPick(['使用這個 WorkflowKit', '選擇其他資料夾'], { title: 'WorkflowKit 安裝根目錄', placeHolder: installRoot });
        if (!choice) return;
        if (choice === '選擇其他資料夾') installRoot = undefined;
      }
      installRoot ??= (await vscode.window.showOpenDialog({ title: '選擇已安裝 WorkflowKit 的根目錄', canSelectFiles: false, canSelectFolders: true, openLabel: '使用此資料夾' }))?.[0]?.fsPath;
      if (!installRoot) return;
      const python = await pickExecutable('python.exe', previous?.python);
      if (!python) return;
      const codex = await pickExecutable('codex.exe', previous?.codex);
      if (!codex) return;
      const environment = { installRoot, python, codex };
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '正在驗證本機 Reviewer 與 Codex' }, async () => {
        await validateGit();
        await validateInstallation(environment.installRoot, environment.python);
        await validateCodex(environment.codex);
      });
      await this.context.globalState.update(toolsKey, environment);
      void vscode.window.showInformationMessage('Symphony 審查環境已就緒。');
      return environment;
    } finally {
      this.configuringTools = false;
    }
  }

  private async refresh(page = 1): Promise<void> {
    if (!Number.isSafeInteger(page) || page < 1) return;
    const connection = this.connection();
    if (!connection || (page > 1 && (!this.listedConnection || !sameConnection(connection, this.listedConnection)))) return;
    this.loading?.abort();
    const loading = new AbortController();
    this.loading = loading;
    this.mrView.message = '正在讀取 MR…';
    if (page === 1) {
      this.rows = [];
      this.listedConnection = undefined;
      this.mrEvents.fire(undefined);
    }
    try {
      this.requireWorkspace();
      const token = await this.tokenFor(connection);
      const { items, nextPage } = await listMergeRequests(connection, token, page, loading.signal);
      if (loading.signal.aborted || this.connection()?.secretKey !== connection.secretKey) return;
      const current = page === 1 ? [] : this.rows.filter((row): row is Extract<MrRow, { kind: 'mr' }> => row.kind === 'mr');
      const existing = new Set(current.map(row => row.item.iid));
      this.rows = [...current, ...items.filter(item => !existing.has(item.iid)).map(item => ({ kind: 'mr' as const, item }))];
      if (nextPage) this.rows.push({ kind: 'next', page: nextPage });
      this.listedConnection = connection;
      this.mrView.message = this.rows.length ? undefined : '這個專案目前沒有開啟中的 MR。';
      this.mrView.description = connection.projectPath;
      this.loaded = true;
      this.mrEvents.fire(undefined);
    } catch (error) {
      if (!loading.signal.aborted) this.mrView.message = error instanceof Error ? error.message : '無法讀取 MR。';
    } finally {
      if (this.loading === loading) this.loading = undefined;
    }
  }

  private mrItem(row: MrRow): vscode.TreeItem {
    if (row.kind === 'next') {
      const item = new vscode.TreeItem('載入更多 MR');
      item.command = { command: prefix + 'loadMore', title: '載入更多 MR', arguments: [row.page] };
      return item;
    }
    const mr = row.item;
    const item = new vscode.TreeItem(`!${mr.iid} ${mr.title}`);
    item.id = `mr-${mr.iid}`;
    item.description = `${mr.sourceBranch} → ${mr.targetBranch}`;
    item.tooltip = `${item.label}\n${item.description}`;
    item.contextValue = 'symphonyMergeRequest';
    item.iconPath = new vscode.ThemeIcon('git-pull-request');
    return item;
  }

  private jobItem(job: ReviewJob): vscode.TreeItem {
    const { label, icon } = states[job.state];
    const tool = job.tool === 'merge-reviewer' ? 'Merge Review' : 'Release Review';
    const item = new vscode.TreeItem(`!${job.mr.iid} ${tool}`);
    item.id = job.id;
    item.description = (job.state === 'blocked' || job.state === 'failed') && job.detail ? `${label} · ${job.detail}` : label;
    item.tooltip = `${job.mr.title}\n${job.detail ?? label}`;
    item.iconPath = new vscode.ThemeIcon(icon);
    if (job.reportPath) {
      item.contextValue = 'symphonyReport';
      item.command = { command: prefix + 'openReport', title: '開啟審查報告', arguments: [job] };
    } else if (['queued', 'preparing', 'running'].includes(job.state)) {
      item.contextValue = 'symphonyActiveReview';
    } else if (job.binding && ['blocked', 'interrupted'].includes(job.state)) {
      item.contextValue = 'symphonyResumableReview';
    }
    return item;
  }

  private showJobs(): void {
    if (!this.context.storageUri || !vscode.workspace.isTrusted) return;
    void this.getQueue().then(() => { this.jobView.message = undefined; }, error => {
      this.jobView.message = error instanceof Error ? error.message : '無法讀取審查紀錄。';
    });
  }

  private async getQueue(): Promise<ReviewQueue> {
    if (this.queueInit) return this.queueInit;
    const root = this.requireWorkspace().fsPath;
    // Native Git snapshots add long internal paths, so keep their root out of the nested workspace storage.
    const runtimeHome = join(this.context.globalStorageUri.fsPath, 'r');
    const queue = new ReviewQueue(root, expected => this.tokenFor(expected), () => this.jobEvents.fire(undefined), showError, runtimeHome);
    this.queueInit = queue.initialize().then(() => {
      this.queue = queue;
      this.jobEvents.fire(undefined);
      return queue;
    }).catch(async error => {
      await queue.shutdown();
      this.queueInit = undefined;
      throw error;
    });
    return this.queueInit;
  }

  private currentMr(row?: MrRow): MergeRequest | undefined {
    const connection = this.connection();
    if (row?.kind !== 'mr' || !connection || !this.listedConnection || !sameConnection(connection, this.listedConnection)) return;
    return this.rows.includes(row) ? row.item : undefined;
  }

  private async start(tool: Reviewer, row?: MrRow): Promise<void> {
    const mr = this.currentMr(row ?? this.mrView.selection[0]);
    if (!mr) throw new Error('請先在 MR 清單選取一筆 MR。');
    const connection = this.connection();
    if (!connection) throw new Error('請先設定 GitLab 連線。');
    const queue = await this.getQueue();
    const environment = this.context.globalState.get<ReviewEnvironment>(toolsKey) ?? await this.configureTools();
    if (!environment) return;
    await queue.enqueue(connection, mr, tool, environment);
  }

  private async openMr(row?: MrRow): Promise<void> {
    const mr = this.currentMr(row);
    if (mr) await vscode.env.openExternal(vscode.Uri.parse(mr.webUrl));
  }

  private async openReport(job?: ReviewJob): Promise<void> {
    if (!job) return;
    const report = await (await this.getQueue()).openReport(job.id);
    if (!report) throw new Error('找不到通過驗證的審查報告。');
    await vscode.window.showTextDocument(vscode.Uri.file(report), { preview: false });
  }

  async shutdown(): Promise<void> {
    this.loading?.abort();
    const queue = await this.queueInit?.catch(() => undefined);
    await queue?.shutdown();
  }
}

let sidebar: Sidebar | undefined;

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(vscode.commands.registerCommand(prefix + 'checkActivation', () => {
    void vscode.window.showInformationMessage('Symphony GitLab 已啟動');
  }));
  sidebar = new Sidebar(context);
}

export async function deactivate(): Promise<void> {
  await sidebar?.shutdown();
  sidebar = undefined;
}
