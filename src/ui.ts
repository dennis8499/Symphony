import type { IssueSummary, Job } from "./core";
import { matchingIssues } from "./issue-index";
import type { View } from "./controller";

export const phaseText: Record<Job["phase"], string> = {
  waiting: "等待回答或核准", editing: "人工接手", paused: "已暫停", merged: "已合併",
  queued: "待派送", running: "執行中", retryWaiting: "等待重試", blocked: "需要處理",
  review: "待審查", publishing: "發布中", published: "已建立草稿 MR", noChanges: "沒有變更",
};

const diagnostics: Record<string, string> = {
  "Symphony could not complete the operation.": "Symphony 無法完成操作。",
  "The operation could not be completed.": "無法完成操作。",
  "Use an absolute path for Symphony: GitLab CA File.": "請在 Symphony：GitLab CA 憑證檔案中使用絕對路徑。",
  "Symphony is closing.": "Symphony 正在關閉。",
  "Another VS Code window owns the Symphony session. Use that window for dispatch and publishing.": "另一個 VS Code 視窗正在管理 Symphony。請在該視窗派送或發布。",
  "Wait for the current connection change to finish.": "請等待目前的連線變更完成。",
  "Connect to GitLab first.": "請先連線至 GitLab。",
  "Trust the VS Code workspace before running Codex or publishing.": "執行 Codex 或發布前，請先信任 VS Code 工作區。",
  "This issue is not eligible for dispatch.": "此 Issue 不符合派送條件。",
  "The issue is outside the current visible scope.": "此 Issue 不在目前可見的範圍內。",
  "Wait for the current issue operation to finish.": "請等待此 Issue 目前的操作完成。",
  "The Symphony session changed.": "Symphony 的連線工作階段已變更。",
  "GitLab did not confirm the requested label change.": "GitLab 未確認所要求的標籤變更。",
  "GitLab confirmed that the label was not changed.": "GitLab 確認標籤未變更，請重新確認後再試。",
  "The issue no longer meets the dispatch conditions.": "此 Issue 已不符合派送條件。",
  "The label change could not be confirmed. Refresh to check GitLab before trying again.": "無法確認標籤是否已變更。請重新整理並確認 GitLab 狀態後再試。",
  "Rebuild is available when a ready issue has a review against the previous default branch.": "當待派送 Issue 的審查基於舊的預設分支時，才能重建審查。",
  "The current review changed. Open it again before rebuilding.": "目前的審查已變更，請重新開啟後再重建。",
  "GitLab no longer authorizes the session.": "GitLab 已不再授權此工作階段。",
  "This issue does not have a local checkout yet.": "此 Issue 尚無本機工作目錄。",
  "Open the current review and confirm its commit before publishing.": "發布前請開啟目前的差異，並確認其 commit。",
  "There is no valid GitLab link for this item.": "此項目沒有有效的 GitLab 連結。",
  "Connect again to update the GitLab token.": "請重新連線以更新 GitLab 權杖。",
  "Dispatching was stopped.": "派送已停止。",
  "Run stopped.": "任務已停止。",
  "Marked ready for dispatch.": "已標記為待派送。",
  "Removed the ready label.": "已移除待派送標籤。",
  "Codex turn started.": "Codex 回合已開始。",
  "Codex turn completed.": "Codex 回合已完成。",
  "Set Symphony: Codex Executable to the absolute path of the native Codex executable.": "請將 Symphony：Codex 執行檔設為原生 Codex 執行檔的絕對路徑。",
  "Codex CLI was not found. Install it or set Symphony: Codex Executable.": "找不到 Codex CLI。請安裝它或設定 Symphony：Codex 執行檔。",
  "WORKFLOW.md must be a regular file inside the checkout.": "WORKFLOW.md 必須是工作目錄內的一般檔案。",
  "WORKFLOW.md exceeds 128 KiB.": "WORKFLOW.md 超過 128 KiB。",
  "Codex app-server stopped accepting input.": "Codex app-server 已停止接受輸入。",
  "Could not launch Codex app-server.": "無法啟動 Codex app-server。",
  "Codex app-server exited before the turn completed.": "Codex 回合完成前，app-server 已結束。",
  "Codex app-server returned invalid JSON.": "Codex app-server 回傳了無效的 JSON。",
  "Codex requested operator input or approval. Review the checkout and retry when ready.": "Codex 需要人工輸入或核准。請檢查工作目錄，準備好後重試。",
  "Codex rejected an app-server request. Check the CLI and sandbox configuration.": "Codex 拒絕了 app-server 請求。請檢查 CLI 與沙箱設定。",
  "Set up the Codex Windows sandbox before starting the issue.": "啟動 Issue 前，請先設定 Codex Windows 沙箱。",
  "Sign in to Codex CLI before starting the issue.": "啟動 Issue 前，請先登入 Codex CLI。",
  "Codex did not apply the required workspace sandbox and approval policy.": "Codex 未套用必要的工作區沙箱與核准設定。",
  "Disable external tools for the Codex session before dispatching.": "派送前請停用 Codex 工作階段的外部工具。",
  "Codex could not complete the turn because its connection was interrupted.": "Codex 連線中斷，無法完成此回合。",
  "Codex did not complete the turn. Review the checkout before retrying.": "Codex 未完成此回合。請先檢查工作目錄再重試。",
  "The Codex turn exceeded 30 minutes.": "Codex 回合已超過 30 分鐘。",
  "Enter the GitLab HTTPS base URL.": "請輸入 GitLab HTTPS 基底網址。",
  "Enter a GitLab HTTPS base URL without credentials or query parameters.": "請輸入不含認證資訊或查詢參數的 GitLab HTTPS 基底網址。",
  "Enter a GitLab HTTPS URL or a loopback HTTP URL.": "請輸入 GitLab HTTPS 網址，或使用 127.0.0.1 的本機 HTTP 網址。",
  "Enter a GitLab HTTPS URL or a 127.0.0.1 HTTP URL without credentials or query parameters.": "請輸入 HTTPS 或 127.0.0.1 HTTP 網址，且不要包含認證資訊或查詢參數。",
  "Enter a GitLab HTTP or HTTPS URL.": "請輸入 GitLab HTTP 或 HTTPS 基底網址。",
  "Enter a GitLab HTTP or HTTPS URL without credentials, query parameters or a fragment.": "請輸入不含認證資訊、查詢參數或片段的 GitLab HTTP 或 HTTPS 基底網址。",
  "Invalid GitLab repository URL.": "GitLab 儲存庫網址無效。",
  "Enter a valid GitLab Personal Access Token.": "請輸入有效的 GitLab 個人存取權杖。",
  "The project clone URL does not match the configured GitLab instance and project path.": "專案複製網址與設定的 GitLab 伺服器或專案路徑不符。",
  "GitLab TLS validation failed. Check the server certificate and the configured CA bundle.": "GitLab TLS 驗證失敗。請檢查伺服器憑證與 CA 憑證設定。",
  "Could not complete the GitLab request. Check the instance URL and connection.": "無法完成 GitLab 請求。請檢查伺服器網址與網路連線。",
  "GitLab redirected the request. Use its canonical HTTPS base URL.": "GitLab 重新導向了請求。請使用其正式 HTTPS 基底網址。",
  "GitLab redirected the request. Use its canonical base URL.": "GitLab 重新導向了請求。請使用其正式基底網址。",
  "GitLab returned an invalid JSON response.": "GitLab 回傳了無效的 JSON。",
  "GitLab returned an invalid page.": "GitLab 回傳了無效的資料頁。",
  "GitLab returned a non-advancing pagination cursor.": "GitLab 回傳了無法前進的分頁游標。",
  "The GitLab result exceeds the supported pagination limit.": "GitLab 結果超過支援的分頁數量。",
  "Use a Personal Access Token for your GitLab user account.": "請使用您自己 GitLab 帳戶的個人存取權杖。",
  "Invalid GitLab Group response.": "GitLab 群組回應無效。",
  "The project is outside the active Group or issues are disabled.": "此專案不在目前群組中，或其 Issue 功能已停用。",
  "GitLab returned an invalid branch head.": "GitLab 回傳了無效的分支 commit。",
  "Could not read Symphony local state.": "無法讀取 Symphony 本機狀態。",
  "Could not start the local command.": "無法啟動本機命令。",
  "Command output exceeded the supported size.": "命令輸出超過支援的大小。",
  "The local command failed.": "本機命令執行失敗。",
  "The Symphony working directory is outside its storage location.": "Symphony 工作目錄位於其儲存位置之外。",
  "Git was not found on the application PATH.": "在應用程式 PATH 中找不到 Git。",
  "Set a valid commit email in your GitLab profile before preparing a review.": "準備審查前，請在 GitLab 個人資料中設定有效的 commit 電子郵件。",
  "Invalid issue identifiers.": "Issue 識別碼無效。",
  "The issue checkout is outside its working directory.": "Issue 的工作目錄位於預期位置之外。",
  "The issue checkout metadata is invalid.": "Issue 工作目錄的中繼資料無效。",
  "The project needs a default branch before it can be dispatched.": "專案必須先設定預設分支才能派送。",
  "Git could not clone the project. Check repository access, the default branch and TLS settings.": "Git 無法複製專案。請檢查儲存庫權限、預設分支及 TLS 設定。",
  "Git returned an invalid base commit.": "Git 回傳了無效的基底 commit。",
  "The changes include Git LFS files. Review and publish these changes manually from the issue checkout.": "變更包含 Git LFS 檔案。請在 Issue 工作目錄中手動審查並發布。",
  "Git returned an invalid review tree.": "Git 回傳了無效的審查樹。",
  "Git returned an invalid review commit.": "Git 回傳了無效的審查 commit。",
  "Invalid review file reference.": "審查檔案參照無效。",
  "The review commit does not match the issue checkout.": "審查 commit 與 Issue 工作目錄不符。",
  "Invalid Symphony branch name.": "Symphony 分支名稱無效。",
  "The reviewed commit changed before publishing.": "審查的 commit 在發布前已變更。",
  "GitLab rejected or interrupted the push. Check branch rules, push permissions and the connection.": "GitLab 拒絕或中斷推送。請檢查分支規則、推送權限與連線。",
  "The GitLab account changed. Reconnect before publishing.": "GitLab 帳戶已變更，請重新連線後再發布。",
  "The project's default branch changed. Use Rebuild Review for New Default Branch before publishing.": "專案預設分支已變更。請先針對新的預設分支重建審查。",
  "GitLab returned a merge request that does not match the review.": "GitLab 回傳的合併請求與審查不符。",
  "The branch already has a merge request that does not match this draft review.": "此分支已有與目前審查不符的合併請求。",
  "The remote Symphony branch contains a different commit.": "遠端 Symphony 分支包含不同的 commit。",
  "GitLab cannot confirm the approved commit on the remote branch.": "GitLab 無法確認遠端分支上的已確認 commit。",
  "GitLab did not confirm the expected draft merge request.": "GitLab 未確認預期的草稿合併請求。",
  "GitLab cannot confirm the draft's source commit.": "GitLab 無法確認草稿的來源 commit。",
  "Publishing was interrupted. Review and retry to check the remote result.": "發布已中斷。請重新審查並重試，以確認遠端結果。",
  "Invalid input": "GitLab 或本機任務資料格式無效。",
  "Invalid GitLab user or project ID": "GitLab 使用者或專案 ID 無效。",
  "Invalid GitLab user ID": "GitLab 使用者 ID 無效。",
  "Invalid GitLab project ID": "GitLab 專案 ID 無效。",
};

export function translateDiagnostic(value: string): string {
  const localCommand = /^The local command failed\.(\r?\n[\s\S]*)$/.exec(value);
  if (localCommand) { return `本機命令執行失敗。${localCommand[1]}`; }
  const direct = diagnostics[value];
  if (direct) { return direct; }
  const issueLine = /^(\d+:\d+) (.+)$/.exec(value);
  if (issueLine?.[1] && issueLine[2]) { return `${issueLine[1]} ${translateDiagnostic(issueLine[2])}`; }
  const starting = /^Starting (\d+:\d+)\.$/.exec(value);
  if (starting?.[1]) { return `正在啟動 ${starting[1]}。`; }
  const http = /^GitLab returned HTTP (\d+) for ([^.]+)\.$/.exec(value);
  if (http?.[1] === "401") { return "GitLab 驗證失敗 (HTTP 401)。請確認個人存取權杖有效且尚未過期，再重新連線。"; }
  if (http?.[1] === "403" && (http[2] === "user" || http[2] === "groups")) {
    return "GitLab 拒絕存取 (HTTP 403)。請確認帳號權限及個人存取權杖的 api 範圍。";
  }
  if (http?.[1] && http[2]) { return `GitLab 的 ${http[2]} 請求回傳 HTTP ${http[1]}。`; }
  const operator = /^Codex requested operator action \(([^)]+)\)\.$/.exec(value);
  if (operator?.[1]) { return `Codex 需要人工操作（${operator[1]}）。`; }
  const timeout = /^Codex timed out during (.+)\.$/.exec(value);
  if (timeout?.[1]) { return `Codex 在 ${timeout[1]} 逾時。`; }
  const missing = /^Cannot find (.+)\.$/.exec(value);
  if (missing?.[1]) { return `找不到 ${missing[1]}。`; }
  const input = /^Invalid input at line (\d+), column (\d+)$/.exec(value);
  if (input?.[1] && input[2]) { return `輸入資料無效：第 ${input[1]} 行、第 ${input[2]} 欄。`; }
  if (value.startsWith("Invalid operation in phase ")) { return "目前任務狀態不允許此操作。"; }
  return value;
}

export interface DashboardEvent { at: string; text: string; }
export interface DashboardIssue {
  revision: string;
  key: string; project: string; iid: number; title: string; status: string; detail?: string;
  ready: boolean; phase?: Job["phase"]; busy: boolean; actions: string[];
}
export interface DashboardQuery { query: string; page: number; pendingPage: number; }
export const firstPage: DashboardQuery = { query: "", page: 1, pendingPage: 1 };
export const pageSize = 50;

export interface DashboardState extends DashboardQuery {
  scope?: string;
  executionRoot: View["executionRoot"];
  total: number; pages: number; pendingTotal: number; pendingPages: number;
  counts: { queued: number; running: number; review: number; attention: number };
  activeTasks?:DashboardIssue[];
  activeTask?: Pick<DashboardIssue, "key" | "iid" | "title" | "project" | "revision"> & { checkoutPath?: string };
  revision: string;
  connection?: { url: string; group: string; user: string; enabled: boolean };
  owner: boolean; trusted: boolean; hasSession: boolean; hasSnapshot: boolean; connecting: boolean; refreshing: boolean;
  management: View["management"]; recovering?: string; draining: boolean;
  lastSync?: number; activeIssue?: string; status?: string; issues: DashboardIssue[]; events: DashboardEvent[];
  pending: DashboardIssue[];
}

export const dashboardCommands: Record<string, string> = {
  task:"symphony.task", dispatch:"symphony.dispatch", workspaceSettings:"symphony.workspaceSettings", filterReady:"symphony.filterReady",
  connect: "symphony.connect", disconnect: "symphony.disconnect", start: "symphony.start", stop: "symphony.stop",
  refresh: "symphony.refresh", logs: "symphony.logs", settings: "symphony.settings", markReady: "symphony.markReady",
  selectExecutionRoot: "symphony.selectExecutionRoot", resetExecutionRoot: "symphony.resetExecutionRoot",
  unmarkReady: "symphony.unmarkReady", retry: "symphony.retry", rebuild: "symphony.rebuild", review: "symphony.review",
  reconcile: "symphony.reconcile",
  publish: "symphony.publish", openIssue: "symphony.openIssue", openWorkspace: "symphony.openWorkspace", openMr: "symphony.openMr",
  claimManagement: "symphony.claimManagement", checkManagement: "symphony.checkManagement",
  releaseManagement: "symphony.releaseManagement", confirmRecovery: "symphony.confirmRecovery",
};

export function dashboardActionAllowed(state: DashboardState, action: string, key?: string): boolean {
  if (!Object.hasOwn(dashboardCommands, action)) { return false; }
  if (key !== undefined) {
    if (typeof key !== "string" || !/^\d+:\d+$/.test(key) || key.length > 40) { return false; }
    if(action==="task"&&state.activeTasks?.some(row=>row.key===key&&row.actions.includes(action))) return true;
    if (action === "openWorkspace" && state.activeTask?.key === key && state.activeTask.checkoutPath) { return true; }
    const rows = action === "reconcile" ? state.pending : state.issues;
    return rows.some((issue) => issue.key === key && issue.actions.includes(action));
  }
  return globalActionAllowed(state, action);
}

function globalActionAllowed(state: DashboardState | View, action: string): boolean {
  switch (action) {
    case "claimManagement": return !state.owner && state.management !== "initializing" && state.management !== "waiting";
    case "checkManagement": return !state.owner && state.management === "waiting";
    case "releaseManagement": return state.owner && !state.draining;
    case "confirmRecovery": return state.owner && Boolean(state.recovering) && !state.draining;
    case "connect": return !state.recovering && state.owner && !state.connecting && !state.draining;
    case "disconnect": return !state.recovering && state.owner && Boolean(state.connection) && !state.connecting && !state.draining;
    case "start": return !state.recovering && state.owner && state.hasSession && state.trusted && !state.connection?.enabled && !state.connecting && !state.draining;
    case "stop": return state.owner && state.hasSession && Boolean(state.connection?.enabled) && !state.connecting && !state.draining;
    case "refresh": return state.hasSession && !state.connecting;
    case "resetExecutionRoot": return state.executionRoot?.source === "custom";
    case "workspaceSettings":return state.owner&&state.hasSession&&state.trusted;
    case "filterReady":return state.hasSession;
    case "selectExecutionRoot":
    case "logs":
    case "settings": return true;
    default: return false;
  }
}

export function actionRevision(view: View, key?: string): string {
  const record = key ? view.records[key] : undefined;
  return [view.sessionId, view.connection?.revision, view.management, view.connection?.enabled,
    key, key && view.snapshot?.issues.get(key)?.ready, record?.revision, record?.job.phase, record?.review?.sha].join("/");
}

export function currentAction(view: View, action: string, key: string | undefined, revision: unknown): boolean {
  if (!Object.hasOwn(dashboardCommands, action) || typeof revision !== "string" ||
    (key !== undefined && (typeof key !== "string" || key.length > 40 || !/^\d+:\d+$/.test(key))) ||
    revision !== actionRevision(view, key)) { return false; }
  if (key === undefined) { return globalActionAllowed(view, action); }
  if (action === "reconcile") { return pendingRow(view, key)?.actions.includes(action) ?? false; }
  const issue = view.snapshot?.issues.get(key);
  return Boolean(issue && issueModel(view, issue).actions.includes(action));
}

export function issueModel(view: View, issue: IssueSummary, redact: (value: string) => string = (value) => value): DashboardIssue {
    const record = view.records[issue.key];
    const limited = Boolean(record?.publicationRetryAt && record.publicationRetryAt > Date.now());
    const job = record?.job;
    const busy = view.busyIssues.includes(issue.key);
    const writable = !view.recovering && view.owner && view.hasSession && !view.connecting && !view.draining && !busy;
    const actions = ["openIssue"];
    if (view.trusted && view.owner && view.hasSession && !view.recovering) {
      actions.push("task");
      if(writable&&issue.ready&&(!job||job.phase==="paused"||job.phase==="noChanges")&&!record?.mr&&!record?.deleting) actions.push("dispatch");
    }
    if (writable) { actions.push(issue.ready ? "unmarkReady" : "markReady"); }
    if (record?.review) { actions.push("review"); }
    if (writable && view.trusted && issue.ready && (job?.phase === "blocked" || job?.phase === "retryWaiting")) { actions.push("retry"); }
    if (writable && view.trusted && !view.publishing && view.activeIssue !== issue.key && job?.phase === "review" && record?.review) {
      const branch = view.snapshot?.projects.get(issue.projectId)?.defaultBranch;
      if (record.publicationPending) { actions.push("reconcile"); }
      else if (issue.ready && branch && !record.mr) {
        if (!record.checkout?.worktree && branch !== record.review.target) { actions.push("rebuild"); }
        else if (!limited) { actions.push("publish"); }
      }
    }
    if (!record?.cleaned&&!record?.deleting&&(record?.checkout || (job && ["review", "published", "blocked", "retryWaiting"].includes(job.phase)))) { actions.push("openWorkspace"); }
    if (record?.mr) { actions.push("openMr"); }
    let status = job ? phaseText[job.phase] : issue.ready ? "待派送" : "尚未標記待派送";
    if (job?.phase === "queued" && !issue.ready) { status = "尚未標記待派送"; }
    if (record?.mr?.state === "closed") { status = "草稿 MR 已關閉"; }
    if (job?.phase === "review") {
      status = record?.publicationPending ? "發布結果待核對" : limited ? "GitLab 限流 · 等待重試" : "待審查";
    }
    return { key: issue.key, revision: actionRevision(view, issue.key), project: redact(view.snapshot?.projects.get(issue.projectId)?.path ?? String(issue.projectId)),
      iid: issue.iid, title: redact(issue.title), status,
      detail: limited
        ? `請於 ${new Date(record!.publicationRetryAt!).toLocaleString()} 後重新檢視差異並確認發布。`
        : job?.message && !record?.publicationRetryAt ? translateDiagnostic(redact(job.message)) : undefined,
      ready: issue.ready, phase: job?.phase, busy, actions };
}

/** A publication remains queryable even if its issue disappeared from the assigned list. */
function pendingRow(view: View, key: string, redact: (value: string) => string = value => value): DashboardIssue | undefined {
  const record = view.records[key];
  if (!view.connection || view.snapshot?.group.id !== view.connection.group.id ||
    !record?.publicationPending || !record.review || record.job.phase !== "review") { return undefined; }
  const [projectId, iid] = key.split(":").map(Number);
  const project = projectId && view.snapshot.reconciliationProjects.get(projectId);
  if (!project || !iid || iid < 1 || !Number.isSafeInteger(iid) || key !== `${projectId}:${iid}`) { return undefined; }
  const busy = view.busyIssues.includes(key);
  const enabled = view.owner && view.hasSession && view.trusted && !view.connecting && !view.publishing &&
    !view.draining && !view.recovering && !busy;
  return { key, iid, project: redact(project.path), title: "草稿 MR", ready: false, busy, revision: actionRevision(view, key),
    status: "發布結果待核對", detail: redact(`symphony/${view.connection.user.id}/${iid} → ${record.review.target} · ${record.review.sha}`),
    actions: enabled ? ["reconcile"] : [] };
}

export function pendingPublications(view: View, redact: (value: string) => string = value => value): DashboardIssue[] {
  const rows: DashboardIssue[] = [];
  for (const key of Object.keys(view.records)) {
    const row = pendingRow(view, key, redact);
    if (row) { rows.push(row); }
  }
  return rows;
}

function paginate<T>(rows: T[], requested: number) {
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.max(1, Math.min(requested, pages));
  return { page, pages, total: rows.length, rows: rows.slice((page - 1) * pageSize, page * pageSize) };
}

export function dashboardState(view: View, events: DashboardEvent[], redact: (value: string) => string = value => value,
  filter: DashboardQuery = firstPage): DashboardState {
  const counts = { queued: 0, running: 0, review: 0, attention: 0 };
  let active = view.activeIssue ? view.snapshot?.issues.get(view.activeIssue) : undefined;
  if (view.snapshot) {
    for (const issue of view.snapshot.issues.values()) {
      const phase = Object.hasOwn(view.records, issue.key) ? view.records[issue.key]?.job.phase : undefined;
      if (phase === "running" || phase==="waiting") { counts.running++; active ??= issue; }
      else if (phase === "review") { counts.review++; }
      else if (phase === "blocked") { counts.attention++; }
      else if (issue.ready && (!phase || phase === "queued" || phase === "retryWaiting")) { counts.queued++; }
    }
  }
  const activePath = active && view.records[active.key]?.checkout?.path;
  const activeTask = active ? { key: active.key, iid: active.iid, title: redact(active.title), revision: actionRevision(view, active.key),
    checkoutPath: activePath ? redact(activePath) : undefined,
    project: redact(view.snapshot?.projects.get(active.projectId)?.path ?? String(active.projectId)) } : undefined;
  const rows=view.snapshot?matchingIssues(view.snapshot,filter.query,redact):[];
  const page=paginate(view.readyOnly?rows.filter(i=>i.ready):rows,filter.page);
  const activeTasks=(view.activeKeys??[]).flatMap(key=>{
    const issue=view.snapshot?.issues.get(key);
    return issue?[issueModel(view,issue,redact)]:[];
  });
  const pending = paginate(pendingPublications(view, redact), filter.pendingPage);
  const issues = page.rows.map(issue => {
    const model = issueModel(view, issue, redact);
    // Reconciliation has an independent page. Never duplicate that command on an ordinary card.
    if (model.actions.includes("reconcile")) { model.actions = model.actions.filter(action => action !== "reconcile"); }
    return model;
  });
  const connection = view.connection ? { url: redact(view.connection.url), group: redact(view.connection.group.full_path),
    user: redact(view.connection.user.username), enabled: view.connection.enabled } : undefined;
  const root = view.executionRoot;
  const executionRoot: View["executionRoot"] = root?.path ? { source: root.source, path: redact(root.path) } : { source: "internal" };
  return { scope: view.sessionId, revision: actionRevision(view), executionRoot, connection, owner: view.owner, management: view.management, recovering: view.recovering, draining: view.draining,
    trusted: view.trusted, hasSession: view.hasSession, hasSnapshot: Boolean(view.snapshot), connecting: view.connecting,
    refreshing: view.refreshing, lastSync: view.lastSync, activeIssue: view.activeIssue, activeTask,activeTasks, counts,
    status: view.status ? translateDiagnostic(redact(view.status)) : undefined, issues, pending: pending.rows,
    query: redact(filter.query), page: page.page, pages: page.pages, total: page.total,
    pendingPage: pending.page, pendingPages: pending.pages, pendingTotal: pending.total,
    events: events.map(event => ({ ...event, text: redact(event.text) })) };
}
