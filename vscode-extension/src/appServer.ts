import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const requestTimeout = 30_000;
const interruptTimeout = 5_000;
const turnIdleTimeout = 15 * 60_000;
const maxLineLength = 8 * 1024 * 1024;

const launchScript = Buffer.from(`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    $source = $env:SYMPHONY_SUPERVISOR_SOURCE
    $executable = $env:SYMPHONY_SUPERVISOR_EXECUTABLE
    $ownerId = [uint32]::Parse($env:SYMPHONY_SUPERVISOR_OWNER)
    [string[]] $arguments = ConvertFrom-Json -InputObject $env:SYMPHONY_SUPERVISOR_ARGV
    Remove-Item Env:\\SYMPHONY_SUPERVISOR_SOURCE, Env:\\SYMPHONY_SUPERVISOR_EXECUTABLE, Env:\\SYMPHONY_SUPERVISOR_OWNER, Env:\\SYMPHONY_SUPERVISOR_ARGV
    if (![IO.Path]::IsPathRooted($executable)) {
        $executable = (Get-Command -Name $executable -CommandType Application | Select-Object -First 1).Source
    }
    if ([IO.Path]::GetExtension($executable) -ine '.exe') { throw 'A native Windows executable is required.' }
    Add-Type -Path $source
    exit [SymphonyCodexProcess]::Run($executable, $arguments, $ownerId)
} catch {
    [Console]::Error.WriteLine('SYMPHONY_SUPERVISOR_FAILURE')
    exit 1
}
`, 'utf16le').toString('base64');

/** Start a native process with piped stdio and a Windows Job tied to this extension host. */
export function spawnSupervised(executable: string, args: readonly string[], cwd?: string,
  env: NodeJS.ProcessEnv = process.env): ChildProcessWithoutNullStreams {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', launchScript], {
    cwd,
    env: {
      ...env,
      SYMPHONY_SUPERVISOR_SOURCE: join(__dirname, '..', 'resources', 'CodexProcess.cs'),
      SYMPHONY_SUPERVISOR_EXECUTABLE: executable,
      SYMPHONY_SUPERVISOR_OWNER: String(process.pid),
      SYMPHONY_SUPERVISOR_ARGV: JSON.stringify(args),
    },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export interface CodexRunOptions {
  executable: string;
  cwd: string;
  skillPath: string;
  skillName: string;
  prompt: string;
  writableRoots: string[];
  runnerRuntime?: string;
  signal: AbortSignal;
  model?: string;
  effort?: string;
  onSelection?: (selection: { model: string; effort: string }) => Promise<void> | void;
  onActivity: (message: string) => void;
}

export interface CodexRunResult {
  status: 'completed' | 'interrupted' | 'failed' | 'blocked';
  message?: string;
  model?: string;
  effort?: string;
}

type JsonObject = Record<string, unknown>;
type RpcId = number | string;

class Blocked extends Error {}

const gitLongPaths = {
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.longpaths',
  GIT_CONFIG_VALUE_0: 'true',
};

function object(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function workerEnvironment(runnerRuntime?: string): NodeJS.ProcessEnv {
  // The host's fetch-only Git auth and tracing configuration must never reach an agent process.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|GCM_|GITLAB|CI_JOB_TOKEN$|GL_TOKEN$)/i.test(key)));
  return { ...clean, ...gitLongPaths, ...(runnerRuntime ? { GITLAB_WORKSPACE_RUNTIME_DIR: runnerRuntime } : {}) };
}

async function resolveExecutable(executable: string): Promise<string> {
  if (process.platform !== 'win32' || !isAbsolute(executable) || extname(executable).toLowerCase() !== '.exe') {
    throw new Blocked('請在使用者設定指定 Windows 原生 Codex CLI 執行檔的完整路徑。');
  }
  try {
    const file = await realpath(executable);
    if (extname(file).toLowerCase() === '.exe' && (await stat(file)).isFile()) return file;
  } catch { /* Missing, unresolvable, or inaccessible executable. */ }
  throw new Blocked('找不到設定的 Codex CLI 執行檔。');
}

async function checkVersion(executable: string, signal?: AbortSignal): Promise<void> {
  const { stdout } = await execFileAsync(executable, ['--version'], {
    env: workerEnvironment(), windowsHide: true, timeout: 10_000, maxBuffer: 32_768, signal,
  }).catch(() => { throw new Blocked('無法執行 Codex CLI 版本檢查。'); });
  const version = /^codex-cli\s+(\d+)\.(\d+)\.(\d+)([-\s+]|$)/m.exec(stdout);
  if (!version || (Number(version[1]) === 0 && Number(version[2]) < 170)
    || (version[1] === '0' && version[2] === '170' && version[3] === '0' && version[4] === '-')) {
    throw new Blocked('請安裝 Codex CLI 0.170.0 或更新版本。');
  }
}

type PendingRequest = {
  resolve: (value: JsonObject) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

class AppServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Set<(message: JsonObject) => void>();
  private nextId = 1;
  private buffer = '';
  private endError?: Error;
  private readonly closed: Promise<void>;
  private closing?: Promise<void>;

  constructor(executable: string, cwd?: string, runnerRuntime?: string) {
    this.child = spawnSupervised(executable, ['app-server', '--listen', 'stdio://',
      '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks',
      '--disable', 'browser_use', '--disable', 'computer_use'], cwd, workerEnvironment(runnerRuntime));
    let supervisorFailed = false;
    let stderrTail = '';
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-128);
      if (stderrTail.includes('SYMPHONY_SUPERVISOR_FAILURE')) supervisorFailed = true;
    });
    this.closed = new Promise(resolve => {
      this.child.once('close', code => {
        this.disconnect(supervisorFailed
          ? new Blocked('無法在 Windows 建立 Codex 的受控工作程序。')
          : new Error(`Codex 工作程序已結束（${code ?? '中斷'}）。`));
        resolve();
      });
    });
    this.child.on('error', () => this.disconnect(new Blocked('無法啟動 Windows Codex 工作程序。')));
    this.child.stdin.on('error', () => this.disconnect(new Error('Codex App Server 輸入連線中斷。')));
    this.child.stdout.on('error', () => this.disconnect(new Error('Codex App Server 輸出連線中斷。')));
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.read(chunk));
  }

  private disconnect(error: Error): void {
    if (this.endError) return;
    this.endError = error;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    for (const listener of this.listeners) listener({ method: 'transport/closed' });
  }

  private read(chunk: string): void {
    if (this.endError) return;
    this.buffer += chunk;
    let end = this.buffer.indexOf('\n');
    while (end !== -1 && end <= maxLineLength) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      try {
        if (line.trim().length) this.receive(object(JSON.parse(line)));
      } catch {
        this.disconnect(new Error('Codex App Server 回傳無法解析的 JSONL。'));
        return;
      }
      end = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > maxLineLength) this.disconnect(new Error('Codex App Server 單筆訊息超過上限。'));
  }

  private receive(message: JsonObject): void {
    const id = message.id;
    const method = message.method;
    if (typeof method === 'string') {
      if (typeof id === 'string' || typeof id === 'number') this.rejectServerRequest(id, method);
      for (const listener of this.listeners) listener(message);
      return;
    }
    if (typeof id !== 'number') return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if ('error' in message) {
      const code = object(message.error).code;
      pending.reject(new Error(`Codex App Server 拒絕要求（${typeof code === 'number' ? code : 'RPC'}）。`));
    } else {
      pending.resolve(object(message.result));
    }
  }

  private rejectServerRequest(id: RpcId, method: string): void {
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        this.send({ id, result: { decision: 'decline' } });
        break;
      case 'item/permissions/requestApproval':
        this.send({ id, result: { permissions: {}, scope: 'turn' } });
        break;
      case 'mcpServer/elicitation/request':
        this.send({ id, result: { action: 'decline', content: null } });
        break;
      default:
        this.send({ id, error: { code: -32601, message: 'This review runs without user interaction.' } });
    }
  }

  private send(message: JsonObject): void {
    if (this.endError) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method: string, params?: JsonObject, timeout = requestTimeout): Promise<JsonObject> {
    if (this.endError) return Promise.reject(this.endError);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex App Server 等候 ${method} 回覆逾時。`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  subscribe(listener: (message: JsonObject) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async initialize(): Promise<void> {
    await this.request('initialize', { clientInfo: { name: 'symphony_gitlab', title: 'Symphony GitLab', version: '0.1.0' } });
    this.send({ method: 'initialized' });
    const readiness = await this.request('windowsSandbox/readiness');
    if (readiness.status !== 'ready') throw new Blocked('Codex Windows 沙箱尚未就緒。請在 Codex CLI 完成沙箱設定。');
    const auth = await this.request('account/read', { refreshToken: false });
    if (auth.requiresOpenaiAuth !== false && !auth.account) throw new Blocked('Codex 尚未登入。請先在 Codex CLI 執行 codex login。');
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.child.stdin.end();
      const kill = setTimeout(() => this.child.kill(), 2_000);
      this.closing = this.closed.finally(() => clearTimeout(kill));
    }
    return this.closing;
  }
}

async function verifySkill(server: AppServer, cwd: string, skillPath: string, skillName: string): Promise<string> {
  const path = await realpath(skillPath).catch(() => { throw new Blocked('找不到已安裝的審查 Skill。'); });
  await server.request('skills/extraRoots/set', { extraRoots: [dirname(dirname(path))] });
  const result = await server.request('skills/list', { cwds: [cwd], forceReload: true });
  const data = Array.isArray(result.data) ? result.data.map(object) : [];
  const candidates = data.flatMap(entry => Array.isArray(entry.skills) ? entry.skills.map(object) : []);
  for (const skill of candidates) {
    if (skill.name !== skillName || skill.enabled !== true || typeof skill.path !== 'string' || !isAbsolute(skill.path)) continue;
    const discovered = await realpath(skill.path).catch(() => undefined);
    if (discovered?.toLowerCase() === path.toLowerCase() && basename(path) === 'SKILL.md') return skill.path;
  }
  throw new Blocked('Codex 找不到已驗證的審查 Skill，或該 Skill 已停用。');
}

async function localConfig(server: AppServer, options: CodexRunOptions): Promise<JsonObject> {
  const response = await server.request('config/read', { cwd: options.cwd, includeLayers: false });
  // Disable each configured server explicitly because configuration tables merge across layers.
  const servers = Object.fromEntries(Object.keys(object(object(response.config).mcp_servers)).map(name => [name, { enabled: false }]));
  return {
    mcp_servers: servers,
    web_search: 'disabled',
    shell_environment_policy: {
      set: {
        ...gitLongPaths,
        ...(options.runnerRuntime ? { GITLAB_WORKSPACE_RUNTIME_DIR: options.runnerRuntime } : {}),
      },
    },
    sandbox_workspace_write: {
      writable_roots: options.writableRoots,
      network_access: false,
      exclude_tmpdir_env_var: true,
      exclude_slash_tmp: true,
    },
  };
}

async function selectedEffort(server: AppServer, model: string): Promise<string> {
  let cursor: string | undefined;
  do {
    const result = await server.request('model/list', { cursor, limit: 100, includeHidden: true });
    const candidates = Array.isArray(result.data) ? result.data.map(object) : [];
    const matching = candidates.find(candidate => candidate.model === model || candidate.id === model);
    if (typeof matching?.defaultReasoningEffort === 'string') return matching.defaultReasoningEffort;
    const next = result.nextCursor;
    if (typeof next !== 'string' || next === cursor) break;
    cursor = next;
  } while (cursor);
  throw new Blocked('無法固定 Codex 模型的思考強度。請在使用者設定指定思考強度。');
}

function runTurn(server: AppServer, threadId: string, options: CodexRunOptions): Promise<CodexRunResult> {
  return new Promise((resolve, reject) => {
    let turnId: string | undefined;
    let interrupted = false;
    let settled = false;
    let blocked = false;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let cancelTimeout: ReturnType<typeof setTimeout> | undefined;
    const settle = (result: CodexRunResult | Error) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      options.signal.removeEventListener('abort', interrupt);
      clearTimeout(idle);
      clearTimeout(cancelTimeout);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const interrupt = () => {
      cancelTimeout ??= setTimeout(() => settle({ status: 'interrupted' }), interruptTimeout);
      if (turnId && !interrupted) {
        interrupted = true;
        void server.request('turn/interrupt', { threadId, turnId }, interruptTimeout).catch(() => undefined);
      }
    };
    const resetIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => settle(new Error('Codex App Server 長時間未回報審查進度。')), turnIdleTimeout);
    };
    const unsubscribe = server.subscribe(message => {
      if (message.method === 'transport/closed') {
        settle(options.signal.aborted ? { status: 'interrupted' } : new Error('Codex App Server 連線在審查期間中斷。'));
        return;
      }
      const params = object(message.params);
      if (params.threadId !== threadId) return;
      const turn = object(params.turn);
      const eventTurn = typeof turn.id === 'string' ? turn.id : params.turnId;
      if (typeof eventTurn === 'string' && turnId && eventTurn !== turnId) return;
      if (message.method === 'turn/started' && typeof turn.id === 'string') turnId = turn.id;
      if (options.signal.aborted) interrupt();
      if (message.method === 'turn/completed') {
        if (turn.status === 'completed') {
          settle(blocked ? { status: 'blocked', message: 'Codex 審查需要額外輸入或權限。' } : { status: 'completed' });
        } else if (turn.status === 'interrupted') {
          settle({ status: 'interrupted' });
        } else {
          settle({ status: 'failed', message: 'Codex 未完成本次審查。' });
        }
        return;
      }
      resetIdle();
      if (message.id !== undefined) blocked = true;
      if (message.method === 'item/started' && object(params.item).type === 'commandExecution') {
        options.onActivity('Codex 正在核對本機證據');
      }
    });
    if (options.signal.aborted) {
      settle({ status: 'interrupted' });
      return;
    }
    options.signal.addEventListener('abort', interrupt, { once: true });
    resetIdle();
    void server.request('turn/start', {
      threadId,
      cwd: options.cwd,
      input: [{ type: 'text', text: options.prompt }, { type: 'skill', name: options.skillName, path: options.skillPath }],
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: options.writableRoots, networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      model: options.model,
      effort: options.effort,
    }).then(result => {
      if (settled) return;
      const id = object(result.turn).id;
      if (typeof id !== 'string') {
        settle(new Error('Codex App Server 未回傳審查回合識別碼。'));
        return;
      }
      if (turnId && turnId !== id) {
        settle(new Error('Codex App Server 審查回合識別碼不一致。'));
        return;
      }
      turnId = id;
      if (options.signal.aborted) interrupt();
    }, error => settle(error instanceof Error ? error : new Error('無法啟動 Codex 審查。')));
  });
}

/** Verify the locally installed CLI and App Server without starting a model turn. */
export async function validateCodex(executable: string): Promise<void> {
  const file = await resolveExecutable(executable);
  await checkVersion(file);
  const server = new AppServer(file);
  try { await server.initialize(); }
  finally { await server.close(); }
}

export async function runCodex(options: CodexRunOptions): Promise<CodexRunResult> {
  let server: AppServer | undefined;
  let unsubscribeAbort: (() => void) | undefined;
  let model = options.model;
  let effort = options.effort;
  try {
    options.signal.throwIfAborted();
    const file = await resolveExecutable(options.executable);
    await checkVersion(file, options.signal);
    options.signal.throwIfAborted();
    server = new AppServer(file, options.cwd, options.runnerRuntime);
    const activeServer = server;
    const abortStartup = () => { void activeServer.close(); };
    options.signal.addEventListener('abort', abortStartup, { once: true });
    unsubscribeAbort = () => options.signal.removeEventListener('abort', abortStartup);
    options.onActivity('正在核對 Codex 與已安裝的審查 Skill');
    await server.initialize();
    const skillPath = await verifySkill(server, options.cwd, options.skillPath, options.skillName);
    const config = await localConfig(server, options);
    const thread = await server.request('thread/start', {
      cwd: options.cwd, model: options.model, approvalPolicy: 'never', approvalsReviewer: 'user',
      sandbox: 'workspace-write', ephemeral: true, config,
    });
    const threadId = object(thread.thread).id;
    if (typeof threadId !== 'string') throw new Error('Codex App Server 未回傳審查對話識別碼。');
    if (typeof thread.model !== 'string' || !thread.model) throw new Blocked('無法固定 Codex 模型。請確認 Codex 帳號或模型設定。');
    if (options.model && options.model !== thread.model) throw new Blocked('Codex 未載入本次審查已選定的模型。');
    model = thread.model;
    effort ??= typeof thread.reasoningEffort === 'string' ? thread.reasoningEffort : await selectedEffort(server, model);
    await options.onSelection?.({ model, effort });
    unsubscribeAbort();
    options.onActivity('Codex 正在執行審查');
    return { ...await runTurn(server, threadId, { ...options, skillPath, model, effort }), model, effort };
  } catch (error) {
    if (options.signal.aborted) return { status: 'interrupted', model, effort };
    return { status: error instanceof Blocked ? 'blocked' : 'failed', message: error instanceof Error ? error.message : '無法執行 Codex 審查。', model, effort };
  } finally {
    unsubscribeAbort?.();
    await server?.close();
  }
}
