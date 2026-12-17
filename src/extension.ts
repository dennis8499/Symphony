import { Workbench } from "./workbench";
import { preview as decodePreview,type CodePage } from "./encoding";
import { chooseEncoding } from "./editor";
import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import * as vscode from "vscode";
import { Controller, type View } from "./controller";
import type { IssueSummary, Project } from "./core";
import { issueIndex } from "./issue-index";
import type { ChangedFile } from "./git";
import { Store } from "./storage";
import { Dashboard } from "./dashboard";
import { ExecutionRoots } from "./execution-root";
import { DiffRequiredError, reviewIdentity, type PublicationPreview } from "./review-service";
import { actionRevision, currentAction, issueModel, pendingPublications, translateDiagnostic, type DashboardEvent } from "./ui";

type Item = { kind: "status"; label: string; detail?: string } | { kind: "project"; project: Project } | { kind: "issue"; issue: IssueSummary; revision: string }
  | { kind:"pending"; key:string; revision:string; label?:string; detail?:string; enabled?:boolean };

export class IssueTree implements vscode.TreeDataProvider<Item> {
  private readonly events = new vscode.EventEmitter<Item | undefined>();
  private readonly expanded = new Map<number, boolean>();
  private sessionId?: string;
  readonly onDidChangeTreeData = this.events.event;

  constructor(private readonly state: () => View, private readonly redact: (value: string) => string) {}

  setExpanded(item: Item, expanded: boolean): void {
    if (item.kind === "project") { this.expanded.set(item.project.id, expanded); }
  }

  refresh(): void {
    const sessionId = this.state().sessionId;
    if (sessionId !== this.sessionId) { this.sessionId = sessionId; this.expanded.clear(); }
    this.events.fire(undefined);
  }
  dispose(): void { this.events.dispose(); }

  getChildren(item?: Item): Item[] {
    const view = this.state();
    const snapshot = view.snapshot;
    if (item?.kind === "project") {
      const id = item.project.id;
      const issues = snapshot && issueIndex(snapshot).byProject.get(id);
      return (issues ?? []).filter(i=>!view.readyOnly||i.ready).map((issue) => ({ kind: "issue", issue, revision: actionRevision(view, issue.key) }));
    }
    if (item || !view.connection) { return []; }
    const management = view.draining ? "等待釋放管理權" : view.owner ? "此視窗管理中"
      : view.management === "other" ? "其他視窗管理中" : view.management === "waiting" ? "等待管理權釋放"
      : view.management === "available" ? "尚無管理視窗" : "無法確認管理狀態";
    const status: Item = { kind: "status", label: (snapshot?.group.full_path ?? view.connection.group.full_path)+(view.readyOnly?" · 僅待派送":""),
      detail: `${view.connection.user.username} · ${management} · ${!view.trusted && view.connection.enabled ? "等待工作區信任" : view.connection.enabled ? "派送已啟用" : "派送已停止"}` };
    const projects = (snapshot ? issueIndex(snapshot).projects : []).map((project): Item => ({ kind: "project", project }));
    projects.unshift(...pendingPublications(view, this.redact).map((row): Item => ({
      kind:"pending", key:row.key, revision:row.revision, label:`核對發布 · ${row.project} #${row.iid}`,
      detail:row.detail, enabled:row.actions.includes("reconcile"),
    })));
    if (view.recovering) { return [status, { kind: "status", label: `請確認舊任務 ${view.recovering} 已停止，再恢復派送。` }, ...projects]; }
    if (view.status) { return [status, { kind: "status", label: translateDiagnostic(this.redact(view.status)) }, ...projects]; }
    if (!view.hasSession) { return [status, { kind: "status", label: "請重新連線至 GitLab。" }]; }
    if (!snapshot) { return [status, { kind: "status", label: "正在等待 GitLab Issue…" }]; }
    return projects.length ? [status, ...projects] : [status, { kind: "status", label: "此群組目前沒有指派給你的未結 Issue。" }];
  }

  getTreeItem(entry: Item): vscode.TreeItem {
    if (entry.kind === "pending") {
      const item = new vscode.TreeItem(entry.label ?? "核對發布結果");
      item.id = `pending:${entry.key}`;
      item.tooltip = `僅查詢 GitLab，不重送建立請求。\n${entry.detail ?? ""}`;
      item.iconPath = new vscode.ThemeIcon("git-pull-request");
      if (entry.enabled) { item.command = {command:"symphony.reconcile",title:"核對發布結果",arguments:[entry]}; }
      return item;
    }
    if (entry.kind === "status") {
      const item = new vscode.TreeItem(entry.label);
      item.description = entry.detail;
      item.iconPath = new vscode.ThemeIcon("info");
      return item;
    }
    if (entry.kind === "project") {
      const expanded = this.expanded.get(entry.project.id) ?? ((this.state().snapshot?.issues.size ?? 0) <= 1000);
      const item = new vscode.TreeItem(entry.project.path, expanded
        ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `project:${entry.project.id}`;
      item.iconPath = new vscode.ThemeIcon("repo");
      return item;
    }
    const { issue } = entry;
    const view = this.state();
    const model = issueModel(view, issue, this.redact);
    const record = view.records[issue.key];
    const job = record?.job;
    const item = new vscode.TreeItem(`#${issue.iid} ${issue.title}`);
    item.id = `issue:${issue.key}`;
    item.description = model.status;
    const readyHint = issue.ready ? "移除待派送標籤會停止此 Issue 的執行，並使其失去後續發布資格。"
      : "標記待派送後，若派送已啟用，任務可能立即開始。";
    item.tooltip = [model.title, model.status, model.detail, record?.checkout && this.redact(record.checkout.path), readyHint].filter(Boolean).join("\n");
    item.iconPath = new vscode.ThemeIcon(job?.phase === "running" ? "sync" : job?.phase === "review" ? "diff"
      : job?.phase === "blocked" ? "warning" : job?.phase === "published" ? "git-pull-request" : "issues");
    item.contextValue = ["symphony", ...model.actions].join(":");
    item.command = { command: model.actions.includes("task")?"symphony.task":record?.review ? "symphony.review" : "symphony.openIssue", title: "開啟 Issue", arguments: [entry] };
    return item;
  }
}

interface ReviewDocument { codePage?:CodePage; key: string; identity: string; field: "baseSha" | "sha"; file: string; empty: boolean; }
const scheme = "symphony-review";
let controller: Controller | undefined;

interface WorkspaceIdentity {
  workspaceScope: string;
  workspaceId: string;
  lockIdentity: string;
  localFolder: boolean;
}

function currentWorkspaceScope(): string {
  return createHash("sha256").update(vscode.workspace.workspaceFile?.toString() ??
    JSON.stringify(vscode.workspace.workspaceFolders?.map((folder) => folder.uri.toString()) ?? [])).digest("hex").slice(0, 24);
}

async function currentWorkspaceIdentity(globalStorage: string): Promise<WorkspaceIdentity> {
  const workspaceScope = currentWorkspaceScope();
  const folders = vscode.workspace.workspaceFolders;
  const folderUri = folders?.length === 1 ? folders[0]?.uri : undefined;
  if (folderUri?.scheme === "file") {
    try {
      const folder = await realpath(folderUri.fsPath);
      if ((await stat(folder)).isDirectory()) {
        const normalized = process.platform === "win32" ? folder.toLowerCase() : folder;
        return {
          workspaceScope,
          workspaceId: createHash("sha256").update("folder\0" + normalized).digest("hex").slice(0, 24),
          lockIdentity: folder,
          localFolder: true,
        };
      }
    } catch { /* A missing or inaccessible folder keeps the legacy profile scope. */ }
  }
  return { workspaceScope, workspaceId: workspaceScope, lockIdentity: globalStorage, localFolder: false };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel("Symphony");
  const globalStorage = context.globalStorageUri.fsPath;
  const identity = await currentWorkspaceIdentity(globalStorage);
  const { workspaceScope, workspaceId, lockIdentity, localFolder } = identity;
  const storage = await Store.openWorkspace(globalStorage, workspaceId, localFolder, context.workspaceState);
  // Preserve the old lock path for the workspace that continues using legacy global storage.
  const managerLockIdentity = localFolder
    ? storage.root === globalStorage ? storage.root : lockIdentity
    : storage.root;
  const roots = new ExecutionRoots(context.workspaceState, vscode.workspace, workspaceId, localFolder);
  await roots.initialize();
  const documents = new Map<string, ReviewDocument>();
  const publicationPreviews = new Map<string, PublicationPreview>();
  const confirming = new Set<PublicationPreview>();
  const events: DashboardEvent[] = [];
  let reviewAccount = "";
  let tree: IssueTree;
  let dashboard: Dashboard;
  let studio:Workbench;
  const app = new Controller(storage, context.secrets, () => {
    const config = vscode.workspace.getConfiguration("symphony", null);
    return { codex: config.inspect<string>("codexExecutable")?.globalValue ?? "",
      caFile: config.inspect<string>("gitlabCaFile")?.globalValue ?? "",
      verifyTls: config.inspect<boolean>("gitlabVerifyTls")?.globalValue ?? false };
  }, () => vscode.workspace.isTrusted, () => {
    const view = app.view();
    const account = view.sessionId ?? "";
    if (reviewAccount !== account) {
      documents.clear();
      for (const preview of publicationPreviews.values()) { app.discardPreview(preview); }
      publicationPreviews.clear();
      events.length = 0;
      reviewAccount = account;
    }
    tree.refresh();
    dashboard?.update();
    studio?.update();
    void vscode.commands.executeCommand("setContext", "symphony.connected", Boolean(view.connection));
    void vscode.commands.executeCommand("setContext", "symphony.owner", view.owner);
    void vscode.commands.executeCommand("setContext", "symphony.management", view.management);
    void vscode.commands.executeCommand("setContext", "symphony.draining", view.draining);
    void vscode.commands.executeCommand("setContext", "symphony.recovering", Boolean(view.recovering));
    void vscode.commands.executeCommand("setContext", "symphony.enabled", view.connection?.enabled ?? false);
    void vscode.commands.executeCommand("setContext", "symphony.session", view.hasSession);
    void vscode.commands.executeCommand("setContext", "symphony.trusted", view.trusted);
    void vscode.commands.executeCommand("setContext", "symphony.connecting", view.connecting);
  }, record, () => roots.current(), workspaceId, managerLockIdentity, localFolder ? workspaceScope : "");
  controller = app;
  function record(line: string): void {
    const translated = translateDiagnostic(app.redact(line));
    const entry = { at: new Date().toISOString(), text: translated.length > 4096 ? `${translated.slice(0, 4096)}…` : translated };
    output.appendLine(`${entry.at} ${translated}`);
    events.push(entry);
    if (events.length > 200) { events.splice(0, events.length - 200); }
    dashboard?.updateEvents();
  }
  tree = new IssueTree(() => app.view(), (value) => app.redact(value));
  dashboard = new Dashboard(context, () => app.view(), () => events, (value) => app.redact(value));
  const issueView = vscode.window.createTreeView("symphony.issues", { treeDataProvider: tree });
  function refreshRoot(): void {
    tree.refresh();
    dashboard.update();
    void vscode.commands.executeCommand("setContext", "symphony.customRoot", roots.current().source === "custom");
  }
  let workspaceScopeInvalidated = false;
  async function workspaceFoldersChanged(): Promise<void> {
    refreshRoot();
    const next = await currentWorkspaceIdentity(globalStorage);
    if ((next.workspaceScope === workspaceScope && next.workspaceId === workspaceId && next.localFolder === localFolder) ||
        workspaceScopeInvalidated) { return; }
    workspaceScopeInvalidated = true;
    await app.close();
    const choice = await vscode.window.showWarningMessage(
      "VS Code 工作區已變更。Symphony 已釋放原工作區的管理權，請重新載入視窗以使用新的工作區設定。",
      "重新載入視窗",
    );
    if (choice) { await vscode.commands.executeCommand("workbench.action.reloadWindow"); }
  }
  context.subscriptions.push(output, tree, dashboard, issueView,
    vscode.workspace.onDidChangeWorkspaceFolders(() => { void workspaceFoldersChanged().catch((error) => record(error instanceof Error ? error.message : "工作區變更處理失敗。")); }),
    issueView.onDidExpandElement(event => tree.setExpanded(event.element, true)),
    issueView.onDidCollapseElement(event => tree.setExpanded(event.element, false)));
  refreshRoot();

  function handle<T extends unknown[]>(command: string, callback: (...args: T) => unknown | Promise<unknown>): void {
    context.subscriptions.push(vscode.commands.registerCommand(`symphony.${command}`, async (...args: T) => {
      try { return await callback(...args); }
      catch (error) {
        const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "The operation could not be completed.";
        record(detail);
        void vscode.window.showErrorMessage(translateDiagnostic(app.redact(detail)));
        return false;
      }
    }));
  }

  function ensureCurrent(action: string, key: string | undefined, revision: string): void {
    if (!currentAction(app.view(), action, key, revision)) { throw new Error("群組或任務狀態已變更，請重新選擇。"); }
  }

  async function keyFor(action: string, entry?: Item): Promise<string | undefined> {
    if (entry?.kind === "pending") {
      if (action !== "reconcile") { throw new Error("此紀錄僅能核對發布結果。"); }
      ensureCurrent(action, entry.key, entry.revision);
      return entry.key;
    }
    if (entry?.kind === "issue") {
      ensureCurrent(action, entry.issue.key, entry.revision);
      return entry.issue.key;
    }
    const view = app.view();
    const items = action === "reconcile" ? pendingPublications(view).filter(row => row.actions.includes(action))
      .map(row => ({label:`${row.project} #${row.iid}`, description:row.detail, key:row.key, revision:row.revision}))
      : [...(view.snapshot?.issues.values() ?? [])].filter((issue) => issueModel(view, issue).actions.includes(action))
      .map((issue) => ({
        label: `#${issue.iid} ${issue.title}`, description: view.snapshot?.projects.get(issue.projectId)?.path,
        key: issue.key, revision: actionRevision(view, issue.key),
      }));
    if (items.length === 0) { throw new Error("目前沒有符合此操作條件的 Issue。"); }
    const picked = await vscode.window.showQuickPick(items, { placeHolder: "選擇 GitLab Issue" });
    if (picked) { ensureCurrent(action, picked.key, picked.revision); }
    return picked?.key;
  }

  function diffUri(key: string, identity: string, file: ChangedFile, field: ReviewDocument["field"],codePage?:CodePage): vscode.Uri {
    const id = randomUUID();
    documents.set(id, { key, identity, field,codePage, file: file.path,
      empty: (file.status === "A" && field === "baseSha") || (file.status === "D" && field === "sha") });
    return vscode.Uri.from({ scheme, authority: id, path: `/${file.path}` });
  }

  async function review(key: string,choose=false): Promise<void> {
    const current = await app.visibleIssue(key);
    if (!current.review) { throw new Error("此 Issue 尚無可審查的 commit。"); }
    const record = current.session.records[key]!;
    const identity = reviewIdentity(current.session, key, record);
    const files = await current.session.git.changes(current.checkout, current.review, current.session.lifetime.signal);
    const chosen = await vscode.window.showQuickPick(files.map((file) => ({ label: file.path, description: file.status, file })),
      { placeHolder: `審查 ${current.review.sha.slice(0, 12)} · ${files.length} 個變更檔案` });
    if (!chosen) { return; }
    app.reviews.opened(current.session, key, record);
    const left=choose?await chooseEncoding("左側編碼"):undefined,right=choose?await chooseEncoding("右側編碼"):undefined;
    if(choose&&(!left||!right))return;
    const sha = current.review.sha;
    await vscode.commands.executeCommand("vscode.diff", diffUri(key, identity, chosen.file, "baseSha",left), diffUri(key, identity, chosen.file, "sha",right),
      `${chosen.file.path} · #${current.issue.iid} (${sha.slice(0, 12)})`);
    app.reviews.opened(current.session, key, record, chosen.file.path);
  }

  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(scheme, {
    async provideTextDocumentContent(uri, token) {
      const approval = publicationPreviews.get(uri.authority)?.summary;
      if (approval !== undefined) { return approval; }
      const doc = documents.get(uri.authority);
      if (!doc || token.isCancellationRequested) { return ""; }
      const current = await app.visibleIssue(doc.key);
      const valid = () => !token.isCancellationRequested && !current.session.lifetime.signal.aborted &&
        reviewIdentity(current.session, doc.key, current.session.records[doc.key]) === doc.identity;
      if (!current.review || !valid()) { throw new Error("請重新開啟目前的 Symphony 審查。"); }
      const content=doc.empty?"":decodePreview(await current.session.git.blob(current.checkout,current.review[doc.field],doc.file,current.session.lifetime.signal),
        current.session.prefs.projects[current.issue.projectId]?.big5,doc.codePage);
      if (!valid()) { throw new Error("請重新開啟目前的 Symphony 審查。"); }
      return content;
    },
  }), vscode.workspace.onDidCloseTextDocument((doc) => {
    if (doc.uri.scheme !== scheme) { return; }
    const id = doc.uri.authority;
    const preview = publicationPreviews.get(id);
    if (preview) { app.discardPreview(preview); publicationPreviews.delete(id); }
    documents.delete(id);
  }), vscode.workspace.onDidGrantWorkspaceTrust(() => {
    tree.refresh();
    dashboard.update();
    void vscode.commands.executeCommand("setContext", "symphony.trusted", true);
    void app.refresh();
  }));

  async function manage(claim: boolean, check = false): Promise<void> {
    const execute = (mode: "inspect" | "wait" | "stop", expected?: { ownerId: string; activity: string }) =>
      claim ? app.claimManagement(mode, expected) : app.releaseManagement(mode, expected);
    const result = check ? await app.checkManagement() : await execute("inspect");
    if ((!check && result.kind === "busy") || (check && result.kind === "waiting" && result.running)) {
      const detail = result.publishing
        ? "發布完成前不會釋放管理權。停止任務不會中止正在進行的發布。"
        : "任務結束並釋放管理權後，請在需要的視窗再次取得。";
      const choices = result.running ? ["等待完成", "停止任務"] : ["等待完成"];
      const choice = await vscode.window.showWarningMessage("目前有任務或發布正在進行。", { modal: true, detail }, ...choices);
      if (!choice) { return; }
      if (!result.ownerId || !result.activity) { throw new Error("無法確認目前任務，請重新取得管理權。"); }
      const next = await execute(choice === "停止任務" ? "stop" : "wait", { ownerId: result.ownerId, activity: result.activity });
      if (next.kind === "waiting") { void vscode.window.showInformationMessage("完成後會釋放管理權。請在需要的視窗再次取得。"); }
      else if (next.kind === "changed") { void vscode.window.showInformationMessage("管理視窗或任務已變更，請重新取得管理權。"); }
      else if (next.kind === "notOwner") { throw new Error("管理狀態已變更，請重新取得管理權。"); }
    } else if (check && result.kind === "released") {
      void vscode.window.showInformationMessage("管理權已釋放，請在此視窗再次選擇取得管理權。");
    } else if (check && result.kind === "busy") {
      void vscode.window.showInformationMessage("目前由另一個視窗管理。請選擇取得管理權以切換。");
    } else if (result.kind === "changed") {
      void vscode.window.showInformationMessage("管理狀態已變更，請重新確認。");
    } else if (result.kind === "waiting") {
      void vscode.window.showInformationMessage("正在等待原視窗釋放管理權，之後請再次取得。");
    } else if (result.kind === "notOwner") { throw new Error("管理狀態已變更，請重新取得管理權。"); }
  }

  handle("claimManagement", () => manage(true));
  handle("checkManagement", () => manage(true, true));
  handle("releaseManagement", () => manage(false));
  handle("confirmRecovery", async () => {
    const revision = actionRevision(app.view());
    const issue = app.view().recovering;
    if (!issue) { return; }
    const choice = await vscode.window.showWarningMessage(`請確認先前的 Codex 任務 ${issue} 已停止。`,
      { modal: true, detail: app.view().recoveringCandidate
        ? "確認後將核對候選版本。可驗證的版本會回到人工審查，其餘保留工作目錄供檢查。"
        : "將保留工作目錄。請檢查內容後再手動重試這張 Issue。" }, "確認已停止");
    if (choice === "確認已停止" && issue === app.view().recovering) {
      ensureCurrent("confirmRecovery", undefined, revision);
      await app.confirmRecovery();
    }
  });

  async function pickGitLabGroup(url: string, token: string, revision: string): Promise<number | undefined> {
    const picker = vscode.window.createQuickPick<{ label: string; id: number }>();
    const loading = new AbortController();
    picker.title = "選擇 GitLab 群組 (3/3)";
    picker.placeholder = "正在驗證帳號並載入群組…";
    picker.ignoreFocusOut = true;
    picker.busy = true;
    picker.onDidHide(() => loading.abort());
    try {
      picker.show();
      const groups = await app.listGroups(url, token, loading.signal);
      if (loading.signal.aborted) { return; }
      ensureCurrent("connect", undefined, revision);
      if (!groups.length) {
        void vscode.window.showInformationMessage("此帳號尚未加入任何 GitLab 群組。請確認帳號或加入群組後再連線。");
        return;
      }
      picker.placeholder = "搜尋群組或子群組的完整路徑";
      picker.items = groups.map(group => ({ label: group.full_path, id: group.id }));
      picker.busy = false;
      return await new Promise<number | undefined>(resolve => {
        picker.onDidAccept(() => {
          const selected = picker.selectedItems[0];
          if (selected) { resolve(selected.id); }
        });
        loading.signal.addEventListener("abort", () => resolve(undefined), { once: true });
      });
    } catch (error) {
      if (!loading.signal.aborted) { throw error; }
    } finally { picker.dispose(); }
  }

  handle("connect", async () => {
    if (!app.view().owner) { throw new Error("請從管理 Symphony 工作階段的 VS Code 視窗連線。"); }
    const revision = actionRevision(app.view());
    const url = (await vscode.window.showInputBox({ title: "GitLab 伺服器 (1/3)", prompt: "HTTP 或 HTTPS 基底網址",
      placeHolder: "https://gitlab.example.com", value: app.view().connection?.url, ignoreFocusOut: true }))?.trim();
    if (!url) { return; }
    const target=new URL(url);
    const tls=vscode.workspace.getConfiguration("symphony",null).inspect<boolean>("gitlabVerifyTls")?.globalValue;
    if(target.protocol==="http:" || target.protocol==="https:"&&!tls){
      const warning=target.protocol==="http:"?"HTTP 會明文傳送權杖和程式碼。":"目前未驗證 GitLab 伺服器憑證。";
      const choice=await vscode.window.showWarningMessage(warning,{modal:true,detail:target.host+"\n建議使用 HTTPS，並開啟 symphony.gitlabVerifyTls。"},"繼續連線");
      if(choice!=="繼續連線")return;
    }
    const token = (await vscode.window.showInputBox({ title: "個人存取權杖 (2/3)", prompt: "請輸入具備 api 範圍的 Personal Access Token",
      password: true, ignoreFocusOut: true }))?.trim();
    if (!token) { return; }
    ensureCurrent("connect", undefined, revision);
    const groupId = await pickGitLabGroup(url, token, revision);
    if (groupId === undefined) { return; }
    ensureCurrent("connect", undefined, revision);
    await vscode.window.withProgress({ location: { viewId: "symphony.issues" }, title: "正在連線 GitLab…" },
      () => app.connect(url, groupId, token));
  });
  handle("dashboard", () => dashboard.open());
  handle("selectExecutionRoot", async () => {
    const current = roots.current();
    const selected = await vscode.window.showOpenDialog({
      title: "選擇此工作區的新任務執行目錄", openLabel: "選擇目錄",
      defaultUri: current.path ? vscode.Uri.file(current.path) : undefined,
      canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
    });
    if (!selected?.[0]) { return; }
    await roots.select(selected[0]);
    refreshRoot();
  });
  handle("resetExecutionRoot", async () => {
    await roots.reset();
    refreshRoot();
  });
  handle("settings", () => vscode.commands.executeCommand("workbench.action.openSettings", "@ext:symphony-local.symphony-gitlab"));
  handle("disconnect", () => app.disconnect());
  handle("start", () => studio.enableAuto());
  handle("filterReady",()=>{app.readyOnly=!app.readyOnly;tree.refresh();dashboard.update();});
  handle("reviewEncoding",async(entry?:Item)=>{const key=await keyFor("review",entry);if(key) await review(key,true);});
  handle("lineFeedback",async()=>{
    const editor=vscode.window.activeTextEditor;
    const doc=editor&&documents.get(editor.document.uri.authority);
    if(!editor||!doc||editor.document.uri.scheme!==scheme)throw new Error("請先選擇審查差異中的一行。");
    const s=app.workspace();
    if(reviewIdentity(s,doc.key,s.records[doc.key])!==doc.identity)throw new Error("審查版本已變更。");
    await studio.task(doc.key,doc.file+" 第 "+(editor.selection.active.line+1)+" 行（"+(doc.field==="sha"?"變更後":"原始")+"）\n");
  });
  handle("stop", () => app.setEnabled(false));
  handle("refresh", () => app.refresh());
  handle("logs", () => output.show());
  handle("markReady", async (entry?: Item) => { const key = await keyFor("markReady", entry); if (key) { await app.setReady(key, true); } });
  handle("unmarkReady", async (entry?: Item) => { const key = await keyFor("unmarkReady", entry); if (key) { await app.setReady(key, false); } });
  handle("retry", async (entry?: Item) => { const key = await keyFor("retry", entry); if (key) { await app.retry(key); } });
  handle("rebuild", async (entry?: Item) => { const key = await keyFor("rebuild", entry); if (key) { await app.rebuildReview(key); } });
  handle("review", async (entry?: Item) => { const key = await keyFor("review", entry); if (key) { await review(key); } });
  handle("openIssue", async (entry?: Item) => {
    const key = await keyFor("openIssue", entry);
    if (key) { await vscode.env.openExternal(vscode.Uri.parse(await app.link(key, false))); }
  });
  handle("openMr", async (entry?: Item) => {
    const key = await keyFor("openMr", entry);
    if (key) { await vscode.env.openExternal(vscode.Uri.parse(await app.link(key, true))); }
  });
  handle("openWorkspace", async (entry?: Item) => {
    const key = await keyFor("openWorkspace", entry);
    if (key) {
      const item = await app.visibleIssue(key);
      await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(item.checkout.path), { forceNewWindow: true });
    }
  });
  handle("reconcile", async (entry?: Item) => {
    const key = await keyFor("reconcile", entry);
    if (!key) { return; }
    const result = await app.reconcile(key);
    void vscode.window.showInformationMessage(`已核對草稿合併請求 !${result.iid}。`);
  });
  handle("publish", async (entry?: Item) => {
    const key = await keyFor("publish", entry);
    if (!key) { return; }
    const revision = actionRevision(app.view(), key);
    let preview: PublicationPreview;
    try { preview = await app.previewPublication(key); }
    catch (error) {
      if (!(error instanceof DiffRequiredError)) { throw error; }
      void vscode.window.showInformationMessage("請先開啟此 commit 的差異檔，審查後再選擇發布。");
      await review(key);
      return;
    }
    const id = randomUUID();
    const uri = vscode.Uri.from({ scheme, authority: id, path: "/publish-summary.txt" });
    try {
      ensureCurrent("publish", key, revision);
      publicationPreviews.set(id, preview);
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
    } catch (error) {
      app.discardPreview(preview);
      publicationPreviews.delete(id);
      throw error;
    }
  });

  handle("confirmPublish", async (resource?: vscode.Uri) => {
    const document = vscode.window.activeTextEditor?.document;
    const uri = document?.uri;
    const preview = uri && publicationPreviews.get(uri.authority);
    if (!document || !uri || uri.scheme !== scheme || uri.path !== "/publish-summary.txt" || uri.query || uri.fragment ||
        (resource && resource.toString() !== uri.toString()) || !preview || confirming.has(preview)) {
      throw new Error("請開啟目前的發布摘要，再選擇「確認發布」。");
    }
    const checkActive = () => {
      if (document.isClosed || vscode.window.activeTextEditor?.document !== document ||
          publicationPreviews.get(uri.authority) !== preview || document.getText().replace(/\r\n/g, "\n") !== preview.summary) {
        throw new Error("請重新開啟目前的發布摘要。");
      }
    };
    confirming.add(preview);
    try {
      checkActive();
      await app.validatePublicationPreview(preview);
      checkActive();
      if(preview.notices?.length){
        const confirm=await vscode.window.showWarningMessage("確認編碼變更與未檢查的檔案？",{modal:true,detail:preview.notices.join("\n")},"已核對編碼");
        if(!confirm) return;
        checkActive();
      }
      const choice = await vscode.window.showWarningMessage("確認發布摘要列出的全部變更？",
        { modal: true, detail: [preview.projectPath+" · "+preview.key,preview.fields?.title??"","審查版本 "+preview.sha,"目標版本 "+(preview.targetHead??"見摘要"),(preview.notices?.length??0)+" 項編碼提醒"].join("\n") }, "發布草稿 MR");
      if (choice !== "發布草稿 MR") { return; }
      checkActive();
      const result = await app.publish(preview.key, preview);
      const open = await vscode.window.showInformationMessage(`草稿合併請求 !${result.iid} 已建立。`, "在 GitLab 開啟");
      if (open) { await vscode.env.openExternal(vscode.Uri.parse(result.url)); }
    } finally { confirming.delete(preview); }
  });

  studio=new Workbench(context,app,handle);
  context.subscriptions.push(studio);
  await app.init();
  void app.refresh().catch((error: unknown) => record(error instanceof Error ? error.message : "重新整理失敗。"));
}

export async function deactivate(): Promise<void> { await controller?.close(); }
