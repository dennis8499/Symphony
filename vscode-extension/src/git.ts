import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { gitTlsOptions, runRemoteGit } from './gitTransport';

const execGit = promisify(execFile);
const baseRef = 'refs/symphony/base';
const localTimeout = 30_000;
const preparationTimeout = 300_000;

function cleanEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:GIT_|GCM_|GITLAB(?:_|$)|CI_JOB_TOKEN$|GL_TOKEN$|GLAB_TOKEN$|SSLKEYLOGFILE$)/i.test(key)));
}

function sha(value: string): string {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) throw new Error('Git 回傳無效的物件識別碼。');
  return value;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export class CandidateChangedError extends Error {
  constructor() { super('驗證後內容已變更，請使用重試重新驗證。'); }
}

export class RedInputsError extends Error {
  constructor() {
    super('Red 測試輸入須為 Git 快照中可讀取的一般檔案。請在計畫指定實際測試、測試資料和設定檔。');
    this.name = 'RedInputsError';
  }
}

export class GitRepository {
  constructor(readonly path: string, private readonly executable: string) {}

  async pinnedBase(signal: AbortSignal): Promise<string | undefined> {
    const metadata = await lstat(join(this.path, '.git')).catch(error => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (!metadata) return undefined;
    await this.assertRepository();
    return this.tryRef(baseRef + '^{commit}', signal);
  }

  async pin(url: string, target: string, branch: string, token: string, signal: AbortSignal,
    pinned?: { path: string; sha: string }): Promise<string> {
    await mkdir(this.path, { recursive: true });
    const directory = await lstat(this.path);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('隔離 Repo 目錄格式無效。');
    const targetRef = 'refs/heads/' + target;
    await this.git(['check-ref-format', targetRef], signal);
    await this.git(['check-ref-format', 'refs/heads/' + branch], signal);
    const metadata = await lstat(join(this.path, '.git')).catch(error => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (metadata === undefined) {
      if ((await readdir(this.path)).length) throw new Error('隔離 Repo 目錄已有其他內容。');
      await this.git(['init', '--template=', '--initial-branch=' + branch], signal);
    }
    await this.assertRepository();
    await this.identity(signal);

    const options = ['--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--no-auto-maintenance'];
    if (pinned) {
      const source = new GitRepository(pinned.path, this.executable);
      if (await source.pinnedBase(signal) !== sha(pinned.sha)) throw new Error('找不到已固定的 Git 基準提交。');
      const bundle = join(this.path, '.git', 'symphony-base.bundle');
      const message = '無法將已固定的 Git 基準複製到新工作目錄。';
      try {
        await source.git(['bundle', 'create', bundle, baseRef], signal, message, undefined, preparationTimeout);
        await this.git(['fetch', ...options, '--', bundle, baseRef + ':' + baseRef], signal, message, undefined, preparationTimeout);
      } finally {
        await unlink(bundle).catch(() => undefined);
      }
    } else {
      await this.remote(url, token, 'fetch', [...options, '--', url, targetRef + ':' + baseRef], signal);
    }
    const base = sha(await this.git(['rev-parse', '--verify', baseRef + '^{commit}'], signal));
    if (pinned && base !== pinned.sha) throw new Error('複製的 Git 基準與執行紀錄不符。');
    return base;
  }

  async checkout(base: string, branch: string, signal: AbortSignal): Promise<void> {
    await this.assertRepository();
    const head = await this.tryRef('HEAD', signal);
    if (!head) await this.git(['checkout', '-b', branch, sha(base), '--'], signal,
      'Git checkout 失敗或逾時，可使用新工作目錄重試。', undefined, preparationTimeout);
    await this.verifyBranch(branch, signal);
    if ((await this.head(signal)) !== base || (await this.git(['status', '--porcelain'], signal))) {
      throw new Error('隔離 Repo 的初始內容已變更，請確認工作目錄後重試。');
    }
  }

  /** Stage the exact candidate, including new files, and return the Git tree that was checked. */
  async stage(base: string, branch: string, signal: AbortSignal): Promise<string> {
    await this.assertCandidate(base, branch, signal);
    const tree = await this.indexTree(signal);
    await this.git(['diff', '--check', sha(base), tree, '--'], signal, '待提交變更未通過 git diff --check。');
    if (tree === await this.baseTree(base, signal)) throw new Error('Codex 回合沒有產生可提交的變更。');
    return tree;
  }

  async snapshot(base: string, branch: string, signal: AbortSignal): Promise<string> {
    await this.assertCandidate(base, branch, signal);
    const source = join(this.path, '.git', 'index');
    const index = join(this.path, '.git', 'symphony-snapshot-' + randomUUID());
    const environment = { GIT_INDEX_FILE: index };
    try {
      const metadata = await lstat(source).catch(error => {
        if (!isMissing(error)) throw error;
        return undefined;
      });
      if (metadata && (!metadata.isFile() || metadata.isSymbolicLink())) throw new Error('隔離 Repo 的 Git index 格式無效。');
      if (metadata) await copyFile(source, index);
      else await this.git(['read-tree', sha(base)], signal, undefined, environment);
      return await this.indexTree(signal, environment);
    } finally {
      await Promise.all([unlink(index).catch(() => undefined), unlink(index + '.lock').catch(() => undefined)]);
    }
  }

  private async assertCandidate(base: string, branch: string, signal: AbortSignal): Promise<void> {
    await this.assertRepository();
    await this.verifyBranch(branch, signal);
    if ((await this.head(signal)) !== sha(base)) throw new Error('隔離分支的提交已變更，請確認本機 Git 內容。');
  }

  private async indexTree(signal: AbortSignal, environment?: NodeJS.ProcessEnv): Promise<string> {
    await this.git(['add', '--all', '--', '.'], signal, undefined, environment);
    return sha(await this.git(['write-tree'], signal, undefined, environment));
  }

  async baseTree(base: string, signal: AbortSignal): Promise<string> {
    await this.assertRepository();
    return sha(await this.git(['rev-parse', sha(base) + '^{tree}'], signal));
  }

  async readWorkflow(base: string, path: string, signal: AbortSignal): Promise<string | undefined> {
    await this.assertRepository();
    const entry = await this.git(['--literal-pathspecs', 'ls-tree', '-z', sha(base), '--', path], signal);
    const match = /^100(?:644|755) blob ([\da-f]{40}|[\da-f]{64})\t([^\0]+)\0$/.exec(entry);
    if (!match || match[2] !== path) return undefined;
    const size = Number(await this.git(['cat-file', '-s', match[1]], signal));
    if (!Number.isSafeInteger(size) || size > 128 * 1024) throw new Error('工作流程檔案超過大小限制。');
    return this.git(['cat-file', 'blob', match[1]], signal);
  }

  async keepTree(tree: string, signal: AbortSignal): Promise<void> {
    await this.assertRepository();
    await this.git(['update-ref', '--no-deref', 'refs/symphony/trees/' + sha(tree), tree], signal);
  }

  async hasTree(tree: string, signal: AbortSignal): Promise<boolean> {
    await this.assertRepository();
    return (await this.tryRef('refs/symphony/trees/' + sha(tree) + '^{tree}', signal)) === tree;
  }

  async changedPaths(from: string, to: string, signal: AbortSignal): Promise<string[]> {
    await this.assertRepository();
    const data = await this.git(['diff', '--name-only', '--no-renames', '-z', sha(from), sha(to), '--'], signal);
    return data.split('\0').filter(Boolean);
  }

  async testFingerprint(tree: string, paths: string[], signal: AbortSignal): Promise<string> {
    await this.assertRepository();
    const [entries, ignored] = await Promise.all([
      this.git(['--literal-pathspecs', 'ls-tree', '-r', '-z', sha(tree), '--', ...paths], signal),
      this.git(['--literal-pathspecs', 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...paths], signal),
    ]);
    if (ignored || !entries) throw new RedInputsError();
    const files = entries.split('\0').filter(Boolean).map(entry => {
      const file = /^100(?:644|755) blob (?:[\da-f]{40}|[\da-f]{64})\t([^\0]+)$/.exec(entry)?.[1];
      if (!file) throw new RedInputsError();
      return file;
    });
    if (!paths.every(path => files.some(file => path.endsWith('/') ? file.startsWith(path) : file === path))) {
      throw new RedInputsError();
    }
    const fingerprint = createHash('sha256').update(entries);
    for (const file of files) {
      const absolute = join(this.path, file);
      const child = relative(this.path, absolute);
      if (!child || child === '..' || child.startsWith('..' + sep) || isAbsolute(child)) throw new RedInputsError();
      try {
        const metadata = await lstat(absolute);
        if (!metadata.isFile() || metadata.isSymbolicLink() || relative(absolute, await realpath(absolute))) {
          throw new RedInputsError();
        }
        // A Git blob may normalize line endings. The sandboxed command reads the checkout bytes.
        const workingFile = createHash('sha256');
        for await (const chunk of createReadStream(absolute, { signal })) workingFile.update(chunk);
        fingerprint.update(workingFile.digest());
      } catch {
        signal.throwIfAborted();
        throw new RedInputsError();
      }
    }
    return fingerprint.digest('hex');
  }

  async treeDiff(from: string, to: string, signal: AbortSignal): Promise<string> {
    await this.assertRepository();
    return this.git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', sha(from), sha(to), '--'], signal);
  }

  async recoverCommit(base: string, branch: string, tree: string, runId: string, signal: AbortSignal): Promise<string | undefined> {
    await this.assertRepository();
    await this.verifyBranch(branch, signal);
    // A process exit after git commit can leave the persisted phase at "commit".
    const head = await this.head(signal);
    if (head === sha(base)) return undefined;
    const parent = await this.git(['show', '-s', '--format=%P', head, '--'], signal);
    const committedTree = await this.git(['rev-parse', head + '^{tree}'], signal);
    const message = await this.git(['show', '-s', '--format=%B', head, '--'], signal);
    if (parent !== base || committedTree !== tree || !message.endsWith('\nSymphony-Run: ' + runId)) {
      throw new Error('本機提交與此任務已驗證的內容不相符。');
    }
    return head;
  }

  async commit(base: string, branch: string, tree: string, runId: string, iid: number, signal: AbortSignal): Promise<string> {
    const existing = await this.recoverCommit(base, branch, tree, runId, signal);
    if (existing) return existing;
    if ((await this.stage(base, branch, signal)) !== sha(tree)) throw new CandidateChangedError();
    const identity = await this.identity(signal);
    const title = 'Symphony: #' + iid;
    const head = sha(await this.git([
      'commit-tree', tree, '-p', base, '--no-gpg-sign', '-m', title, '-m', 'Symphony-Run: ' + runId,
    ], signal, 'Git 無法建立已驗證的提交。', identity));
    signal.throwIfAborted();
    await this.git(['update-ref', '--no-deref', '-m', 'commit: ' + title, 'refs/heads/' + branch, head, base], signal,
      '無法更新隔離分支，請確認分支仍指向原基準提交。', identity);
    if ((await this.recoverCommit(base, branch, tree, runId, signal)) !== head) {
      throw new Error('隔離分支與剛建立的提交不符。');
    }
    return head;
  }

  async committedTree(base: string, branch: string, head: string, signal: AbortSignal): Promise<string> {
    await this.assertRepository();
    await this.verifyBranch(branch, signal);
    if (await this.head(signal) !== sha(head) || await this.git(['status', '--porcelain'], signal)) {
      throw new Error('請先讓隔離 Repo 回到紀錄中的提交及乾淨工作目錄，再驗證。');
    }
    await this.git(['diff', '--check', sha(base), head, '--'], signal, '已提交變更未通過 Git 差異檢查。');
    return sha(await this.git(['rev-parse', head + '^{tree}'], signal));
  }

  async push(url: string, branch: string, head: string, token: string, signal: AbortSignal,
    beforePush?: () => Promise<void>): Promise<void> {
    await this.assertRepository();
    const ref = 'refs/heads/' + branch;
    await this.git(['check-ref-format', ref], signal);
    await this.git(['cat-file', '-e', sha(head) + '^{commit}'], signal);
    await this.remote(url, token, 'push', [
      '--no-verify', '--no-recurse-submodules', '--force-with-lease=' + ref + ':', '--', url, head + ':' + ref,
    ], signal, beforePush);
  }

  async diff(base: string, head: string | undefined, signal: AbortSignal): Promise<string> {
    await this.assertRepository();
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', sha(base)];
    if (head) args.push(sha(head));
    return this.git([...args, '--'], signal, '無法讀取此任務的 Git 差異。');
  }

  private async assertRepository(): Promise<void> {
    const [repo, metadata] = await Promise.all([lstat(this.path), lstat(join(this.path, '.git'))]);
    if (!repo.isDirectory() || repo.isSymbolicLink() || !metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error('隔離 Repo 與 Git 中繼資料必須位於任務目錄。');
    }
    const commonDir = await lstat(join(this.path, '.git', 'commondir')).catch(error => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (commonDir) throw new Error('此隔離 Repo 的 Git 中繼資料已變更。');
  }

  private async assertPath(): Promise<void> {
    if (relative(this.path, await realpath(this.path))) throw new Error('隔離 Repo 的實際路徑已變更。');
  }

  private async verifyBranch(branch: string, signal: AbortSignal): Promise<void> {
    if ((await this.git(['symbolic-ref', 'HEAD'], signal)) !== 'refs/heads/' + branch) {
      throw new Error('目前分支與此任務的隔離分支不符。');
    }
  }

  private async head(signal: AbortSignal): Promise<string> {
    return sha(await this.git(['rev-parse', '--verify', 'HEAD'], signal));
  }

  private async tryRef(ref: string, signal: AbortSignal): Promise<string | undefined> {
    try {
      const { stdout } = await this.exec(this.gitOptions().concat(['rev-parse', '--verify', '--quiet', ref]),
        signal, this.environment());
      return sha(stdout.trim());
    } catch (error) {
      signal.throwIfAborted();
      if ((error as { code?: unknown }).code === 1) return undefined;
      throw new Error('無法查詢隔離 Repo 的 Git ref。');
    }
  }

  private async identity(signal: AbortSignal): Promise<NodeJS.ProcessEnv> {
    try {
      const { stdout } = await this.exec(['var', 'GIT_AUTHOR_IDENT'], signal, cleanEnvironment());
      const identity = /^([^\r\n<>]+) <([^\r\n<>]+)> \d+ [+-]\d{4}$/.exec(stdout.trim());
      if (identity) return {
        GIT_AUTHOR_NAME: identity[1], GIT_AUTHOR_EMAIL: identity[2],
        GIT_COMMITTER_NAME: identity[1], GIT_COMMITTER_EMAIL: identity[2],
      };
    } catch {
      signal.throwIfAborted();
    }
    throw new Error('請先設定 Git user.name 與 user.email，供擴充套件提交變更。');
  }

  private environment(): NodeJS.ProcessEnv {
    return {
      ...cleanEnvironment(),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CEILING_DIRECTORIES: dirname(this.path),
      GIT_TERMINAL_PROMPT: '0',
    };
  }

  private async exec(args: string[], signal: AbortSignal, env: NodeJS.ProcessEnv, timeout = localTimeout) {
    await this.assertPath();
    return execGit(this.executable, args, {
      cwd: this.path, env, signal, windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024,
    });
  }

  private async git(args: string[], signal: AbortSignal, message?: string, identity?: NodeJS.ProcessEnv,
    timeout = localTimeout): Promise<string> {
    try {
      const { stdout } = await this.exec(this.gitOptions().concat(args), signal, { ...this.environment(), ...identity }, timeout);
      return stdout.trimEnd();
    } catch {
      signal.throwIfAborted();
      throw new Error(message ?? '隔離 Repo 的 Git 操作失敗（' + args[0] + '）。');
    }
  }

  private gitOptions(): string[] {
    return ['-c', 'core.longpaths=true', '-c', 'core.hooksPath=' + join(this.path, '.git', 'symphony-disabled-hooks')];
  }

  private async remote(url: string, token: string, operation: 'fetch' | 'push', args: string[], signal: AbortSignal,
    beforeWrite?: () => Promise<void>) {
    await this.assertPath();
    const protocol = new URL(url).protocol;
    if (protocol !== 'http:' && protocol !== 'https:') throw new Error('GitLab Git 網址須使用 HTTP 或 HTTPS。');
    const isHttps = protocol === 'https:';
    const tls = isHttps ? await gitTlsOptions(this.executable, this.path, url, cleanEnvironment(), signal) : [];
    const auth = 'Authorization: Basic ' + Buffer.from('oauth2:' + token, 'utf8').toString('base64');
    const urlConfig = 'http.' + url + '.';
    const options: [string, string][] = [...tls, [urlConfig + 'extraHeader', auth], [urlConfig + 'followRedirects', 'false']];
    if (isHttps) options.push([urlConfig + 'sslVerify', 'true']);
    const env: NodeJS.ProcessEnv = {
      ...this.environment(), LC_ALL: 'C', GIT_ALLOW_PROTOCOL: protocol.slice(0, -1), GIT_CONFIG_COUNT: String(options.length),
    };
    options.forEach(([key, value], index) => {
      env['GIT_CONFIG_KEY_' + index] = key;
      env['GIT_CONFIG_VALUE_' + index] = value;
    });
    await beforeWrite?.();
    await this.assertPath();
    signal.throwIfAborted();
    await runRemoteGit(this.executable, [
      ...this.gitOptions(), '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true', '-c', 'credential.helper=',
      operation, ...args,
    ], this.path, env, signal, url, operation);
  }
}
