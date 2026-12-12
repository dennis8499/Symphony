import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { buildPrompt, planTick, transition, type Issue, type JobEvent, type Project } from "./core";
import { findCodex, runCodex, workflowBody } from "./codex";
import { Git, type Checkout, type Review } from "./git";
import { GitLab, GitLabError, TransientError, type Snapshot } from "./gitlab";
import { Management, type ManagementState, type TransferExpectation, type TransferMode, type TransferResult } from "./management";
import { publishDraft, type Publication } from "./publish";
import { accountKey, Store, type Connection, type Records, type RunGuard, type RunRecord } from "./storage";

const interval = 30_000;
export interface Settings { codex: string; caFile: string; }
export interface Secrets { get(key: string): Thenable<string | undefined>; store(key: string, value: string): Thenable<void>; delete(key: string): Thenable<void>; }

interface Session {
  connection: Connection;
  client: GitLab;
  git: Git;
  records: Records;
  lifetime: AbortController;
  snapshot?: Snapshot;
  active?: { key: string; stop: AbortController; done: Promise<void> };
  publishing?: Promise<Publication>;
  busyIssues: Set<string>;
  labelUpdates: Map<string, Promise<void>>;
  updateVersion: number;
  syncVersion: number;
  pollAbort?: AbortController;
  lastSync?: number;
  failures: number;
  nextPoll: number;
}

export interface View {
  connection: Connection | null;
  owner: boolean;
  management: ManagementState;
  recovering?: string;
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
  private recovery: RunGuard | null = null;
  private failedWrite?: { session: Session; key: string; record: RunRecord };
  private activityRun?: AbortController;
  private activityPublication?: Promise<Publication>;
  private activityId = randomUUID();
  private session?: Session;
  private connection: Connection | null = null;
  private notice?: string;
  private timer?: NodeJS.Timeout;
  private polling?: Promise<void>;
  private configuring?: Promise<void>;
  private readonly closing = new AbortController();
  private readonly sensitive = new Set<string>();
  private closed = false;

  constructor(private readonly store: Store, private readonly secrets: Secrets, private readonly settings: () => Settings,
    private readonly trusted: () => boolean, private readonly changed: () => void, private readonly log: (message: string) => void) {
    this.management = new Management(store, secrets, (mode, activity) => this.transfer(mode, activity), () => this.acquired(), () => this.changed());
  }

  view(): View {
    return { connection: this.connection, owner: this.management.owned && this.ownerReady, management: this.draining ? "waiting" : this.managementState,
      recovering: this.management.owned && this.ownerReady ? this.recovery?.issue : undefined, draining: this.draining, snapshot: this.session?.snapshot,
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
    this.recovery = await this.store.runGuard();
    await this.restore(true);
    if (this.closed) { throw new Error("Symphony is closing."); }
    this.ownerReady = true;
    this.managementState = "owner";
    this.changed();
  }

  private async makeSession(connection: Connection, client: GitLab, recoverOwner: boolean): Promise<Session> {
    const git = new Git(path.join(this.store.account(connection), "workspaces"), this.settings().caFile || undefined);
    const records = await this.store.records(connection);
    if (recoverOwner) {
      await git.init();
      for (const [key, record] of Object.entries(records)) {
        if (record.job.phase === "running") {
          if (!this.recovery) {
            this.recovery = { id: randomUUID(), account: accountKey(connection), issue: key };
            await this.store.saveRunGuard(this.recovery);
          }
        } else { record.job = transition(record.job, { type: "recover" }); }
      }
      await this.store.saveRecords(connection, records);
    }
    return { connection, client, git, records, lifetime: new AbortController(), failures: 0, nextPoll: 0,
      busyIssues: new Set(), labelUpdates: new Map(), updateVersion: 0, syncVersion: 0 };
  }

  private async restore(recoverOwner = false): Promise<void> {
    this.connection = await this.store.connection();
    if (this.connection) {
      const token = await this.secrets.get(accountKey(this.connection));
      if (token) {
        this.sensitive.add(token);
        try {
          const client = new GitLab(this.connection.url, token, await caBundle(this.settings().caFile));
          this.session = await this.makeSession(this.connection, client, recoverOwner);
        } catch (error) { this.notice = message(error); }
      } else { this.notice = "Connect again to update the GitLab token."; }
    }
    this.changed();
  }

  private requireOwner(): void {
    if (this.closed) { throw new Error("Symphony is closing."); }
    if (!this.management.owned || !this.ownerReady) { throw new Error("請先在此視窗取得 Symphony 管理權。"); }
    if (this.draining) { throw new Error("正在釋放管理權，請等待目前操作完成。"); }
    if (this.configuring) { throw new Error("Wait for the current connection change to finish."); }
  }

  private async ownedOperation<T>(action: () => Promise<T>): Promise<T> {
    this.requireOwner();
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
    this.managementRevision++;
    this.claiming = true;
    let finishClaim!: () => void;
    const fence = new Promise<void>((resolve) => { finishClaim = resolve; });
    this.claimFence = fence;
    if (!this.management.owned) { this.managementState = "initializing"; this.changed(); }
    let result: TransferResult;
    try {
      result = await this.management.claim(mode, expected);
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
    if (this.failedWrite) {
      const { session: failedSession, key, record } = this.failedWrite;
      failedSession.records[key] = record;
      await this.store.saveRecords(failedSession.connection, failedSession.records);
      this.failedWrite = undefined;
      if (record.job.phase !== "running" && this.recovery?.account === accountKey(failedSession.connection) && this.recovery.issue === key) {
        await this.store.saveRunGuard(null);
        this.recovery = null;
      }
    }
    await this.store.retryFailedWrites();
    this.recovery = await this.store.runGuard();
  }

  private async finishRelease(): Promise<void> {
    await this.quiesce();
    await this.management.releaseOwned();
    this.ownerReady = false;
    await this.releaseViewOnlySession();
    this.draining = false;
    this.managementState = "available";
    await this.restore();
    this.changed();
  }

  async confirmRecovery(): Promise<void> {
    return this.ownedOperation(async () => {
      const guard = this.recovery;
      if (!guard) { return; }
      const records = await this.store.recordsForAccount(guard.account);
      for (const record of Object.values(records)) {
        if (record.job.phase === "running") { record.job = transition(record.job, { type: "recover" }); }
      }
      await this.store.saveRecordsForAccount(guard.account, records);
      await this.store.saveRunGuard(null);
      if (this.session && accountKey(this.session.connection) === guard.account) { this.session.records = records; }
      this.recovery = null;
      this.changed();
      await this.refresh();
    });
  }

  async connect(url: string, groupPath: string, token: string): Promise<void> {
    return this.ownedOperation(() => this.connectOwned(url, groupPath, token));
  }

  private async connectOwned(url: string, groupPath: string, token: string): Promise<void> {
    this.requireOwner();
    this.sensitive.add(token);
    const connectionChange = (async () => {
      const client = new GitLab(url, token, await caBundle(this.settings().caFile));
      const verification = AbortSignal.any([this.closing.signal, AbortSignal.timeout(45_000)]);
      const user = await client.user(verification);
      const group = await client.group(groupPath, verification);
      if (this.closed) { return; }
      const oldConnection = this.connection;
      await this.releaseSession();
      const connection: Connection = { url: client.base.href, user, group, enabled: false, revision: randomUUID() };
      const session = await this.makeSession(connection, client, true);
      await this.secrets.store(accountKey(connection), token);
      await this.store.saveConnection(connection);
      this.connection = connection;
      this.session = session;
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
    const connectionChange = (async () => {
      await this.releaseSession();
      const old = this.connection;
      await this.store.saveConnection(null);
      this.connection = null;
      this.notice = undefined;
      if (old) { await this.secrets.delete(accountKey(old)); }
    })();
    this.configuring = connectionChange;
    this.changed();
    try { await connectionChange; } finally { this.configuring = undefined; this.changed(); }
  }

  private async releaseSession(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    if (session) {
      session.lifetime.abort(new Error("The Symphony session changed."));
      await Promise.allSettled([session.active?.done, session.publishing, this.polling, ...session.labelUpdates.values()]);
    }
  }

  async setEnabled(enabled: boolean): Promise<void> {
    return this.ownedOperation(() => this.setEnabledOwned(enabled));
  }

  private async setEnabledOwned(enabled: boolean): Promise<void> {
    this.requireOwner();
    if (enabled) { this.requireTrust(); }
    const session = this.requireSession();
    session.connection.enabled = enabled;
    if (!enabled) { session.active?.stop.abort(new Error("Dispatching was stopped.")); }
    await this.store.saveConnection(session.connection);
    this.changed();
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
    if (this.requireSession().busyIssues.has(key)) { throw new Error("Wait for the current issue operation to finish."); }
    const { session, project, issue, review } = await this.visibleIssue(key);
    if (!issue.ready || !review || !project.defaultBranch || project.defaultBranch === review.target) {
      throw new Error("Rebuild is available when a ready issue has a review against the previous default branch.");
    }
    const branch = `symphony/${session.connection.user.id}/${issue.iid}`;
    if (await session.client.branch(project.id, branch, session.lifetime.signal)) {
      throw new Error("An earlier review already has a remote branch. Resolve it in GitLab before rebuilding.");
    }
    if (this.session !== session || session.publishing || session.busyIssues.has(key) || session.records[key]?.review?.sha !== review.sha) {
      throw new Error("The current review changed. Open it again before rebuilding.");
    }
    await this.move(session, key, { type: "rebuild" }, { review: undefined });
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (!this.initialized || this.closed || this.claiming || this.configuring || (this.draining && this.management.owned)) { return; }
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
      session.snapshot = snapshot;
      session.lastSync = Date.now();
      session.syncVersion++;
      session.failures = 0;
      session.nextPoll = 0;
      this.notice = undefined;
      const candidates = [...snapshot.issues.values()].map(({ key, ready, createdAt }) => ({ key, ready, createdAt, job: session.records[key]?.job }));
      const active = session.active;
      const shouldRun = Boolean(this.management.owned && this.ownerReady && session.connection.enabled && this.trusted());
      const decision = planTick(candidates, shouldRun, active?.key, Date.now());
      if (decision.stop) { active?.stop.abort(new Error("The issue no longer meets the dispatch conditions.")); }
      const next = decision.next ? snapshot.issues.get(decision.next) : undefined;
      if (next && !session.active && !this.draining && !this.recovery && !this.failedWrite) { this.launch(session, next); }
    } catch (error) {
      if (signal.aborted || this.session !== session || session.updateVersion !== updateVersion) { return; }
      session.failures++;
      session.nextPoll = Date.now() + Math.max(Math.min(interval * 2 ** (session.failures - 1), 300_000),
        error instanceof GitLabError ? error.retryAfter ?? 0 : 0);
      if (error instanceof GitLabError && (error.status === 401 || (error.resource === "groups" && error.unavailable))) {
        session.snapshot = undefined;
        session.active?.stop.abort(new Error("GitLab no longer authorizes the session."));
        if (this.management.owned && this.ownerReady && session.connection.enabled) {
          session.connection.enabled = false;
          await this.store.saveConnection(session.connection);
        }
      }
      this.notice = message(error);
      this.log(this.notice);
    } finally { if (session.pollAbort === pollAbort) { session.pollAbort = undefined; } this.changed(); }
  }

  private async releaseViewOnlySession(): Promise<void> {
    this.session?.lifetime.abort(new Error("The Symphony session changed."));
    this.session = undefined;
  }

  private async move(session: Session, key: string, event: JobEvent, extra: { review?: Review; mr?: Publication } = {}): Promise<void> {
    const old = session.records[key];
    const record = { ...old, ...extra, job: transition(old?.job, event) };
    session.records[key] = record;
    try {
      await this.store.saveRecords(session.connection, session.records);
      if (this.failedWrite?.session === session) { this.failedWrite = undefined; }
    }
    catch (error) {
      this.failedWrite = { session, key, record };
      if (old) { session.records[key] = old; } else { delete session.records[key]; }
      throw error;
    } finally { this.changed(); }
  }

  private launch(session: Session, issue: Issue): void {
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, session.lifetime.signal]);
    const done = this.runIssue(session, issue, signal).catch((error) => {
      this.notice = message(error);
      this.log(this.notice);
    }).finally(() => { session.active = undefined; this.changed(); });
    session.active = { key: issue.key, stop, done };
  }

  private async runIssue(session: Session, issue: Issue, signal: AbortSignal): Promise<void> {
    const connection = session.connection;
    const guard: RunGuard = { id: randomUUID(), account: accountKey(connection), issue: issue.key };
    await this.store.saveRunGuard(guard);
    try {
      await this.move(session, issue.key, { type: "start" });
      this.log(`Starting ${issue.key}.`);
      try {
        const executable = await findCodex(this.settings().codex);
        const verified = await session.client.verifyIssue(connection.group.id, connection.user.id, issue, signal);
        const checkout = await session.git.checkout(verified.issue, verified.project, session.client.repoUrl(verified.project), session.client.gitHeader(), signal);
        const prompt = buildPrompt(verified.issue, await workflowBody(checkout.path));
        await runCodex(executable, checkout.path, prompt, signal, (line) => this.log(`${issue.key} ${line}`));
        const review = await session.git.snapshot(checkout, issue, connection.user, signal);
        signal.throwIfAborted();
        await this.move(session, issue.key, { type: review ? "readyForReview" : "noChanges" }, { review });
      } catch (error) {
        const detail = message(error);
        this.log(`${issue.key} ${signal.aborted ? "Run stopped." : detail}`);
        await this.move(session, issue.key, signal.aborted ? { type: "pause" } : {
          type: "runFailed", message: detail, now: Date.now(),
          transient: error instanceof TransientError || (error instanceof GitLabError && error.transient),
        });
      }
      await this.store.saveRunGuard(null);
    } catch (error) {
      this.recovery = guard;
      throw error;
    }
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

  async publish(key: string, approvedSha: string): Promise<Publication> {
    return this.ownedOperation(() => this.publishOwned(key, approvedSha));
  }

  private async publishOwned(key: string, approvedSha: string): Promise<Publication> {
    this.requireOwner();
    this.requireTrust();
    const session = this.requireSession();
    if (session.publishing || session.busyIssues.has(key)) { throw new Error("Wait for the current issue operation to finish."); }
    session.busyIssues.add(key);
    const publishing = (async () => {
      const current = await this.visibleIssue(key);
      const state = session.records[key]?.job.phase;
      if (this.session !== session || current.session !== session || state !== "review" || !current.review || current.review.sha !== approvedSha) {
        throw new Error("Open the current review and confirm its commit before publishing.");
      }
      return this.publishReview(session, current.checkout, current.issue, current.review);
    })();
    session.publishing = publishing;
    this.changed();
    try { return await publishing; } finally { session.publishing = undefined; session.busyIssues.delete(key); this.changed(); }
  }

  private async publishReview(session: Session, checkout: Checkout, issue: Issue, review: Review): Promise<Publication> {
    await this.move(session, issue.key, { type: "publish" });
    try {
      const result = await publishDraft(session.client, session.git, session.connection.group.id, session.connection.user.id,
        issue, checkout, review, session.lifetime.signal);
      await this.move(session, issue.key, { type: "published" }, { mr: result });
      return result;
    } catch (error) {
      await this.move(session, issue.key, { type: "publishFailed", message: message(error) });
      throw error;
    }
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
    this.session?.pollAbort?.abort(new Error("Symphony is closing."));
    await this.claimFence;
    await this.directRelease?.catch(() => {});
    await this.configuring?.catch(() => {});
    this.session?.active?.stop.abort(new Error("Symphony is closing."));
    await this.pendingRelease?.catch(() => {});
    await this.session?.publishing?.catch(() => {});
    await this.releaseSession();
    await Promise.allSettled([...this.operations, this.pendingRelease]);
    await this.management.close();
  }
}
