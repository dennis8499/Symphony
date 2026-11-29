import { execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { spawnSupervised } from './process';

export type CheckCommand = string[];
export interface CodexReport {
  outcome: 'ready' | 'blocked';
  summary: string;
}

type Json = Record<string, unknown>;
type Progress = (message: string) => void;
type Pending = { resolve: (value: Json) => void; reject: (error: Error) => void };
const execFileAsync = promisify(execFile);
const rpcTimeout = 30_000;
const checkTimeout = 5 * 60_000;
const turnIdleTimeout = 15 * 60_000;
const interruptTimeout = 5_000;
const maxMessageLength = 8 * 1024 * 1024;

const reportSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    outcome: { type: 'string', enum: ['ready', 'blocked'] },
    summary: { type: 'string' },
  },
  required: ['outcome', 'summary'],
};

function object(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}

export function parseChecks(value: unknown): CheckCommand[] {
  if (!Array.isArray(value) || value.length > 16) throw new Error('驗證命令必須是最多 16 組的 JSON 參數陣列。');
  return value.map(argv => {
    if (!Array.isArray(argv) || !argv.length || argv.length > 64 || typeof argv[0] !== 'string' || !argv[0].trim()
        || !argv.every(arg => typeof arg === 'string' && arg.length <= 4096 && !/[\0\r\n]/.test(arg))) {
      throw new Error('每組驗證命令須包含可執行檔名稱及個別參數。');
    }
    return argv as string[];
  });
}

function parseReport(value: unknown): CodexReport {
  const data = object(value);
  if ((data.outcome !== 'ready' && data.outcome !== 'blocked') || typeof data.summary !== 'string' || !data.summary.trim()) {
    throw new Error('Codex 回合缺少可交付的實作摘要。');
  }
  return { outcome: data.outcome, summary: data.summary.trim() };
}

export function workerEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(?:GIT_|GCM_|GITLAB(?:_|$)|CI_JOB_TOKEN$|GL_TOKEN$|GLAB_TOKEN$|SSLKEYLOGFILE$|SYMPHONY_SUPERVISOR_)/i.test(key)));
  return { ...clean, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.longpaths', GIT_CONFIG_VALUE_0: 'true' };
}

/** Newline-delimited JSON-RPC on one supervised App Server connection. */
export class CodexSession {
  private readonly pending = new Map<number, Pending>();
  private readonly notifications = new Set<(message: Json) => void>();
  private readonly closed: Promise<void>;
  private nextId = 1;
  private buffer = '';
  private failure?: Error;
  private closing?: Promise<void>;
  private implementationThread?: string;
  private completedSessionId?: string;
  lastSessionId?: string;

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly cwd: string) {
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-512); });
    this.closed = new Promise(resolve => {
      child.once('close', () => {
        this.disconnect(new Error(stderr.includes('SYMPHONY_SUPERVISOR_FAILURE')
          ? '無法建立 Windows Codex 受控程序。' : 'Codex App Server 已中斷連線。'));
        resolve();
      });
    });
    child.on('error', () => this.disconnect(new Error('無法啟動 Codex App Server。')));
    child.stdin.on('error', () => this.disconnect(new Error('Codex App Server 輸入連線中斷。')));
    child.stdout.on('error', () => this.disconnect(new Error('Codex App Server 輸出連線中斷。')));
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.read(chunk));
  }

  async initialize(signal: AbortSignal): Promise<void> {
    await this.request('initialize', {
      clientInfo: { name: 'symphony_gitlab_board', title: 'Symphony GitLab Board', version: '0.1.3' },
    }, signal);
    this.send({ method: 'initialized', params: {} });
    const readiness = await this.request('windowsSandbox/readiness', {}, signal);
    if (readiness.status !== 'ready') throw new Error('請先在 Codex CLI 完成 Windows 沙箱設定。');
    const auth = await this.request('account/read', { refreshToken: false }, signal);
    if (auth.requiresOpenaiAuth !== false && !auth.account) throw new Error('請先執行 codex login。');
  }

  async implement(loadPrompt: () => Promise<string>, signal: AbortSignal, progress: Progress): Promise<CodexReport> {
    this.lastSessionId = undefined;
    this.implementationThread ??= await this.startThread(false, signal);
    signal.throwIfAborted();
    return parseReport(await this.runTurn(this.implementationThread, await loadPrompt(), this.sandboxPolicy(),
      reportSchema, signal, progress));
  }

  async plan(loadPrompt: () => Promise<string>, outputSchema: Json, signal: AbortSignal, progress: Progress): Promise<unknown> {
    this.lastSessionId = undefined;
    const threadId = await this.startThread(true, signal);
    signal.throwIfAborted();
    return this.runTurn(threadId, await loadPrompt(), { type: 'readOnly', networkAccess: false },
      outputSchema, signal, progress);
  }

  private async startThread(readOnly: boolean, signal: AbortSignal): Promise<string> {
    const settings = await this.request('config/read', { cwd: this.cwd, includeLayers: false }, signal);
    // Config tables merge across layers. Each configured MCP server must be explicitly disabled.
    const servers = Object.fromEntries(Object.keys(object(object(settings.config).mcp_servers))
      .map(name => [name, { enabled: false }]));
    const thread = await this.request('thread/start', {
      cwd: this.cwd, sandbox: readOnly ? 'read-only' : 'workspace-write',
      approvalPolicy: 'never', approvalsReviewer: 'user', ephemeral: true,
      config: {
        mcp_servers: servers, web_search: 'disabled',
        sandbox_workspace_write: { writable_roots: [this.cwd], network_access: false,
          exclude_tmpdir_env_var: true, exclude_slash_tmp: true },
      },
    }, signal);
    const threadId = object(thread.thread).id;
    if (typeof threadId !== 'string' || !threadId) throw new Error('Codex 未回傳對話識別碼。');
    return threadId;
  }

  async check(command: CheckCommand, signal: AbortSignal): Promise<number> {
    return (await this.observe(command, signal)).exitCode;
  }

  async observe(command: CheckCommand, signal: AbortSignal): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const result = await this.request('command/exec', {
      command, cwd: this.cwd, sandboxPolicy: this.sandboxPolicy(), timeoutMs: checkTimeout, outputBytesCap: 8192,
    }, signal, checkTimeout + rpcTimeout);
    if (typeof result.exitCode !== 'number' || !Number.isInteger(result.exitCode)) {
      throw new Error('Codex 未回傳驗證命令的退出碼。');
    }
    return { exitCode: result.exitCode, stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '' };
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.child.stdin.end();
      const kill = setTimeout(() => this.child.kill(), 2000);
      this.closing = this.closed.finally(() => clearTimeout(kill));
    }
    return this.closing;
  }

  private sandboxPolicy(): Json {
    return {
      type: 'workspaceWrite', writableRoots: [this.cwd], networkAccess: false,
      excludeTmpdirEnvVar: true, excludeSlashTmp: true,
    };
  }

  private runTurn(threadId: string, prompt: string, sandboxPolicy: Json, outputSchema: Json,
    signal: AbortSignal, progress: Progress): Promise<unknown> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      let turnId: string | undefined;
      const answers = new Map<string, string>();
      let blocked = false;
      let settled = false;
      let interrupted = false;
      let idle: ReturnType<typeof setTimeout> | undefined;
      let cancellation: ReturnType<typeof setTimeout> | undefined;
      const finish = (error: Error | undefined, report?: unknown) => {
        if (settled) return;
        settled = true;
        this.notifications.delete(onMessage);
        signal.removeEventListener('abort', interrupt);
        clearTimeout(idle);
        clearTimeout(cancellation);
        if (error === undefined && report !== undefined) resolve(report);
        else reject(error ?? new Error('Codex 回合未完成。'));
      };
      const abortError = () => new Error('本次執行已取消。');
      const interrupt = () => {
        cancellation ??= setTimeout(() => finish(abortError()), interruptTimeout);
        if (turnId && !interrupted) {
          interrupted = true;
          void this.request('turn/interrupt', { threadId, turnId }, undefined, interruptTimeout).catch(() => undefined);
        }
      };
      const activity = () => {
        clearTimeout(idle);
        idle = setTimeout(() => finish(new Error('Codex App Server 長時間未回報進度。')), turnIdleTimeout);
      };
      const onMessage = (message: Json) => {
        if (message.method === 'transport/closed') {
          finish(signal.aborted ? abortError() : this.failure);
          return;
        }
        const params = object(message.params);
        if (params.threadId !== threadId) return;
        const turn = object(params.turn);
        const eventId = typeof turn.id === 'string' ? turn.id : params.turnId;
        if (typeof eventId === 'string' && this.completedSessionId === threadId + '-' + eventId) return;
        if (turnId && eventId !== undefined && eventId !== turnId) return;
        if (message.method === 'turn/started' && typeof eventId === 'string') turnId = eventId;
        if (signal.aborted) interrupt();
        activity();
        if (message.id !== undefined) blocked = true;
        const item = object(params.item);
        if (message.method === 'item/started' && item.type === 'commandExecution') progress('Codex 正在執行本機命令。');
        if (message.method === 'item/completed' && item.type === 'agentMessage'
            && item.phase !== 'commentary' && typeof item.text === 'string' && typeof eventId === 'string') {
          answers.set(eventId, item.text);
        }
        if (message.method !== 'turn/completed' || typeof eventId !== 'string') return;
        this.lastSessionId = this.completedSessionId = threadId + '-' + eventId;
        if (signal.aborted || turn.status === 'interrupted') finish(abortError());
        else if (blocked) finish(new Error('Codex 回合需要額外輸入或權限。'));
        else if (turn.status !== 'completed') finish(new Error('Codex 未完成本次回合。'));
        else {
          try { finish(undefined, JSON.parse(answers.get(eventId) ?? '')); }
          catch { finish(new Error('Codex 回合缺少可讀取的結構化結果。')); }
        }
      };
      this.notifications.add(onMessage);
      signal.addEventListener('abort', interrupt, { once: true });
      activity();
      void this.request('turn/start', {
        threadId, cwd: this.cwd, input: [{ type: 'text', text: prompt }],
        approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy, outputSchema,
      }).then(result => {
        if (settled) return;
        const id = object(result.turn).id;
        if (typeof id !== 'string' || !id || (turnId && id !== turnId)) {
          finish(new Error('Codex 回合識別碼無效。'));
          return;
        }
        turnId = id;
        if (signal.aborted) interrupt();
      }, error => finish(error));
    });
  }

  private request(method: string, params: Json, signal?: AbortSignal, timeoutMs = rpcTimeout): Promise<Json> {
    signal?.throwIfAborted();
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      };
      const abort = () => {
        cleanup();
        reject(new Error('本次執行已取消。'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('等候 Codex App Server 回覆逾時（' + method + '）。'));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => { cleanup(); resolve(value); },
        reject: error => { cleanup(); reject(error); },
      });
      signal?.addEventListener('abort', abort, { once: true });
      this.send({ id, method, params });
    });
  }

  private read(chunk: string): void {
    if (this.failure) return;
    this.buffer += chunk;
    let end = this.buffer.indexOf('\n');
    while (end >= 0 && end <= maxMessageLength) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      try {
        if (line.trim()) this.receive(object(JSON.parse(line)));
      } catch {
        this.disconnect(new Error('Codex App Server 回傳無法處理的 JSONL。'));
        return;
      }
      end = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > maxMessageLength) this.disconnect(new Error('Codex App Server 訊息超過上限。'));
  }

  private receive(message: Json): void {
    const { id, method } = message;
    if (typeof method === 'string') {
      if (typeof id === 'number' || typeof id === 'string') {
        if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
          this.send({ id, result: { decision: 'decline' } });
        } else if (method === 'item/permissions/requestApproval') {
          this.send({ id, result: { permissions: {}, scope: 'turn' } });
        } else {
          this.send({ id, error: { code: -32601, message: 'This run uses noninteractive workspace permissions.' } });
        }
      }
      for (const listener of this.notifications) listener(message);
      return;
    }
    if (typeof id !== 'number') return;
    const pending = this.pending.get(id);
    if (!pending) return;
    if ('error' in message) {
      const code = object(message.error).code;
      pending.reject(new Error('Codex App Server 拒絕請求（' + (typeof code === 'number' ? code : 'RPC') + '）。'));
    } else pending.resolve(object(message.result));
  }

  private send(message: Json): void {
    if (!this.failure) this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  private disconnect(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const request of this.pending.values()) request.reject(error);
    for (const listener of this.notifications) listener({ method: 'transport/closed' });
  }
}

export async function openCodex(executable: string, cwd: string, signal: AbortSignal): Promise<CodexSession> {
  signal.throwIfAborted();
  if (process.platform !== 'win32' || !isAbsolute(executable) || extname(executable).toLowerCase() !== '.exe') {
    throw new Error('請選擇 Windows 原生 Codex CLI 的 codex.exe。');
  }
  const path = await realpath(executable).catch(() => '');
  if (!path || extname(path).toLowerCase() !== '.exe' || !(await stat(path)).isFile()) {
    throw new Error('找不到所選的 Codex CLI。');
  }
  const env = workerEnvironment();
  const { stdout } = await execFileAsync(path, ['--version'], { cwd, env, signal, timeout: 10_000, windowsHide: true })
    .catch(() => { throw new Error('無法執行 Codex CLI 版本檢查。'); });
  const version = /^codex-cli\s+(\d+)\.(\d+)\.(\d+)([-\s+]|$)/m.exec(stdout);
  if (!version || (Number(version[1]) === 0 && Number(version[2]) < 170)
      || (version[1] === '0' && version[2] === '170' && version[3] === '0' && version[4] === '-')) {
    throw new Error('請使用 Codex CLI 0.170.0 或更新版本。');
  }
  signal.throwIfAborted();
  const child = spawnSupervised(path, ['app-server', '--listen', 'stdio://', '--disable', 'apps', '--disable', 'plugins',
    '--disable', 'hooks', '--disable', 'browser_use', '--disable', 'computer_use'], cwd, env);
  const session = new CodexSession(child, cwd);
  try {
    await session.initialize(signal);
    return session;
  } catch (error) {
    await session.close();
    throw error;
  }
}
