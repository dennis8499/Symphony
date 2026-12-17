import { randomUUID } from "node:crypto";
import path from "node:path";
import { interruptedPublication } from "./run-state-store";
import { Git } from "./git";
import type { GitLab, Snapshot } from "./gitlab";
import type { Publication } from "./publish";
import { accountKey, type Connection, type Records, type RunGuard, type Store } from "./storage";

import { defaults, type Preferences, validate } from "./workflow";
import type { CodexSession, Transcript, AgentIdentity, Usage } from "./agent";
import type { Secrets } from "./controller";
export interface ActiveTask {
  id: string;
  key: string;
  stop: AbortController;
  done: Promise<void>;
  agent?: CodexSession;
}
export interface Session {
  runs: Map<string, ActiveTask>;
  prefs: Preferences;
  conversations: Map<string, Transcript>;
  identity?: AgentIdentity;
  proposed?: AgentIdentity;
  usage?: Usage;
  settingsRevision: number;
  pausedQuota?: number;
  stopping?: boolean;
  lastCheck?: number;
  backgroundError?: string;
  readonly managing: boolean;
  id: string;
  connection: Connection;
  client: GitLab;
  git: Git;
  records: Records;
  lifetime: AbortController;
  snapshot?: Snapshot;
  readonly active?: ActiveTask;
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

export class SessionManager {
  recovery: RunGuard | null = null;
  unsafeStop = false;
  private changes = Promise.resolve();
  private intent = 0;

  constructor(
    private readonly store: Store,
    private readonly secrets: Secrets,
    private readonly scope = "",
    private readonly legacyScope = "",
  ) {}
  private settingsName(group: number) {
    return "settings-" + group + (this.scope ? "-" + this.scope : "");
  }
  private legacySettingsNames(group: number): string[] {
    return this.legacyScope && this.legacyScope !== this.scope
      ? ["settings-" + group + "-" + this.legacyScope] : [];
  }

  async acquire(): Promise<void> {
    this.recovery = await this.store.runGuard();
    this.unsafeStop = await this.store.dispatchLease();
  }

  async release(): Promise<void> {
    await this.changes;
    if (!this.unsafeStop) {
      await this.store.saveDispatchLease(false);
    }
  }

  async confirmStop(connection: Connection | null): Promise<void> {
    if (!this.unsafeStop) {
      return;
    }
    await this.changes;
    if (connection) {
      connection.enabled = false;
      await this.store.saveConnection(connection);
    }
    await this.store.saveDispatchLease(false);
    this.unsafeStop = false;
  }

  setEnabled(session: Session, enabled: boolean): Promise<void> {
    const intent = ++this.intent;
    if (!enabled) {
      session.connection.enabled = false;
      for (const run of session.runs.values()) run.stop.abort(new Error("Dispatching was stopped."));
    }
    const saving = this.changes.then(async () => {
      if (enabled && (intent !== this.intent || session.lifetime.signal.aborted)) {
        return;
      }
      if (enabled && this.unsafeStop) {
        throw new Error("請先確認上次派送已停止。");
      }
      if (enabled) {
        await this.store.saveDispatchLease(true);
      }
      try {
        await this.store.saveConnection({ ...session.connection, enabled });
        if (intent === this.intent) {
          session.connection.enabled = enabled;
        }
        if (!enabled && !this.unsafeStop) {
          await this.store.saveDispatchLease(false);
        }
      } catch (error) {
        if (!enabled) {
          this.unsafeStop = true;
        }
        throw error;
      }
    });
    this.changes = saving.catch(() => {});
    return saving;
  }

  async settled(): Promise<void> {
    await this.changes;
  }

  async save(session: Session, prefs: Preferences, identity = session.identity) {
    validate(prefs);
    await this.store.savePrivate(this.secrets, session.connection, this.settingsName(session.connection.group.id), {
      prefs,
      identity,
    });
    session.prefs = prefs;
    session.identity = identity;
    session.settingsRevision++;
  }

  async create(connection: Connection, client: GitLab, recoverOwner: boolean): Promise<Session> {
    const git = new Git(
      path.join(this.store.account(connection), "workspaces"),
      client.tls.caFile,
      client.tls.verify,
      path.join(this.store.root, "v2", "accounts", accountKey(connection), "workspaces"),
    );
    const { prefs, identity } = await this.store.loadPrivate<{ prefs: Preferences; identity?: AgentIdentity }>(
      this.secrets,
      connection,
      this.settingsName(connection.group.id),
      { prefs: defaults() },
      this.legacySettingsNames(connection.group.id),
    );
    validate(prefs);
    const records = await this.store.records(connection);
    if (recoverOwner) {
      if (this.unsafeStop || (this.scope && !Object.values(prefs.projects).some((p) => p.auto))) {
        connection.enabled = false;
      }
      if (connection.enabled) {
        await this.store.saveDispatchLease(true);
      }
      await git.init();
      for (const [key, record] of Object.entries(records)) {
        if (
          record.job.phase === "editing" ||
          (record.target && ["queued", "retryWaiting"].includes(record.job.phase))
        ) {
          record.job.phase = "paused";
        } else if (record.job.phase === "running" || record.job.phase === "waiting") {
          if (!this.recovery) {
            this.recovery = { id: randomUUID(), account: accountKey(connection), issue: key };
            await this.store.saveRunGuard(this.recovery);
          }
        } else if (record.job.phase === "publishing") {
          records[key] = interruptedPublication(record);
        }
      }
      await this.store.saveRecords(connection, records);
    }
    const runs = new Map<string, ActiveTask>();
    const session: Session = {
      runs,
      prefs,
      identity,
      settingsRevision: 0,
      conversations: new Map(),
      get active() {
        return runs.values().next().value;
      },
      set active(value: ActiveTask | undefined) {
        runs.clear();
        if (value) runs.set(value.key, value);
      },
      id: randomUUID(),
      managing: recoverOwner,
      connection,
      client,
      git,
      records,
      lifetime: new AbortController(),
      failures: 0,
      nextPoll: 0,
      busyIssues: new Set(),
      labelUpdates: new Map(),
      updateVersion: 0,
      syncVersion: 0,
    };
    git.worktrees.configureRecords(() => session.records, updated => this.store.saveRecords(connection, updated), () => session.managing);
    return session;
  }
}
