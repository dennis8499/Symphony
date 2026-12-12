/** A deadline measured only while work is executing, not while awaiting a human. */
export class ActiveTimeout {
  readonly signal: AbortSignal;
  private readonly deadline = new AbortController();
  private remaining: number;
  private started = 0;
  private timer?: NodeJS.Timeout;
  private pauses = 0;
  private closed = false;

  constructor(milliseconds: number, parent: AbortSignal) {
    this.remaining = milliseconds;
    this.signal = AbortSignal.any([parent, this.deadline.signal]);
    this.schedule();
  }
  get expired(): boolean { return this.deadline.signal.aborted; }
  private schedule(): void {
    if (this.closed || this.pauses || this.deadline.signal.aborted) { return; }
    this.started = Date.now();
    this.timer = setTimeout(() => this.deadline.abort(new Error("The Codex turn exceeded 30 minutes of active execution.")), Math.max(0, this.remaining));
  }
  pause(): void {
    if (this.closed) { return; }
    if (this.pauses++ === 0 && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.remaining = Math.max(0, this.remaining - (Date.now() - this.started));
    }
  }
  resume(): void {
    if (this.closed || this.pauses === 0) { return; }
    if (--this.pauses === 0) { this.schedule(); }
  }
  close(): void { this.closed = true; if (this.timer) { clearTimeout(this.timer); } }
}
