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
    const dirs=(process.env.PATH??"").split(path.delimiter);
    if(windows&&process.env.APPDATA)dirs.push(path.join(process.env.APPDATA,"npm"));
    for (const dir of new Set(dirs)) {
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
  const project = await readWorkflow(cwd);
  if (project !== undefined) { return project; }
  const bundled = await readWorkflow(path.resolve(__dirname, ".."));
  if (!bundled) { throw new Error("找不到內建 WORKFLOW.md，請重新安裝 Symphony。"); }
  return bundled;
}

export async function readWorkflow(cwd: string,raw = false): Promise<string | undefined> {
  const file = path.join(cwd, "WORKFLOW.md");
  let info;
  try { info = await lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { return undefined; }
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || !within(await realpath(cwd), await realpath(file))) {
    throw new Error("WORKFLOW.md must be a regular file inside the checkout.");
  }
  if (info.size > 128 * 1024) { throw new Error("WORKFLOW.md exceeds 128 KiB."); }
  const bytes = await readFile(file);
  if (bytes.length > 128 * 1024) { throw new Error("WORKFLOW.md exceeds 128 KiB."); }
  const markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if(raw) return markdown;
  const header = /^---\r?\n/.exec(markdown);
  if (header) {
    const rest = markdown.slice(header[0].length);
    const closing = /^---\r?$/m.exec(rest);
    if (closing) { return rest.slice(closing.index + closing[0].length).trim(); }
  }
  return markdown.trim();
}

interface RpcMessage { id?: number | string; method?: string; result?: unknown; error?: unknown; params?: unknown; }
interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; }
interface Turn { id: string; status: string; error?: { codexErrorInfo?: unknown } | null; }
export class CodexShutdownUncertainError extends Error {}

export interface RpcOptions {
  receive?: (name:string,data:unknown)=>void;
  request?: (name:string,data:unknown,id:string|number)=>Promise<unknown>;

  args?: string[];
  env?: NodeJS.ProcessEnv;
}

const disabledFeatures = {
  hooks: false, apps: false, plugins: false, multi_agent: false, multi_agent_v2: false, request_permissions_tool: false,
};

export class Rpc {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private readonly completed = new Map<string, Turn>();
  private readonly waiters = new Map<string, (turn: Turn) => void>();
  private nextId = 0;
  private failure?: Error;
  private pendingTurnFailure?: (error: Error) => void;
  private readonly terminated: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(executable: string, cwd: string, log: (message: string) => void, options: RpcOptions = {}) {
    this.child = spawn(executable, options.args ?? [
      "-c", 'sandbox_mode="workspace-write"',
      "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.writable_roots=[]",
      "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true", "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
      "-c", 'web_search="disabled"', "-c", 'approval_policy="never"',
      ...Object.keys(disabledFeatures).flatMap(name => ["-c", `features.${name}=false`]),
      ...(process.platform === "win32" ? ["-c", 'windows.sandbox="elevated"'] : []),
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
    this.child.once("close", () => {
      this.fail(new TransientError("Codex app-server exited before the turn completed."));
    });
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      let message: RpcMessage;
      try { message = JSON.parse(line) as RpcMessage; }
      catch { this.fail(new Error("Codex app-server returned invalid JSON.")); return; }
      if (message.method && message.id===undefined) {
        try { options.receive?.(message.method,message.params); }
        catch (error) { this.fail(error as Error); return; }
      }
      if (message.method && message.id !== undefined) {
        if (options.request) {
          const id = message.id;
          void options.request(message.method,message.params,id).then(result=>{
            if(this.child.stdin.writable) this.child.stdin.write(JSON.stringify({id,result})+"\n");
          }).catch(()=>{
            if(this.child.stdin.writable) this.child.stdin.write(JSON.stringify({id,error:{code:-32602,message:"Request declined"}})+"\n");
          });
          return;
        }
        if (/^[\w/]+$/.test(message.method)) { log(`Codex requested operator action (${message.method}).`); }
        if (this.child.stdin.writable) {
          this.child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32001, message: "Operator input is required" } }) + "\n");
        }
        this.fail(new Error("Codex requested operator input or approval. Review the checkout and retry when ready."));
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

interface Thread {
  thread: { id: string };
  cwd: string;
  sandbox: { type: string; networkAccess?: boolean; writableRoots?: string[]; excludeTmpdirEnvVar?: boolean; excludeSlashTmp?: boolean };
  approvalPolicy: string;
}

async function startIsolatedThread(rpc: Rpc, cwd: string, signal: AbortSignal): Promise<string> {
  const { config } = await rpc.call<{ config: { mcp_servers?: object; plugins?: object } }>(
    "config/read", signal, { cwd, includeLayers: false });
  const disabled = (entries: object = {}, mcp = false) => Object.fromEntries(Object.keys(entries).map(name =>
    [name, mcp ? { enabled: false, command: "__disabled__" } : { enabled: false }]));
  const result = await rpc.call<Thread>("thread/start", signal, {
    cwd, sandbox: "workspace-write", approvalPolicy: "never", ephemeral: true, dynamicTools: [],
    config: { features: disabledFeatures, web_search: "disabled",
      mcp_servers: disabled(config.mcp_servers, true), plugins: disabled(config.plugins) },
  }, 30_000);
  const threadId = result.thread?.id;
  const sandbox = result.sandbox;
  if (!threadId || !result.cwd || path.relative(cwd, result.cwd) || result.approvalPolicy !== "never" ||
      sandbox?.type !== "workspaceWrite" || (sandbox.networkAccess !== undefined && sandbox.networkAccess !== false) ||
      sandbox.excludeTmpdirEnvVar !== true || sandbox.excludeSlashTmp !== true ||
      sandbox.writableRoots?.some(root => !path.isAbsolute(root) || path.relative(cwd, root) !== "")) {
    throw new Error("Codex did not apply the required workspace sandbox and approval policy.");
  }
  const servers = await rpc.call<{ data: { runtimeStatus?: string; tools: object; resources: unknown[]; resourceTemplates: unknown[] }[];
    nextCursor?: string }>("mcpServerStatus/list", signal, { threadId });
  if (servers.nextCursor || servers.data.some(server => server.runtimeStatus !== "disabled" ||
      Object.keys(server.tools).length || server.resources.length || server.resourceTemplates.length)) {
    throw new Error("Disable external tools for the Codex session before dispatching.");
  }
  const hooks = await rpc.call<{ data: { hooks: { enabled: boolean }[]; errors: unknown[] }[] }>("hooks/list", signal, { threadId });
  if (hooks.data.some(entry => entry.errors.length || entry.hooks.some(hook => hook.enabled !== false))) {
    throw new Error("Codex 仍有啟用的 hooks 或無法確認其狀態，已停止本次任務。");
  }
  return threadId;
}

export async function runCodex(executable: string, cwd: string, prompt: string, signal: AbortSignal,
  log: (message: string) => void, session?: {execute(exe:string,cwd:string,prompt:string,signal:AbortSignal):Promise<void>}): Promise<void> {
  signal.throwIfAborted();
  if(session) return session.execute(executable,cwd,prompt,signal);
  const timeout = AbortSignal.timeout(30 * 60 * 1000);
  const runSignal = AbortSignal.any([signal, timeout]);
  const rpc = new Rpc(executable, cwd, log);
  let threadId: string | undefined;
  let turnId: string | undefined;
  try {
    await rpc.call("initialize", runSignal, { clientInfo: { name: "symphony_gitlab", title: "Symphony for GitLab", version: "0.3.0" }, capabilities: { experimentalApi: true } });
    rpc.notify("initialized");
    if (process.platform === "win32") {
      const windows = await rpc.call<{ status: string }>("windowsSandbox/readiness", runSignal);
      if (windows.status !== "ready") { throw new Error("Set up the Codex Windows sandbox before starting the issue."); }
    }
    const account = await rpc.call<{ account: unknown; requiresOpenaiAuth: boolean }>("account/read", runSignal, { refreshToken: false });
    if (account.requiresOpenaiAuth && !account.account) { throw new Error("Sign in to Codex CLI before starting the issue."); }
    threadId = await startIsolatedThread(rpc, cwd, runSignal);
    const started = await rpc.call<{ turn: Turn }>("turn/start", runSignal, {
      threadId, cwd, approvalPolicy: "never",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [cwd], networkAccess: false,
        excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      input: [{ type: "text", text: prompt, text_elements: [] }],
    });
    turnId = started.turn.id;
    if (!turnId) { throw new Error("Codex 未回傳回合識別碼。"); }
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
