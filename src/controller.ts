import { Tasks } from "./tasks";
import type { Preferences } from "./workflow";
import { IssueRunner } from "./issue-runner";
import { DispatchCoordinator, TaskScheduler } from "./dispatch-coordinator";
import { SessionManager, type Session } from "./session-manager";
import { RunStateStore, type RecordPatch } from "./run-state-store";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { transition, type Issue, type IssueSummary, type JobEvent, type Project } from "./core";
import { updateSnapshotIssue } from "./issue-index";
import { checkoutIdentity, Git, type Checkout, type Review } from "./git";
import type { ExecutionRoot } from "./execution-root";
import { GitLab, GitLabError, instanceUrl, type Group, type Snapshot } from "./gitlab";
import { Management, type ManagementState, type TransferExpectation, type TransferMode, type TransferResult } from "./management";
import type { Publication } from "./publish";
import { ReviewService, checkPublishDelay, type PublicationPreview } from "./review-service";
import { accountKey, Store, type Connection, type Records, type RunGuard } from "./storage";

const interval = 30_000;
export interface Settings { codex: string; caFile: string; verifyTls: boolean; }
export interface Secrets { get(key: string): Thenable<string | undefined>; store(key: string, value: string): Thenable<void>; delete(key: string): Thenable<void>; }

export interface View {
  executionRoot: ExecutionRoot;
  sessionId?: string;
  connection: Connection | null;
  owner: boolean;
  management: ManagementState;
  recovering?: string;
  recoveringCandidate?: boolean;
  draining: boolean;
  snapshot?: Snapshot;
  records: Records;
  status?: string;
  hasSession: boolean;
  connecting: boolean;
  refreshing: boolean;
  publishing: boolean;
  trusted: boolean;
  lastSync?: number;
  activeIssue?: string;
  activeKeys?:string[];
  readyOnly?:boolean;
  busyIssues: string[];
}

function message(error: unknown): string {
  if (error instanceof Error) { return error.message; }
  return typeof error === "string" ? error : "Symphony could not complete the operation.";
}

async function caBundle(file: string): Promise<string | undefined> {
  if (!file) { return undefined; }
  if (!path.isAbsolute(file)) { throw new Error("Use an absolute path for Symphony: GitLab CA File."); }
  return readFile(file, "utf8");
}

export class Controller {
  private readonly management: Management;
  private managementState: ManagementState = "initializing";
  private initialized = false;
  private ownerReady = false;
  private claiming = false;
  private claimFence?: Promise<void>;
  private managementRevision = 0;
  private draining = false;
  private pendingRelease?: Promise<void>;
  private directRelease?: Promise<void>;
  private readonly operations = new Set<Promise<unknown>>();
  readonly reviews: ReviewService;
  readonly tasks:Tasks;
  private readonly dispatch: DispatchCoordinator;
  private readonly sessions: SessionManager;
  private readonly state: RunStateStore;
  private get recovery(): RunGuard | null { return this.sessions.recovery; }
  private set recovery(value: RunGuard | null) { this.sessions.recovery = value; }
  private get failedWrite() { return this.state.failed; }
  private activityRun?: AbortController;
  private activitySet="";
  private activityPublication?: Promise<Publication>;
  private activityId = randomUUID();
  private session?: Session;
  private connection: Connection | null = null;
  private notice?: string;
  private timer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private readonly previews = new Map<string, PublicationPreview>();
  private polling?: Promise<void>;
  private configuring?: Promise<void>;
  private readonly closing = new AbortController();
  private readonly sensitive = new Set<string>();
  private closed = false;
  private reconciling = false;

  constructor(private readonly store: Store, private readonly secrets: Secrets, private readonly settings: () => Settings,
    private readonly trusted: () => boolean, private readonly changed: () => void, private readonly log: (message: string) => void,
    private readonly executionRoot: () => ExecutionRoot = () => ({ source: "internal" }),scope="", lockIdentity?: string, legacyScope="") {
    this.sessions = new SessionManager(store,secrets,scope,legacyScope);
    this.state = new RunStateStore(store, () => { this.schedulePublishRefresh(); changed(); });
    this.tasks=new Tasks(store,secrets,this.state,this.sessions,settings,s=>this.redact(s),changed);
    this.reviews = new ReviewService(this.state,cwd=>this.tasks.inUse(cwd));
    this.dispatch = new DispatchCoordinator((session) => this.session === session && this.management.owned && this.ownerReady &&
      !this.closed && !this.configuring && !this.draining && !this.recovery && !this.sessions.unsafeStop && !this.failedWrite && this.trusted(),
      changed, (error) => { this.notice = message(error); this.log(this.notice); });
    this.management = new Management(store, secrets, (mode, activity) => this.transfer(mode, activity),
      () => this.acquired(), () => this.changed(), lockIdentity ?? store.root);
  }

  readyOnly=false;
  view(): View {
    return { executionRoot: this.executionRoot(), sessionId: this.session?.id, connection: this.connection,
      owner: this.management.owned && this.ownerReady, management: this.draining ? "waiting" : this.managementState,
      recovering: this.management.owned && this.ownerReady ? this.recovery?.issue ?? (this.sessions.unsafeStop ? "派送設定" : this.failedWrite?.key) : undefined, draining: this.draining, snapshot: this.session?.snapshot,
      recoveringCandidate: Boolean(this.recovery?.snapshot),
      records: this.session?.records ?? {}, status: this.notice, hasSession: Boolean(this.session),
      connecting: Boolean(this.configuring), refreshing: Boolean(this.polling), publishing: Boolean(this.session?.publishing), trusted: this.trusted(),
      lastSync: this.session?.lastSync, readyOnly:this.readyOnly,activeKeys:[...(this.session?.runs?.keys()??[])], activeIssue: this.session?.active?.key,
      busyIssues: [...(this.session?.busyIssues ?? [])] };
  }

  redact(value: string): string {
    let result = value;
    for (const secret of this.sensitive) { if (secret) { result = result.split(secret).join("[已隱藏權杖]"); } }
    return result;
  }

  async init(): Promise<void> {
    this.recovery = await this.store.runGuard();
    await this.restore();
    this.managementState = await this.management.status();
    this.initialized = true;
    this.changed();
    if (this.managementState === "waiting") { this.watchRelease(); }
    this.schedule();
  }

  private async acquired(): Promise<void> {
    this.ownerReady = false;
    if (this.closed) { throw new Error("Symphony is closing."); }
    await this.releaseViewOnlySession();
    await this.polling?.catch(() => {});
    await this.releaseViewOnlySession();
    if (this.closed) { throw new Error("Symphony is closing."); }
    await this.sessions.acquire();
    await this.restore(true);
    if (this.closed) { throw new Error("Symphony is closing."); }
    this.ownerReady = true;
    this.managementState = "owner";
    this.changed();
  }

  private async restore(recoverOwner = false): Promise<void> {
    this.connection = await this.store.connection();
    if (this.connection) {
      const token = await this.secrets.get(accountKey(this.connection));
      if (token) {
        this.sensitive.add(token);
        try {
          const client = await this.gitLabClient(this.connection.url, token);
          this.session = await this.sessions.create(this.connection, client, recoverOwner);
          this.schedulePublishRefresh();
        } catch (error) { this.notice = message(error); }
      } else { this.notice = "Connect again to update the GitLab token."; }
    }
    this.changed();
  }

  private async gitLabClient(url: string, token: string): Promise<GitLab> {
    const base = instanceUrl(url);
    const settings = this.settings();
    const verify = base.protocol === "https:" && settings.verifyTls === true;
    const caFile = verify ? settings.caFile || undefined : undefined;
    const ca = caFile ? await caBundle(caFile) : undefined;
    return new GitLab(base.href, token, ca, undefined, { verify, caFile });
  }

  private requireOwner(allowDraining = false): void {
    if (this.closed) { throw new Error("Symphony is closing."); }
    if (!this.management.owned || !this.ownerReady) { throw new Error("請先在此視窗取得 Symphony 管理權。"); }
    if (this.draining && !allowDraining) { throw new Error("正在釋放管理權，請等待目前操作完成。"); }
    if (this.configuring) { throw new Error("Wait for the current connection change to finish."); }
    if (this.reconciling) { throw new Error("正在復原，請稍候。"); }
  }

  private async ownedOperation<T>(action: () => Promise<T>, allowDraining = false): Promise<T> {
    this.requireOwner(allowDraining);
    const operation = action();
    this.operations.add(operation);
    try { return await operation; } finally { this.operations.delete(operation); }
  }

  private requireSession(): Session {
    if (!this.session) { throw new Error("Connect to GitLab first."); }
    return this.session;
  }

  private requireTrust(): void {
    if (!this.trusted()) { throw new Error("Trust the VS Code workspace before running Codex or publishing."); }
  }

  async claimManagement(mode: TransferMode = "inspect", expected?: TransferExpectation): Promise<TransferResult> {
    if (this.closed) { throw new Error("Symphony is closing."); }
    if (!this.initialized) { throw new Error("Symphony 正在初始化，請稍後再試。"); }
    if (this.claiming) { throw new Error("正在取得管理權，請稍候。"); }
    if (this.management.owned && !this.ownerReady) { throw new Error("正在取得管理權，請稍候。"); }
    const awaitingRelease = this.managementState === "waiting";
    this.managementRevision++;
    this.claiming = true;
    let finishClaim!: () => void;
    const fence = new Promise<void>((resolve) => { finishClaim = resolve; });
    this.claimFence = fence;
    if (!this.management.owned) { this.managementState = "initializing"; this.changed(); }
    let result: TransferResult;
    try {
      result = await this.management.claim(mode, expected, awaitingRelease);
      if (result.kind === "acquired") { this.managementState = "owner"; this.changed(); }
      else if (result.kind === "waiting") { this.watchRelease(); }
      else { this.managementState = await this.management.status(); this.changed(); }
      return result;
    } catch (error) { this.managementState = await this.management.status(); this.changed(); throw error; }
    finally {
      this.claiming = false;
      finishClaim();
      if (this.claimFence === fence) { this.claimFence = undefined; }
      if (!this.closed && this.management.owned && this.ownerReady) {
        void this.refresh().catch((error) => { this.notice = message(error); this.changed(); });
      }
    }
  }

  async releaseManagement(mode: TransferMode = "inspect", expected?: TransferExpectation): Promise<TransferResult> {
    if (!this.management.owned || !this.ownerReady) { throw new Error("此視窗目前沒有管理權。"); }
    if (mode !== "inspect" && expected?.ownerId !== this.management.instanceId) { return { kind: "changed" }; }
    return this.management.withGate(() => this.transfer(mode, expected?.activity));
  }

  async checkManagement(): Promise<TransferResult> {
    if (!this.initialized || this.closed) { throw new Error("Symphony 正在初始化，請稍後再試。"); }
    const revision = this.managementRevision;
    const result = await this.management.check();
    if (this.closed || this.management.owned || this.claiming || revision !== this.managementRevision) { return { kind: "changed" }; }
    this.managementState = result.kind === "released" ? "available" : result.kind === "waiting" ? "waiting" : "other";
    this.changed();
    return result;
  }

  private activityToken(): string {
    const running = this.session?.active?.stop;
    const publishing = this.session?.publishing;
    const set=[...(this.session?.runs?.values()??[])].map(r=>r.id).join();
    if (set!==this.activitySet || running !== this.activityRun || publishing !== this.activityPublication) {
      this.activitySet=set;
      this.activityRun = running;
      this.activityPublication = publishing;
      this.activityId = randomUUID();
    }
    return this.activityId;
  }

  private watchRelease(): void {
    this.managementState = "waiting";
    this.changed();
    const check = async () => {
      if (this.closed || this.management.owned || this.managementState !== "waiting") { return; }
      const state = await this.management.status();
      if (this.closed || this.management.owned || this.managementState !== "waiting") { return; }
      if (state !== "waiting") { this.managementState = state; this.changed(); return; }
      const timer = setTimeout(() => { void check(); }, 2000);
      timer.unref();
    };
    const timer = setTimeout(() => { void check(); }, 2000);
    timer.unref();
  }

  private abortAll(reason:string) {
    const s=this.session;
    if(s?.runs) for(const task of s.runs.values()) task.stop.abort(new Error(reason));
    else s?.active?.stop.abort(new Error(reason));
  }
  private async transfer(mode: TransferMode | "status", expectedActivity?: string): Promise<TransferResult> {
    if (!this.management.owned || this.closed) { return { kind: "notOwner" }; }
    const running = Boolean(this.session?.active);
    const publishing = Boolean(this.session?.publishing);
    const activity = this.activityToken();
    if (mode === "status") {
      return { kind: this.draining ? "waiting" : "busy", running, publishing, ownerId: this.management.instanceId, activity };
    }
    if ((mode === "wait" || mode === "stop") && activity !== expectedActivity) { return { kind: "changed" }; }
    if (this.draining) {
      if (mode === "inspect" && running) {
        return { kind: "busy", running, publishing, ownerId: this.management.instanceId, activity };
      }
      if (mode === "stop") { this.abortAll("為移交管理權而停止任務。"); }
      return { kind: "waiting", running, publishing };
    }
    if (mode === "inspect" && (running || publishing)) {
      return { kind: "busy", running, publishing, ownerId: this.management.instanceId, activity };
    }
    this.draining = true;
    this.session?.pollAbort?.abort(new Error("正在釋放管理權。"));
    if (mode === "stop") { this.abortAll("為移交管理權而停止任務。"); }
    this.changed();
    if (mode === "inspect") {
      const release = this.finishRelease();
      this.directRelease = release;
      try { await release; return { kind: "released" }; }
      catch (error) {
        this.notice = message(error);
        this.log(this.notice);
        this.draining = false;
        this.changed();
        throw error;
      } finally { if (this.directRelease === release) { this.directRelease = undefined; } }
    }
    const pending = (async () => {
      await this.quiesce();
      for (let attempt = 0; attempt < 120 && !this.closed; attempt++) {
        try { await this.management.withGate(() => this.finishRelease()); return; }
        catch (error) {
          if (!message(error).includes("另一個視窗正在取得或釋放管理權")) { throw error; }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      if (!this.closed) { throw new Error("無法釋放管理權，請稍後再試。"); }
    })().catch((error) => {
      this.notice = message(error);
      this.log(this.notice);
      this.draining = false;
      this.changed();
    }).finally(() => { if (this.pendingRelease === pending) { this.pendingRelease = undefined; } });
    this.pendingRelease = pending;
    return { kind: "waiting", running, publishing };
  }

  private async quiesce(): Promise<void> {
    while (this.operations.size) { await Promise.allSettled([...this.operations]); }
    await this.polling?.catch(() => {});
    const session = this.session;
    if (session) { await Promise.allSettled([session.active?.done,...[...(session.runs?.values()??[])].map(r=>r.done), session.publishing, ...session.labelUpdates.values()]); }
    // Retrying a state write cannot prove that a Codex process actually stopped.
    // A guard left by the runner must survive the transfer until explicit recovery.
    await this.state.retry();
    this.recovery = await this.store.runGuard();
  }

  private async finishRelease(): Promise<void> {
    await this.quiesce();
    try {
      await this.management.releaseOwned(() => this.sessions.release());
    } catch (error) {
      if (this.management.owned && this.connection?.enabled) {
        try { await this.store.saveDispatchLease(true); }
        catch {
          this.connection.enabled = false;
          this.sessions.unsafeStop = true;
        }
      }
      throw error;
    }
    this.ownerReady = false;
    await this.releaseViewOnlySession();
    this.draining = false;
    this.managementState = "available";
    await this.restore();
    this.changed();
  }

  private recoveryGit(guard: RunGuard, records?: Records): Git {
    const git = this.session && accountKey(this.session.connection) === guard.account
      ? this.session.git
      : new Git(path.join(this.store.accountDirectory(guard.account), "workspaces"),undefined,false,path.join(this.store.root,"v2","accounts",guard.account,"workspaces"));
    if (records) {
      git.worktrees.configureRecords(() => records, updated => this.store.saveRecordsForAccount(guard.account,updated));
    }
    return git;
  }

  private async recoverSnapshot(guard: RunGuard, records: Records): Promise<void> {
    const checkpoint = guard.snapshot;
    const record = records[guard.issue];
    // A completed state write wins over a leftover guard, including on a second recovery.
    if (!checkpoint?.review || !record || record.job.phase !== "running") { return; }
    if (record.revision !== checkpoint.revision) { throw new Error("審查快照與任務版本不符，請核對本機資料。"); }
    const [projectId, iid] = guard.issue.split(":").map(Number);
    const git = this.recoveryGit(guard,records);
    try {
      const checkout = await git.existing({ projectId: projectId!, iid: iid! }, record.checkout);
      if (!checkout || checkoutIdentity(checkout) !== checkpoint.checkout) { return; }
      await git.restoreReview(checkout, checkpoint.review, this.closing.signal);
    } catch (error) {
      this.closing.signal.throwIfAborted();
      this.log(`${guard.issue} 無法驗證審查快照：${message(error)}`);
      return;
    }
    record.review = checkpoint.review;
    record.job = transition(record.job, { type: "readyForReview" });
    record.revision = checkpoint.revision + 1;
  }

  async confirmRecovery(): Promise<void> {
    return this.ownedOperation(async () => {
      if (this.session?.active || this.session?.publishing || this.operations.size) { throw new Error("請等待目前操作完成。"); }
      this.reconciling = true;
      try {
        this.session?.pollAbort?.abort(new Error("正在復原。"));
        await this.polling?.catch(() => {});
        await this.state.retry();
        if (this.session) { await this.state.recoverPublications(this.session); }
        const guard = this.recovery;
        if (guard) {
          const records = await this.store.recordsForAccount(guard.account);
          const guards=await this.store.runGuards();
          for(const current of guards) {
            if(current.account!==guard.account) throw new Error("復原帳號不符。");
            await this.recoverSnapshot(current, records);
          }
          for (const record of Object.values(records)) {
            if (record.job.phase === "running" || record.job.phase==="waiting") {
              record.revision = (record.revision ?? 0) + 1;
              record.job = transition(record.job, { type: "runFailed", transient: false, now: Date.now(),
                message: "任務中斷，未能確認完整審查版本。已保留工作目錄，請檢查後手動重試。" });
            }
          }
          await this.store.saveRecordsForAccount(guard.account, records);
          await this.store.saveRunGuard(null);
          if (this.session && accountKey(this.session.connection) === guard.account) { this.session.records = records; }
          this.recovery = null;
        }
        await this.sessions.confirmStop(this.connection);
      } finally { this.reconciling = false; this.changed(); }
      await this.refresh();
    });
  }

  async listGroups(url: string, token: string, signal: AbortSignal): Promise<Group[]> {
    this.requireOwner();
    if (this.failedWrite || this.sessions.unsafeStop || this.recovery) { throw new Error("請先完成復原。"); }
    const active = AbortSignal.any([this.closing.signal, signal]);
    const client = await this.gitLabClient(url, token);
    active.throwIfAborted();
    // The groups endpoint alone can also return public results for anonymous requests.
    await client.user(active);
    return client.listGroups(active);
  }

  async connect(url: string, groupIdOrPath: number | string, token: string): Promise<void> {
    return this.ownedOperation(() => this.connectOwned(url, groupIdOrPath, token));
  }

  private async saveLogin(connection: Connection, token: string): Promise<void> {
    // Groups on the same server share a secret for each account.
    const key = accountKey(connection);
    const previous = await this.secrets.get(key);
    if (previous === token) { return this.store.saveConnection(connection); }
    await this.secrets.store(key, token);
    try { await this.store.saveConnection(connection); }
    catch (error) {
      if (previous === undefined) { await this.secrets.delete(key); }
      else { await this.secrets.store(key, previous); }
      throw error;
    }
  }

  private async connectOwned(url: string, groupIdOrPath: number | string, token: string): Promise<void> {
    this.requireOwner();
    if (this.failedWrite || this.sessions.unsafeStop || this.recovery) { throw new Error("請先完成復原。"); }
    this.sensitive.add(token);
    const connectionChange = (async () => {
      const client = await this.gitLabClient(url, token);
      const verification = AbortSignal.any([this.closing.signal, AbortSignal.timeout(45_000)]);
      const user = await client.user(verification);
      const group = await client.group(groupIdOrPath, verification);
      if (this.closed) { return; }
      const connection: Connection = { url: client.base.href, user, group, enabled: false, revision: randomUUID() };
      const oldConnection = this.connection;
      await this.endConnection();
      let session: Session;
      try {
        session = await this.sessions.create(connection, client, true);
        await this.sessions.release();
        await this.saveLogin(connection, token);
      } catch (error) {
        if (oldConnection && !this.closed) { await this.restore(true); }
        throw error;
      }
      this.connection = connection;
      this.session = session;
      this.schedulePublishRefresh();
      this.notice = undefined;
      if (oldConnection && accountKey(oldConnection) !== accountKey(connection)) {
        try { await this.secrets.delete(accountKey(oldConnection)); }
        catch { this.log("已連線至 GitLab，但無法清除舊帳號的個人存取權杖。"); }
      }
    })();
    this.configuring = connectionChange;
    this.changed();
    try { await connectionChange; } finally { this.configuring = undefined; this.changed(); }
    await this.refresh();
  }

  async disconnect(): Promise<void> {
    return this.ownedOperation(() => this.disconnectOwned());
  }

  private async disconnectOwned(): Promise<void> {
    this.requireOwner();
    if (this.failedWrite || this.sessions.unsafeStop || this.recovery) { throw new Error("請先完成復原。"); }
    const connectionChange = (async () => {
      await this.endConnection();
      const old = this.connection;
      await this.store.saveConnection(null);
      await this.sessions.release();
      this.connection = null;
      this.notice = undefined;
      if (old) { await this.secrets.delete(accountKey(old)); }
    })();
    this.configuring = connectionChange;
    this.changed();
    try { await connectionChange; } finally { this.configuring = undefined; this.changed(); }
  }

  private async endConnection(): Promise<void> {
    const session = this.session;
    if (session) {
      if (session.publishing || session.busyIssues.size) { throw new Error("Wait for the current issue operation to finish."); }
      await this.sessions.settled();
      if (session.connection.enabled) { await this.sessions.setEnabled(session, false); }
    }
    await this.releaseSession();
    if (this.failedWrite || this.sessions.unsafeStop || this.recovery) { throw new Error("請先完成復原。"); }
  }

  private async releaseSession(): Promise<void> {
    this.previews.clear();
    clearTimeout(this.retryTimer);
    const session = this.session;
    this.session = undefined;
    if (session) {
      session.lifetime.abort(new Error("The Symphony session changed."));
      await Promise.allSettled([session.active?.done,...[...(session.runs?.values()??[])].map(r=>r.done), session.publishing, this.polling, ...session.labelUpdates.values()]);
      await this.sessions.settled();
      await this.state.settled();
    }
  }

  async setEnabled(enabled: boolean): Promise<void> {
    return this.ownedOperation(() => this.setEnabledOwned(enabled));
  }

  private async setEnabledOwned(enabled: boolean): Promise<void> {
    this.requireOwner();
    if (enabled) { this.requireTrust(); }
    const session = this.requireSession();
    if (enabled && (this.recovery || this.failedWrite || this.sessions.unsafeStop)) { throw new Error("請先完成復原。"); }
    if(!enabled) session.stopping=true;
    const saving = this.sessions.setEnabled(session, enabled);
    this.changed();
    try {
      await saving;
      if(!enabled) {
        await Promise.all([...session.runs.values()].map(run=>run.done));
        for(const [key,record] of Object.entries(session.records)) {
          if(record.manual && ["queued","retryWaiting"].includes(record.job.phase)) await this.move(session,key,{type:"interrupt"});
        }
      }
    } finally { if(!enabled) session.stopping=false;this.changed(); }
    if (enabled) { await this.refresh(); }
  }

  async retry(key: string): Promise<void> {
    return this.ownedOperation(() => this.retryOwned(key));
  }

  private async retryOwned(key: string): Promise<void> {
    this.requireOwner();
    this.requireTrust();
    const session = this.requireSession();
    if (session.busyIssues.has(key)) { throw new Error("Wait for the current issue operation to finish."); }
    if (!session.snapshot?.issues.get(key)?.ready) { throw new Error("This issue is not eligible for dispatch."); }
    if(session.records[key]?.manual && !session.records[key]?.legacy) {
      await this.enqueue(key,session.records[key]?.target,(await this.tasks.data(session,key)).prompt);
      return;
    }
    await this.move(session, key, { type: "retry" });
    await this.refresh();
  }

  async setReady(key: string, ready: boolean): Promise<void> {
    return this.ownedOperation(() => this.setReadyOwned(key, ready));
  }

  private async setReadyOwned(key: string, ready: boolean): Promise<void> {
    this.requireOwner();
    const session = this.requireSession();
    const issue = session.snapshot?.issues.get(key);
    if (!issue) { throw new Error("The issue is outside the current visible scope."); }
    if (session.busyIssues.has(key)) { throw new Error("Wait for the current issue operation to finish."); }
    session.busyIssues.add(key);
    session.updateVersion++;
    session.pollAbort?.abort(new Error("The issue data is being updated."));
    const syncVersion = session.syncVersion;
    let sent = false;
    const update = (async () => {
      const verified = await session.client.verifyIssue(session.connection.group.id, session.connection.user.id,
        issue, session.lifetime.signal, false);
      session.lifetime.signal.throwIfAborted();
      if (this.session !== session) { throw new Error("The Symphony session changed."); }
      sent = true;
      const updated = await session.client.setReady(session.connection.user.id, verified.issue, ready, session.lifetime.signal);
      session.lifetime.signal.throwIfAborted();
      if (this.session !== session) { throw new Error("The Symphony session changed."); }
      if (updated && updated.ready !== ready) { throw new Error("GitLab did not confirm the requested label change."); }
      if (session.snapshot) { updateSnapshotIssue(session.snapshot, key, updated); }
      if ((!ready || !updated)) {
        session.runs.get(key)?.stop.abort(new Error("The issue no longer meets the dispatch conditions."));
      }
      this.log(`${key} ${ready ? "Marked ready for dispatch." : "Removed the ready label."}`);
    })();
    session.labelUpdates.set(key, update);
    this.changed();
    let failure: unknown;
    try { await update; } catch (error) { failure = error; }
    finally {
      session.labelUpdates.delete(key);
      session.busyIssues.delete(key);
      this.changed();
    }
    if (this.session === session) {
      await this.polling?.catch(() => {});
      await this.refresh();
    }
    if (failure) {
      if (sent && (!(failure instanceof GitLabError) || failure.transient)) {
        if (this.session === session && session.syncVersion > syncVersion) {
          const actual = session.snapshot?.issues.get(key);
          if (actual && actual.ready === ready) { return; }
          if (actual) { throw new Error("GitLab confirmed that the label was not changed."); }
          throw new Error("The issue is outside the current visible scope.");
        }
        throw new Error("The label change could not be confirmed. Refresh to check GitLab before trying again.");
      }
      throw failure;
    }
  }

  async rebuildReview(key: string): Promise<void> {
    return this.ownedOperation(() => this.rebuildReviewOwned(key));
  }

  private async rebuildReviewOwned(key: string): Promise<void> {
    this.requireOwner();
    this.requireTrust();
    if (this.recovery || this.failedWrite || this.sessions.unsafeStop) { throw new Error("請先完成復原。"); }
    const initial = this.requireSession();
    if (initial.runs.has(key) || initial.busyIssues.has(key)) { throw new Error("Wait for the current issue operation to finish."); }
    const { session, project, issue, review } = await this.visibleIssue(key);
    if (!issue.ready || !review || session.records[key]?.checkout?.worktree || session.records[key]?.publicationPending || !project.defaultBranch || project.defaultBranch === review.target) {
      throw new Error("Rebuild is available when a ready issue has a review against the previous default branch.");
    }
    const branch = `symphony/${session.connection.user.id}/${issue.iid}`;
    await session.client.verifyDispatchBranch(project, branch, session.lifetime.signal);
    if (this.session !== session || session.publishing || session.busyIssues.has(key) || session.records[key]?.review !== review) {
      throw new Error("The current review changed. Open it again before rebuilding.");
    }
    const record = session.records[key]!;
    await this.move(session, key, { type: "rebuild" }, { review: undefined, publicationRetryAt: undefined,
      history: [...(record.history ?? []), review] });
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (!this.initialized || this.closed || this.reconciling || this.claiming || this.configuring || (this.draining && this.management.owned)) { return; }
    if (this.polling) { return this.polling; }
    const polling = this.poll();
    this.polling = polling;
    this.changed();
    try { await polling; } finally { if (this.polling === polling) { this.polling = undefined; this.changed(); } }
  }

  private schedule(): void {
    if (!this.closed) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        if(this.session?.prefs?.poll===0&&this.management.owned) {
          const s=this.session;
          if(s.pausedQuota && s.pausedQuota<=Date.now() && this.trusted() && this.ownerReady && !this.draining) {
            s.pausedQuota=Date.now()+300000;
            void this.tasks.check(s).then(()=>this.dispatchReady(s)).catch(e=>this.log(message(e)));
          }
          this.schedule();return;
        }
        void this.refresh().catch((error) => { this.notice = message(error); this.changed(); }).finally(() => this.schedule());
      }, this.session?.prefs?.poll ? this.session.prefs.poll*1000 : interval);
      this.timer.unref();
    }
  }

  private async poll(): Promise<void> {
    if (!this.management.owned) {
      const state = await this.management.status();
      if (this.claiming || this.management.owned) { return; }
      if (state === "waiting" && this.managementState !== "waiting") { this.watchRelease(); }
      else { this.managementState = state; }
      const actual = await this.store.connection();
      if (this.claiming || this.management.owned) { return; }
      if (JSON.stringify(actual) !== JSON.stringify(this.connection)) {
        await this.releaseViewOnlySession();
        if (this.claiming || this.management.owned) { return; }
        await this.restore(false);
      }
    }
    const session = this.session;
    if (!session || session.nextPoll > Date.now() || this.closed || session.labelUpdates.size) { return; }
    const pollAbort = new AbortController();
    session.pollAbort = pollAbort;
    const signal = AbortSignal.any([session.lifetime.signal, pollAbort.signal]);
    const updateVersion = session.updateVersion;
    try {
      const snapshot = await session.client.snapshot(session.connection.group.id, session.connection.user.id, signal,session.prefs?.selected);
      signal.throwIfAborted();
      if (!this.management.owned) { session.records = await this.store.records(session.connection); }
      if (this.session !== session || session.updateVersion !== updateVersion) { return; }
      session.snapshot = snapshot;
      session.lastSync = Date.now();
      session.syncVersion++;
      session.failures = 0;
      session.nextPoll = 0;
      this.notice = undefined;
      if (this.management.owned && this.ownerReady && session.runs) {
        for(const run of session.runs.values()) if(!snapshot.issues.get(run.key)?.ready) run.stop.abort(new Error("已失去派工資格。"));
        await this.dispatchReady(session);
        await this.track(session,signal);
      }
    } catch (error) {
      if (signal.aborted || this.session !== session || session.updateVersion !== updateVersion) { return; }
      session.failures++;
      session.nextPoll = Date.now() + Math.max(Math.min(interval * 2 ** (session.failures - 1), 300_000),
        error instanceof GitLabError ? error.retryAfter ?? 0 : 0);
      if (error instanceof GitLabError && (error.status === 401 || (error.resource === "groups" && error.unavailable))) {
        session.snapshot = undefined;
        this.abortAll("GitLab no longer authorizes the session.");
        if (this.management.owned && this.ownerReady && session.connection.enabled) {
          await this.sessions.setEnabled(session, false);
        }
      }
      this.notice = message(error);
      this.log(this.notice);
    } finally { if (session.pollAbort === pollAbort) { session.pollAbort = undefined; } this.changed(); }
  }

  private async releaseViewOnlySession(): Promise<void> {
    this.previews.clear();
    clearTimeout(this.retryTimer);
    this.session?.lifetime.abort(new Error("The Symphony session changed."));
    this.session = undefined;
  }

  private move(session: Session, key: string, event: JobEvent | JobEvent[], extra?: RecordPatch): Promise<void> {
    return this.state.move(session, key, event, extra);
  }

  private async dispatchReady(session:Session) {
    if(this.session!==session||!this.management.owned||!this.ownerReady||!this.trusted()||this.configuring||
      this.closed||this.reconciling||this.draining||this.recovery||this.failedWrite||this.sessions.unsafeStop||session.failures) return;
    // launch reserves synchronously. Fill this batch before any reservation yields.
    const batch=TaskScheduler.plan(session,Date.now()).map(issue=>{
      const launch=this.launch(session,issue);
      void session.runs.get(issue.key)?.done.then(()=>this.dispatchReady(session)).catch(e=>this.log(message(e)));
      return launch;
    });
    await Promise.all(batch);
  }

  private launch(session: Session, issue: IssueSummary): Promise<void> {
    return this.dispatch.launch(session, issue, (signal, id) => this.runIssue(session, issue, signal, id));
  }

  private runIssue(session: Session, issue: IssueSummary, signal: AbortSignal, id?: string): Promise<void> {
    const runner = new IssueRunner(this.store, this.state, this.settings, this.log, guard => { this.recovery = guard; },this.tasks);
    return runner.runIssue(session, issue, signal, id, this.executionRoot().path);
  }

  workspace(allowDraining=false):Session {
    this.requireOwner(allowDraining);
    this.requireTrust();
    if(this.recovery||this.failedWrite||this.sessions.unsafeStop) throw new Error("請先完成復原。");
    return this.requireSession();
  }
  async resumeQueue(expected:Session) {
    if(this.workspace()===expected)await this.dispatchReady(expected);
  }
  async configure(prefs:Preferences,revision:number) {
    await this.ownedOperation(async()=>{
      const s=this.workspace();
      await this.tasks.configure(s,prefs,revision);
      s.updateVersion++;
      this.previews.clear();
      s.pollAbort?.abort();
      for(const run of s.runs.values()) if(prefs.selected&&!prefs.selected.includes(Number(run.key.split(":")[0]))) run.stop.abort();
      await this.polling?.catch(()=>{});
      clearTimeout(this.timer);
      this.schedule();
    });
    await this.refresh();
  }
  async exclusive<T>(key:string,operation:(session:Session)=>Promise<T>) {
    return this.ownedOperation(async()=>{
      const s=this.workspace();
      if(s.stopping||s.busyIssues.has(key)||s.runs.has(key)) throw new Error("任務使用中，請先停止或稍後再試。");
      if(s.records[key]?.groupId && s.records[key]?.groupId!==s.connection.group.id) throw new Error("請切回建立任務的群組。");
      if(!s.snapshot?.issues.has(key)&&!s.records[key]) throw new Error("找不到任務。");
      s.busyIssues.add(key);
      this.previews.delete(key);
      this.changed();
      try { return await operation(s); }
      finally { s.busyIssues.delete(key);this.changed(); }
    });
  }
  async enqueue(key:string,target?:string,text?:string) {
    const s=this.workspace();
    await this.exclusive(key,current=>this.tasks.enqueue(current,key,target,text));
    await this.dispatchReady(s);
  }
  async interrupt(key:string) {
    const s=this.workspace();
    const active=s.runs.get(key);
    if(active) {active.stop.abort(new Error("使用者已中斷。"));await active.done;}
    else if(["queued","retryWaiting"].includes(s.records[key]?.job.phase??"")) await this.exclusive(key,current=>this.move(current,key,{type:"interrupt"}));
  }
  private async track(s:Session,signal:AbortSignal) {
    if(!this.trusted()||this.draining||this.recovery||this.failedWrite||this.sessions.unsafeStop) return;
    if(s.pausedQuota && s.pausedQuota<=Date.now()) {
      s.pausedQuota=Date.now()+300000;
      await this.tasks.check(s).then(()=>this.dispatchReady(s)).catch(e=>this.log(message(e)));
    }
    for(const [key,r] of Object.entries(s.records)) {
      if(!r.mr||r.groupId && r.groupId!==s.connection.group.id||!r.checkout?.worktree||r.cleaned||s.busyIssues.has(key)||!s.snapshot?.projects.has(r.checkout.worktree.projectId)) continue;
      if(r.mergedAt&&(!s.prefs.autoClean||r.restored||Date.now()-r.mergedAt<s.prefs.days*86400000)) continue;
      signal.throwIfAborted();
      s.busyIssues.add(key);
      try {
        const mr=await this.tasks.match(s,key);
        const mergedAt=mr.state==="merged"?Date.parse(mr.merged_at??""):undefined;
        if(mr.state!==r.mr.state||mergedAt&&!r.mergedAt) {
          await this.move(s,key,mergedAt && r.job.phase==="published"?{type:"merged"}:[],{mr:{...r.mr,state:mr.state},mergedAt});
        }
        if(mergedAt && s.prefs.autoClean && !r.restored && Date.now()-mergedAt>=s.prefs.days*86400000 && !signal.aborted){
          await this.tasks.remove(s,key,"auto",await this.tasks.inspect(s,key));
        }
      } catch(e) {
        if(e instanceof GitLabError&&e.status===429) throw e;
        this.log(key+" "+message(e));
      } finally {s.busyIssues.delete(key);}
    }
  }
  async visibleIssue(key: string): Promise<{ session: Session; checkout: Checkout; project: Project; issue: Issue; review?: Review }> {
    const session = this.requireSession();
    const issue = session.snapshot?.issues.get(key);
    if (!issue) { throw new Error("The issue is outside the current visible scope."); }
    const verified = await session.client.verifyIssue(session.connection.group.id, session.connection.user.id, issue, session.lifetime.signal, false);
    const record=session.records[key];
    const checkout = await session.git.existing(verified.issue, record?.checkout,record?.legacy);
    session.lifetime.signal.throwIfAborted();
    if (!checkout) { throw new Error("This issue does not have a local checkout yet."); }
    return { session, project: verified.project, issue: verified.issue, checkout, review: session.records[key]?.review };
  }

  private schedulePublishRefresh(): void {
    clearTimeout(this.retryTimer);
    if (this.closed || !this.session?.managing) { return; }
    const now = Date.now();
    let next = Infinity;
    for (const record of Object.values(this.session.records)) {
      if (record.publicationRetryAt && record.publicationRetryAt > now) { next = Math.min(next, record.publicationRetryAt); }
    }
    if (Number.isFinite(next)) {
      this.retryTimer = setTimeout(() => { this.schedulePublishRefresh(); this.changed(); }, Math.min(next - now, 2147483647));
    }
  }

  private publicationSession(key: string): Session {
    this.requireOwner();
    this.requireTrust();
    const session = this.requireSession();
    if (session.runs.has(key) || session.publishing || session.busyIssues.has(key) || this.failedWrite ||
        this.recovery || this.sessions.unsafeStop) { throw new Error("Wait for the current issue operation to finish."); }
    return session;
  }

  private async preparePreview(session: Session, key: string, expected?: PublicationPreview) {
    const record = session.records[key];
    if (record) { checkPublishDelay(record); }
    if (expected && this.previews.get(key) !== expected) { throw new Error("請重新開啟發布摘要。"); }
    try {
      if ((await session.client.user(session.lifetime.signal)).id !== session.connection.user.id) {
        throw new Error("GitLab 帳號已變更，請重新連線。");
      }
      const current = await this.visibleIssue(key);
      if (current.session !== session || current.issue.key !== key || !current.review) { throw new Error("請重新開啟目前審查。"); }
      if(current.checkout.worktree) await this.tasks.data(session,key);
      const preview = await this.reviews.preview(session, current.checkout, current.issue, current.project);
      this.requireOwner();
      this.requireTrust();
      if (this.session !== session || session.records[key] !== record || this.failedWrite || this.recovery || this.sessions.unsafeStop ||
          (expected && (this.previews.get(key) !== expected || preview.identity !== expected.identity || preview.summary !== expected.summary))) {
        throw new Error("發布摘要已失效，請重新檢視。");
      }
      return { ...current, review: current.review, preview };
    } catch (error) {
      if (error instanceof GitLabError && error.status === 429 && record?.job.phase === "review" &&
          !record.publicationPending && session.records[key] === record) {
        await this.state.move(session, key, [], { publicationRetryAt: Date.now() + (error.retryAfter ?? 30_000) });
        checkPublishDelay(session.records[key]!);
      }
      throw error;
    }
  }

  async previewPublication(key: string): Promise<PublicationPreview> {
    return this.ownedOperation(async () => {
      const session = this.publicationSession(key);
      const { preview } = await this.preparePreview(session, key);
      this.publicationSession(key);
      this.previews.set(key, preview);
      return preview;
    });
  }

  discardPreview(preview: PublicationPreview): void {
    if (this.previews.get(preview.key) === preview) { this.previews.delete(preview.key); }
  }

  async validatePublicationPreview(preview: PublicationPreview): Promise<void> {
    return this.ownedOperation(async () => {
      try {
        const session = this.publicationSession(preview.key);
        await this.preparePreview(session, preview.key, preview);
        this.publicationSession(preview.key);
      } catch (error) {
        this.discardPreview(preview);
        throw error;
      }
    });
  }

  async reconcile(key: string): Promise<Publication> {
    return this.ownedOperation(() => this.publishOwned(key, { reconcile: true }));
  }

  async publish(key: string, preview: PublicationPreview): Promise<Publication> {
    return this.ownedOperation(() => this.publishOwned(key, { preview }));
  }

  private async publishOwned(key: string, action: { reconcile: true } | { preview: PublicationPreview }): Promise<Publication> {
    const session = this.publicationSession(key);
    session.busyIssues.add(key);
    const publishing = (async () => {
      if ("reconcile" in action) { return this.reviews.reconcile(session, key, session.records[key]?.review?.sha ?? ""); }
      const { preview } = action;
      if (!preview || preview.key !== key || this.previews.get(key) !== preview) { throw new Error("請重新開啟發布摘要。"); }
      try {
        const current = await this.preparePreview(session, key, preview);
        if (this.previews.get(key) !== preview) { throw new Error("發布摘要已失效。"); }
        return this.reviews.publish(session, current.checkout, current.issue, current.review, preview);
      } finally {
        this.discardPreview(preview);
      }
    })();
    session.publishing = publishing;
    this.changed();
    try { return await publishing; } finally { session.publishing = undefined; session.busyIssues.delete(key); this.changed(); }
  }

  async link(key: string, mr: boolean): Promise<string> {
    const session = this.requireSession();
    const issue = session.snapshot?.issues.get(key);
    if (!issue) { throw new Error("The issue is outside the current visible scope."); }
    await session.client.verifyIssue(session.connection.group.id, session.connection.user.id, issue, session.lifetime.signal, false);
    session.lifetime.signal.throwIfAborted();
    const raw = mr ? session.records[key]?.mr?.url : issue.webUrl;
    const url = raw && session.client.safeLink(raw);
    if (!url) { throw new Error("There is no valid GitLab link for this item."); }
    return url;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.closing.abort(new Error("Symphony is closing."));
    clearTimeout(this.timer);
    clearTimeout(this.retryTimer);
    this.session?.pollAbort?.abort(new Error("Symphony is closing."));
    await this.claimFence;
    await this.directRelease?.catch(() => {});
    await this.configuring?.catch(() => {});
    this.abortAll("Symphony is closing.");
    await this.pendingRelease?.catch(() => {});
    await this.session?.publishing?.catch(() => {});
    await this.releaseSession();
    await Promise.allSettled([...this.operations, this.pendingRelease]);
    await this.management.close(this.ownerReady && !this.failedWrite ? () => this.sessions.release() : undefined);
  }
}
