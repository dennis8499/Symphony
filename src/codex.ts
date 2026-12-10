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
interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; }
interface Turn { id: string; status: string; error?: { codexErrorInfo?: unknown } | null; }

class Rpc {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private readonly completed = new Map<string, Turn>();
  private readonly waiters = new Map<string, (turn: Turn) => void>();
  private nextId = 0;
  private failure?: Error;
  private pendingTurnFailure?: (error: Error) => void;
  private readonly exited: Promise<void>;

  constructor(executable: string, cwd: string, log: (message: string) => void) {
    this.child = spawn(executable, [
      "-c", 'approval_policy="never"', "-c", 'sandbox_mode="workspace-write"',
      "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.writable_roots=[]",
      "-c", "features.apps=false", "-c", "features.plugins=false", "-c", "features.codex_hooks=false", "-c", 'web_search="disabled"',
      "app-server", "--listen", "stdio://",
    ], { cwd, env: childEnvironment(), windowsHide: true, stdio: "pipe" });
    this.child.stderr.resume();
    this.child.stdin.on("error", () => this.fail(new TransientError("Codex app-server stopped accepting input.")));
    this.child.on("error", () => this.fail(new Error("Could not launch Codex app-server.")));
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
        const error = new Error("Codex requested operator input or approval. Review the checkout and retry when ready.");
        this.child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32001, message: "Operator input is required" } }) + "\n");
        this.fail(error);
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
      const dispose = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.pending.delete(id);
      };
      const cancel = () => { dispose(); reject(signal.reason); };
      const timer = setTimeout(() => { dispose(); reject(new TransientError(`Codex timed out during ${method}.`)); }, timeout);
      this.pending.set(id, {
        resolve: (value) => { dispose(); resolve(value as T); },
        reject: (error) => { dispose(); reject(error); },
      });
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
    const stop = setTimeout(() => { this.child.kill(); }, 2000);
    stop.unref();
    try { await this.exited; } finally { clearTimeout(stop); }
  }
}

interface Sandbox { type?: string; networkAccess?: boolean; }

export async function runCodex(executable: string, cwd: string, prompt: string, signal: AbortSignal,
  log: (message: string) => void): Promise<void> {
  signal.throwIfAborted();
  const timeout = AbortSignal.timeout(30 * 60 * 1000);
  const runSignal = AbortSignal.any([signal, timeout]);
  const rpc = new Rpc(executable, cwd, log);
  let threadId: string | undefined;
  let turnId: string | undefined;
  try {
    await rpc.call("initialize", runSignal, { clientInfo: { name: "symphony_gitlab", title: "Symphony for GitLab", version: "0.1.0" } });
    rpc.notify("initialized");
    if (process.platform === "win32") {
      const windows = await rpc.call<{ status: string }>("windowsSandbox/readiness", runSignal);
      if (windows.status !== "ready") { throw new Error("Set up the Codex Windows sandbox before starting the issue."); }
    }
    const account = await rpc.call<{ account: unknown; requiresOpenaiAuth: boolean }>("account/read", runSignal, { refreshToken: false });
    if (account.requiresOpenaiAuth && !account.account) { throw new Error("Sign in to Codex CLI before starting the issue."); }
    const { config } = await rpc.call<{ config: { mcp_servers?: Record<string, unknown>; plugins?: Record<string, unknown> } }>(
      "config/read", runSignal, { cwd, includeLayers: false });
    const disable = (items?: Record<string, unknown>) => Object.fromEntries(Object.keys(items ?? {}).map((name) => [name, { enabled: false }]));
    const thread = await rpc.call<{ thread: { id: string }; sandbox: Sandbox; approvalPolicy: string }>("thread/start", runSignal, {
      cwd, sandbox: "workspace-write", approvalPolicy: "never", ephemeral: true,
      config: { mcp_servers: disable(config.mcp_servers), plugins: disable(config.plugins),
        features: { apps: false, plugins: false, codex_hooks: false }, web_search: "disabled" },
    }, 30_000);
    threadId = thread.thread.id;
    if (thread.sandbox?.type !== "workspaceWrite" || thread.sandbox.networkAccess !== false || thread.approvalPolicy !== "never") {
      throw new Error("Codex did not apply the required workspace sandbox and approval policy.");
    }
    const tools = await rpc.call<{ data: { tools?: object }[]; nextCursor?: string }>("mcpServerStatus/list", runSignal,
      { threadId, detail: "toolsAndAuthOnly" });
    if (tools.nextCursor || tools.data.some((server) => Object.keys(server.tools ?? {}).length > 0)) {
      throw new Error("Disable external tools for the Codex session before dispatching.");
    }
    const started = await rpc.call<{ turn: Turn }>("turn/start", runSignal, {
      threadId, cwd, approvalPolicy: "never",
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
