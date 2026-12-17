import { spawn } from "node:child_process";

export class CommandError extends Error {
  constructor(message: string, readonly code?: number, readonly stderr?: string, readonly operation?: string) { super(message); }
}

const maxStderrBytes = 4096;

export function childEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:GIT|GLAB_|GL_|SSH_AUTH_SOCK$|SSH_AGENT_PID$|VSCODE_IPC_HOOK)|TOKEN/i.test(name)));
}

export async function command(executable: string, args: string[], options: {
  cwd: string; signal: AbortSignal; env?: NodeJS.ProcessEnv; input?: Buffer;
}): Promise<Buffer> {
  options.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd, env: options.env ?? childEnvironment(), signal: options.signal,
      windowsHide: true, stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderrTruncated = false;
    let length = 0;
    let overflow = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > 16 * 1024 * 1024) {
        overflow = true;
        child.kill();
      } else { chunks.push(chunk); }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (chunk.length >= maxStderrBytes) {
        stderr = chunk.subarray(chunk.length - maxStderrBytes);
        stderrTruncated = true;
      } else if (stderr.length + chunk.length > maxStderrBytes) {
        stderr = Buffer.concat([stderr, chunk]).subarray(-(maxStderrBytes));
        stderrTruncated = true;
      } else { stderr = Buffer.concat([stderr, chunk]); }
    });
    child.stdin?.on("error", () => { /* The exit event carries the command result. */ });
    child.stdin?.end(options.input);
    child.once("error", (error: NodeJS.ErrnoException) => reject(options.signal.aborted
      ? options.signal.reason
      : new CommandError(error.code === "ENOENT" ? `Cannot find ${executable}.` : "Could not start the local command.")));
    child.once("close", (code) => {
      if (options.signal.aborted) { reject(options.signal.reason); }
      else if (overflow) { reject(new CommandError("Command output exceeded the supported size.")); }
      else if (code !== 0) {
        const output = stderr.toString("utf8").trim();
        const detail = output ? `${stderrTruncated ? "[Earlier stderr omitted]\n" : ""}${output}` : undefined;
        reject(new CommandError("The local command failed.", code ?? undefined, detail));
      }
      else { resolve(Buffer.concat(chunks)); }
    });
  });
}
