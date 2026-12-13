import { cleanStorage, storagePreview, type StoragePreview } from "./storage-maintenance";
import { IssueRunner } from "./issue-runner";
import { LocalArtifacts } from "./artifacts";
import { recoverDocuments, type ConfirmOrphans } from "./document-recovery";
import { DispatchCoordinator } from "./dispatch-coordinator";
import { SessionManager, foreignPending, type Session } from "./session-manager";
import { RunStateStore, type RecordPatch } from "./run-state-store";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { planTick, transition, type Issue, type JobEvent, type Project } from "./core";
import { checkoutIdentity, Git, type Checkout, type Review } from "./git";
import { GitLab, GitLabError, instanceUrl, type Snapshot } from "./gitlab";
import { inputResponse, type InputQuestion } from "./interaction";
import { Management, type ManagementState, type TransferExpectation, type TransferMode, type TransferResult } from "./management";
import type { Publication } from "./publish";
import { ReviewService, checkPublishDelay, type PublicationPreview } from "./review-service";
import type { SdlcPreferences } from "./sdlc";
import { accountKey, Store, type Connection, type Records, type RunGuard, type SdlcState, type SdlcPending } from "./storage";

const interval = 30_000;
export interface Settings { codex: string; caFile: string; sdlc?: SdlcPreferences; }
export interface Secrets { get(key: string): Thenable<string | undefined>; store(key: string, value: string): Thenable<void>; delete(key: string): Thenable<void>; }

export interface OperatorPrompt { id: string; kind: SdlcPending["kind"]; stale: boolean; restartRequired?: boolean; questions: InputQuestion[]; details?: string; }

export interface View {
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
  private readonly dispatch: DispatchCoordinator;
  private readonly sessions: SessionManager;
  private readonly state: RunStateStore;
  private get recovery(): RunGuard | null { return this.sessions.recovery; }
  private set recovery(value: RunGuard | null) { this.sessions.recovery = value; }
  private get failedWrite() { return this.state.failed; }
  private activityRun?: AbortController;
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
  private cleaning = false;
  private reconciling = false;

  constructor(private readonly store: Store, private readonly secrets: Secrets, private readonly settings: () => Settings,
    private readonly trusted: () => boolean, private readonly changed: () => void, private readonly log: (message: string) => void,
    private readonly sdlcPayload: string = path.join(__dirname, "sdlc")) {
    this.sessions = new SessionManager(store, () => settings().caFile);
    this.state = new RunStateStore(store, () => { this.schedulePublishRefresh(); changed(); });
    this.reviews = new ReviewService(this.state);
    this.dispatch = new DispatchCoordinator((session) => this.session === session && this.management.owned && this.ownerReady &&
      !this.closed && !this.configuring && !this.draining && !this.recovery && !this.sessions.unsafeStop && !this.failedWrite && this.trusted(),
      changed, (error) => { this.notice = message(error); this.log(this.notice); });
    this.management = new Management(store, secrets, (mode, activity) => this.transfer(mode, activity), () => this.acquired(), () => this.changed());
  }

  view(): View {
    return { sessionId: this.session?.id, connection: this.connection, owner: this.management.owned && this.ownerReady, management: this.draining ? "waiting" : this.managementState,
      recovering: this.management.owned && this.ownerReady ? this.recovery?.issue ?? (this.sessions.unsafeStop ? "派送設定" : this.failedWrite?.key) : undefined, draining: this.draining, snapshot: this.session?.snapshot,
      recoveringCandidate: Boolean(this.recovery?.finalReviewCheckpoint || (this.recovery && this.session?.records[this.recovery.issue]?.candidateRunId)),
      records: this.session?.records ?? {}, status: this.notice, hasSession: Boolean(this.session),
      connecting: Boolean(this.configuring), refreshing: Boolean(this.polling), publishing: Boolean(this.session?.publishing), trusted: this.trusted(),
      lastSync: this.session?.lastSync, activeIssue: this.session?.active?.key,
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
    const ca = base.protocol === "https:" ? await caBundle(this.settings().caFile) : undefined;
    return new GitLab(base.href, token, ca);
  }

  private requireOwner(allowDraining = false): void {
    if (this.closed) { throw new Error("Symphony is closing."); }
    if (!this.management.owned || !this.ownerReady) { throw new Error("請先在此視窗取得 Symphony 管理權。"); }
    if (this.draining && !allowDraining) { throw new Error("正在釋放管理權，請等待目前操作完成。"); }
    if (this.configuring) { throw new Error("Wait for the current connection change to finish."); }
    if (this.cleaning) { throw new Error("正在清理本機文件版本，請稍候。"); }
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
    if (running !== this.activityRun || publishing !== this.activityPublication) {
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
      if (mode === "stop") { this.session?.active?.stop.abort(new Error("為移交管理權而停止任務。")); }
      return { kind: "waiting", running, publishing };
    }
    if (mode === "inspect" && (running || publishing)) {
      return { kind: "busy", running, publishing, ownerId: this.management.instanceId, activity };
    }
    this.draining = true;
    this.session?.pollAbort?.abort(new Error("正在釋放管理權。"));
    if (mode === "stop") { this.session?.active?.stop.abort(new Error("為移交管理權而停止任務。")); }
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
    if (session) { await Promise.allSettled([session.active?.done, session.publishing, ...session.labelUpdates.values()]); }
    // Retrying a state write cannot prove that a Codex or build process actually stopped.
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

  private recoveryGit(guard: RunGuard): Git {
    if (this.session && accountKey(this.session.connection) === guard.account) { return this.session.git; }
    return new Git(path.join(this.store.accountDirectory(guard.account), "workspaces"));
  }

  private async recoverCandidate(guard: RunGuard, records: Records, git: Git, checkout?: Checkout): Promise<void> {
    const checkpoint = guard.finalReviewCheckpoint;
    if (!checkpoint) { return; }
    const record = records[guard.issue];
    if (!record) { throw new Error("找不到本輪審查紀錄，請先核對本機資料。"); }
    if (!checkout || checkoutIdentity(checkout) !== checkpoint.checkout) {
      throw new Error("候選工作目錄已變更，請先還原本機資料。");
    }
    // A crash after saving the verdict must not undo it when clearing the guard is retried.
    const saved = record.job.phase === "review" && checkpoint.stage === "saved" && record.revision === checkpoint.revision + 1 &&
      record.evidence?.runId === guard.id && record.review?.sha === checkpoint.review.sha &&
      record.evidence?.treeSha === checkpoint.evidence.treeSha && record.review?.baseSha === checkpoint.review.baseSha &&
      record.review?.target === checkpoint.review.target;
    if (record.job.phase === "blocked" && checkpoint.stage === "preparing" && record.revision === checkpoint.revision + 1) { return; }
    if (!saved && (record.job.phase !== "running" || (record.revision ?? 0) !== checkpoint.revision)) {
      throw new Error("待復原的候選與任務版本不符，請先核對本機資料。");
    }
    if (checkpoint.stage === "preparing") {
      record.job = transition(record.job, { type: "runFailed", transient: false, now: Date.now(),
        message: "建立審查版本時中斷。工作目錄已保留，請檢查後再決定是否手動重試完整流程。" });
    } else {
      const { review, evidence } = checkpoint;
      if (evidence.runId !== guard.id ||
        !evidence.treeSha || evidence.reviewSha !== review.sha || evidence.baseSha !== review.baseSha || evidence.target !== review.target) {
        throw new Error("候選版本或工作目錄不符，請先還原本機資料。");
      }
      await git.archive(checkout, review, this.closing.signal, evidence.treeSha);
      if (saved) { return; }
      record.job = transition(record.job, { type: "readyForReview" });
      record.review = review;
      record.evidence = { ...evidence, reviewVerdict: evidence.originalVerdict === "FAIL" ? "FAIL" : "UNKNOWN" };
      record.activeRework = undefined;
      record.deliveryWarnings = [...checkpoint.warnings, "已保留中斷的候選版本，請檢視差異後手動修正並重新審核。"];
    }
    record.candidateRunId = undefined;
    record.revision = checkpoint.revision + 1;
  }

  async confirmRecovery(confirmOrphans?: ConfirmOrphans): Promise<void> {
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
          const [projectId, iid] = guard.issue.split(":").map(Number);
          const git = this.recoveryGit(guard);
          const checkout = await git.existing({ projectId: projectId!, iid: iid! });
          const records = await this.store.recordsForAccount(guard.account);
          await this.recoverCandidate(guard, records, git, checkout);
          if (checkout) {
            const artifacts = new LocalArtifacts(path.join(this.store.accountDirectory(guard.account), "projects", String(projectId), "sdlc"));
            await recoverDocuments(checkout, guard.id, git, this.closing.signal,
              () => artifacts.recoverSwap(path.dirname(checkout.path), checkout.path), confirmOrphans);
          }
          for (const record of Object.values(records)) {
            if (record.job.phase === "running") {
              record.revision = (record.revision ?? 0) + 1;
              record.job = transition(record.job, record.candidateRunId
                ? { type: "runFailed", transient: false, now: Date.now(), message: "實作完成後中斷，請核對工作目錄後再決定是否重試。" }
                : record.sdlc?.pending ? { type: "awaitInput" } : { type: "recover" });
              record.candidateRunId = undefined;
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

  async connect(url: string, groupPath: string, token: string): Promise<void> {
    return this.ownedOperation(() => this.connectOwned(url, groupPath, token));
  }

  private async connectOwned(url: string, groupPath: string, token: string): Promise<void> {
    this.requireOwner();
    if (this.failedWrite || this.sessions.unsafeStop || this.recovery) { throw new Error("請先完成復原。"); }
    this.sensitive.add(token);
    const connectionChange = (async () => {
      const client = await this.gitLabClient(url, token);
      const verification = AbortSignal.any([this.closing.signal, AbortSignal.timeout(45_000)]);
      const user = await client.user(verification);
      const group = await client.group(groupPath, verification);
      if (this.closed) { return; }
      const oldConnection = this.connection;
      await this.endConnection();
      const connection: Connection = { url: client.base.href, user, group, enabled: false, revision: randomUUID() };
      const session = await this.sessions.create(connection, client, true);
      await this.secrets.store(accountKey(connection), token);
      await this.store.saveConnection(connection);
      await this.sessions.release();
      this.connection = connection;
      this.session = session;
      this.schedulePublishRefresh();
      this.notice = undefined;
      if (oldConnection && accountKey(oldConnection) !== accountKey(connection)) {
        await this.secrets.delete(accountKey(oldConnection));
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
      await Promise.allSettled([session.active?.done, session.publishing, this.polling, ...session.labelUpdates.values()]);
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
    const saving = this.sessions.setEnabled(session, enabled);
    this.changed();
    try { await saving; } finally { this.changed(); }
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
    if (session.busyIssues.has(key) || foreignPending(session, key)) { throw new Error("Wait for the current issue operation to finish."); }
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
      if (updated) { session.snapshot?.issues.set(key, updated); }
      else { session.snapshot?.issues.delete(key); }
      if ((!ready || !updated) && session.active?.key === key) {
        session.active.stop.abort(new Error("The issue no longer meets the dispatch conditions."));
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
    if (initial.active?.key === key || initial.busyIssues.has(key)) { throw new Error("Wait for the current issue operation to finish."); }
    const { session, project, issue, review } = await this.visibleIssue(key);
    if (!issue.ready || !review || session.records[key]?.publicationPending || !project.defaultBranch || project.defaultBranch === review.target) {
      throw new Error("Rebuild is available when a ready issue has a review against the previous default branch.");
    }
    const branch = `symphony/${session.connection.user.id}/${issue.iid}`;
    if (await session.client.branch(project.id, branch, session.lifetime.signal)) {
      throw new Error("An earlier review already has a remote branch. Resolve it in GitLab before rebuilding.");
    }
    if (this.session !== session || session.publishing || session.busyIssues.has(key) || session.records[key]?.review?.sha !== review.sha) {
      throw new Error("The current review changed. Open it again before rebuilding.");
    }
    const record = session.records[key]!;
    await this.move(session, key, { type: "rebuild" }, { review: undefined, evidence: undefined, deliveryWarnings: undefined,
      // The checkout is only replaced at dispatch. Its report identities expire with that checkout.
      activeRework: undefined,
      history: [...(record.history ?? []), {review, evidence: record.evidence}] });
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
      this.timer = setTimeout(() => {
        void this.refresh().catch((error) => { this.notice = message(error); this.changed(); }).finally(() => this.schedule());
      }, interval);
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
      const snapshot = await session.client.snapshot(session.connection.group.id, session.connection.user.id, signal);
      signal.throwIfAborted();
      if (!this.management.owned) { session.records = await this.store.records(session.connection); }
      if (this.session !== session || session.updateVersion !== updateVersion) { return; }
      // Only adopt legacy questions after GitLab has confirmed their membership.
      for (const [key, record] of Object.entries(session.records)) {
        if (record.job.phase !== "waitingForInput" || foreignPending(session, key)) { continue; }
        const pending = record.sdlc?.pending;
        const visible = snapshot.issues.get(key);
        if (pending?.groupId === undefined && !visible && session.active?.key !== key) { continue; }
        if (visible?.ready) {
          if (pending && pending.groupId === undefined && this.management.owned && this.ownerReady && !session.active) {
            await this.saveSdlc(session, key, { ...record.sdlc!, pending: { ...pending, groupId: session.connection.group.id } });
          }
          continue;
        }
        const match = /^(\d+):(\d+)$/.exec(key);
        if (!match) { throw new Error("Invalid saved issue identity."); }
        const inspected = visible ? undefined : await session.client.inspectAssignedIssue(session.connection.user.id,
          { projectId: Number(match[1]), iid: Number(match[2]) }, signal);
        signal.throwIfAborted();
        if (this.session !== session || session.updateVersion !== updateVersion) { return; }
        if (inspected?.issue.ready && inspected.issue.key === key && inspected.project.path.startsWith(snapshot.group.full_path + "/")) {
          snapshot.projects.set(inspected.project.id, inspected.project);
          snapshot.issues.set(key, inspected.issue);
        } else if (this.management.owned && this.ownerReady) {
          const active = session.active;
          if (active?.key === key) {
            active.stop.abort(new Error("The issue no longer meets the dispatch conditions."));
            await active.done;
          }
          if (session.records[key]?.job.phase === "waitingForInput") {
            await this.move(session, key, [{ type: "answerInput" }, { type: "runFailed", message: "The issue no longer meets the dispatch conditions.",
              transient: false, now: Date.now() }],
              session.records[key]?.sdlc ? { sdlc: { ...session.records[key]!.sdlc!, pending: undefined } } : {});
          }
        }
      }
      signal.throwIfAborted();
      if (this.session !== session || session.updateVersion !== updateVersion) { return; }
      session.snapshot = snapshot;
      session.lastSync = Date.now();
      session.syncVersion++;
      session.failures = 0;
      session.nextPoll = 0;
      this.notice = undefined;
      const candidates = [...snapshot.issues.values()].filter(({ key }) => !foreignPending(session, key)).map(({ key, ready, createdAt }) => ({ key, ready, createdAt, job: session.records[key]?.job }));
      const active = session.active;
      const shouldRun = Boolean(this.management.owned && this.ownerReady && session.connection.enabled && this.trusted());
      const decision = planTick(candidates, shouldRun, active?.key, Date.now());
      if (decision.stop) { active?.stop.abort(new Error("The issue no longer meets the dispatch conditions.")); }
      const next = decision.next ? snapshot.issues.get(decision.next) : undefined;
      if (next && !session.active && !this.reconciling && !this.draining && !this.recovery && !this.failedWrite && !this.sessions.unsafeStop) {
        await this.launch(session, next);
      }
    } catch (error) {
      if (signal.aborted || this.session !== session || session.updateVersion !== updateVersion) { return; }
      session.failures++;
      session.nextPoll = Date.now() + Math.max(Math.min(interval * 2 ** (session.failures - 1), 300_000),
        error instanceof GitLabError ? error.retryAfter ?? 0 : 0);
      if (error instanceof GitLabError && (error.status === 401 || (error.resource === "groups" && error.unavailable))) {
        session.snapshot = undefined;
        session.active?.stop.abort(new Error("GitLab no longer authorizes the session."));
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

  private saveSdlc(session: Session, key: string, sdlc: SdlcState): Promise<void> {
    return this.state.saveSdlc(session, key, sdlc);
  }

  pendingInput(key: string): OperatorPrompt | undefined {
    const session = this.session;
    const pending = session?.records[key]?.sdlc?.pending;
    if (!session || !pending || foreignPending(session, key) || session.records[key]?.job.phase !== "waitingForInput") { return undefined; }
    const waiting = session.waiting;
    if (waiting?.key === key && waiting.id === pending.id) {
      return { id: waiting.id, kind: waiting.kind, stale: false, questions: waiting.questions, details: waiting.details };
    }
    const saved = session.records[key]!.sdlc!;
    return { id: pending.id, kind: pending.kind, stale: true,
      restartRequired: saved.restartRequired || !saved.stage || Boolean(saved.mcpServers?.length) || pending.kind === "mcp" ||
        (saved.stage === "implementation" && !saved.approvedSpec?.specLength), questions: [] };
  }

  async answerInput(key: string, id: string, answers?: Record<string, string>, restart = false): Promise<void> {
    return this.ownedOperation(async () => {
      this.requireTrust();
      const session = this.requireSession();
      const pending = session.records[key]?.sdlc?.pending;
      if (foreignPending(session, key) || !pending || pending.id !== id || session.records[key]?.job.phase !== "waitingForInput") {
        throw new Error("The SDLC question has changed. Open the current question again.");
      }
      const waiting = session.waiting;
      if (waiting?.key === key && waiting.id === id) {
        if (waiting.answering) { throw new Error("The SDLC answer is already being processed."); }
        inputResponse(waiting.questions, answers ?? {});
        waiting.answering = true;
        try {
          const sdlc = session.records[key]!.sdlc!;
          // Keep the pending request durable until Codex has completed a turn.
          // A crash between accepting and delivering an answer must re-prompt.
          await this.move(session, key, { type: "answerInput" }, { sdlc });
          if (session.waiting !== waiting || session.active?.stop.signal.aborted || session.lifetime.signal.aborted) {
            throw new Error("任務已停止，請在恢復後重新回答。");
          }
          waiting.resolve(answers!);
        } catch (error) { waiting.answering = false; throw error; }
        return;
      }
      if (this.draining || session.active || !session.connection.enabled || this.recovery || this.failedWrite) {
        throw new Error("Resume dispatch and confirm the previous task stopped before continuing this issue.");
      }
      const issue = session.snapshot?.issues.get(key);
      if (!issue?.ready || !session.records[key]?.sdlc?.threadId) { throw new Error("The interrupted SDLC issue cannot be resumed yet."); }
      const saved = session.records[key]!.sdlc!;
      if (restart || saved.restartRequired || !saved.stage || saved.mcpServers?.length || pending.kind === "mcp" ||
        (saved.stage === "implementation" && !saved.approvedSpec?.specLength)) {
        // Retain the question and its group until the new guarded run starts.
        await this.launch(session, issue, false, () => this.saveSdlc(session, key, { ...saved, legacyThreadId: saved.threadId }));
        return;
      }
      await this.launch(session, issue, true);
    }, true);
  }

  private launch(session: Session, issue: Issue, resume = false, prepare?: () => Promise<void>): Promise<void> {
    return this.dispatch.launch(session, issue, (signal, id) => this.runIssue(session, issue, signal, resume, id), prepare);
  }

  private runIssue(session: Session, issue: Issue, signal: AbortSignal, resume = false, id?: string): Promise<void> {
    return this.runner().runIssue(session, issue, signal, resume, id);
  }

  private runner(): IssueRunner {
    return new IssueRunner(this.store, this.state, this.settings, this.log, this.sdlcPayload,
      (notice) => { this.notice = notice; this.changed(); }, (guard) => { this.recovery = guard; });
  }

  async visibleIssue(key: string): Promise<{ session: Session; checkout: Checkout; project: Project; issue: Issue; review?: Review }> {
    const session = this.requireSession();
    const issue = session.snapshot?.issues.get(key);
    if (!issue) { throw new Error("The issue is outside the current visible scope."); }
    const verified = await session.client.verifyIssue(session.connection.group.id, session.connection.user.id, issue, session.lifetime.signal, false);
    const checkout = await session.git.existing(verified.issue);
    session.lifetime.signal.throwIfAborted();
    if (!checkout) { throw new Error("This issue does not have a local checkout yet."); }
    return { session, project: verified.project, issue: verified.issue, checkout, review: session.records[key]?.review };
  }

  async storagePreview(): Promise<StoragePreview> {
    return this.ownedOperation(async () => {
      const session = this.requireSession();
      return storagePreview(this.store.account(session.connection), session.id);
    });
  }

  async cleanStorage(preview: StoragePreview, trash: (file: string) => PromiseLike<void>): Promise<void> {
    return this.ownedOperation(async () => {
      this.requireTrust();
      const session = this.requireSession();
      if (session.id !== preview.sessionId || session.connection.enabled || session.active || session.publishing ||
        this.failedWrite || this.recovery || this.sessions.unsafeStop || this.operations.size || session.busyIssues.size) {
        throw new Error("請在停止派送且沒有進行中操作時重新預覽。");
      }
      this.cleaning = true;
      try { await cleanStorage(this.store.account(session.connection), preview, session.lifetime.signal, trash); }
      finally { this.cleaning = false; }
    });
  }

  async requestRework(key: string): Promise<void> {
    return this.ownedOperation(async () => {
      this.requireTrust();
      const session = this.requireSession();
      if (session.active?.key === key || session.busyIssues.has(key) || session.publishing || this.recovery ||
          this.failedWrite || this.sessions.unsafeStop) {
        throw new Error("Wait for the current issue operation to finish.");
      }
      session.busyIssues.add(key);
      this.changed();
      try {
        const current = await this.visibleIssue(key);
        if (this.session !== session || current.session !== session || !current.review || current.project.defaultBranch !== current.review.target) {
          throw new Error("目前審查或預設分支已變更，請重新整理。");
        }
        await this.reviews.requestRework(session, current.checkout, current.issue, current.review);
      } finally { session.busyIssues.delete(key); this.changed(); }
      await this.refresh();
    });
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
    if (session.active?.key === key || session.publishing || session.busyIssues.has(key) || this.failedWrite ||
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
    this.session?.active?.stop.abort(new Error("Symphony is closing."));
    await this.pendingRelease?.catch(() => {});
    await this.session?.publishing?.catch(() => {});
    await this.releaseSession();
    await Promise.allSettled([...this.operations, this.pendingRelease]);
    await this.management.close(this.ownerReady && !this.failedWrite ? () => this.sessions.release() : undefined);
  }
}
