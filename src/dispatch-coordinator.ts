import { randomUUID } from "node:crypto";
import type { IssueSummary } from "./core";
import type { Session } from "./session-manager";

/** Reserve synchronously, before another poll can dispatch this issue. */
export class DispatchCoordinator {
  constructor(private readonly current: (session: Session) => boolean, private readonly changed: () => void,
    private readonly report: (error: unknown) => void) {}

  async launch(session: Session, issue: IssueSummary, run: (signal: AbortSignal, id: string) => Promise<void>): Promise<void> {
    const { key } = issue;
    const revision = session.connection.revision;
    const valid = () => this.current(session) && session.connection.revision === revision && session.connection.enabled &&
      session.snapshot?.issues.get(key)?.ready && !session.busyIssues.has(key);
    if (session.active || !valid()) { throw new Error("派送條件已變更，請重新同步。"); }
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, session.lifetime.signal]);
    const id = randomUUID();
    const reserved = () => !signal.aborted && session.active?.id === id && valid();
    const done = Promise.resolve().then(async () => {
      if (reserved()) { await run(signal, id); }
    }).catch(this.report).finally(() => {
      if (session.active?.id === id) { session.active = undefined; this.changed(); }
    });
    session.active = { key, id, stop, done };
    this.changed();
  }
}
