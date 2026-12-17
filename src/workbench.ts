import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import type { Controller, View } from "./controller";
import type { Session } from "./session-manager";
import { TaskEditor } from "./editor";
import { actionRevision, phaseText } from "./ui";
import { ids } from "./tasks";
import { builtins, templateForm, effective, preset, validate, resolveWorkflow, type Preferences } from "./workflow";
import { readWorkflow, workflowBody, findCodex } from "./codex";
import type { Inspection } from "./git";
import { shellPath, utf8Setup, scrub, type Prompt } from "./agent";
import { command } from "./process";
import { decode, encode } from "./encoding";

interface Ref {
  key?: string;
  issue?: { key: string };
  revision?: string;
}
interface Row {
  title: string;
  detail?: string;
  icon: string;
  command?: string;
  key?: string;
  actions?: string[];
}
type Register = <T extends unknown[]>(name: string, handler: (...args: T) => unknown) => void;
type Panel = {
  web: vscode.WebviewPanel;
  s: Session;
  key?: string;
  tab?: string;
  ready: boolean;
  timer?: NodeJS.Timeout;
};
const tabs = ["workspace", "tasks", "reviews", "worktrees", "library"];
const commands = [
  "dispatch",
  "interrupt",
  "takeOver",
  "capture",
  "deleteTask",
  "restoreTask",
  "history",
  "browse",
  "changes",
  "terminal",
  "openWorkspace",
  "openIssue",
  "markReady",
  "unmarkReady",
  "review",
  "reviewEncoding",
  "publish",
  "openMr",
  "reconcile",
];
const describe = (error: unknown) => (error instanceof Error ? error.message : "操作未完成。");

export class Workbench implements vscode.Disposable {
  private readonly editor: TaskEditor;
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 45);
  private readonly panels = new Map<string, Panel>();
  private readonly refresh = new vscode.EventEmitter<void>();
  private announced = new Set<string>();
  private scope?: string;
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly app: Controller,
    handle: Register,
  ) {
    this.editor = new TaskEditor(app);
    this.status.command = "symphony.checkCodex";
    this.status.name = "Symphony";
    this.status.tooltip = "Codex 帳號、額度與執行狀態";
    app.tasks.signalUI = (key) => this.refreshPanel(key);
    for (const id of tabs)
      context.subscriptions.push(
        vscode.window.createTreeView<Row>("symphony." + id, {
          treeDataProvider: {
            onDidChangeTreeData: this.refresh.event,
            getChildren: () => this.rows(id, app.view()),
            getTreeItem: (row) => {
              const item = new vscode.TreeItem(row.title);
              item.description = row.detail;
              item.tooltip = [row.title, row.detail].filter(Boolean).join("\n");
              item.iconPath = new vscode.ThemeIcon(row.icon);
              const ref = { key: row.key, revision: actionRevision(app.view(), row.key) };
              if (row.command)
                item.command = {
                  command: "symphony." + row.command,
                  title: row.title,
                  arguments: row.key ? [ref] : [],
                };
              item.contextValue = ["local", ...(row.actions ?? [])].join(":");
              Object.assign(row, ref);
              return item;
            },
          },
        }),
      );
    handle("switchWorkspace", async () => {
      const folder = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        title: "開啟另一個 VS Code 工作區",
      });
      if (folder?.[0]) await vscode.commands.executeCommand("vscode.openFolder", folder[0], { forceNewWindow: true });
    });
    handle("projects", () => this.projects());
    handle("workspaceSettings", () => this.settings("general"));
    handle("checkCodex", () => this.settings("environment"));
    handle("templates", () => this.settings("templates"));
    handle("convert", () => this.editor.convert());
    handle("worktrees", () => this.worktrees());
    const taskCommand = (name: string, callback: (key: string) => Promise<unknown>) =>
      handle(name, async (entry?: Ref) => {
        const key = await this.select(entry, name === "dispatch");
        if (key) await callback(key);
      });
    taskCommand("task", (key) => this.task(key));
    taskCommand("dispatch", (key) => this.dispatch(key));
    taskCommand("interrupt", (key) => app.interrupt(key));
    taskCommand("takeOver", async (key) => {
      await app.interrupt(key);
      await app.exclusive(key, (s) => app.tasks.edit(s, key));
      await this.task(key);
    });
    taskCommand("capture", (key) => app.exclusive(key, (s) => app.tasks.capture(s, key)));
    taskCommand("browse", (key) => this.editor.open(key));
    taskCommand("terminal", (key) => this.editor.terminal(key));
    taskCommand("changes", (key) => this.editor.changes(key));
    taskCommand("history", (key) => this.editor.history(key));
    taskCommand("restoreTask", (key) => app.exclusive(key, (s) => app.tasks.restore(s, key)));
    taskCommand("deleteTask", (key) => this.discard(key));
  }
  private rows(id: string, v: View): Row[] {
    if (id === "workspace") {
      const lines: Row[] = [
        { title: "儀表板", icon: "dashboard", command: "dashboard" },
        {
          title: v.connection?.group.full_path ?? "連線 GitLab",
          detail: v.connection?.user.username,
          icon: "organization",
          command: v.owner ? "connect" : "claimManagement",
        },
        { title: "切換工作區", icon: "folder-opened", command: "switchWorkspace" },
      ];
      if (v.owner && v.hasSession)
        lines.push(
          { title: "選擇專案", icon: "repo", command: "projects" },
          { title: "工作區設定", icon: "settings-gear", command: "workspaceSettings" },
          { title: "Codex 帳號與額度", icon: "pulse", command: "checkCodex" },
        );
      return lines;
    }
    if (id === "library") return [{ title: "範本、Skills 與派工規則", command: "templates", icon: "library" }];
    const rows: Row[] = [];
    for (const [key, r] of Object.entries(v.records)) {
      if (r.manualOnly || !v.owner || (r.groupId && r.groupId !== v.connection?.group.id)) continue;
      const phase = r.job.phase;
      if (
        (id === "tasks" &&
          !["queued", "waiting", "running", "paused", "blocked", "editing", "retryWaiting", "noChanges"].includes(
            phase,
          )) ||
        (id === "reviews" && !["review", "publishing"].includes(phase)) ||
        (id === "worktrees" && !r.checkout)
      )
        continue;
      const issue = v.snapshot?.issues.get(key);
      const running = v.activeKeys?.includes(key);
      const actions = running
        ? ["interrupt"]
        : r.cleaned
          ? ["restoreTask"]
          : r.mr || r.publicationPending
            ? []
            : ["deleteTask"];
      if (r.checkout && !r.cleaned) actions.push("browse");
      if (phase === "editing") actions.push("capture");
      if (r.history?.length) actions.push("history");
      rows.push({
        key,
        title:
          (v.snapshot?.projects.get(ids(key).projectId)?.path ?? r.projectPath ?? key.split(":")[0]) +
          " #" +
          ids(key).iid,
        detail:
          (r.deleting ? "待重試刪除" : r.cleaned ? "已清理" : r.publicationPending ? "待核對" : phaseText[phase]) +
          " · " +
          (issue?.title ?? r.checkout?.target ?? ""),
        icon:
          phase === "waiting"
            ? "bell"
            : running
              ? "sync~spin"
              : id === "worktrees"
                ? "git-branch"
                : id === "reviews"
                  ? "diff"
                  : "comment",
        command: "task",
        actions,
      });
    }
    return rows.length ? rows : [{ title: v.owner ? "目前沒有項目" : "請先取得管理權", icon: "info" }];
  }
  private async select(entry?: Ref, onlyReady = false) {
    const v = this.app.view();
    this.app.workspace();
    const key = entry?.issue?.key ?? entry?.key;
    const ensure = (k: string, revision: string | undefined) => {
      ids(k);
      if (revision !== actionRevision(this.app.view(), k) || (!v.snapshot?.issues.has(k) && !v.records[k]))
        throw new Error("任務或帳號已改變，請重新選擇。");
      return k;
    };
    if (key) return ensure(key, entry?.revision);
    const list = [...new Set([...Object.keys(v.records), ...(v.snapshot?.issues.keys() ?? [])])].flatMap((k) => {
      const i = v.snapshot?.issues.get(k);
      if (v.records[k]?.groupId && v.records[k]?.groupId !== v.connection?.group.id) return [];
      return onlyReady && !i?.ready ? [] : [{ label: k + " " + (i?.title ?? v.records[k]?.projectPath ?? ""), k }];
    });
    const pick = await vscode.window.showQuickPick(list, { title: "選擇 Issue" });
    return pick && ensure(pick.k, actionRevision(v, pick.k));
  }
  private async projects(auto = false) {
    const s = this.app.workspace(),
      p = structuredClone(s.prefs),
      revision = s.settingsRevision;
    const list = auto ? s.snapshot?.projects : (s.snapshot?.available ?? s.snapshot?.projects);
    if (!list?.size) throw new Error("請先完成同步，確認有可用專案。");
    const chosen = await vscode.window.showQuickPick(
      [...list.values()].map((project) => ({
        label: project.path,
        id: project.id,
        picked: auto ? p.projects[project.id]?.auto === true : !p.selected || p.selected.includes(project.id),
        description: auto
          ? p.projects[project.id]?.advancedAuto
            ? "已允許進階權限"
            : "受限"
          : (project.defaultBranch ?? "無預設分支"),
      })),
      { canPickMany: true, title: auto ? "選擇要自動派工的專案" : "選擇要同步的專案（含子群組）" },
    );
    if (!chosen?.length) return false;
    const selected = chosen.map((c) => c.id);
    if (auto) for (const project of list.values()) (p.projects[project.id] ??= {}).auto = selected.includes(project.id);
    else p.selected = selected;
    if (this.app.workspace() !== s) throw new Error("工作區已變更。");
    await this.app.configure(p, revision);
    return true;
  }
  async enableAuto() {
    const s = this.app.workspace();
    if (!(await this.projects(true)) || this.app.workspace() !== s) return;
    await this.app.setEnabled(true);
  }
  private async dispatch(key: string, text?: string) {
    const s = this.app.workspace(),
      issue = s.snapshot?.issues.get(key),
      r = s.records[key];
    if (!issue?.ready) throw new Error("請先標記待派送。");
    const project = s.snapshot?.projects.get(issue.projectId);
    const target = r?.checkout?.target || s.prefs.projects[issue.projectId]?.target || project?.defaultBranch;
    const branches = r?.checkout ? [r.checkout.target] : await s.client.branches(issue.projectId, s.lifetime.signal);
    const picked = await vscode.window.showQuickPick(
      branches
        .map((name) => ({ label: name, description: name === target ? "目前目標" : "" }))
        .sort((a, b) => Number(b.label === target) - Number(a.label === target)),
      { title: `${project?.path} #${issue.iid} · ${r?.checkout ? "已綁定分支" : "選擇目標分支"}` },
    );
    if (!picked) {
      if (text) throw new Error("已取消派工，輸入內容已保留。");
      return;
    }
    const prompt =
      text ??
      (await vscode.window.showInputBox({
        title: "啟動 Codex → " + picked.label,
        prompt: "補充指示（選填），按 Enter 確認派工",
        ignoreFocusOut: true,
      }));
    if (prompt === undefined) return;
    if (this.app.workspace() !== s || r !== s.records[key]) throw new Error("任務狀態已變更。");
    await this.app.enqueue(key, picked.label, prompt);
    await this.task(key);
  }
  private async discard(key: string) {
    const s = this.app.workspace(),
      r = s.records[key];
    if (
      !r ||
      r.manualOnly ||
      r.mr ||
      r.pushed ||
      r.publicationPending ||
      r.job.phase === "publishing" ||
      (r.checkout && !r.checkout.worktree)
    )
      throw new Error("不可刪除舊版副本或已發布的任務。");
    if (s.runs.has(key)) {
      if (!(await vscode.window.showWarningMessage("先中斷此任務以檢查刪除內容？", { modal: true }, "中斷"))) return;
      await this.app.interrupt(key);
    }
    await this.app.exclusive(key, async (current) => {
      if (s !== current) throw new Error("工作區已變更。");
      const work = s.records[key]?.checkout;
      const scan = work ? await this.app.tasks.inspect(s, key) : undefined;
      const detail = [
        key,
        work?.path,
        work?.worktree?.branch,
        "會清除整個工作目錄、未提交與忽略檔案、審查版本和對話。無法復原。",
        ...(scan?.changes ?? []),
        ...(scan?.ignored ?? []),
      ]
        .filter(Boolean)
        .join("\n");
      if (
        (await vscode.window.showWarningMessage("永久刪除本機任務？", { modal: true, detail }, "確認永久刪除")) !==
        "確認永久刪除"
      )
        return;
      await this.app.tasks.remove(s, key, "discard", scan);
      this.panels.get(key)?.web.dispose();
    });
  }
  private async worktrees() {
    const s = this.app.workspace(),
      items: {
        label: string;
        description: string;
        detail: string;
        key: string;
        scan?: Inspection;
        blocked?: string;
      }[] = [];
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "掃描 Worktrees", cancellable: true },
      async (progress, cancel) => {
        for (const [key, r] of Object.entries(s.records)) {
          if (cancel.isCancellationRequested) break;
          if (!r.checkout?.worktree || r.cleaned || (r.groupId && r.groupId !== s.connection.group.id)) continue;
          progress.report({ message: key });
          let scan: Inspection | undefined, blocked: string | undefined;
          try {
            if (s.runs.has(key) || s.busyIssues.has(key) || this.app.tasks.inUse(r.checkout.path))
              throw new Error("使用中");
            scan = await this.app.tasks.inspect(s, key);
            if (!r.mr || !r.review || r.review.sha !== scan.head || r.publicationPending)
              blocked = "尚未發布或版本不符";
            else if (scan.changes.length || scan.ignored.length) blocked = "含已修改、未追蹤或忽略檔案";
          } catch (e) {
            blocked = describe(e);
          }
          items.push({
            label: key,
            description: blocked ?? "可清理",
            detail: (scan ? (scan.bytes / 1048576).toFixed(2) + " MiB · " : "") + r.checkout.path,
            key,
            scan,
            blocked,
          });
        }
      },
    );
    const picks = await vscode.window.showQuickPick(items, {
      title: "清理工作目錄，保留分支、審查與對話",
      canPickMany: true,
    });
    if (!picks?.length) return;
    if (picks.some((x) => x.blocked)) throw new Error("請取消選取無法清理的項目。");
    if (
      !(await vscode.window.showWarningMessage(
        "移除選取的工作目錄？",
        { modal: true, detail: picks.map((i) => i.detail).join("\n") },
        "確認清理",
      ))
    )
      return;
    for (const x of picks)
      await this.app.exclusive(x.key, async (current) => {
        if (current !== s) throw new Error("工作區已變更。");
        await this.app.tasks.remove(s, x.key, "clean", x.scan);
      });
  }
  update() {
    this.refresh.fire();
    const view = this.app.view();
    if (view.sessionId !== this.scope || !view.owner) {
      for (const p of this.panels.values()) p.web.dispose();
      this.announced.clear();
      this.scope = view.sessionId;
    }
    if (!view.owner || !view.hasSession || !view.trusted || view.recovering || view.connecting) {
      this.status.hide();
      return;
    }
    let s: Session;
    try {
      s = this.app.workspace(true);
    } catch {
      return;
    }
    const waiting = [...s.runs.values()].filter((r) => r.agent?.pending);
    const pct = s.usage?.percent;
    this.status.text = `$(pulse) Symphony ${s.identity?.label?.split(" · ")[0] ?? ""} ${s.runs.size}/${s.prefs.max}${waiting.length ? " · $(bell) " + waiting.length : ""}${pct === undefined ? "" : " · 已用 " + pct + "%"}${s.proposed || s.pausedQuota ? " · 已暫停" : ""}`;
    this.status.show();
    for (const r of waiting) {
      const id = r.agent!.pending!.id;
      if (!this.announced.has(id)) {
        this.announced.add(id);
        void vscode.window.showInformationMessage("Symphony " + r.key + " 等待回覆或核准", "查看任務").then((a) => {
          if (a && this.app.view().sessionId === s.id) void this.task(r.key).catch(() => {});
        });
      }
    }
    const note = s.proposed
      ? "Codex 帳號已變更，請核對。"
      : s.pausedQuota
        ? "Codex 額度耗盡，派工已暫停。"
        : (pct ?? 0) >= 95
          ? "Codex 已使用至少 95% 額度。"
          : (pct ?? 0) >= 80
            ? "Codex 已使用至少 80% 額度。"
            : "";
    if (note && !this.announced.has(note)) {
      this.announced.add(note);
      void vscode.window.showWarningMessage(note);
    }
    for (const key of this.panels.keys()) this.refreshPanel(key);
  }
  dispose() {
    this.status.dispose();
    this.editor.dispose();
    this.refresh.dispose();
    for (const p of this.panels.values()) p.web.dispose();
  }

  private create(name: string, title: string, s: Session, key?: string, tab?: string) {
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    const web = vscode.window.createWebviewPanel(
      key ? "symphony.task" : "symphony.settings",
      title,
      vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true },
    );
    const panel: Panel = { web, s, key, tab, ready: false };
    this.panels.set(name, panel);
    const nonce = randomBytes(20).toString("base64");
    const asset = (file: string) => web.webview.asWebviewUri(vscode.Uri.joinPath(media, file));
    const listener = web.webview.onDidReceiveMessage(async (msg: unknown) => {
      const send = (type: string, data: unknown) => web.webview.postMessage({ type, data });
      try {
        if (
          this.panels.get(name) !== panel ||
          this.app.workspace(!!key) !== s ||
          !msg ||
          typeof msg !== "object" ||
          Array.isArray(msg)
        )
          return;
        const m = msg as Record<string, unknown>;
        if (typeof m.type !== "string" || m.type.length > 40 || JSON.stringify(m).length > 4100000) return;
        if (m.type === "ready") {
          panel.ready = true;
          if (key) await this.pushTask(panel);
          else await this.pushSettings(panel);
          return;
        }
        if (!panel.ready) return;
        if (this.app.view().draining && m.type !== "answer") throw new Error("正在釋放管理權，僅可回覆進行中的任務。");
        if (key) await this.taskMessage(panel, m);
        else await this.settingsMessage(panel, m);
        await send("done", m.type);
      } catch (e) {
        await send("error", this.app.redact(describe(e)));
      }
    });
    web.onDidDispose(() => {
      listener.dispose();
      clearTimeout(panel.timer);
      this.panels.delete(name);
    });
    web.onDidChangeViewState(() => this.refreshPanel(name));
    web.webview.html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.webview.cspSource}; script-src 'nonce-${nonce}';">
      <link rel="stylesheet" href="${asset("studio.css")}"></head><body>
      <main id="root" aria-label="Symphony">正在載入…</main><div id="notice" role="status" aria-live="polite"></div>
      <script src="${asset("studio.js")}" nonce="${nonce}"></script></body></html>`;
    return panel;
  }
  async task(key: string, draft?: string) {
    const s = this.app.workspace(true);
    if (s.records[key]?.groupId && s.records[key]?.groupId !== s.connection.group.id)
      throw new Error("請切回建立任務的群組。");
    if (!s.snapshot?.issues.has(key) && !s.records[key]) throw new Error("任務已不存在。");
    const tab = this.panels.get(key);
    if (tab) {
      tab.web.reveal();
      if (draft) await tab.web.webview.postMessage({ type: "draft", data: draft });
      this.refreshPanel(key);
      return;
    }
    this.create(key, "Codex · " + key, s, key, draft);
  }
  private settings(tab: string) {
    const s = this.app.workspace(),
      panel = this.panels.get("configuration");
    if (panel) {
      panel.web.reveal();
      void panel.web.webview.postMessage({ type: "tab", data: tab });
    } else this.create("configuration", "Symphony · 工作區設定", s, undefined, tab);
  }
  private refreshPanel(key: string) {
    const panel = this.panels.get(key);
    if (!panel?.ready || !panel.key || panel.timer || !panel.web.visible) return;
    panel.timer = setTimeout(() => {
      panel.timer = undefined;
      void this.pushTask(panel).catch((e) =>
        panel.web.webview.postMessage({ type: "error", data: this.app.redact(describe(e)) }),
      );
    }, 120);
  }
  private async pushTask(panel: Panel) {
    const { s } = panel,
      key = panel.key!;
    if (this.app.workspace(true) !== s) return;
    const data = await this.app.tasks.data(s, key);
    const issue = s.snapshot?.issues.get(key),
      r = s.records[key],
      run = s.runs.get(key);
    const project = s.snapshot?.projects.get(ids(key).projectId),
      pending = run?.agent?.pending;
    const actions: string[] = [];
    if (issue) actions.push("openIssue");
    if (issue && !r?.mr && !r?.publicationPending) actions.push(issue.ready ? "unmarkReady" : "markReady");
    if (run || r?.job.phase === "queued") actions.push("interrupt");
    const started = Boolean(r?.checkout && !r.cleaned && !r.deleting);
    const editable = issue?.ready && !r?.mr && !r?.pushed && !r?.publicationPending && !r?.cleaned && !r?.deleting;
    if (started) {
      actions.push("browse", "encoding", "changes", "changeEncoding");
      if (r?.history?.length) actions.push("history");
      if (issue) actions.push("openWorkspace");
      if (editable && !run && r?.job.phase !== "editing") actions.push("takeOver");
      if (editable && r?.job.phase === "editing") actions.push("new", "rename", "terminal", "export", "capture");
    }
    if (editable && !run && r?.job.phase !== "queued") actions.push("dispatch");
    if (r?.review && issue) actions.push("review", "reviewEncoding");
    if (r?.job.phase === "review" && !r.publicationPending && issue?.ready) actions.push("mrFields", "publish");
    if (r?.publicationPending) actions.push("reconcile");
    if (r?.mr && issue) actions.push("openMr");
    if (r?.cleaned) actions.push("restoreTask");
    if (r && !r.manualOnly && !r.pushed && !r.mr && !r.publicationPending && !r.legacy && r.job.phase !== "publishing")
      actions.push("deleteTask");
    const payload = {
      key,
      revision: actionRevision(this.app.view(), key),
      title: issue?.title ?? key,
      project: project?.path ?? r?.projectPath ?? "",
      branch: r?.checkout?.worktree?.branch,
      target:
        r?.target ?? r?.checkout?.target ?? s.prefs.projects[ids(key).projectId]?.target ?? project?.defaultBranch,
      dir: r?.checkout?.path,
      status: r?.manualOnly
        ? "等待手動派工"
        : r?.deleting
          ? "等待重試刪除"
          : r?.publicationPending
            ? "發布待核對"
            : r
              ? phaseText[r.job.phase]
              : issue?.ready
                ? "等待派工"
                : "尚未標記",
      detail: r?.job.message,
      actions,
      active: !!run,
      waiting: pending ? { id: pending.id, title: pending.title } : undefined,
      started: r?.started,
      tokens: data.tokens ?? 0,
      messages: data.messages,
      summary: data.summary,
      review: r?.review?.sha,
      draft: panel.tab,
      canSend: !pending && !!editable && r?.job.phase !== "queued",
      label: s.identity?.label,
    };
    if (this.app.workspace(true) !== s) return;
    panel.tab = undefined;
    await panel.web.webview.postMessage({
      type: "task",
      data: JSON.parse(JSON.stringify(payload, (_k, v) => (typeof v === "string" ? scrub(this.app.redact(v)) : v))),
    });
  }
  private async respond(s: Session, key: string, item: Prompt) {
    const agent = s.runs.get(key)?.agent;
    const check = () => {
      if (!agent || this.app.workspace(true) !== s || agent.pending !== item) throw new Error("請求已失效。");
    };
    const project = s.snapshot?.projects.get(ids(key).projectId);
    const detail = [project?.path, key, s.records[key]?.checkout?.path, this.app.redact(item.text), item.url]
      .filter(Boolean)
      .join("\n");
    const result = await vscode.window.showWarningMessage(
      item.title,
      { modal: true, detail },
      item.url ? "核對並開啟連結" : item.fields.length ? "填寫回覆" : "核准本次",
      "拒絕",
    );
    check();
    if (!result) return;
    const values: Record<string, string> = Object.create(null);
    if (result !== "拒絕") {
      if (item.url && !(await vscode.env.openExternal(vscode.Uri.parse(item.url)))) throw new Error("無法開啟網址。");
      for (const q of item.fields) {
        const value = q.choices?.length
          ? await vscode.window.showQuickPick(q.choices, { title: q.text, ignoreFocusOut: true })
          : await vscode.window.showInputBox({
              title: q.text,
              password: !!q.secret,
              ignoreFocusOut: true,
              prompt: q.type === "array" ? "輸入 JSON 陣列" : undefined,
              validateInput: (v) => (q.required !== false && !v.trim() ? "請填寫此欄位" : undefined),
            });
        if (value === undefined) return;
        values[q.name] = value;
      }
    }
    check();
    agent!.answer(item.id, { ok: result !== "拒絕", values });
  }
  private async taskMessage(panel: Panel, m: Record<string, unknown>) {
    const s = panel.s,
      key = panel.key!,
      r = s.records[key],
      issue = s.snapshot?.issues.get(key);
    if (m.revision !== actionRevision(this.app.view(), key)) throw new Error("任務已變更，請重新操作。");
    const agent = s.runs.get(key)?.agent;
    switch (m.type) {
      case "send": {
        if (typeof m.text !== "string" || !m.text.trim() || m.text.length > 32000)
          throw new Error("請輸入 1 到 32,000 字。");
        if (agent) await agent.steer(this.app.redact(m.text), s.lifetime.signal);
        else if (s.runs.has(key)) throw new Error("請稍候，正在準備任務。");
        else await this.dispatch(key, m.text);
        break;
      }
      case "answer":
        if (agent?.pending && m.id === agent.pending.id) await this.respond(s, key, agent.pending);
        break;
      case "command": {
        const action = m.action;
        if (action === "encoding") await this.editor.open(key, undefined, true);
        else if (action === "changeEncoding") await this.editor.changes(key, true);
        else if (action === "export") await this.editor.exportTemplate(key);
        else if (action === "new" || action === "rename") await this.editor.newFile(key, action === "rename");
        else if (action === "mrFields" && r?.job.phase === "review" && !r.publicationPending) {
          const data = await this.app.tasks.data(s, key);
          const title = await vscode.window.showInputBox({
            title: "草稿 MR 標題",
            value: data.title ?? issue?.title,
            validateInput: (t) => (!t.trim() || t.length > 248 ? "標題須為 1 到 248 字" : undefined),
          });
          if (!title) return;
          const desc = await vscode.window.showInputBox({
            title: "MR 描述（使用 \\n 換行）",
            value: (data.description ?? "Related issue #" + ids(key).iid).replace(/\n/g, "\\n"),
          });
          if (desc === undefined || this.app.workspace() !== s || r !== s.records[key]) return;
          await this.app.exclusive(key, async () => {
            data.title = title;
            data.description = desc.replace(/\\n/g, "\n");
            await this.app.tasks.save(s, key);
          });
        } else if (typeof action === "string" && commands.includes(action)) {
          const ref = issue
            ? { kind: "issue", issue, revision: m.revision }
            : { kind: "pending", key, revision: m.revision };
          await vscode.commands.executeCommand("symphony." + action, ref);
        }
        break;
      }
    }
    this.refreshPanel(key);
  }
  private async pushSettings(panel: Panel) {
    const s = panel.s;
    const list = s.snapshot?.available ?? s.snapshot?.projects;
    const data = {
      prefs: s.prefs,
      revision: s.settingsRevision,
      tab: panel.tab,
      group: s.connection.group.full_path,
      projects: [...(list?.values() ?? [])].map((p) => ({ id: p.id, path: p.path, branch: p.defaultBranch })),
      builtins,
      presets: { restricted: preset("restricted"), development: preset("development") },
      identity: s.identity?.label,
      usage: s.usage,
      proposed: s.proposed?.label,
      exe: vscode.workspace.getConfiguration("symphony", null).inspect("codexExecutable")?.globalValue ?? "",
    };
    await panel.web.webview.postMessage({ type: "settings", data });
    panel.tab = undefined;
  }
  private async settingsMessage(panel: Panel, m: Record<string, unknown>) {
    const s = panel.s;
    const send = (type: string, data: unknown) => panel.web.webview.postMessage({ type, data });
    if (m.type === "reload") {
      await this.pushSettings(panel);
      return;
    }
    if (m.type === "templateForm") {
      if (typeof m.name !== "string" || typeof m.kind !== "string" || typeof m.text !== "string")
        throw new Error("範本格式無效。");
      if (m.values !== undefined && (!m.values || typeof m.values !== "object" || Array.isArray(m.values)))
        throw new Error("欄位無效。");
      await send("templateForm", {
        kind: m.kind,
        name: m.name,
        original: m.text,
        content: templateForm(m.name, m.kind, m.text, m.values as Record<string, unknown> | undefined),
      });
      return;
    }
    if (m.type === "exe") {
      const selected = await vscode.window.showOpenDialog({
        canSelectMany: false,
        canSelectFiles: true,
        filters: process.platform === "win32" ? { Codex: ["exe"] } : undefined,
      });
      if (selected?.[0]) await send("exe", await findCodex(selected[0].fsPath));
      return;
    }
    if (m.type === "locale") {
      const file = await shellPath();
      const echo = (
        await command(
          file,
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            utf8Setup +
              "Write-Output '中文測試';Get-Culture | Select-Object -ExpandProperty Name;[System.Globalization.CultureInfo]::CurrentCulture.TextInfo.ANSICodePage",
          ],
          { cwd: this.context.extensionPath, signal: s.lifetime.signal },
        )
      ).toString();
      const check = decode(encode("中文測試", "cp950", false), true)?.text === "中文測試";
      const git = await command("git", ["check-ref-format", "--normalize", "refs/heads/繁體中文測試"], {
        cwd: this.context.extensionPath,
        signal: s.lifetime.signal,
      }).then(
        (b) => b.toString().trim() === "refs/heads/繁體中文測試",
        () => false,
      );
      await send(
        "result",
        [
          file,
          file.endsWith("powershell.exe") ? "使用 Windows PowerShell 5.1，寫檔可能帶 BOM。" : "",
          vscode.env.language,
          echo,
          git ? "Git 中文路徑可往返" : "Git 中文檢查失敗",
          check ? "CP950 可往返" : "CP950 檢查失敗",
        ].join("\n"),
      );
      return;
    }
    if (m.type === "confirmAccount" || m.type === "diagnose") {
      const confirm = m.type === "confirmAccount";
      if (confirm && s.runs.size) throw new Error("請先中斷目前任務，再切換 Codex 帳號。");
      if (
        confirm &&
        (!s.proposed ||
          !(await vscode.window.showWarningMessage(
            "改用 " + s.proposed.label + " 並建立新對話？",
            { modal: true },
            "確認新帳號",
          )))
      )
        return;
      const id = Number(m.project ?? 0);
      const info = await this.app.tasks.check(s, confirm, s.prefs, id && s.prefs.projects[id] ? id : 0);
      if (!s.proposed && !s.pausedQuota) await this.app.resumeQueue(s);
      await send("report", {
        ...info,
        identity: info.identity.label,
        proposed: s.proposed?.label,
        revision: s.settingsRevision,
      });
      return;
    }
    const project = typeof m.project === "number" ? m.project : 0;
    if (project && !(s.snapshot?.available ?? s.snapshot?.projects)?.has(project))
      throw new Error("請選擇目前群組內的專案。");
    if (m.type === "pickBranch") {
      if (!project) return;
      const name = await vscode.window.showQuickPick(await s.client.branches(project, s.lifetime.signal), {
        title: "目標分支",
      });
      if (name) await send("branch", { name, project });
      return;
    }
    if (!m.prefs || typeof m.prefs !== "object" || m.revision !== s.settingsRevision)
      throw new Error("設定已更新，請重新載入。");
    const prefs = m.prefs as Preferences;
    validate(prefs);
    if (this.app.redact(JSON.stringify(prefs)) !== JSON.stringify(prefs))
      throw new Error("請勿在設定中輸入 GitLab 權杖。");
    if (m.type === "diff") {
      const uri = (p: Preferences) => this.editor.virtual("settings.json", JSON.stringify(p, null, 2));
      await vscode.commands.executeCommand("vscode.diff", uri(s.prefs), uri(prefs), "工作區設定 · 儲存前比對");
      return;
    }
    const projectId = project || s.snapshot?.projects.keys().next().value || 1;
    const sample = {
      key: projectId + ":1",
      projectId,
      iid: 1,
      title: "訂單日期驗證",
      description: "檢查日期格式與邊界。",
      createdAt: new Date().toISOString(),
      webUrl: s.connection.url,
      ready: true,
      labels: typeof m.labels === "string" ? m.labels.split(/\r?\n/).filter(Boolean) : ["symphony:ready"],
    };
    const work =
      m.repository === true
        ? Object.values(s.records).find((r) => r.checkout?.worktree?.projectId === projectId && !r.cleaned)?.checkout
        : undefined;
    if (m.repository === true && !work) throw new Error("此專案尚無工作目錄。");
    if (work) await s.git.existing(work.worktree!, work);
    const flow = resolveWorkflow(
      prefs,
      sample,
      s.snapshot?.projects.get(projectId)?.path ?? "範例專案",
      work ? await readWorkflow(work.path, true) : undefined,
      await workflowBody(this.context.extensionPath),
      m.retry === true ? 1 : 0,
    );
    if (m.type === "simulate") {
      await send(
        "result",
        [
          flow.reason,
          flow.skills.map((x) => x.source + " · $" + x.name).join("\n"),
          flow.text,
          JSON.stringify(flow.scripts, null, 2),
        ].join("\n\n"),
      );
      return;
    }
    if (m.type === "validate") {
      const d = await this.app.tasks.check(s, false, prefs, project);
      const p = effective(prefs, project),
        model = d.models.find((model) => model.id === p.model);
      if (p.model && d.identity.provider === "openai" && d.identity.canResume && !model)
        throw new Error("帳號無法使用選擇的模型。");
      if (model?.efforts.length && p.effort && !model.efforts.includes(p.effort))
        throw new Error("模型不支援指定的推理強度。");
      await send("report", {
        ...d,
        identity: d.identity.label,
        proposed: s.proposed?.label,
        revision: s.settingsRevision,
      });
      await send("result", "設定與範例工作流程檢查完成。\\n" + flow.reason);
      return;
    }
    if (m.type !== "save") return;
    const exe = typeof m.exe === "string" ? m.exe.trim() : "";
    if (exe.length > 1024) throw new Error("執行檔路徑過長。");
    if (exe) await findCodex(exe);
    for (const doc of prefs.templates) {
      const old = s.prefs.templates.find((d) => d.kind === doc.kind && d.name === doc.name);
      doc.version = old ? old.version + Number(old.text !== doc.text) : 1;
      delete doc.builtin;
    }
    const enabled = Object.entries(prefs.projects)
      .filter(([, v]) => v.advancedAuto)
      .map(([id]) => s.snapshot?.projects.get(Number(id))?.path ?? id);
    const summary = [
      s.connection.group.full_path,
      "全域並行 " + prefs.max + " · 每專案 " + prefs.perProject,
      "自動派工專案 " +
        (Object.keys(prefs.projects)
          .filter((id) => prefs.projects[Number(id)]?.auto)
          .map((id) => s.snapshot?.projects.get(Number(id))?.path ?? id)
          .join(", ") || "無"),
      "自動清理 " + (prefs.autoClean ? prefs.days + " 天後" : "關閉"),
      "允許自動派工進階權限 " + (enabled.join(", ") || "無"),
      "Codex " + (exe || "自動偵測"),
    ].join("\n");
    if (!(await vscode.window.showWarningMessage("套用新的工作區設定？", { modal: true, detail: summary }, "儲存設定")))
      return;
    if (this.app.workspace() !== s) throw new Error("工作區已變更。");
    const config = vscode.workspace.getConfiguration("symphony");
    const previous = config.inspect<string>("codexExecutable")?.globalValue;
    if (m.revision !== s.settingsRevision) throw new Error("設定已更新，請重新載入。");
    if (exe !== (previous ?? ""))
      await config.update("codexExecutable", exe || undefined, vscode.ConfigurationTarget.Global);
    try {
      if (this.app.workspace() !== s) throw new Error("工作區已變更。");
      await this.app.configure(prefs, m.revision);
    } catch (error) {
      if (s.prefs !== prefs && exe !== (previous ?? ""))
        await config.update("codexExecutable", previous, vscode.ConfigurationTarget.Global);
      throw error;
    }
    await this.pushSettings(panel);
    await send("result", "已儲存，新設定從下次任務開始生效。");
  }
}
