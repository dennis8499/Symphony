import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { buildPrompt, planTick, transition, type Issue, type JobEvent, type Project } from "./core";
import { findCodex, runCodex, workflowBody } from "./codex";
import { Git, type Checkout, type Review } from "./git";
import { GitLab, GitLabError, TransientError, type Snapshot } from "./gitlab";
import { publishDraft, type Publication } from "./publish";
import { accountKey, ProfileLock, Store, type Connection, type Records } from "./storage";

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
  failures: number;
  nextPoll: number;
}

export interface View {
  connection: Connection | null;
  owner: boolean;
  snapshot?: Snapshot;
  records: Records;
  status?: string;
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
  private lock?: ProfileLock;
  private session?: Session;
  private connection: Connection | null = null;
  private notice?: string;
  private timer?: NodeJS.Timeout;
  private polling?: Promise<void>;
  private configuring?: Promise<void>;
  private readonly closing = new AbortController();
  private closed = false;

  constructor(private readonly store: Store, private readonly secrets: Secrets, private readonly settings: () => Settings,
    private readonly trusted: () => boolean, private readonly changed: () => void, private readonly log: (message: string) => void) {}

  view(): View {
    return { connection: this.connection, owner: Boolean(this.lock), snapshot: this.session?.snapshot,
      records: this.session?.records ?? {}, status: this.notice };
  }

  async init(): Promise<void> {
    this.lock = await ProfileLock.acquire(this.store.root);
    await this.restore();
    this.schedule();
  }

  private async makeSession(connection: Connection, client: GitLab): Promise<Session> {
    const git = new Git(path.join(this.store.account(connection), "workspaces"), this.settings().caFile || undefined);
    const records = await this.store.records(connection);
    if (this.lock) {
      await git.init();
      for (const record of Object.values(records)) { record.job = transition(record.job, { type: "recover" }); }
      await this.store.saveRecords(connection, records);
    }
    return { connection, client, git, records, lifetime: new AbortController(), failures: 0, nextPoll: 0 };
  }

  private async restore(): Promise<void> {
    this.connection = await this.store.connection();
    if (this.connection) {
      const token = await this.secrets.get(accountKey(this.connection));
      if (token) {
        try {
          const client = new GitLab(this.connection.url, token, await caBundle(this.settings().caFile));
          this.session = await this.makeSession(this.connection, client);
        } catch (error) { this.notice = message(error); }
      } else { this.notice = "Connect again to update the GitLab token."; }
    }
    this.changed();
  }

  private requireOwner(): void {
    if (this.closed) { throw new Error("Symphony is closing."); }
    if (!this.lock) { throw new Error("Another VS Code window owns the Symphony session. Use that window for dispatch and publishing."); }
    if (this.configuring) { throw new Error("Wait for the current connection change to finish."); }
  }

  private requireSession(): Session {
    if (!this.session) { throw new Error("Connect to GitLab first."); }
    return this.session;
  }

  private requireTrust(): void {
    if (!this.trusted()) { throw new Error("Trust the VS Code workspace before running Codex or publishing."); }
  }

  async connect(url: string, groupPath: string, token: string): Promise<void> {
    this.requireOwner();
    const connectionChange = (async () => {
      const client = new GitLab(url, token, await caBundle(this.settings().caFile));
      const verification = AbortSignal.any([this.closing.signal, AbortSignal.timeout(45_000)]);
      const user = await client.user(verification);
      const group = await client.group(groupPath, verification);
      if (this.closed) { return; }
      const oldConnection = this.connection;
      await this.releaseSession();
      const connection: Connection = { url: client.base.href, user, group, enabled: false, revision: randomUUID() };
      const session = await this.makeSession(connection, client);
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
    try { await connectionChange; } finally { this.configuring = undefined; this.changed(); }
    await this.refresh();
  }

  async disconnect(): Promise<void> {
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
    try { await connectionChange; } finally { this.configuring = undefined; this.changed(); }
  }

  private async releaseSession(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    if (session) {
      session.lifetime.abort(new Error("The Symphony session changed."));
      await Promise.allSettled([session.active?.done, session.publishing, this.polling]);
    }
  }

  async setEnabled(enabled: boolean): Promise<void> {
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
    this.requireOwner();
    this.requireTrust();
    const session = this.requireSession();
    if (!session.snapshot?.issues.get(key)?.ready) { throw new Error("This issue is not eligible for dispatch."); }
    await this.move(session, key, { type: "retry" });
    await this.refresh();
  }

  async rebuildReview(key: string): Promise<void> {
    this.requireOwner();
    this.requireTrust();
    const { session, project, issue, review } = await this.visibleIssue(key);
    if (!issue.ready || !review || !project.defaultBranch || project.defaultBranch === review.target) {
      throw new Error("Rebuild is available when a ready issue has a review against the previous default branch.");
    }
    const branch = `symphony/${session.connection.user.id}/${issue.iid}`;
    if (await session.client.branch(project.id, branch, session.lifetime.signal)) {
      throw new Error("An earlier review already has a remote branch. Resolve it in GitLab before rebuilding.");
    }
    if (this.session !== session || session.publishing || session.records[key]?.review?.sha !== review.sha) {
      throw new Error("The current review changed. Open it again before rebuilding.");
    }
    await this.move(session, key, { type: "rebuild" }, { review: undefined });
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.closed || this.configuring) { return; }
    if (this.polling) { return this.polling; }
    const polling = this.poll();
    this.polling = polling;
    try { await polling; } finally { if (this.polling === polling) { this.polling = undefined; } }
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
    if (!this.lock) {
      this.lock = await ProfileLock.acquire(this.store.root);
      const actual = await this.store.connection();
      if (this.lock || JSON.stringify(actual) !== JSON.stringify(this.connection)) {
        await this.releaseViewOnlySession();
        await this.restore();
      }
    }
    const session = this.session;
    if (!session || session.nextPoll > Date.now() || this.closed) { return; }
    const signal = session.lifetime.signal;
    try {
      const snapshot = await session.client.snapshot(session.connection.group.id, session.connection.user.id, signal);
      signal.throwIfAborted();
      if (!this.lock) { session.records = await this.store.records(session.connection); }
      session.snapshot = snapshot;
      session.failures = 0;
      session.nextPoll = 0;
      this.notice = undefined;
      const candidates = [...snapshot.issues.values()].map(({ key, ready, createdAt }) => ({ key, ready, createdAt, job: session.records[key]?.job }));
      const active = session.active;
      const shouldRun = Boolean(this.lock && session.connection.enabled && this.trusted());
      const decision = planTick(candidates, shouldRun, active?.key, Date.now());
      if (decision.stop) { active?.stop.abort(new Error("The issue no longer meets the dispatch conditions.")); }
      const next = decision.next ? snapshot.issues.get(decision.next) : undefined;
      if (next && !session.active) { this.launch(session, next); }
    } catch (error) {
      if (signal.aborted) { return; }
      session.failures++;
      session.nextPoll = Date.now() + Math.max(Math.min(interval * 2 ** (session.failures - 1), 300_000),
        error instanceof GitLabError ? error.retryAfter ?? 0 : 0);
      if (error instanceof GitLabError && (error.status === 401 || (error.resource === "groups" && error.unavailable))) {
        session.snapshot = undefined;
        session.active?.stop.abort(new Error("GitLab no longer authorizes the session."));
        if (this.lock && session.connection.enabled) {
          session.connection.enabled = false;
          await this.store.saveConnection(session.connection);
        }
      }
      this.notice = message(error);
      this.log(this.notice);
    } finally { this.changed(); }
  }

  private async releaseViewOnlySession(): Promise<void> {
    this.session?.lifetime.abort(new Error("The Symphony session changed."));
    this.session = undefined;
  }

  private async move(session: Session, key: string, event: JobEvent, extra: { review?: Review; mr?: Publication } = {}): Promise<void> {
    const old = session.records[key];
    const record = { ...old, ...extra, job: transition(old?.job, event) };
    session.records[key] = record;
    try { await this.store.saveRecords(session.connection, session.records); }
    catch (error) {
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
    this.requireOwner();
    this.requireTrust();
    const { session, checkout, issue, review } = await this.visibleIssue(key);
    const state = session.records[key]?.job.phase;
    if (this.session !== session || session.publishing || state !== "review" || !review || review.sha !== approvedSha) {
      throw new Error("Open the current review and confirm its commit before publishing.");
    }
    const publishing = this.publishReview(session, checkout, issue, review);
    session.publishing = publishing;
    try { return await publishing; } finally { session.publishing = undefined; }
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
    await this.configuring?.catch(() => {});
    await this.releaseSession();
    await this.lock?.close();
  }
}
