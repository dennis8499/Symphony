import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { Controller, type View } from "./controller";
import type { Issue, Job, Project } from "./core";
import type { ChangedFile } from "./git";
import { Store } from "./storage";

type Item = { kind: "status"; label: string; detail?: string } | { kind: "project"; project: Project } | { kind: "issue"; issue: Issue };

const stateLabel: Record<Job["phase"], string> = {
  queued: "Ready", running: "Running", retryWaiting: "Waiting to retry", blocked: "Needs attention",
  review: "Ready for review", publishing: "Publishing", published: "Draft MR created", noChanges: "No changes",
};

class IssueTree implements vscode.TreeDataProvider<Item> {
  private readonly events = new vscode.EventEmitter<Item | undefined>();
  readonly onDidChangeTreeData = this.events.event;

  constructor(private readonly state: () => View) {}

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
    const status: Item = { kind: "status", label: snapshot?.group.full_path ?? view.connection.group.full_path,
      detail: `${view.connection.user.username} · ${!view.owner ? "Dispatching managed in another window" : view.connection.enabled ? "Dispatching enabled" : "Dispatching paused"}` };
    const found = new Set([...(snapshot?.issues.values() ?? [])].map((issue) => issue.projectId));
    const projects = [...(snapshot?.projects.values() ?? [])].filter((entry) => found.has(entry.id))
      .sort((a, b) => a.path.localeCompare(b.path)).map((project): Item => ({ kind: "project", project }));
    if (view.status) { return [status, { kind: "status", label: view.status }, ...projects]; }
    if (!snapshot) { return [status, { kind: "status", label: "Waiting for GitLab issues…" }]; }
    return projects.length ? [status, ...projects] : [status, { kind: "status", label: "No open issues are assigned to you in this Group." }];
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
    const record = this.state().records[issue.key];
    const job = record?.job;
    const item = new vscode.TreeItem(`#${issue.iid} ${issue.title}`);
    item.id = `issue:${issue.key}`;
    item.description = job ? stateLabel[job.phase] : issue.ready ? "Ready" : "Awaiting symphony:ready";
    if (record?.mr?.state === "closed") { item.description = "Draft MR closed"; }
    item.tooltip = [issue.title, item.description, job?.message].filter(Boolean).join("\n");
    item.iconPath = new vscode.ThemeIcon(job?.phase === "running" ? "sync~spin" : job?.phase === "review" ? "diff" : "issues");
    item.contextValue = job?.phase === "review" ? "symphony.review" : job?.phase === "published" ? "symphony.published"
      : job?.phase === "blocked" || job?.phase === "retryWaiting" ? "symphony.retry" : "symphony.issue";
    item.command = { command: record?.review ? "symphony.review" : "symphony.openIssue", title: "Open issue", arguments: [entry] };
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
  const reviewed = new Map<string, string>();
  let reviewAccount = "";
  let tree: IssueTree;
  const app = new Controller(storage, context.secrets, () => {
    const config = vscode.workspace.getConfiguration("symphony", null);
    return { codex: config.inspect<string>("codexExecutable")?.globalValue ?? "",
      caFile: config.inspect<string>("gitlabCaFile")?.globalValue ?? "" };
  }, () => vscode.workspace.isTrusted, () => {
    const view = app.view();
    const account = view.connection ? `${view.connection.url}\0${view.connection.user.id}\0${view.connection.group.id}` : "";
    if (reviewAccount !== account) {
      reviewed.clear();
      documents.clear();
      reviewAccount = account;
    }
    tree.refresh();
    void vscode.commands.executeCommand("setContext", "symphony.connected", Boolean(view.connection));
    void vscode.commands.executeCommand("setContext", "symphony.owner", view.owner);
    void vscode.commands.executeCommand("setContext", "symphony.enabled", view.connection?.enabled ?? false);
  }, (line) => output.appendLine(`${new Date().toISOString()} ${line}`));
  controller = app;
  tree = new IssueTree(() => app.view());
  context.subscriptions.push(output, tree, vscode.window.createTreeView("symphony.issues", { treeDataProvider: tree }));

  function handle<T extends unknown[]>(command: string, callback: (...args: T) => unknown | Promise<unknown>): void {
    context.subscriptions.push(vscode.commands.registerCommand(`symphony.${command}`, async (...args: T) => {
      try { return await callback(...args); }
      catch (error) {
        const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "The operation could not be completed.";
        output.appendLine(detail);
        void vscode.window.showErrorMessage(detail);
      }
    }));
  }

  async function keyFor(entry?: Item): Promise<string | undefined> {
    if (entry?.kind === "issue") { return entry.issue.key; }
    const view = app.view();
    const items = [...(view.snapshot?.issues.values() ?? [])].map((issue) => ({
      label: `#${issue.iid} ${issue.title}`, description: view.snapshot?.projects.get(issue.projectId)?.path, key: issue.key,
    }));
    if (items.length === 0) { throw new Error("Refresh Symphony to load your assigned issues."); }
    return (await vscode.window.showQuickPick(items, { placeHolder: "Select a GitLab issue" }))?.key;
  }

  function diffUri(key: string, reviewSha: string, file: ChangedFile, field: ReviewDocument["field"]): vscode.Uri {
    const id = randomUUID();
    documents.set(id, { key, sha: reviewSha, field, file: file.path,
      empty: (file.status === "A" && field === "baseSha") || (file.status === "D" && field === "sha") });
    return vscode.Uri.from({ scheme, authority: id, path: `/${file.path}` });
  }

  async function review(key: string): Promise<void> {
    const current = await app.visibleIssue(key);
    if (!current.review) { throw new Error("The issue does not have a review commit yet."); }
    const files = await current.session.git.changes(current.checkout, current.review, current.session.lifetime.signal);
    const chosen = await vscode.window.showQuickPick(files.map((file) => ({ label: file.path, description: file.status, file })),
      { placeHolder: `Review ${current.review.sha.slice(0, 12)} · ${files.length} changed files` });
    if (!chosen) { return; }
    const sha = current.review.sha;
    await vscode.commands.executeCommand("vscode.diff", diffUri(key, sha, chosen.file, "baseSha"), diffUri(key, sha, chosen.file, "sha"),
      `${chosen.file.path} · #${current.issue.iid} (${sha.slice(0, 12)})`);
    reviewed.set(key, sha);
  }

  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(scheme, {
    async provideTextDocumentContent(uri, token) {
      const doc = documents.get(uri.authority);
      if (!doc || token.isCancellationRequested) { return ""; }
      const current = await app.visibleIssue(doc.key);
      if (!current.review || current.review.sha !== doc.sha || token.isCancellationRequested) { throw new Error("Open the current Symphony review again."); }
      return doc.empty ? "" : current.session.git.content(current.checkout, current.review[doc.field], doc.file, current.session.lifetime.signal);
    },
  }), vscode.workspace.onDidCloseTextDocument((doc) => {
    if (doc.uri.scheme === scheme) { documents.delete(doc.uri.authority); }
  }), vscode.workspace.onDidGrantWorkspaceTrust(() => { void app.refresh(); }));

  handle("connect", async () => {
    if (!app.view().owner) { throw new Error("Connect from the VS Code window that owns the Symphony session."); }
    const current = app.view().connection;
    const url = await vscode.window.showInputBox({ title: "GitLab instance", prompt: "HTTPS base URL", value: current?.url, ignoreFocusOut: true });
    if (!url?.trim()) { return; }
    const group = await vscode.window.showInputBox({ title: "GitLab Group", prompt: "Full Group path or numeric ID", value: current?.group.full_path, ignoreFocusOut: true });
    if (!group?.trim()) { return; }
    const token = await vscode.window.showInputBox({ title: "Personal Access Token", prompt: "Personal Access Token with api scope", password: true, ignoreFocusOut: true });
    if (token?.trim()) { await app.connect(url, group.trim().replace(/^\/+|\/+$/g, ""), token.trim()); }
  });
  handle("disconnect", () => app.disconnect());
  handle("start", () => app.setEnabled(true));
  handle("stop", () => app.setEnabled(false));
  handle("refresh", () => app.refresh());
  handle("logs", () => output.show());
  handle("retry", async (entry?: Item) => { const key = await keyFor(entry); if (key) { await app.retry(key); } });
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
    if (!sha) { throw new Error("This issue does not have a review commit yet."); }
    if (reviewed.get(key) !== sha) { await review(key); return; }
    const choice = await vscode.window.showWarningMessage(`Publish commit ${sha.slice(0, 12)} for #${view.issue.iid}?`,
      { modal: true, detail: `Symphony will push a branch to GitLab and open a Draft Merge Request targeting ${view.review?.target}.` }, "Publish Draft MR");
    if (choice === "Publish Draft MR") {
      const result = await app.publish(key, sha);
      const open = await vscode.window.showInformationMessage(`Draft Merge Request !${result.iid} is available.`, "Open in GitLab");
      if (open) { await vscode.env.openExternal(vscode.Uri.parse(result.url)); }
    }
  });

  await app.init();
  void app.refresh().catch((error: unknown) => output.appendLine(error instanceof Error ? error.message : "Refresh failed."));
}

export async function deactivate(): Promise<void> { await controller?.close(); }
