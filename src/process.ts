import { spawn } from "node:child_process";

export class CommandError extends Error {
  constructor(message: string, readonly code?: number, readonly output?: Buffer) { super(message); }
}

export function childEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GIT_|GITLAB_|GLAB_|GL_TOKEN$|SSH_AUTH_SOCK$|SSH_AGENT_PID$|GH_TOKEN$|GITHUB_TOKEN$|VSCODE_IPC_HOOK)/i.test(name)));
}

export async function command(executable: string, args: string[], options: {
  cwd: string; signal: AbortSignal; env?: NodeJS.ProcessEnv; input?: Buffer; captureFailureOutput?: boolean;
}): Promise<Buffer> {
  options.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd, env: options.env ?? childEnvironment(), signal: options.signal,
      windowsHide: true, stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let length = 0;
    let overflow = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > 16 * 1024 * 1024) {
        overflow = true;
        child.kill();
      } else { chunks.push(chunk); }
    });
    child.stderr?.resume();
    child.stdin?.on("error", () => { /* The exit event carries the command result. */ });
    child.stdin?.end(options.input);
    child.once("error", (error: NodeJS.ErrnoException) => reject(options.signal.aborted
      ? options.signal.reason
      : new CommandError(error.code === "ENOENT" ? `Cannot find ${executable}.` : "Could not start the local command.")));
    child.once("close", (code) => {
      if (options.signal.aborted) { reject(options.signal.reason); }
      else if (overflow) { reject(new CommandError("Command output exceeded the supported size.")); }
      else if (code !== 0) { reject(new CommandError("The local command failed.", code ?? undefined,
        options.captureFailureOutput ? Buffer.concat(chunks) : undefined)); }
      else { resolve(Buffer.concat(chunks)); }
    });
  });
}
