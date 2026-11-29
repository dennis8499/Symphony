import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, join, relative, resolve } from 'node:path';
import type { BoardSettings } from './gitlab';

export interface CheckApproval {
  id: string;
  issueDigest: string;
  mode: 'commands' | 'git-only';
  workspaceRevision?: string;
}

export interface CheckResult {
  id: string;
  status: 'passed' | 'failed';
  exitCode?: number;
}

const workflowStates = ['plan', 'phaseApproval', 'runPhase', 'phaseReview', 'verifyDelivery', 'deliveryApproval',
  'deliver', 'handoff'] as const;

export interface RunWorkflow {
  path: string;
  state: typeof workflowStates[number];
  attempt: number;
  phaseIndex: number;
  plans: { id: string; issueDigest: string; phases: number }[];
  baseline?: string;
  preview?: string;
  accepted: { tree: string; baseline: string; red?: string; green: string }[];
  phaseApproval?: { plan: string; index: number; checks: string; tree: string };
  boardApproval?: string;
  prepared?: string;
  red?: { tree: string; fingerprint: string };
  implemented?: string;
  green?: string;
  refactored?: boolean;
  started?: boolean;
  verification?: string;
  committedRecovery?: boolean;
  delivery?: { tree: string; checks: string; verification: string };
  events: string[];
}

export interface Run {
  version: 1 | 2 | 3;
  id: string;
  settings: BoardSettings;
  iid: number;
  title: string;
  branch: string;
  target?: string;
  base?: string;
  checkout?: string;
  baseCheckout?: string;
  tree?: string;
  head?: string;
  summary?: string;
  approval?: CheckApproval;
  verifiedFor?: string;
  checks: CheckResult[];
  note?: number;
  mr?: number;
  unverifiedMr?: number;
  pendingCreate?: 'workpad' | 'mr';
  pendingMove?: 'progress' | 'review';
  phase: 'prepare' | 'enter' | 'workpad' | 'implement' | 'verify' | 'commit' | 'push' | 'mr' | 'finishWorkpad' | 'review' | 'complete';
  status: 'active' | 'interrupted' | 'failed' | 'waiting' | 'superseded' | 'complete';
  updatedAt: string;
  revision?: string;
  workflow?: RunWorkflow;
  log: string[];
}

const runIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const phases: Run['phase'][] = ['prepare', 'enter', 'workpad', 'implement', 'verify', 'commit', 'push', 'mr',
  'finishWorkpad', 'review', 'complete'];
const states: Run['status'][] = ['active', 'interrupted', 'failed', 'waiting', 'superseded', 'complete'];

export class WorkspaceBusyError extends Error {
  constructor() {
    super('此 VS Code 工作區已有 Symphony 任務執行中。');
  }
}

export class RunStore {
  constructor(private readonly root: string) {}

  repo(id: string, checkout?: string): string {
    if (checkout !== undefined && !runIdPattern.test(checkout)) throw new Error('Symphony 工作目錄 ID 無效。');
    return join(this.directory(id), checkout ? 'repo-' + checkout : 'repo');
  }

  async checkedRepo(id: string, checkout?: string): Promise<string> {
    return this.checkedDirectory('runs', this.runId(id), basename(this.repo(id, checkout)));
  }

  async get(id: string): Promise<Run> {
    const directory = await this.checkedDirectory('runs', this.runId(id));
    const file = join(directory, 'run.json');
    const metadata = await lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || relative(file, await realpath(file))) {
      throw new Error('Symphony 執行紀錄的實際路徑無效。');
    }
    const run = JSON.parse(await readFile(file, 'utf8')) as Run & { requiredChecks?: unknown };
    if (![1, 2, 3].includes(run.version) || run.id !== id || !Number.isSafeInteger(run.iid) || run.iid <= 0
        || !phases.includes(run.phase) || !states.includes(run.status) || !Array.isArray(run.log)
        || !Array.isArray(run.checks) || !run.settings
        || run.branch !== 'symphony/issue-' + run.iid + '-' + run.id) {
      throw new Error('無法讀取此 Symphony 執行紀錄。');
    }
    if (run.version === 3 && (!run.workflow || !workflowStates.includes(run.workflow.state)
      || !Array.isArray(run.workflow.plans) || !Array.isArray(run.workflow.events) || !Array.isArray(run.workflow.accepted)
      || typeof run.workflow.path !== 'string'
      || !Number.isSafeInteger(run.workflow.attempt) || !Number.isSafeInteger(run.workflow.phaseIndex)
      || run.workflow.phaseIndex < 0 || typeof run.revision !== 'string')) {
      throw new Error('無法讀取此 Symphony 階段紀錄。');
    }
    if (run.version === 1) {
      delete run.requiredChecks;
      run.checks = [];
    } else if (!run.checks.every(check => check && /^(?:git-diff|check-(?:[1-9]|1[0-6]))$/.test(check.id)
        && (check.status === 'passed' || check.status === 'failed')
        && (check.exitCode === undefined || Number.isInteger(check.exitCode)))) {
      throw new Error('無法讀取此 Symphony 執行紀錄的驗證結果。');
    }
    return run;
  }

  async list(): Promise<Run[]> {
    const entries = await readdir(await this.checkedDirectory('runs'), { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const runs = await Promise.all(entries.filter(entry => entry.isDirectory() && runIdPattern.test(entry.name))
      .map(entry => this.get(entry.name).catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      })));
    return runs.filter((run): run is Run => run !== undefined).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async save(run: Run): Promise<void> {
    const directory = await this.checkedDirectory('runs', this.runId(run.id));
    await mkdir(directory, { recursive: true });
    const temp = join(directory, 'run-' + randomUUID() + '.tmp');
    try {
      await writeFile(temp, JSON.stringify(run, null, 2) + '\n', { flag: 'wx' });
      await rename(temp, join(directory, 'run.json'));
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  }

  /** Named pipes release the Windows workspace lock when the owning host exits. */
  async lock(): Promise<() => Promise<void>> {
    await this.checkedDirectory();
    await mkdir(this.root, { recursive: true });
    const directory = await this.checkedDirectory();
    const key = createHash('sha256').update(directory.toLowerCase()).digest('hex').slice(0, 32);
    const pipe = process.platform === 'win32'
      ? '\\\\.\\pipe\\symphony-gitlab-board-' + key : join(directory, 'run.sock');
    const server = createServer(socket => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once('error', (error: NodeJS.ErrnoException) => {
        reject(error.code === 'EADDRINUSE' ? new WorkspaceBusyError() : error);
      });
      server.listen(pipe, resolve);
    });
    server.unref();
    return () => new Promise<void>(resolve => server.close(() => resolve()));
  }

  private directory(id: string): string {
    return join(this.root, 'runs', this.runId(id));
  }

  private runId(id: string): string {
    if (!runIdPattern.test(id)) throw new Error('Symphony 執行紀錄 ID 無效。');
    return id;
  }

  private async checkedDirectory(...parts: string[]): Promise<string> {
    const root = await lstat(this.root).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (root && (!root.isDirectory() || root.isSymbolicLink())) {
      throw new Error('Symphony 儲存根目錄的實際路徑無效。');
    }
    let directory = await realpath(this.root).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return resolve(this.root);
    });
    for (const part of parts) {
      directory = join(directory, part);
      const entry = await lstat(directory).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (entry && (!entry.isDirectory() || entry.isSymbolicLink() || relative(directory, await realpath(directory)))) {
        throw new Error('Symphony 隔離工作區的實際路徑超出指定目錄。');
      }
    }
    return directory;
  }
}
