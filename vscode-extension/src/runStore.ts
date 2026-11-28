import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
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

export interface Run {
  version: 1 | 2;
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
  status: 'active' | 'interrupted' | 'failed' | 'complete';
  updatedAt: string;
  log: string[];
}

const runIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const phases: Run['phase'][] = ['prepare', 'enter', 'workpad', 'implement', 'verify', 'commit', 'push', 'mr',
  'finishWorkpad', 'review', 'complete'];
const states: Run['status'][] = ['active', 'interrupted', 'failed', 'complete'];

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

  async get(id: string): Promise<Run> {
    const run = JSON.parse(await readFile(join(this.directory(id), 'run.json'), 'utf8')) as Run & { requiredChecks?: unknown };
    if ((run.version !== 1 && run.version !== 2) || run.id !== id || !Number.isSafeInteger(run.iid) || run.iid <= 0
        || !phases.includes(run.phase) || !states.includes(run.status) || !Array.isArray(run.log)
        || !Array.isArray(run.checks) || !run.settings
        || run.branch !== 'symphony/issue-' + run.iid + '-' + run.id) {
      throw new Error('無法讀取此 Symphony 執行紀錄。');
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
    const entries = await readdir(join(this.root, 'runs'), { withFileTypes: true }).catch(error => {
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
    const directory = this.directory(run.id);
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
    await mkdir(this.root, { recursive: true });
    const directory = await realpath(this.root);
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
    if (!runIdPattern.test(id)) throw new Error('Symphony 執行紀錄 ID 無效。');
    return join(this.root, 'runs', id);
  }
}
