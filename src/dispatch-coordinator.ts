import { randomUUID } from "node:crypto";
import type { IssueSummary } from "./core";
import type { Session } from "./session-manager";

export class TaskScheduler {
  static plan(s: Session, now: number) {
    const occupied = new Map<number, number>();
    const prefs = s.prefs;
    const count = (project: number) => occupied.set(project, (occupied.get(project) ?? 0) + 1);
    for (const key of s.runs.keys()) count(Number(key.split(":")[0]));
    const pending: IssueSummary[] = [];
    if (s.stopping || !s.snapshot || s.runs.size >= prefs.max || s.proposed || s.pausedQuota) return pending;
    for (const issue of s.snapshot.issues.values()) {
      const r = s.records[issue.key];
      if (
        !issue.ready ||
        s.runs.has(issue.key) ||
        s.busyIssues.has(issue.key) ||
        r?.manualOnly ||
        r?.deleting ||
        r?.cleaned ||
        r?.publicationPending ||
        r?.mr ||
        r?.pushed ||
        (r?.groupId && r.groupId !== s.connection.group.id)
      )
        continue;
      if (r && !(r.job.phase === "queued" || (r.job.phase === "retryWaiting" && (r.job.retryAt ?? Infinity) <= now)))
        continue;
      if (!r?.manual && (!s.connection.enabled || prefs.projects[issue.projectId]?.auto !== true)) continue;
      pending.push(issue);
    }
    pending.sort(
      (a, b) =>
        Number(!!s.records[b.key]?.manual) - Number(!!s.records[a.key]?.manual) ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.projectId - b.projectId ||
        a.iid - b.iid,
    );
    const next: IssueSummary[] = [];
    for (const issue of pending) {
      if ((occupied.get(issue.projectId) ?? 0) >= prefs.perProject) continue;
      count(issue.projectId);
      next.push(issue);
      if (next.length + s.runs.size >= prefs.max) break;
    }
    return next;
  }
}

/** Reserve synchronously, before another poll can dispatch this issue. */
export class DispatchCoordinator {
  constructor(
    private readonly current: (session: Session) => boolean,
    private readonly changed: () => void,
    private readonly report: (error: unknown) => void,
  ) {}

  async launch(
    session: Session,
    issue: IssueSummary,
    run: (signal: AbortSignal, id: string) => Promise<void>,
  ): Promise<void> {
    const { key } = issue;
    const revision = session.connection.revision;
    const valid = () =>
      !session.stopping &&
      this.current(session) &&
      session.connection.revision === revision &&
      (session.connection.enabled || session.records[key]?.manual) &&
      session.snapshot?.issues.get(key)?.ready &&
      !session.busyIssues.has(key);
    if (session.runs.has(key) || !valid()) {
      throw new Error("派送條件已變更，請重新同步。");
    }
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, session.lifetime.signal]);
    const id = randomUUID();
    const reserved = () => !signal.aborted && session.runs.get(key)?.id === id && valid();
    const done = Promise.resolve()
      .then(async () => {
        if (reserved()) {
          await run(signal, id);
        }
      })
      .catch(this.report)
      .finally(() => {
        if (session.runs.get(key)?.id === id) {
          session.runs.delete(key);
          this.changed();
        }
      });
    session.runs.set(key, { key, id, stop, done });
    this.changed();
  }
}
