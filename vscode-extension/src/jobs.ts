import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCodex } from './appServer';
import { prepareRepository, readSnapshot, type Connection, type MergeRequest, type Snapshot } from './gitlab';
import { bindReview, cancelReview, readOutcome, reviewerPrompt, startReview, type Binding, type ReviewOutcome, type Reviewer } from './reviewer';

export interface ReviewEnvironment {
  installRoot: string;
  python: string;
  codex: string;
}

export type JobState = 'queued' | 'preparing' | 'running' | 'cancelling' | 'completed' | 'partial' | 'blocked' | 'interrupted' | 'cancelled' | 'failed';

export interface ReviewJob {
  id: string;
  connection: Connection;
  mr: MergeRequest;
  tool: Reviewer;
  environment: ReviewEnvironment;
  snapshot?: Snapshot;
  binding?: Binding;
  model?: string;
  effort?: string;
  state: JobState;
  detail?: string;
  reportPath?: string;
}

const pendingStates: ReadonlySet<JobState> = new Set(['queued', 'preparing', 'running', 'cancelling']);
const resumableStates = new Set(['ready', 'reviewing', 'validating']);

export function sameConnection(a: Connection, b: Connection): boolean {
  return a.baseUrl === b.baseUrl && a.projectId === b.projectId && a.userId === b.userId;
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' ').slice(0, 450);
}

// The Windows pipe is an exclusive workspace lease released by the OS on host exit.
async function acquireLease(root: string): Promise<Server> {
  const key = createHash('sha256').update(root.toLowerCase()).digest('hex');
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\symphony-gitlab-${key}` : join(tmpdir(), `symphony-${key.slice(0, 24)}.sock`);
  const server = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return server;
}

export class ReviewQueue {
  private readonly jobs: ReviewJob[] = [];
  private readonly pending = new Map<string, { abort: AbortController; work: Promise<void> }>();
  private active?: { job: ReviewJob; abort: AbortController; work: Promise<void> };
  private lease?: Server;
  private writes = Promise.resolve();
  private closing = false;

  constructor(
    private readonly root: string,
    private readonly tokenFor: (connection: Connection) => Promise<string>,
    private readonly changed: () => void,
    private readonly reportError: (text: string) => void,
    private readonly runtimeHome?: string,
  ) {}

  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    try {
      this.lease = await acquireLease(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        throw new Error('這個工作區的 Symphony 審查已由另一個 VS Code 視窗管理。');
      }
      throw error;
    }
    try {
      const saved = JSON.parse(await readFile(join(this.root, 'jobs.json'), 'utf8')) as { version: number; jobs: ReviewJob[] };
      if (saved.version !== 1 || !Array.isArray(saved.jobs)) throw new Error('無法讀取審查紀錄格式。');
      this.jobs.push(...saved.jobs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const job of this.jobs) {
      const wasPending = pendingStates.has(job.state);
      if (!wasPending && job.state !== 'interrupted' && job.state !== 'blocked') continue;
      if (wasPending) {
        job.state = 'interrupted';
        job.detail = '上次執行已中斷。';
      }
      if (!job.binding) continue;
      try {
        this.applyOutcome(job, await readOutcome(job.binding, undefined, wasPending ? 'live' : 'terminal'));
      } catch {
        if (job.state !== 'blocked') job.detail = '無法驗證上次的審查紀錄。可重新確認工具後續跑。';
      }
    }
    await this.save();
  }

  list(): readonly ReviewJob[] {
    return [...this.jobs].reverse();
  }

  find(id: string): ReviewJob | undefined {
    return this.jobs.find(job => job.id === id);
  }

  private ensureOpen(): void {
    if (this.closing || !this.lease) throw new Error('Symphony 審查佇列尚未就緒。');
  }

  private save(): Promise<void> {
    const serialized = JSON.stringify({ version: 1, jobs: this.jobs }, null, 2);
    const temp = join(this.root, `jobs-${randomUUID()}.tmp`);
    const write = this.writes.then(async () => {
      await writeFile(temp, serialized, { flag: 'wx' });
      await rename(temp, join(this.root, 'jobs.json'));
      this.changed();
    });
    this.writes = write.catch(() => undefined);
    return write;
  }

  private duplicate(connection: Connection, iid: number, tool: Reviewer): ReviewJob | undefined {
    return this.jobs.find(job => pendingStates.has(job.state) && sameConnection(connection, job.connection) && job.mr.iid === iid && job.tool === tool);
  }

  async enqueue(connection: Connection, mr: MergeRequest, tool: Reviewer, environment: ReviewEnvironment): Promise<void> {
    this.ensureOpen();
    if (this.duplicate(connection, mr.iid, tool)) return;
    const { baseUrl, projectId, projectPath, userId } = connection;
    const job: ReviewJob = {
      id: randomUUID().replaceAll('-', ''), connection: { baseUrl, projectId, projectPath, userId }, mr, tool, environment,
      state: 'queued', detail: '正在讀取 MR 版本。',
    };
    const abort = new AbortController();
    this.jobs.push(job);
    const work = this.captureSelection(job, abort.signal);
    this.pending.set(job.id, { abort, work });
    await work;
  }

  private async captureSelection(job: ReviewJob, signal: AbortSignal): Promise<void> {
    try {
      await this.save();
      const token = await this.tokenFor(job.connection);
      signal.throwIfAborted();
      const snapshot = await readSnapshot(job.connection, token, job.mr.iid, signal);
      signal.throwIfAborted();
      job.snapshot = snapshot;
      job.detail = '等待執行。';
      await this.save();
    } catch (error) {
      if (job.state === 'queued') {
        job.state = this.closing ? 'interrupted' : 'blocked';
        job.detail = this.closing ? '上次執行已中斷。' : message(error);
        await this.save();
      }
    } finally {
      this.pending.delete(job.id);
      this.drain();
    }
  }

  async resume(id: string, configuredCodex?: string): Promise<void> {
    this.ensureOpen();
    const job = this.find(id);
    if (!job?.binding || !['blocked', 'interrupted'].includes(job.state)) return;
    const outcome = await readOutcome(job.binding);
    this.ensureOpen();
    if (!['blocked', 'interrupted'].includes(job.state)) return;
    if (this.applyOutcome(job, outcome)) {
      await this.save();
      return;
    }
    if (outcome.state !== 'missing' && !resumableStates.has(outcome.state)) {
      throw new Error('原生工作階段已結束。請從 MR 清單啟動新的審查。');
    }
    if (this.duplicate(job.connection, job.mr.iid, job.tool)) throw new Error('已有相同的審查在排隊或執行中。');
    if (configuredCodex) job.environment = { ...job.environment, codex: configuredCodex };
    job.state = 'queued';
    job.detail = '等待續跑原審查。';
    this.jobs.splice(this.jobs.indexOf(job), 1);
    this.jobs.push(job);
    await this.save();
    this.drain();
  }

  async cancel(id: string): Promise<void> {
    this.ensureOpen();
    const job = this.find(id);
    if (!job || !pendingStates.has(job.state) || job.state === 'cancelling') return;
    const active = this.active?.job === job ? this.active : undefined;
    if (active) {
      job.state = 'cancelling';
      job.detail = '正在停止審查。';
      active.abort.abort();
    } else {
      job.state = 'cancelled';
      job.detail = '已取消。';
      this.pending.get(id)?.abort.abort();
    }
    await this.save();
    if (!active && job.binding) await cancelReview(job.binding);
    this.drain();
  }

  async openReport(id: string): Promise<string | undefined> {
    const job = this.find(id);
    if (!job?.binding) return;
    const outcome = await readOutcome(job.binding);
    return outcome.state === 'published' ? outcome.reportPath : undefined;
  }

  private async useOutcome(job: ReviewJob): Promise<boolean> {
    if (!job.binding) return false;
    return this.applyOutcome(job, await readOutcome(job.binding));
  }

  private applyOutcome(job: ReviewJob, outcome: ReviewOutcome): boolean {
    if (outcome.state === 'failed' || outcome.state === 'cancelled') {
      job.state = outcome.state;
      job.detail = outcome.state === 'failed' ? '原生審查已失敗。請從 MR 清單啟動新的審查。' : '已取消。';
      delete job.reportPath;
      return true;
    }
    if (outcome.state !== 'published' || !outcome.reportPath) return false;
    job.reportPath = outcome.reportPath;
    job.state = outcome.reviewComplete ? 'completed' : 'partial';
    job.detail = outcome.reviewComplete ? '報告已驗證。' : '有待確認項目。';
    return true;
  }

  private drain(): void {
    if (this.active || this.closing) return;
    const job = this.jobs.find(candidate => candidate.state === 'queued');
    if (!job?.snapshot || this.pending.has(job.id)) return;
    const abort = new AbortController();
    const work = this.execute(job, job.snapshot, abort.signal).catch(error => this.reportError(message(error))).finally(() => {
      this.active = undefined;
      this.drain();
    });
    this.active = { job, abort, work };
  }

  private async execute(job: ReviewJob, snapshot: Snapshot, signal: AbortSignal): Promise<void> {
    job.state = 'preparing';
    job.detail = job.binding ? '正在核對固定審查證據。' : '正在擷取固定 Git 版本。';
    try {
      await this.save();
      signal.throwIfAborted();
      if (!job.binding) {
        const token = await this.tokenFor(job.connection);
        const runRoot = join(this.root, 'runs', job.id);
        const repo = join(runRoot, 'repo');
        await mkdir(repo, { recursive: true });
        const { base, head } = await prepareRepository(job.connection, token, job.mr.iid, snapshot, repo, signal);
        job.binding = await bindReview({
          tool: job.tool, requestId: job.id, installRoot: job.environment.installRoot, python: job.environment.python,
          runRoot, repo, base, head, baseSha: snapshot.baseSha, headSha: snapshot.headSha,
          runtimeRoot: this.runtimeHome ? join(this.runtimeHome, job.id) : undefined,
        }, signal);
        await this.save();
      }
      signal.throwIfAborted();
      if (await this.useOutcome(job)) return;
      try {
        await startReview(job.binding, signal);
      } catch (error) {
        if (!signal.aborted) {
          const outcome = await readOutcome(job.binding, signal, 'terminal').catch(() => undefined);
          if (outcome && this.applyOutcome(job, outcome)) return;
        }
        throw error;
      }
      signal.throwIfAborted();
      job.state = 'running';
      job.detail = 'Codex 正在審查固定證據。';
      await this.save();
      const binding = job.binding;
      const result = await runCodex({
        executable: job.environment.codex,
        cwd: binding.repo,
        skillPath: binding.skillPath,
        skillName: job.tool,
        prompt: reviewerPrompt(binding),
        writableRoots: [binding.runtimeRoot, binding.runnerRuntime],
        runnerRuntime: binding.runnerRuntime,
        signal,
        model: job.model,
        effort: job.effort,
        onSelection: async selection => {
          job.model = selection.model;
          job.effort = selection.effort;
          await this.save();
        },
        onActivity: detail => { if (job.state === 'running') { job.detail = detail; this.changed(); } },
      });
      job.model = result.model ?? job.model;
      job.effort = result.effort ?? job.effort;
      if (await this.useOutcome(job)) return;
      signal.throwIfAborted();
      job.state = result.status === 'interrupted' ? 'interrupted' : 'blocked';
      job.detail = result.message ?? '尚未取得通過驗證的原生報告。可以續跑原審查。';
    } catch (error) {
      await this.settleFailure(job, error, signal.aborted);
    } finally {
      await this.save();
    }
  }

  private async settleFailure(job: ReviewJob, error: unknown, aborted: boolean): Promise<void> {
    if (!aborted) {
      job.state = 'blocked';
      job.detail = message(error);
      return;
    }
    const explicitlyCancelled = job.state === 'cancelling';
    job.state = explicitlyCancelled ? 'cancelled' : 'interrupted';
    job.detail = explicitlyCancelled ? '已取消。' : '上次執行已中斷。';
    try {
      if (await this.useOutcome(job)) return;
    } catch (nativeError) {
      job.detail = `${job.detail} ${message(nativeError)}`;
    }
    if (explicitlyCancelled && job.binding) {
      try {
        await cancelReview(job.binding);
      } catch (nativeError) {
        job.detail = `${job.detail} ${message(nativeError)}`;
      }
    }
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const work = [...this.pending.values()];
    for (const item of work) item.abort.abort();
    this.active?.abort.abort();
    await Promise.allSettled([...work.map(item => item.work), this.active?.work]);
    await this.writes;
    this.lease?.close();
  }
}
