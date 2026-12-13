import { transition, type JobEvent } from "./core";
import type { Session } from "./session-manager";
import type { RunRecord, SdlcState, Store } from "./storage";

export type RecordPatch = Partial<Omit<RunRecord, "job" | "revision">>;

/** Legacy publishing records did not distinguish preflight from a submitted request. */
export function interruptedPublication(record: RunRecord): RunRecord {
  return { ...record, job: transition(record.job, { type: "recover" }),
    publicationPending: record.publicationPending !== false, revision: (record.revision ?? 0) + 1 };
}

/** Serialize the entire read/transition/write. Readers see only committed revisions. */
export class RunStateStore {
  private writes = Promise.resolve();
  // Only one publisher can exist. Preserve its known outcome while another issue fences writes.
  private deferredPublication?: { session: Session; key: string; previous: RunRecord; record: RunRecord };
  failed?: { session: Session; key: string; record: RunRecord; answering?: boolean };

  constructor(private readonly store: Store, private readonly changed: () => void) {}

  private enqueue(action: () => Promise<void>): Promise<void> {
    const next = this.writes.then(action);
    this.writes = next.catch(() => {});
    return next.finally(this.changed);
  }

  settled(): Promise<void> { return this.writes; }

  recoverPublications(session: Session): Promise<void> {
    return this.enqueue(async () => {
      if (session.publishing || this.failed) { throw new Error("請先等待發布與狀態寫入完成。"); }
      for (const [key, record] of Object.entries(session.records)) {
        if (record.job.phase === "publishing") { await this.save(session, key, interruptedPublication(record)); }
      }
    });
  }

  retry(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.failed) { return; }
      const { session, key, record, answering } = this.failed;
      const current = session.records[key];
      if ((current?.revision ?? 0) + 1 === record.revision) {
        // A failed write before sending the request cannot be resumed as an in-flight publisher.
        const recovered = answering && current?.job.phase === "waitingForInput"
          ? { ...current, revision: record.revision }
          : record.job.phase === "publishing"
          ? { ...record, job: transition(record.job, { type: "recover" }), publicationPending: Boolean(current?.publicationPending) }
          : record;
        await this.save(session, key, recovered);
      }
      this.failed = undefined;
      const pending = this.deferredPublication;
      this.deferredPublication = undefined;
      if (pending && pending.session.records[pending.key] === pending.previous) {
        await this.save(pending.session, pending.key, pending.record);
      }
    });
  }

  move(session: Session, key: string, event: JobEvent | JobEvent[], extra: RecordPatch = {}): Promise<void> {
    return this.enqueue(async () => {
      const old = session.records[key];
      if (this.failed) {
        if (!Array.isArray(event) && event.type === "publishFailed" && old?.job.phase === "publishing") {
          // If the marker write itself failed, retry() already knows the request was never sent.
          if (this.failed.key !== key) {
            this.deferredPublication = { session, key, previous: old, record: { ...old, ...extra,
              job: transition(old.job, event), revision: (old.revision ?? 0) + 1 } };
          }
          return;
        }
        throw new Error("上次狀態寫入失敗，請先完成復原。");
      }
      let job = old?.job;
      for (const step of Array.isArray(event) ? event : [event]) { job = transition(job, step); }
      if (!job) { throw new Error("An issue transition is required."); }
      await this.save(session, key, { ...old, ...extra, job, revision: (old?.revision ?? 0) + 1,
        ...(job.phase === "running" ? {} : { candidateRunId: undefined }) },
        !Array.isArray(event) && event.type === "answerInput");
    });
  }

  saveSdlc(session: Session, key: string, sdlc: SdlcState): Promise<void> {
    return this.move(session, key, [], { sdlc });
  }

  private async save(session: Session, key: string, record: RunRecord, answering = false): Promise<void> {
    try {
      await this.store.saveRecords(session.connection, { ...session.records, [key]: record });
      session.records[key] = record;
    } catch (error) {
      this.failed = { session, key, record, answering };
      // A global persistence failure disables answers. Never leave a paused timer holding recovery open.
      if (session.waiting) {
        const reason = new Error("狀態儲存失敗，請復原後重新回答。");
        session.waiting.reject(reason);
        if (session.active?.key === session.waiting.key) { session.active.stop.abort(reason); }
      }
      throw error;
    }
  }
}
