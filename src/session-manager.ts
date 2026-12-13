import { randomUUID } from "node:crypto";
import path from "node:path";
import { interruptedPublication } from "./run-state-store";
import { Git } from "./git";
import type { GitLab, Snapshot } from "./gitlab";
import type { InputQuestion } from "./interaction";
import type { Publication } from "./publish";
import { accountKey, type Connection, type Records, type RunGuard, type SdlcPending, type Store } from "./storage";

export interface Session {
  readonly managing: boolean;
  id: string;
  connection: Connection;
  client: GitLab;
  git: Git;
  records: Records;
  lifetime: AbortController;
  snapshot?: Snapshot;
  active?: { id: string; key: string; stop: AbortController; done: Promise<void> };
  waiting?: { key: string; id: string; kind: SdlcPending["kind"]; questions: InputQuestion[]; details?: string;
    resolve: (answers: Record<string, string>) => void; reject: (error: Error) => void; answering: boolean };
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


export function foreignPending(session: Session, key: string): boolean {
  const record = session.records[key];
  const groupId = record?.sdlc?.pending?.groupId;
  return record?.job.phase === "waitingForInput" && groupId !== undefined && groupId !== session.connection.group.id;
}

export class SessionManager {
  recovery: RunGuard | null = null;
  unsafeStop = false;
  private changes = Promise.resolve();
  private intent = 0;

  constructor(private readonly store: Store, private readonly caFile: () => string) {}

  async acquire(): Promise<void> {
    this.recovery = await this.store.runGuard();
    this.unsafeStop = await this.store.dispatchLease();
  }

  async release(): Promise<void> {
    await this.changes;
    if (!this.unsafeStop) { await this.store.saveDispatchLease(false); }
  }

  async confirmStop(connection: Connection | null): Promise<void> {
    if (!this.unsafeStop) { return; }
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
      session.active?.stop.abort(new Error("Dispatching was stopped."));
    }
    const saving = this.changes.then(async () => {
      if (enabled && (intent !== this.intent || session.lifetime.signal.aborted)) { return; }
      if (enabled && this.unsafeStop) { throw new Error("請先確認上次派送已停止。"); }
      if (enabled) { await this.store.saveDispatchLease(true); }
      try {
        await this.store.saveConnection({ ...session.connection, enabled });
        if (intent === this.intent) { session.connection.enabled = enabled; }
        if (!enabled && !this.unsafeStop) {
          await this.store.saveDispatchLease(false);
        }
      } catch (error) {
        if (!enabled) { this.unsafeStop = true; }
        throw error;
      }
    });
    this.changes = saving.catch(() => {});
    return saving;
  }

  async settled(): Promise<void> { await this.changes; }

  async create(connection: Connection, client: GitLab, recoverOwner: boolean): Promise<Session> {
    const git = new Git(path.join(this.store.account(connection), "workspaces"),
      client.base.protocol === "https:" ? this.caFile() || undefined : undefined);
    const records = await this.store.records(connection);
    if (recoverOwner) {
      if (this.unsafeStop) { connection.enabled = false; }
      if (connection.enabled) { await this.store.saveDispatchLease(true); }
      await git.init();
      for (const [key, record] of Object.entries(records)) {
        if (record.job.phase === "running") {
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
    return { id: randomUUID(), managing: recoverOwner, connection, client, git, records, lifetime: new AbortController(), failures: 0, nextPoll: 0,
      busyIssues: new Set(), labelUpdates: new Map(), updateVersion: 0, syncVersion: 0 };
  }
}
