import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, lstat, readFile, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { childEnvironment } from "./process";
import { within } from "./git";
import { TransientError } from "./gitlab";

export async function findCodex(explicit: string): Promise<string> {
  const windows = process.platform === "win32";
  if (explicit && (!path.isAbsolute(explicit) || (windows && path.extname(explicit).toLowerCase() !== ".exe"))) {
    throw new Error("Set Symphony: Codex Executable to the absolute path of the native Codex executable.");
  }
  const candidates = explicit ? [explicit] : [];
  if (!explicit) {
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const vendor = `${arch === "arm64" ? "aarch64" : "x86_64"}-pc-windows-msvc`;
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!path.isAbsolute(dir)) { continue; }
      candidates.push(path.join(dir, windows ? "codex.exe" : "codex"));
      if (windows) {
        const modules = path.join(dir, "node_modules", "@openai");
        const pkg = `codex-win32-${arch}`;
        for (const scope of [modules, path.join(modules, "codex", "node_modules", "@openai")]) {
          candidates.push(path.join(scope, pkg, "vendor", vendor, "bin", "codex.exe"));
        }
      }
    }
  }
  for (const candidate of candidates) {
    try {
      const actual = await realpath(candidate);
      if ((await lstat(actual)).isFile()) { await access(actual, constants.X_OK); return actual; }
    } catch { /* Continue searching PATH. */ }
  }
  throw new Error("Codex CLI was not found. Install it or set Symphony: Codex Executable.");
}

export async function workflowBody(cwd: string): Promise<string> {
  const file = path.join(cwd, "WORKFLOW.md");
  let info;
  try { info = await lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { return ""; }
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || !within(await realpath(cwd), await realpath(file))) {
    throw new Error("WORKFLOW.md must be a regular file inside the checkout.");
  }
  if (info.size > 128 * 1024) { throw new Error("WORKFLOW.md exceeds 128 KiB."); }
  return (await readFile(file, "utf8")).replace(/^\uFEFF/, "").replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim();
}

interface RpcMessage { id?: number | string; method?: string; result?: unknown; error?: unknown; params?: unknown; }
interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; pause: () => void; resume: () => void; }
interface Turn { id: string; status: string; error?: { codexErrorInfo?: unknown } | null; }
export class CodexShutdownUncertainError extends Error {}

export interface RpcOptions {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  onRequest?: (method: string, params: unknown) => Promise<unknown>;
  onNotification?: (method: string, params: unknown) => void;
}

export class Rpc {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private readonly completed = new Map<string, Turn>();
  private readonly waiters = new Map<string, (turn: Turn) => void>();
  private nextId = 0;
  private failure?: Error;
  private pendingTurnFailure?: (error: Error) => void;
  private operatorRequests = 0;
  private readonly exited: Promise<void>;
  private readonly terminated: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(executable: string, cwd: string, log: (message: string) => void, options: RpcOptions = {}) {
    this.child = spawn(executable, options.args ?? [
      "-c", 'sandbox_mode="workspace-write"',
      "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.writable_roots=[]",
      "-c", 'web_search="disabled"',
      "app-server", "--listen", "stdio://",
    ], { cwd, env: options.env ?? childEnvironment(), windowsHide: true, stdio: "pipe" });
    this.child.stderr.resume();
    this.child.stdin.on("error", () => this.fail(new TransientError("Codex app-server stopped accepting input.")));
    this.child.on("error", () => this.fail(new Error("Could not launch Codex app-server.")));
    this.terminated = new Promise((resolve) => {
      let settled = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (!settled) { settled = true; resolve({ code, signal }); }
      };
      this.child.once("exit", finish);
      this.child.once("error", () => finish(null, null));
    });
    this.exited = new Promise((resolve) => this.child.once("close", () => {
      this.fail(new TransientError("Codex app-server exited before the turn completed."));
      resolve();
    }));
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      let message: RpcMessage;
      try { message = JSON.parse(line) as RpcMessage; }
      catch { this.fail(new Error("Codex app-server returned invalid JSON.")); return; }
      if (message.method && message.id !== undefined) {
        if (/^[\w/]+$/.test(message.method)) { log(`Codex requested operator action (${message.method}).`); }
        const id = message.id;
        const request = options.onRequest;
        if (!request) {
          this.child.stdin.write(JSON.stringify({ id, error: { code: -32001, message: "Operator input is required" } }) + "\n");
          this.fail(new Error("Codex requested operator input or approval. Review the checkout and retry when ready."));
        } else {
          if (this.operatorRequests++ === 0) { for (const entry of this.pending.values()) { entry.pause(); } }
          void Promise.resolve().then(() => request(message.method!, message.params)).then((result) => {
            if (this.child.stdin.writable && !this.failure) { this.child.stdin.write(JSON.stringify({ id, result }) + "\n"); }
          }, (error: unknown) => {
            if (this.child.stdin.writable) {
              this.child.stdin.write(JSON.stringify({ id, error: { code: -32001, message: "Operator action was not completed" } }) + "\n");
            }
            this.fail(error instanceof Error ? error : new Error("Codex operator action failed."));
            // An unsupported or cancelled request must not let a non-blocking
            // turn continue while the host unwinds.
            this.child.kill();
          }).finally(() => {
            if (--this.operatorRequests === 0) { for (const entry of this.pending.values()) { entry.resume(); } }
          });
        }
      } else if (typeof message.id === "number") {
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) { entry?.reject(new Error("Codex rejected an app-server request. Check the CLI and sandbox configuration.")); }
        else { entry?.resolve(message.result); }
      } else if (message.method === "turn/completed") {
        const turn = (message.params as { turn?: Turn } | undefined)?.turn;
        if (!turn?.id) { return; }
        const waiter = this.waiters.get(turn.id);
        if (waiter) { waiter(turn); }
        else { this.completed.set(turn.id, turn); }
      } else if (message.method === "turn/started") {
        log("Codex turn started.");
      }
      if (message.method && message.id === undefined) {
        try { options.onNotification?.(message.method, message.params); }
        catch (error) { this.fail(error instanceof Error ? error : new Error("Invalid Codex notification.")); }
      }
    });
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const pending of this.pending.values()) { pending.reject(error); }
    this.pending.clear();
    this.pendingTurnFailure?.(error);
  }

  async call<T>(method: string, signal: AbortSignal, params?: object, timeout = 15_000): Promise<T> {
    signal.throwIfAborted();
    if (this.failure) { throw this.failure; }
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let started = 0;
      let remaining = timeout;
      let disposed = false;
      const dispose = () => {
        disposed = true;
        if (timer) { clearTimeout(timer); timer = undefined; }
        signal.removeEventListener("abort", cancel);
        this.pending.delete(id);
      };
      const cancel = () => { dispose(); reject(signal.reason); };
      const pause = () => {
        if (!timer) { return; }
        clearTimeout(timer);
        timer = undefined;
        remaining = Math.max(0, remaining - (Date.now() - started));
      };
      const resume = () => {
        if (disposed || timer) { return; }
        started = Date.now();
        timer = setTimeout(() => { dispose(); reject(new TransientError(`Codex timed out during ${method}.`)); }, remaining);
      };
      this.pending.set(id, {
        resolve: (value) => { dispose(); resolve(value as T); },
        reject: (error) => { dispose(); reject(error); },
        pause, resume,
      });
      if (!this.operatorRequests) { resume(); }
      signal.addEventListener("abort", cancel, { once: true });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  notify(method: string): void { this.child.stdin.write(JSON.stringify({ method }) + "\n"); }

  async waitForTurn(id: string, signal: AbortSignal): Promise<Turn> {
    signal.throwIfAborted();
    if (this.failure) { throw this.failure; }
    const early = this.completed.get(id);
    if (early) { this.completed.delete(id); return early; }
    return new Promise<Turn>((resolve, reject) => {
      const dispose = () => {
        this.waiters.delete(id);
        this.pendingTurnFailure = undefined;
        signal.removeEventListener("abort", cancel);
      };
      const cancel = () => { dispose(); reject(signal.reason); };
      this.waiters.set(id, (turn) => { dispose(); resolve(turn); });
      this.pendingTurnFailure = (error) => { dispose(); reject(error); };
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  async interrupt(threadId: string, turnId: string): Promise<void> {
    if (this.failure && this.child.stdin.writable) {
      this.child.stdin.write(JSON.stringify({ id: ++this.nextId, method: "turn/interrupt", params: { threadId, turnId } }) + "\n");
      return;
    }
    await this.call("turn/interrupt", AbortSignal.timeout(3000), { threadId, turnId }, 3000).catch(() => {});
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    const stop = setTimeout(() => { try { this.child.kill(); } catch { /* The bounded deadline will report an uncertain stop. */ } }, 2000);
    stop.unref();
    let deadline: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([this.terminated, new Promise<undefined>((resolve) => {
        deadline = setTimeout(() => resolve(undefined), 5000);
      })]);
      // A background helper can inherit these pipes after Codex itself has
      // exited; waiting for its EOF would keep the task open indefinitely.
      this.child.stdout.destroy();
      this.child.stderr.destroy();
      if (!outcome || outcome.code !== 0 || outcome.signal || this.child.killed) {
        const status = !outcome ? "no exit reported" : outcome.signal ? `signal ${outcome.signal}`
          : outcome.code === null ? "no exit code" : `exit ${outcome.code}`;
        throw new CodexShutdownUncertainError(`Codex could not be confirmed stopped (${status}). Confirm the previous task stopped before recovering.`);
      }
    } finally { clearTimeout(stop); if (deadline) { clearTimeout(deadline); } }
  }
}

interface Sandbox { type?: string; networkAccess?: boolean; }

export interface AvailableModel { id: string; model: string; displayName: string; isDefault: boolean; efforts: string[]; }
export async function availableModels(executable: string, cwd: string, signal: AbortSignal): Promise<AvailableModel[]> {
  const rpc = new Rpc(executable, cwd, () => {}, { args: ["-c", "features.hooks=false", "-c", "features.apps=false",
    "-c", "features.plugins=false", "app-server", "--listen", "stdio://"] });
  try {
    await rpc.call("initialize", signal, { clientInfo: { name: "symphony_gitlab", version: "0.1.1" } });
    rpc.notify("initialized");
    const models: AvailableModel[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await rpc.call<{ data: { id: string; model: string; displayName: string; isDefault: boolean;
        supportedReasoningEfforts: { reasoningEffort: string }[] }[]; nextCursor?: string | null }>("model/list", signal,
        { cursor, limit: 100, includeHidden: false });
      if (!Array.isArray(page.data)) { throw new Error("Cannot read the Codex model list."); }
      for (const model of page.data) {
        if (typeof model.id !== "string" || typeof model.model !== "string" || typeof model.displayName !== "string" ||
          !Array.isArray(model.supportedReasoningEfforts) || model.model.length > 128 || model.displayName.length > 256) {
          throw new Error("Cannot read the Codex model list.");
        }
        models.push({ id: model.id, model: model.model, displayName: model.displayName, isDefault: model.isDefault === true,
          efforts: model.supportedReasoningEfforts.map((entry) => entry.reasoningEffort).filter((effort) => typeof effort === "string") });
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && (seen.has(cursor) || seen.size >= 100)) { throw new Error("Codex model pagination did not advance."); }
      if (cursor) { seen.add(cursor); }
    } while (cursor);
    return models;
  } finally { await rpc.close(); }
}

export async function runCodex(executable: string, cwd: string, prompt: string, signal: AbortSignal,
  log: (message: string) => void): Promise<void> {
  signal.throwIfAborted();
  const timeout = AbortSignal.timeout(30 * 60 * 1000);
  const runSignal = AbortSignal.any([signal, timeout]);
  const rpc = new Rpc(executable, cwd, log);
  let threadId: string | undefined;
  let turnId: string | undefined;
  try {
    await rpc.call("initialize", runSignal, { clientInfo: { name: "symphony_gitlab", title: "Symphony for GitLab", version: "0.1.1" } });
    rpc.notify("initialized");
    if (process.platform === "win32") {
      const windows = await rpc.call<{ status: string }>("windowsSandbox/readiness", runSignal);
      if (windows.status !== "ready") { throw new Error("Set up the Codex Windows sandbox before starting the issue."); }
    }
    const account = await rpc.call<{ account: unknown; requiresOpenaiAuth: boolean }>("account/read", runSignal, { refreshToken: false });
    if (account.requiresOpenaiAuth && !account.account) { throw new Error("Sign in to Codex CLI before starting the issue."); }
    const thread = await rpc.call<{ thread: { id: string }; sandbox: Sandbox; approvalPolicy: string }>("thread/start", runSignal, {
      cwd, sandbox: "workspace-write", ephemeral: true,
    }, 30_000);
    threadId = thread.thread.id;
    if (thread.sandbox?.type !== "workspaceWrite" || thread.sandbox.networkAccess !== false) {
      throw new Error("Codex did not apply the required workspace sandbox and approval policy.");
    }
    const started = await rpc.call<{ turn: Turn }>("turn/start", runSignal, {
      threadId, cwd,
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [cwd], networkAccess: false,
        excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      input: [{ type: "text", text: prompt, text_elements: [] }],
    });
    turnId = started.turn.id;
    const finished = await rpc.waitForTurn(turnId, runSignal);
    if (finished.status !== "completed") {
      const errorInfo = JSON.stringify(finished.error?.codexErrorInfo ?? "");
      if (/serverOverloaded|connectionFailed|responseStreamDisconnected|responseStreamConnectionFailed/i.test(errorInfo)) {
        throw new TransientError("Codex could not complete the turn because its connection was interrupted.");
      }
      throw new Error("Codex did not complete the turn. Review the checkout before retrying.");
    }
    log("Codex turn completed.");
  } catch (error) {
    if (threadId && turnId) { await rpc.interrupt(threadId, turnId); }
    if (timeout.aborted && !signal.aborted) { throw new TransientError("The Codex turn exceeded 30 minutes."); }
    throw error;
  } finally { await rpc.close(); }
}
