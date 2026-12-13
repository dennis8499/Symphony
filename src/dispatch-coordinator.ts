import { randomUUID } from "node:crypto";
import type { Issue } from "./core";
import { foreignPending, type Session } from "./session-manager";

/** Reserve synchronously, including the time spent saving a restart. */
export class DispatchCoordinator {
  constructor(private readonly current: (session: Session) => boolean, private readonly changed: () => void,
    private readonly report: (error: unknown) => void) {}

  launch(session: Session, issue: Issue, run: (signal: AbortSignal, id: string) => Promise<void>,
    prepare?: () => Promise<void>): Promise<void> {
    const { key } = issue;
    const revision = session.connection.revision;
    const valid = () => this.current(session) && session.connection.revision === revision && session.connection.enabled &&
      session.snapshot?.issues.get(key)?.ready && !foreignPending(session, key) && !session.busyIssues.has(key);
    if (session.active || !valid()) { throw new Error("派送條件已變更，請重新同步。"); }
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, session.lifetime.signal]);
    const id = randomUUID();
    const reserved = () => !signal.aborted && session.active?.id === id && valid();
    const preparing = Promise.resolve().then(async () => {
      if (reserved()) { await prepare?.(); }
    });
    const done = preparing.then(async () => {
      if (reserved()) { await run(signal, id); }
    }).catch(this.report).finally(() => {
      if (session.active?.id === id) { session.active = undefined; this.changed(); }
    });
    session.active = { key, id, stop, done };
    this.changed();
    return preparing;
  }
}
