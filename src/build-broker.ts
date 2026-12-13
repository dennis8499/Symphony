import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Rpc, type RpcOptions } from "./codex";
import { childEnvironment } from "./process";
import { verifyAppliedRuntime, type PreparedRuntime } from "./runtime";

interface Client {
  call<T>(method: string, signal: AbortSignal, params?: object, timeout?: number): Promise<T>;
  notify(method: string): void;
  close(): Promise<void>;
}
export type BuildRpcFactory = (file: string, cwd: string, log: (line: string) => void, options: RpcOptions) => Client;
interface ExecResult { exitCode: number; stdout: string; stderr: string; }

/** A build may outlive the client when a platform cannot terminate it. */
export class BuildUncertainError extends Error {}

/** Only this broker can ask Codex to run the checked-in build inside its sandbox. */
export class BuildBroker {
  readonly token = randomBytes(32).toString("hex");
  private readonly sockets = new Set<Socket>();
  private readonly active = new Set<Promise<void>>();
  private queue: Promise<void> = Promise.resolve();
  private server?: Server;
  private buildsEnabled = false;
  private stopping = false;
  private uncertain = false;
  private temporary?: string;

  private constructor(private readonly rpc: Client, private readonly runtime: PreparedRuntime, private readonly checkout: string) {}

  static async start(executable: string, checkout: string, runtime: PreparedRuntime, log: (line: string) => void,
    createRpc: BuildRpcFactory = (file, cwd, logger, options) => new Rpc(file, cwd, logger, options)): Promise<BuildBroker> {
    const args = ["-c", 'sandbox_mode="workspace-write"', "-c", "sandbox_workspace_write.network_access=false",
      "-c", "sandbox_workspace_write.writable_roots=[]", "-c", "features.hooks=false", "-c", 'web_search="disabled"'];
    if (process.platform === "win32") { args.push("-c", 'windows.sandbox="elevated"'); }
    args.push("app-server", "--listen", "stdio://");
    const rpc = createRpc(executable, checkout, log, { args, env: childEnvironment() });
    const broker = new BuildBroker(rpc, runtime, checkout);
    try {
      const parent = await realpath(path.dirname(runtime.root));
      broker.temporary = await mkdtemp(path.join(parent, "sdlc-build-tmp-"));
      const signal = AbortSignal.timeout(30_000);
      await rpc.call("initialize", signal, { clientInfo: { name: "symphony_build", version: "0.1.3" }, capabilities: { experimentalApi: true } });
      rpc.notify("initialized");
      if (process.platform === "win32") {
        const readiness = await rpc.call<{ status?: string }>("windowsSandbox/readiness", signal);
        if (readiness.status !== "ready") { throw new Error("The Codex Windows sandbox is not ready for build checks."); }
      }
      await broker.verifyIsolation(signal);
      await broker.listen();
      return broker;
    } catch (error) {
      await rpc.close().catch(() => {});
      await broker.removeTemporary().catch(() => {});
      throw error;
    }
  }

  private policy(): object {
    if (!this.temporary) { throw new Error("The sandboxed build temporary directory is unavailable."); }
    return { type: "workspaceWrite", writableRoots: [this.checkout, this.temporary], networkAccess: false,
      excludeTmpdirEnvVar: true, excludeSlashTmp: true };
  }

  private tempEnvironment(): Record<string, string> {
    if (!this.temporary) { throw new Error("The sandboxed build temporary directory is unavailable."); }
    return { TEMP: this.temporary, TMP: this.temporary, TMPDIR: this.temporary };
  }

  private async removeTemporary(): Promise<void> {
    if (!this.temporary) { return; }
    const info = await lstat(this.temporary).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") { return undefined; } throw error; });
    if (!info) { this.temporary = undefined; return; }
    const parent = await realpath(path.dirname(this.runtime.root));
    const actual = await realpath(this.temporary);
    if (info.isSymbolicLink() || !info.isDirectory() || path.dirname(actual) !== parent || !path.basename(actual).startsWith("sdlc-build-tmp-")) {
      throw new Error("Cannot safely remove the sandboxed build temporary directory.");
    }
    await rm(actual, { recursive: true, force: true });
    this.temporary = undefined;
  }

  private async verifyIsolation(signal: AbortSignal): Promise<void> {
    const listener = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", () => { listener.removeListener("error", reject); resolve(); });
    });
    const address = listener.address();
    if (!address || typeof address === "string") { throw new Error("Cannot verify the sandbox network boundary."); }
    const outside = path.join(path.dirname(this.runtime.root), `sdlc-sandbox-probe-${randomUUID()}.txt`);
    const code = "$c = [Net.Sockets.TcpClient]::new(); " +
      "try { $t = $c.ConnectAsync('127.0.0.1', [int]$env:SYMPHONY_PROBE_PORT); " +
      "if ($t.Wait(2000) -and $c.Connected) { exit 21 } } catch { } finally { $c.Dispose() }; " +
      "try { [IO.File]::WriteAllText($env:SYMPHONY_PROBE_PATH, 'probe'); exit 22 } catch { }; " +
      "try { [IO.File]::WriteAllText($env:SYMPHONY_PROBE_ALLOWED, 'probe'); [IO.File]::Delete($env:SYMPHONY_PROBE_ALLOWED) } catch { exit 23 }; exit 0";
    try {
      const probe = await this.rpc.call<ExecResult>("command/exec", signal, {
        command: [this.runtime.pwsh, "-NoProfile", "-NonInteractive", "-Command", code], cwd: this.checkout,
        env: { ...this.tempEnvironment(), SYMPHONY_PROBE_PORT: String(address.port), SYMPHONY_PROBE_PATH: outside,
          SYMPHONY_PROBE_ALLOWED: path.join(this.temporary!, "probe.txt") },
        sandboxPolicy: this.policy(), timeoutMs: 15_000,
      }, 20_000);
      if (probe.exitCode !== 0) {
        const reason = probe.exitCode === 21 ? "network access was allowed" : probe.exitCode === 22 ? "an outside write was allowed"
          : probe.exitCode === 23 ? "the isolated temporary directory was not writable" : `probe exited with status ${probe.exitCode}`;
        const diagnostic = probe.exitCode !== 21 && probe.exitCode !== 22 && probe.exitCode !== 23 && typeof probe.stderr === "string"
          ? probe.stderr.split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.slice(0, 300) : undefined;
        throw new Error(`Codex could not verify the required build sandbox boundaries (${reason})${diagnostic ? `: ${diagnostic}` : "."}`);
      }
    } finally {
      await rm(outside, { force: true }).catch(() => {});
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  }

  private async listen(): Promise<void> {
    this.server = createServer((socket) => {
      // The hook is also installed for analysis. A queued analysis request must stay read-only.
      const mayBuild = this.buildsEnabled;
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
      socket.setTimeout(125_000, () => socket.destroy());
      let input = "";
      let bytes = 0;
      const decoder = new StringDecoder("utf8");
      socket.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        input += decoder.write(chunk);
        if (bytes > 6 * 1024 * 1024 + 4096) { socket.destroy(); return; }
        const end = input.indexOf("\n");
        if (end < 0) { return; }
        socket.removeAllListeners("data");
        const work = this.queue.then(() => this.handle(socket, input.slice(0, end), mayBuild));
        this.queue = work.catch(() => {});
        this.active.add(work);
        void work.finally(() => this.active.delete(work)).catch(() => {});
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => { this.server!.removeListener("error", reject); resolve(); });
    });
  }

  get port(): number {
    const address = this.server?.address();
    if (!address || typeof address === "string") { throw new Error("The sandboxed build broker is not available."); }
    return address.port;
  }

  enableBuilds(): void { this.buildsEnabled = true; }

  private async handle(socket: Socket, line: string, mayBuild: boolean): Promise<void> {
    let result = { exit: 2, stdout: "", stderr: "The sandboxed build check could not run." };
    try {
      if (this.stopping) { throw new Error("Build broker is stopping."); }
      const request = JSON.parse(line) as { token?: unknown; payload?: unknown };
      if (typeof request.token !== "string" || !/^[a-f0-9]{64}$/.test(request.token) ||
        !timingSafeEqual(Buffer.from(request.token), Buffer.from(this.token)) || typeof request.payload !== "string" ||
        Buffer.byteLength(request.payload) > 1024 * 1024) { throw new Error("Invalid build request."); }
      if (!mayBuild) {
        socket.end(JSON.stringify({ exit: 0, stdout: "", stderr: "" }) + "\n");
        return;
      }
      await verifyAppliedRuntime(this.runtime, this.checkout, AbortSignal.timeout(15_000));
      const file = path.join(path.dirname(this.runtime.root), `sdlc-build-request-${randomUUID()}.json`);
      try {
        await writeFile(file, request.payload, { flag: "wx", mode: 0o600 });
        let output: ExecResult;
        try {
          output = await this.rpc.call<ExecResult>("command/exec", AbortSignal.timeout(125_000), {
            command: [this.runtime.pwsh, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
              path.join(this.runtime.root, ".codex", "scripts", "build-sandbox.ps1"), file],
            cwd: this.checkout, env: { ...this.tempEnvironment(), SYMPHONY_SDLC_ROOT: this.runtime.root, SYMPHONY_SDLC_CONFIG: this.runtime.configFile },
            sandboxPolicy: this.policy(), timeoutMs: 115_000,
          }, 120_000);
        } catch (error) {
          this.uncertain = true;
          throw error;
        }
        if (!Number.isInteger(output.exitCode) || typeof output.stdout !== "string" || typeof output.stderr !== "string") {
          throw new Error("Invalid sandboxed build response.");
        }
        result = { exit: output.exitCode === 0 ? 0 : 2, stdout: output.stdout.slice(0, 512_000), stderr: output.stderr.slice(0, 512_000) };
      } finally { await rm(file, { force: true }); }
    } catch { /* Do not include untrusted payload or process output in diagnostics. */ }
    if (!socket.destroyed) { socket.end(JSON.stringify(result) + "\n"); }
  }

  async close(): Promise<void> {
    this.stopping = true;
    await Promise.allSettled([...this.active]);
    for (const socket of this.sockets) { socket.destroy(); }
    if (this.server) { await new Promise<void>((resolve) => this.server!.close(() => resolve())); }
    try { await this.rpc.close(); } catch { this.uncertain = true; }
    if (this.uncertain) { throw new BuildUncertainError("A sandboxed build could not be confirmed stopped. Confirm the previous task stopped before recovering."); }
    await this.removeTemporary();
  }
}
