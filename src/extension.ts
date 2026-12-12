import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import * as vscode from "vscode";
import { availableModels, findCodex } from "./codex";
import { Controller, type View } from "./controller";
import type { Issue, Project } from "./core";
import type { ChangedFile } from "./git";
import { Store } from "./storage";
import { Dashboard } from "./dashboard";
import { command } from "./process";
import { findPwsh, supportsSdlcVersion, verifyRuntimePayload } from "./runtime";
import { issueModel, translateDiagnostic, type DashboardEvent } from "./ui";

type Item = { kind: "status"; label: string; detail?: string } | { kind: "project"; project: Project } | { kind: "issue"; issue: Issue };

class IssueTree implements vscode.TreeDataProvider<Item> {
  private readonly events = new vscode.EventEmitter<Item | undefined>();
  readonly onDidChangeTreeData = this.events.event;

  constructor(private readonly state: () => View, private readonly redact: (value: string) => string) {}

  refresh(): void { this.events.fire(undefined); }
  dispose(): void { this.events.dispose(); }

  getChildren(item?: Item): Item[] {
    const view = this.state();
    const snapshot = view.snapshot;
    if (item?.kind === "project") {
      const id = item.project.id;
      return [...(snapshot?.issues.values() ?? [])].filter((issue) => issue.projectId === id)
        .sort((a, b) => a.iid - b.iid).map((issue) => ({ kind: "issue", issue }));
    }
    if (item || !view.connection) { return []; }
    const management = view.draining ? "等待釋放管理權" : view.owner ? "此視窗管理中"
      : view.management === "other" ? "其他視窗管理中" : view.management === "waiting" ? "等待管理權釋放"
      : view.management === "available" ? "尚無管理視窗" : "無法確認管理狀態";
    const status: Item = { kind: "status", label: snapshot?.group.full_path ?? view.connection.group.full_path,
      detail: `${view.connection.user.username} · ${management} · ${!view.trusted && view.connection.enabled ? "等待工作區信任" : view.connection.enabled ? "派送已啟用" : "派送已停止"}` };
    const found = new Set([...(snapshot?.issues.values() ?? [])].map((issue) => issue.projectId));
    const projects = [...(snapshot?.projects.values() ?? [])].filter((entry) => found.has(entry.id))
      .sort((a, b) => a.path.localeCompare(b.path)).map((project): Item => ({ kind: "project", project }));
    if (view.recovering) { return [status, { kind: "status", label: `請確認舊任務 ${view.recovering} 已停止，再恢復派送。` }, ...projects]; }
    if (view.status) { return [status, { kind: "status", label: translateDiagnostic(this.redact(view.status)) }, ...projects]; }
    if (!view.hasSession) { return [status, { kind: "status", label: "請重新連線至 GitLab。" }]; }
    if (!snapshot) { return [status, { kind: "status", label: "正在等待 GitLab Issue…" }]; }
    return projects.length ? [status, ...projects] : [status, { kind: "status", label: "此群組目前沒有指派給你的未結 Issue。" }];
  }

  getTreeItem(entry: Item): vscode.TreeItem {
    if (entry.kind === "status") {
      const item = new vscode.TreeItem(entry.label);
      item.description = entry.detail;
      item.iconPath = new vscode.ThemeIcon("info");
      return item;
    }
    if (entry.kind === "project") {
      const item = new vscode.TreeItem(entry.project.path, vscode.TreeItemCollapsibleState.Expanded);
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
    item.tooltip = [model.title, model.status, model.detail, readyHint].filter(Boolean).join("\n");
    item.iconPath = new vscode.ThemeIcon(job?.phase === "running" ? "sync" : job?.phase === "waitingForInput" ? "comment-discussion" : job?.phase === "review" ? "diff"
      : job?.phase === "blocked" ? "warning" : job?.phase === "published" ? "git-pull-request" : "issues");
    item.contextValue = ["symphony", ...model.actions].join(":");
    item.command = { command: job?.phase === "waitingForInput" ? "symphony.answerInput" : record?.review ? "symphony.review" : "symphony.openIssue", title: "開啟 Issue", arguments: [entry] };
    return item;
  }
}

interface ReviewDocument { key: string; sha: string; field: "baseSha" | "sha"; file: string; empty: boolean; }
const scheme = "symphony-review";
let controller: Controller | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel("Symphony");
  const storage = new Store(context.globalStorageUri.fsPath);
  const documents = new Map<string, ReviewDocument>();
  const approvalDocuments = new Map<string, string>();
  const reviewed = new Map<string, string>();
  const notifiedQuestions = new Set<string>();
  const events: DashboardEvent[] = [];
  let reviewAccount = "";
  let tree: IssueTree;
  let dashboard: Dashboard;
  const app = new Controller(storage, context.secrets, () => {
    const config = vscode.workspace.getConfiguration("symphony", null);
    return { codex: config.inspect<string>("codexExecutable")?.globalValue ?? "",
      caFile: config.inspect<string>("gitlabCaFile")?.globalValue ?? "",
      sdlc: { pwshPath: config.inspect<string>("sdlc.pwshPath")?.globalValue ?? "",
        reviewMaxRounds: config.inspect<number>("sdlc.reviewMaxRounds")?.globalValue ?? 3,
        agentModels: config.inspect<Record<string, string>>("sdlc.agentModels")?.globalValue ?? {},
        agentEfforts: config.inspect<Record<string, string>>("sdlc.agentEfforts")?.globalValue ?? {} } };
  }, () => vscode.workspace.isTrusted, () => {
    const view = app.view();
    const account = view.connection ? `${view.connection.url}\0${view.connection.user.id}\0${view.connection.group.id}` : "";
    if (reviewAccount !== account) {
      reviewed.clear();
      documents.clear();
      approvalDocuments.clear();
      notifiedQuestions.clear();
      events.length = 0;
      reviewAccount = account;
    }
    tree.refresh();
    dashboard?.update();
    if (view.owner && !view.recovering) {
      for (const [key, record] of Object.entries(view.records)) {
        const pending = record.job.phase === "waitingForInput" ? record.sdlc?.pending : undefined;
        const issue = view.snapshot?.issues.get(key);
        if (!pending || !issue || notifiedQuestions.has(pending.id)) { continue; }
        notifiedQuestions.add(pending.id);
        void vscode.window.showInformationMessage(`Issue #${issue.iid} 的 SDLC 流程正在等待回覆。`, "回覆")
          .then((choice) => {
            if (choice === "回覆" && app.pendingInput(key)?.id === pending.id) {
              void vscode.commands.executeCommand("symphony.answerInput", { kind: "issue", issue });
            }
          });
      }
    }
    void vscode.commands.executeCommand("setContext", "symphony.connected", Boolean(view.connection));
    void vscode.commands.executeCommand("setContext", "symphony.owner", view.owner);
    void vscode.commands.executeCommand("setContext", "symphony.management", view.management);
    void vscode.commands.executeCommand("setContext", "symphony.draining", view.draining);
    void vscode.commands.executeCommand("setContext", "symphony.recovering", Boolean(view.recovering));
    void vscode.commands.executeCommand("setContext", "symphony.enabled", view.connection?.enabled ?? false);
    void vscode.commands.executeCommand("setContext", "symphony.session", view.hasSession);
    void vscode.commands.executeCommand("setContext", "symphony.trusted", view.trusted);
    void vscode.commands.executeCommand("setContext", "symphony.connecting", view.connecting);
  }, (line) => record(line), vscode.Uri.joinPath(context.extensionUri, "dist", "sdlc").fsPath);
  controller = app;
  function record(line: string): void {
    const translated = translateDiagnostic(app.redact(line));
    const entry = { at: new Date().toISOString(), text: translated.length > 4096 ? `${translated.slice(0, 4096)}…` : translated };
    output.appendLine(`${entry.at} ${translated}`);
    events.push(entry);
    if (events.length > 200) { events.splice(0, events.length - 200); }
    dashboard?.update();
  }
  tree = new IssueTree(() => app.view(), (value) => app.redact(value));
  dashboard = new Dashboard(context, () => app.view(), () => events, (value) => app.redact(value));
  context.subscriptions.push(output, tree, dashboard, vscode.window.createTreeView("symphony.issues", { treeDataProvider: tree }));

  function handle<T extends unknown[]>(command: string, callback: (...args: T) => unknown | Promise<unknown>): void {
    context.subscriptions.push(vscode.commands.registerCommand(`symphony.${command}`, async (...args: T) => {
      try { return await callback(...args); }
      catch (error) {
        const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "The operation could not be completed.";
        record(detail);
        void vscode.window.showErrorMessage(translateDiagnostic(app.redact(detail)));
      }
    }));
  }

  async function keyFor(entry?: Item): Promise<string | undefined> {
    if (entry?.kind === "issue") { return entry.issue.key; }
    const view = app.view();
    const items = [...(view.snapshot?.issues.values() ?? [])].map((issue) => ({
      label: `#${issue.iid} ${issue.title}`, description: view.snapshot?.projects.get(issue.projectId)?.path, key: issue.key,
    }));
    if (items.length === 0) { throw new Error("請重新整理 Symphony，載入指派給你的 Issue。"); }
    return (await vscode.window.showQuickPick(items, { placeHolder: "選擇 GitLab Issue" }))?.key;
  }

  async function showLocalDetails(content: string, name: string): Promise<void> {
    const id = randomUUID();
    approvalDocuments.set(id, content);
    const uri = vscode.Uri.from({ scheme, authority: id, path: `/${name}` });
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: true });
  }

  function diffUri(key: string, reviewSha: string, file: ChangedFile, field: ReviewDocument["field"]): vscode.Uri {
    const id = randomUUID();
    documents.set(id, { key, sha: reviewSha, field, file: file.path,
      empty: (file.status === "A" && field === "baseSha") || (file.status === "D" && field === "sha") });
    return vscode.Uri.from({ scheme, authority: id, path: `/${file.path}` });
  }

  async function review(key: string): Promise<void> {
    const current = await app.visibleIssue(key);
    if (!current.review) { throw new Error("此 Issue 尚無可審查的 commit。"); }
    const files = await current.session.git.changes(current.checkout, current.review, current.session.lifetime.signal);
    const chosen = await vscode.window.showQuickPick(files.map((file) => ({ label: file.path, description: file.status, file })),
      { placeHolder: `審查 ${current.review.sha.slice(0, 12)} · ${files.length} 個變更檔案` });
    if (!chosen) { return; }
    const sha = current.review.sha;
    await vscode.commands.executeCommand("vscode.diff", diffUri(key, sha, chosen.file, "baseSha"), diffUri(key, sha, chosen.file, "sha"),
      `${chosen.file.path} · #${current.issue.iid} (${sha.slice(0, 12)})`);
    reviewed.set(key, sha);
  }

  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(scheme, {
    async provideTextDocumentContent(uri, token) {
      const approval = approvalDocuments.get(uri.authority);
      if (approval !== undefined) { return approval; }
      const doc = documents.get(uri.authority);
      if (!doc || token.isCancellationRequested) { return ""; }
      const current = await app.visibleIssue(doc.key);
      if (!current.review || current.review.sha !== doc.sha || token.isCancellationRequested) { throw new Error("請重新開啟目前的 Symphony 審查。"); }
      return doc.empty ? "" : current.session.git.content(current.checkout, current.review[doc.field], doc.file, current.session.lifetime.signal);
    },
  }), vscode.workspace.onDidCloseTextDocument((doc) => {
    if (doc.uri.scheme === scheme) { documents.delete(doc.uri.authority); approvalDocuments.delete(doc.uri.authority); }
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
    const issue = app.view().recovering;
    if (!issue) { return; }
    const choice = await vscode.window.showWarningMessage(`請確認先前的 Codex 任務 ${issue} 已停止。`,
      { modal: true, detail: "確認後將依原本的自動派送設定繼續；該 Issue 可能再次執行。" }, "已確認，恢復派送");
    if (choice === "已確認，恢復派送") { await app.confirmRecovery(); }
  });

  handle("connect", async () => {
    if (!app.view().owner) { throw new Error("請從管理 Symphony 工作階段的 VS Code 視窗連線。"); }
    const current = app.view().connection;
    const url = await vscode.window.showInputBox({ title: "GitLab 伺服器", prompt: "HTTPS 基底網址；127.0.0.1 可使用 HTTP", value: current?.url, ignoreFocusOut: true });
    if (!url?.trim()) { return; }
    const group = await vscode.window.showInputBox({ title: "GitLab 群組", prompt: "完整群組路徑或數字 ID", value: current?.group.full_path, ignoreFocusOut: true });
    if (!group?.trim()) { return; }
    const token = await vscode.window.showInputBox({ title: "個人存取權杖", prompt: "具備 api 範圍的個人存取權杖", password: true, ignoreFocusOut: true });
    if (token?.trim()) {
      await vscode.window.withProgress({ location: { viewId: "symphony.issues" }, title: "正在連線 GitLab…" },
        () => app.connect(url, group.trim().replace(/^\/+|\/+$/g, ""), token.trim()));
    }
  });
  handle("dashboard", () => dashboard.open());
  handle("settings", () => vscode.commands.executeCommand("workbench.action.openSettings", "@ext:symphony-local.symphony-gitlab"));
  handle("configureSdlcAgent", async () => {
    const agent = await vscode.window.showQuickPick(["orchestrator", "sa-analyst", "implementer", "reviewer"],
      { title: "選擇 SDLC 代理", ignoreFocusOut: true });
    if (!agent) { return; }
    await mkdir(storage.root, { recursive: true });
    const config = vscode.workspace.getConfiguration("symphony", null);
    const executable = await findCodex(config.inspect<string>("codexExecutable")?.globalValue ?? "");
    const models = await availableModels(executable, storage.root, AbortSignal.timeout(30_000));
    const selected = await vscode.window.showQuickPick([{ label: "沿用 Codex 設定", description: "inherit", value: "inherit" },
      ...models.filter((model) => /^\S{1,128}$/.test(model.model))
        .map((model) => ({ label: model.displayName, description: model.model, value: model.model }))],
    { title: `${agent} 的模型`, placeHolder: "模型清單來自目前的 Codex", ignoreFocusOut: true });
    if (!selected) { return; }
    const model = models.find((entry) => entry.model === selected.value) ?? models.find((entry) => entry.isDefault);
    const allowedEfforts = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);
    const choices = selected.value === "inherit" ? [...allowedEfforts] : (model?.efforts ?? []).filter((value) => allowedEfforts.has(value));
    const effort = await vscode.window.showQuickPick(["inherit", ...new Set(choices)],
      { title: `${agent} 的推理深度`, placeHolder: "inherit 會沿用主對話；實際相容性會在啟動時檢查", ignoreFocusOut: true });
    if (!effort) { return; }
    const modelSettings = { ...(config.inspect<Record<string, string>>("sdlc.agentModels")?.globalValue ?? {}), [agent]: selected.value };
    const effortSettings = { ...(config.inspect<Record<string, string>>("sdlc.agentEfforts")?.globalValue ?? {}), [agent]: effort };
    await config.update("sdlc.agentModels", modelSettings, vscode.ConfigurationTarget.Global);
    await config.update("sdlc.agentEfforts", effortSettings, vscode.ConfigurationTarget.Global);
  });
  handle("sdlcDiagnostics", async () => {
    await mkdir(storage.root, { recursive: true });
    const config = vscode.workspace.getConfiguration("symphony", null);
    const lines = ["Symphony SDLC 環境檢查", ""];
    try {
      const payload = await verifyRuntimePayload(vscode.Uri.joinPath(context.extensionUri, "dist", "sdlc").fsPath);
      lines.push(`工作流：${payload.manifest.workflowVersion}（${Object.keys(payload.manifest.files).length} 個檔案已核對）`);
    } catch (error) { lines.push(`工作流：${error instanceof Error ? error.message : "無法讀取"}`); }
    try {
      const executable = await findCodex(config.inspect<string>("codexExecutable")?.globalValue ?? "");
      const version = (await command(executable, ["--version"], { cwd: storage.root, signal: AbortSignal.timeout(10_000) })).toString("utf8").trim();
      lines.push(`Codex：${version}（${supportsSdlcVersion(version) ? "版本符合" : "需要 0.177.3 以上"}）`, `位置：${executable}`);
    } catch (error) { lines.push(`Codex：${error instanceof Error ? error.message : "無法啟動"}`); }
    try {
      const executable = await findPwsh(config.inspect<string>("sdlc.pwshPath")?.globalValue ?? "", storage.root, AbortSignal.timeout(20_000));
      lines.push(`PowerShell 7：${executable}`);
    } catch (error) { lines.push(`PowerShell 7：${error instanceof Error ? error.message : "無法啟動"}`); }
    lines.push("Hook 信任與沙箱狀態會在每次 Issue 啟動時實際檢查。");
    await showLocalDetails(lines.join("\n"), "sdlc-diagnostics.txt");
  });
  handle("disconnect", () => app.disconnect());
  handle("start", () => app.setEnabled(true));
  handle("stop", () => app.setEnabled(false));
  handle("refresh", () => app.refresh());
  handle("logs", () => output.show());
  handle("markReady", async (entry?: Item) => { const key = await keyFor(entry); if (key) { await app.setReady(key, true); } });
  handle("unmarkReady", async (entry?: Item) => { const key = await keyFor(entry); if (key) { await app.setReady(key, false); } });
  handle("retry", async (entry?: Item) => { const key = await keyFor(entry); if (key) { await app.retry(key); } });
  handle("answerInput", async (entry?: Item) => {
    const key = await keyFor(entry);
    if (!key) { return; }
    const prompt = app.pendingInput(key);
    if (!prompt) { throw new Error("目前沒有等待回覆的 SDLC 問題。"); }
    if (prompt.stale) {
      if (prompt.restartRequired) {
        const choice = await vscode.window.showInformationMessage("先前任務無法安全續接。重新啟動會保留本機工作目錄及舊工作階段紀錄，並重新進行必要的確認。",
          { modal: true }, "重新啟動");
        if (choice === "重新啟動") { await app.answerInput(key, prompt.id); }
        return;
      }
      const choice = await vscode.window.showInformationMessage("先前任務已中斷。恢復後會重新提出未完成的問題；舊的工具批准不會沿用。",
        { modal: true }, "恢復任務", "重新啟動");
      if (choice === "恢復任務") { await app.answerInput(key, prompt.id); }
      if (choice === "重新啟動") { await app.answerInput(key, prompt.id, undefined, true); }
      return;
    }
    if (prompt.details) {
      await showLocalDetails(prompt.details, prompt.kind === "hooks" ? "hook-trust.txt" : "codex-request.json");
    }
    const answers: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const question of prompt.questions) {
      let value: string | undefined;
      if (question.options.length && !question.isSecret) {
        const options = question.options.map((option) => ({ label: option.label, description: option.description,
          custom: /自行輸入|自訂輸入/.test(option.label) }));
        if (!options.some((option) => option.custom)) { options.push({ label: "自行輸入…", description: "輸入其他答案", custom: true }); }
        const selected = await vscode.window.showQuickPick(options, { title: question.header || "SDLC 問題",
          placeHolder: question.question, ignoreFocusOut: true });
        if (!selected) { return; }
        if (!selected.custom) { value = selected.label; }
      }
      if (value === undefined) {
        value = await vscode.window.showInputBox({ title: question.header || "SDLC 問題", prompt: question.question,
          password: question.isSecret, ignoreFocusOut: true });
      }
      if (!value?.trim()) { return; }
      answers[question.id] = value;
    }
    await app.answerInput(key, prompt.id, answers);
  });
  handle("rebuild", async (entry?: Item) => { const key = await keyFor(entry); if (key) { await app.rebuildReview(key); } });
  handle("review", async (entry?: Item) => { const key = await keyFor(entry); if (key) { await review(key); } });
  handle("openIssue", async (entry?: Item) => {
    const key = await keyFor(entry);
    if (key) { await vscode.env.openExternal(vscode.Uri.parse(await app.link(key, false))); }
  });
  handle("openMr", async (entry?: Item) => {
    const key = await keyFor(entry);
    if (key) { await vscode.env.openExternal(vscode.Uri.parse(await app.link(key, true))); }
  });
  handle("openWorkspace", async (entry?: Item) => {
    const key = await keyFor(entry);
    if (key) {
      const item = await app.visibleIssue(key);
      await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(item.checkout.path), { forceNewWindow: true });
    }
  });
  handle("publish", async (entry?: Item) => {
    const key = await keyFor(entry);
    if (!key) { return; }
    const view = await app.visibleIssue(key);
    const sha = view.review?.sha;
    if (!sha) { throw new Error("此 Issue 尚無可審查的 commit。"); }
    if (reviewed.get(key) !== sha) {
      void vscode.window.showInformationMessage("請先開啟此 commit 的差異檔，審查後再選擇發布。請自行確認所有需要審查的檔案。");
      await review(key);
      return;
    }
    const choice = await vscode.window.showWarningMessage(`要為 #${view.issue.iid} 發布 commit ${sha.slice(0, 12)} 嗎？`,
      { modal: true, detail: `Symphony 將推送分支至 GitLab，並建立以 ${view.review?.target} 為目標的草稿合併請求。` }, "發布草稿 MR");
    if (choice === "發布草稿 MR") {
      const result = await app.publish(key, sha);
      const open = await vscode.window.showInformationMessage(`草稿合併請求 !${result.iid} 已建立。`, "在 GitLab 開啟");
      if (open) { await vscode.env.openExternal(vscode.Uri.parse(result.url)); }
    }
  });

  await app.init();
  void app.refresh().catch((error: unknown) => record(error instanceof Error ? error.message : "重新整理失敗。"));
}

export async function deactivate(): Promise<void> { await controller?.close(); }
