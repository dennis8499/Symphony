import { access, cp, lstat, readdir, rmdir, unlink, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { childEnvironment, command, CommandError } from "./process";
import { isLoopbackHttp, type GitLabUser } from "./gitlab";
import type { Issue, Project } from "./core";
import type { Records } from "./storage";
import { writableRoot } from "./execution-root";

function activeRef(work: Checkout) {
  return work.worktree ? `refs/symphony/${work.id}/review` : "refs/symphony/review";
}
const validSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function safeGitOutput(stderr: string | undefined, header?: string): string | undefined {
  if (!stderr) { return undefined; }
  let output = stderr;
  if (header) {
    const value = header.replace(/^[^:]+:\s*/, "");
    for (const secret of [header, value]) { if (secret) { output = output.split(secret).join("[redacted authorization]"); } }
  }
  output = output
    .replace(/(authorization|proxy-authorization)\s*:\s*(?:basic|bearer)\s+\S+/gi, "$1: [redacted]")
    .replace(/\b(?:basic|bearer)\s+[A-Za-z0-9+/=_-]{8,}/gi, "[redacted authorization]")
    .trim();
  return output || undefined;
}

function gitFailure(error: CommandError, operation: string, header?: string): CommandError {
  const stderr = safeGitOutput(error.stderr, header);
  const details = [
    error.message,
    `Git 階段：${operation}`,
    error.code !== undefined ? `退出碼：${error.code}` : undefined,
    stderr ? `Git stderr：\n${stderr}` : undefined,
  ].filter((line): line is string => Boolean(line));
  return new CommandError(details.join("\n"), error.code, stderr, operation);
}

interface ExternalLocation { root: string; projectPath: string; }
export interface Checkout { path: string; baseSha: string; target: string; id: string; external?: ExternalLocation; worktree?: { repo: string; branch: string; projectId: number; iid: number }; }
interface CheckoutOptions { root?: string; previous?: Checkout; branch?: string; legacy?: boolean; }
type IssueId = Pick<Issue, "projectId" | "iid">;
export function checkoutIdentity(checkout: Checkout): string {
  return JSON.stringify([checkout.id, checkout.baseSha, checkout.target]);
}
export interface Review { baseSha: string; sha: string; target: string; treeSha: string; checkout: string; }
export interface ChangedFile { status: string; path: string; }

export function within(parent: string, file: string): boolean {
  const relative = path.relative(parent, file);
  return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function checkedDirectory(parent: string, name: string): Promise<string> {
  const dir = path.join(parent, name);
  try { await mkdir(dir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") { throw error; } }
  const target = await existingDirectory(parent, name);
  if (!target) { throw new Error("找不到剛建立的任務目錄。"); }
  return target;
}

async function existingDirectory(parent: string, name: string): Promise<string | undefined> {
  const dir = path.join(parent, name);
  let info;
  try { info = await lstat(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { return undefined; }
    throw error;
  }
  const target = await realpath(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || !within(await realpath(parent), target)) {
    throw new Error("The Symphony working directory is outside its storage location.");
  }
  return target;
}

// GitLab paths use slash-separated namespaces. Do not treat them as native relative paths.
function projectSegments(projectPath: string): string[] {
  const parts = projectPath.split("/");
  if (parts.length < 2 || parts.some(part => !part || part === "." || part === ".." || /[\\\0]/.test(part) || /^\.git$/i.test(part))) {
    throw new Error("GitLab 專案路徑無效，無法建立任務目錄。");
  }
  return parts.map(part => {
    if (Buffer.byteLength(part) > 200) { return "~long-" + createHash("sha256").update(part).digest("hex"); }
    if (/[<>:"|?*~\x00-\x1f]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)) {
      return "~" + createHash("sha256").update(part).digest("hex");
    }
    return part;
  });
}

async function externalParent(location: ExternalLocation, create: boolean): Promise<string> {
  const parts = projectSegments(location.projectPath);
  const root = await realpath(location.root).catch(() => { throw new Error("無法存取原本的任務執行目錄，請確認路徑和權限。"); });
  if (!path.isAbsolute(location.root) || path.relative(location.root, root)) {
    throw new Error("任務執行目錄已變更，請核對原本的資料夾。");
  }
  let parent = root;
  for (const part of parts) {
    const next = await (create ? checkedDirectory : existingDirectory)(parent, part);
    if (!next) { throw new Error("找不到原本的 Issue 工作目錄，請還原後重試。"); }
    parent = next;
  }
  return parent;
}

async function readMetadata(file: string): Promise<string> {
  const info = await lstat(file);
  if (!info.isFile() || info.size > 16384) { throw new Error("The issue checkout metadata is invalid."); }
  return readFile(file, "utf8");
}

async function assertVacant(destination: string): Promise<void> {
  try { await lstat(destination); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { return; }
    throw error;
  }
  throw new Error("Issue 目錄已存在，無法確認是此任務的副本。請選擇其他執行目錄後重試。");
}

export class Git {
  private executable?: string;
  private readonly repositoriesRoot: string;
  readonly worktrees: WorktreeService;
  constructor(private readonly root: string, private readonly caFile?: string, private readonly verifyTls = false,
    private readonly legacyRoot?: string) {
    if (process.platform === "win32") {
      const local = process.env.LOCALAPPDATA;
      const localRoot = local && path.isAbsolute(local) ? local : path.join(homedir(), "AppData", "Local");
      const namespace = createHash("sha256").update(path.resolve(root).toLowerCase()).digest("hex");
      this.repositoriesRoot = path.join(localRoot, "Symphony", "repositories", namespace);
    } else {
      this.repositoriesRoot = path.join(root, "repositories");
    }
    this.worktrees = new WorktreeService(() => this.root, this.run.bind(this), () => this.repositoriesRoot);
  }

  private async findGit(): Promise<string> {
    if (this.executable) { return this.executable; }
    const base = process.platform === "win32" ? "git.exe" : "git";
    const managed = await realpath(this.root);
    for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!path.isAbsolute(entry)) { continue; }
      try {
        const executable = await realpath(path.join(entry, base));
        if (within(managed, executable) || !(await lstat(executable)).isFile()) { continue; }
        await access(executable, constants.X_OK);
        this.executable = executable;
        return executable;
      } catch { /* Check the next absolute PATH entry. */ }
    }
    throw new Error("Git was not found on the application PATH.");
  }

  async run(cwd: string, args: string[], signal: AbortSignal, options: {
    header?: string; remote?: string; identity?: GitLabUser; input?: Buffer; indexFile?: string; operation?: string;
  } = {}): Promise<Buffer> {
    const env = childEnvironment();
    const config: string[] = ["-c", `core.hooksPath=${path.join(this.root, "empty-hooks")}`,
      "-c", "credential.helper=", "-c", "http.followRedirects=false", "-c", "core.longpaths=true", "-c", "core.fsmonitor=false"];
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_NO_REPLACE_OBJECTS = "1";
    env.GIT_CONFIG_GLOBAL = path.join(this.root, "empty.gitconfig");
    env.GIT_TERMINAL_PROMPT = "0";
    env.GIT_LFS_SKIP_SMUDGE = "1";
    if (options.indexFile) { env.GIT_INDEX_FILE = options.indexFile; }
    if (options.header) {
      let remote: URL;
      try { remote = new URL(options.remote ?? ""); } catch { throw new Error("Invalid GitLab repository URL."); }
      if ((remote.protocol !== "https:" && remote.protocol !== "http:") ||
        remote.username || remote.password || remote.search || remote.hash) {
        throw new Error("Invalid GitLab repository URL.");
      }
      env.SYMPHONY_GIT_AUTH_HEADER = options.header;
      config.push("-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "--config-env=http.extraHeader=SYMPHONY_GIT_AUTH_HEADER");
      if (remote.protocol === "http:") { config.push("-c", "protocol.http.allow=always"); }
      if (isLoopbackHttp(remote)) {
        config.push("-c", "http.proxy=");
        for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) { delete env[key]; }
      }
      if (remote.protocol === "https:") {
        config.push("-c", `http.sslVerify=${this.verifyTls ? "true" : "false"}`);
        if (this.verifyTls && this.caFile) { config.push("-c", `http.sslCAInfo=${this.caFile}`, "-c", "http.schannelUseSSLCAInfo=true"); }
      }
    }
    if (options.identity) {
      const { name, email } = options.identity;
      if (!email || /[\r\n<>]/.test(name) || /[\r\n<>]/.test(email)) {
        throw new Error("Set a valid commit email in your GitLab profile before preparing a review.");
      }
      env.GIT_AUTHOR_NAME = name;
      env.GIT_COMMITTER_NAME = name;
      env.GIT_AUTHOR_EMAIL = email;
      env.GIT_COMMITTER_EMAIL = email;
    }
    if (["clone", "fetch", "push"].includes(args[0] ?? "")) {
      signal = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
    }
    try {
      return await command(await this.findGit(), [...config, ...args], { cwd, env, signal, input: options.input });
    } catch (error) {
      if (error instanceof CommandError) {
        throw gitFailure(error, options.operation ?? `git ${args[0] ?? "command"}`, options.header);
      }
      throw error;
    }
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await checkedDirectory(this.root, "empty-hooks");
    await writeFile(path.join(this.root, "empty.gitconfig"), "", { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") { throw error; }
    });
  }

  async existing(issue: IssueId, previous?: Checkout,legacy=false): Promise<Checkout | undefined> {
    if(legacy&&!previous&&this.legacyRoot)return new Git(this.legacyRoot,this.caFile,this.verifyTls).existing(issue);
    if (![issue.projectId, issue.iid].every((id) => Number.isSafeInteger(id) && id > 0)) { throw new Error("Invalid issue identifiers."); }
    if (previous?.worktree) {
      await this.worktrees.check(previous,issue);
      return previous;
    }
    if (this.legacyRoot && previous && !previous.external && within(this.legacyRoot, previous.path)) {
      return new Git(this.legacyRoot,this.caFile,this.verifyTls).existing(issue,previous);
    }
    const external = previous?.external;
    const parent = external ? await externalParent(external, false) : await existingDirectory(this.root, String(issue.projectId));
    const managed = parent && await existingDirectory(parent, external ? `Issue-${issue.iid}` : String(issue.iid));
    if (!managed) {
      if (previous) { throw new Error("找不到原本的 Issue 工作目錄，請還原後重試。"); }
      return undefined;
    }
    const repo = await existingDirectory(managed, "repo");
    if (!repo || !await existingDirectory(repo, ".git")) { throw new Error("找不到 Issue 的 Git 副本，請還原原本的工作目錄。"); }
    const { id, baseSha, target } = JSON.parse(await readMetadata(path.join(managed, "checkout.json"))) as Checkout;
    if (!id || !validSha.test(baseSha) || !target) { throw new Error("The issue checkout metadata is invalid."); }
    // The user may have replaced just repo/ while leaving the surrounding Issue directory intact.
    if (external && await readMetadata(path.join(repo, ".git", "symphony-checkout")).catch(() => undefined) !== id) {
      throw new Error("此 Git 副本與任務不符，請還原原本的 Issue 工作目錄。");
    }
    const current: Checkout = { id, baseSha, target, path: repo, external };
    if (previous && (path.relative(previous.path, repo) || checkoutIdentity(previous) !== checkoutIdentity(current))) {
      throw new Error("工作目錄與原本的 Issue 副本不符，請核對路徑與副本資料。");
    }
    return current;
  }

  async checkout(issue: Issue, project: Project, remote: string, header: string, signal: AbortSignal,
    options: CheckoutOptions = {}): Promise<Checkout> {
    if (!project.defaultBranch) { throw new Error("The project needs a default branch before it can be dispatched."); }
    if (options.branch && !options.previous && !options.legacy) {
      return this.worktrees.create(issue,project,remote,header,options.branch,signal,options.root);
    }
    if (options.previous?.worktree) {
      if (options.previous.target !== project.defaultBranch) throw new Error("此任務已綁定目標分支，請先封存或刪除後重新派工。");
      await this.worktrees.check(options.previous,issue);
      return options.previous;
    }
    if (options.legacy && this.legacyRoot && !options.previous?.external) {
      const old = new Git(this.legacyRoot,this.caFile,this.verifyTls);
      await old.init();
      return old.checkout(issue,project,remote,header,signal,{...options,legacy:false,branch:undefined});
    }
    // Records from older releases have no binding. Check private storage before using this window's choice.
    const old = await this.existing(issue, options.previous);
    if (old?.target === project.defaultBranch) { return old; }
    let external = old?.external;
    if (!old && options.root !== undefined) { external = { root: await writableRoot(options.root), projectPath: project.path }; }
    const parent = external ? await externalParent(external, true) : await checkedDirectory(this.root, String(issue.projectId));
    const name = external ? `Issue-${issue.iid}` : String(issue.iid);
    const destination = path.join(parent, name);
    if (!old) { await assertVacant(destination); }
    const staged = await mkdtemp(path.join(parent, ".clone-"));
    try {
      if (external) { await writeFile(path.join(staged, ".gitignore"), "*\n", { flag: "wx" }); }
      const repo = path.join(staged, "repo");
      try {
        await this.run(this.root, ["clone", "--no-recurse-submodules", "--no-tags", "--single-branch",
          `--branch=${project.defaultBranch}`, "--", remote, repo], signal, { header, remote });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof CommandError && error.code !== undefined) {
          throw new Error("Git could not clone the project. Check repository access, the default branch and TLS settings.");
        }
        throw error;
      }
      const baseSha = (await this.run(repo, ["rev-parse", "HEAD"], signal)).toString().trim();
      if (!validSha.test(baseSha)) { throw new Error("Git returned an invalid base commit."); }
      const info = { id: randomUUID(), baseSha, target: project.defaultBranch };
      if (external) { await writeFile(path.join(repo, ".git", "symphony-checkout"), info.id, { flag: "wx" }); }
      await writeFile(path.join(staged, "checkout.json"), JSON.stringify(info), { flag: "wx" });
      signal.throwIfAborted();
      const previous = old ? path.join(parent, `${name}-previous-${randomUUID()}`) : undefined;
      if (previous) {
        await this.existing(issue, old);
        await rename(destination, previous);
      } else { await assertVacant(destination); }
      try { await rename(staged, destination); }
      catch (error) {
        if (previous) { await rename(previous, destination); }
        throw error;
      }
      return { ...info, path: path.join(destination, "repo"), external };
    } finally {
      if (within(parent, staged)) { await rm(staged, { recursive: true, force: true }).catch(() => {}); }
    }
  }

  async reviewTree(checkout: Checkout, signal: AbortSignal): Promise<string | null> {
    const parent = await realpath(this.root);
    const temporary = await mkdtemp(path.join(parent, ".snapshot-"));
    const indexFile = path.join(temporary, "index");
    try {
      // Stage the working tree in a private index without disturbing the user's staging.
      const unresolved = await this.run(checkout.path, ["ls-files", "--unmerged", "-z"], signal);
      if (unresolved.length) { throw new Error("Resolve the Git index conflicts before preparing a review."); }
      const staged = (await this.run(checkout.path, ["diff", "--cached", "--diff-filter=A", "--name-only", "--no-renames", "-z",
        checkout.baseSha, "--"], signal)).toString("utf8").split("\0").filter(Boolean);
      await this.run(checkout.path, ["read-tree", checkout.baseSha], signal, { indexFile });
      await this.run(checkout.path, ["add", "-A", "--", "."], signal, { indexFile });
      const additions: string[] = [];
      for (const name of staged) {
        if (!name || path.posix.isAbsolute(name) || name.includes("\0") || name.split("/").some((part) => !part || part === "." || part === "..")) {
          throw new Error("Invalid staged project file path.");
        }
        const info = await lstat(path.join(checkout.path, ...name.split("/"))).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") { return undefined; }
          throw error;
        });
        if (info) { additions.push(`:(literal)${name}`); }
      }
      if (additions.length) {
        await this.run(checkout.path, ["add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], signal,
          { indexFile, input: Buffer.from(additions.join("\0") + "\0") });
      }
      const changed = await this.run(checkout.path, ["diff", "--cached", "--name-only", "--no-renames", "-z", checkout.baseSha, "--"], signal, { indexFile });
      if (changed.length === 0) { return null; }
      const attrs = await this.run(checkout.path, ["check-attr", "--cached", "-z", "--stdin", "filter"], signal, { input: changed, indexFile });
      const fields = attrs.toString().split("\0");
      if (fields.some((field, index) => index % 3 === 2 && field === "lfs")) {
        throw new Error("The changes include Git LFS files. Review and publish these changes manually from the issue checkout.");
      }
      const tree = (await this.run(checkout.path, ["write-tree"], signal, { indexFile })).toString().trim();
      if (!validSha.test(tree)) { throw new Error("Git returned an invalid review tree."); }
      return tree;
    } finally {
      if (within(parent, temporary)) { await rm(temporary, { recursive: true, force: true }).catch(() => {}); }
    }
  }

  async snapshot(checkout: Checkout, issue: Issue, user: GitLabUser, signal: AbortSignal,
    beforeRef?: (review: Review) => Promise<void>): Promise<Review | undefined> {
    if (checkout.external || checkout.worktree) { await this.existing(issue, checkout); }
    if (checkout.worktree) { await this.worktrees.prepareRepository(checkout,signal); }
    const tree = await this.reviewTree(checkout, signal);
    if (!tree) { return undefined; }
    const sha = (await this.run(checkout.path, ["commit-tree", tree, "-p", checkout.baseSha,
      "-m", `Symphony: ${issue.title.replace(/[\r\n]+/g, " ").slice(0, 200)}`], signal, { identity: user })).toString().trim();
    if (!validSha.test(sha)) { throw new Error("Git returned an invalid review commit."); }
    const review = { baseSha: checkout.baseSha, sha, target: checkout.target, treeSha: tree, checkout: checkoutIdentity(checkout) };
    await beforeRef?.(review);
    signal.throwIfAborted();
    await this.run(checkout.path, ["update-ref", "--no-deref", activeRef(checkout), sha], signal);
    return review;
  }

  async archive(checkout: Checkout, review: Review, signal: AbortSignal, expectedTree?: string): Promise<void> {
    const tree = await this.inspectCommit(checkout, review, review.sha, signal);
    if (expectedTree !== undefined && tree !== expectedTree) { throw new Error("待封存的審查內容與原始紀錄不符。"); }
    const ref = checkout.worktree ? `refs/symphony/${checkout.id}/history/${review.sha}` : `refs/symphony/reviews/${review.sha}`;
    // Compare-and-create the archive without depending on, or overwriting, the live review ref.
    try { await this.run(checkout.path, ["update-ref", "--no-deref", ref, review.sha, "0".repeat(review.sha.length)], signal); }
    catch {
      signal.throwIfAborted();
      const found = (await this.run(checkout.path, ["for-each-ref", "--format=%(refname) %(objectname)%(symref)", ref], signal)).toString().trim();
      if (found !== `${ref} ${review.sha}`) { throw new Error(`無法封存 ${review.sha}，請確認歷史參照及本機儲存空間。`); }
    }
  }

  async commitTree(checkout: Checkout, review: Review, signal: AbortSignal): Promise<string> {
    const ref = (await this.run(checkout.path, ["for-each-ref", "--format=%(refname) %(objectname)%(symref)", activeRef(checkout)], signal)).toString().trim();
    if (ref !== `${activeRef(checkout)} ${review.sha}`) { throw new Error("審查參照已變更，請先核對本機 commit。"); }
    return this.inspectCommit(checkout, review, activeRef(checkout), signal);
  }

  private async inspectCommit(checkout: Checkout, review: Review, ref: string, signal: AbortSignal): Promise<string> {
    this.verifyReview(checkout, review);
    const result = await this.run(checkout.path, ["show", "--no-patch", "--format=%H%n%T%n%P", ref, "--"], signal)
      .catch(() => { signal.throwIfAborted(); throw new Error(`請先還原本機審查 commit ${review.sha}，工作目錄已保留。`); });
    const [commit, tree, parent, extra] = result.toString().trim().split(/\r?\n/);
    if (commit !== review.sha || !tree || !validSha.test(tree) || tree !== review.treeSha || parent !== review.baseSha || extra !== undefined) {
      throw new Error(`審查 commit ${review.sha} 或基底已變更，請重新審查。`);
    }
    return tree;
  }

  /** A crash may have persisted the commit before updating its live ref. Never replace a different ref. */
  async restoreReview(checkout: Checkout, review: Review, signal: AbortSignal): Promise<void> {
    await this.archive(checkout, review, signal);
    try {
      await this.run(checkout.path, ["update-ref", "--no-deref", activeRef(checkout), review.sha, "0".repeat(review.sha.length)], signal);
    } catch { signal.throwIfAborted(); } // An existing ref is acceptable only if it matches exactly.
    await this.commitTree(checkout, review, signal);
  }

  async changes(checkout: Checkout, review: Review, signal: AbortSignal): Promise<ChangedFile[]> {
    this.verifyReview(checkout, review);
    const text = (await this.run(checkout.path, ["diff", "--name-status", "--no-renames", "-z", review.baseSha, review.sha, "--"], signal)).toString();
    const parts = text.split("\0");
    const changed: ChangedFile[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i];
      const filename = parts[i + 1];
      if (status && filename) { changed.push({ status, path: filename }); }
    }
    return changed;
  }

  async blob(checkout: Checkout, sha: string, filename: string, signal: AbortSignal): Promise<Buffer> {
    if (!validSha.test(sha) || !filename || filename.includes("\0")) throw new Error("無效的檔案版本。");
    return this.run(checkout.path, ["show", `${sha}:${filename}`], signal);
  }
  async content(checkout: Checkout, sha: string, filename: string, signal: AbortSignal): Promise<string> {
    if (!validSha.test(sha) || !filename || filename.includes("\0")) { throw new Error("Invalid review file reference."); }
    const result = await this.run(checkout.path, ["show", `${sha}:${filename}`], signal);
    const content = result.toString("utf8");
    return result.includes(0) || content.includes("\uFFFD") ? `commit ${sha} 中的二進位檔案（${result.length} 位元組）。\n` : content;
  }

  private verifyReview(checkout: Checkout, review: Review): void {
    if (!validSha.test(review.sha) || !validSha.test(review.treeSha) || review.checkout !== checkoutIdentity(checkout) ||
        review.baseSha !== checkout.baseSha || review.target !== checkout.target) {
      throw new Error("The review commit does not match the issue checkout.");
    }
  }

  async push(checkout: Checkout, review: Review, remote: string, branch: string, header: string, signal: AbortSignal,
    shouldPush?: () => Promise<boolean>): Promise<void> {
    this.verifyReview(checkout, review);
    if (!/^symphony\/[1-9]\d*\/[1-9]\d*$/.test(branch)) { throw new Error("Invalid Symphony branch name."); }
    const staged = await mkdtemp(path.join(this.root, ".push-"));
    try {
      await this.run(staged, ["init", "--bare", "."], signal);
      // Only the private Git session gets the credential. The agent checkout's Git config cannot redirect it.
      await this.run(staged, ["fetch", "--no-tags", "--", checkout.path, activeRef(checkout)], signal);
      const actual = (await this.run(staged, ["rev-parse", "FETCH_HEAD"], signal)).toString().trim();
      if (actual !== review.sha) { throw new Error("The reviewed commit changed before publishing."); }
      const ref = `refs/heads/${branch}`;
      if (shouldPush && !await shouldPush()) { return; }
      signal.throwIfAborted();
      try {
        await this.run(staged, ["push", `--force-with-lease=${ref}:`, "--", remote, `${review.sha}:${ref}`], signal, { header, remote });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof CommandError && error.code !== undefined) {
          throw new Error("GitLab rejected or interrupted the push. Check branch rules, push permissions and the connection.");
        }
        throw error;
      }
    } finally {
      if (within(this.root, staged)) { await rm(staged, { recursive: true, force: true }).catch(() => {}); }
    }
  }
}


export interface Inspection { bytes: number; changes: string[]; ignored: string[]; head: string; fingerprint: string; }
function same(a: string,b: string) { return path.isAbsolute(a) && path.isAbsolute(b) && !path.relative(a,b); }
async function plainDirectory(folder: string) {
  const info = await lstat(folder);
  if (!info.isDirectory() || info.isSymbolicLink() || !same(folder,await realpath(folder))) throw new Error("目錄已被替換或含連結。");
}

async function plainTree(folder: string): Promise<void> {
  await plainDirectory(folder);
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const item = path.join(folder, entry.name);
    const info = await lstat(item);
    if (info.isSymbolicLink() || !within(folder, await realpath(item))) throw new Error("共用 Git 儲存庫含連結，已停止搬遷以保護資料。");
    if (info.isDirectory()) await plainTree(item);
    else if (!info.isFile()) throw new Error("共用 Git 儲存庫含非一般檔案，已停止搬遷以保護資料。");
  }
}

async function atomicJson(file: string, value: unknown): Promise<void> {
  const staged = path.join(path.dirname(file),`.s-${randomUUID().replaceAll("-","").slice(0,10)}`);
  try {
    await writeFile(staged, JSON.stringify(value), { flag: "wx", flush: true });
    await rename(staged, file);
  } finally { await unlink(staged).catch(() => {}); }
}

export class WorktreeService {
  private queues = new Map<number,Promise<void>>();
  private records?: () => Records;
  private saveRecords?: (records: Records) => Promise<void>;
  private canMigrate?: () => boolean;
  private resolvedRepositoriesRoot?: string;
  constructor(private readonly root: () => string,private readonly git: Git["run"],
    private readonly repositoriesRoot: () => string) {}
  configureRecords(records: () => Records, save: (records: Records) => Promise<void>, canMigrate: () => boolean = () => true): void {
    this.records = records;
    this.saveRecords = save;
    this.canMigrate = canMigrate;
  }
  private text(cwd: string,args: string[],signal = new AbortController().signal,operation?: string) {
    return this.git(cwd,args,signal,operation ? { operation } : undefined).then(data => data.toString("utf8").trimEnd());
  }
  private async locked<T>(project: number, action: () => Promise<T>): Promise<T> {
    const before = this.queues.get(project) ?? Promise.resolve();
    const next = before.then(action);
    const done = next.then(()=>{},()=>{});
    this.queues.set(project,done);
    try { return await next; } finally { if(this.queues.get(project)===done) this.queues.delete(project); }
  }
  private repository(project: number) {
    return path.join(this.resolvedRepositoriesRoot ?? this.repositoriesRoot(),String(project));
  }
  private async legacyRepository(project: number) {
    return path.join(await realpath(this.root()),"repositories",String(project));
  }
  private async repositoryParent(): Promise<string> {
    if (process.platform !== "win32") { return checkedDirectory(this.root(),"repositories"); }
    const local = process.env.LOCALAPPDATA;
    const base = local && path.isAbsolute(local) ? local : path.join(homedir(),"AppData","Local");
    const relative = path.relative(path.resolve(base),path.resolve(this.repositoriesRoot()));
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("Windows 共用 Git 儲存庫位置無效。");
    }
    let parent = await realpath(base).catch(() => { throw new Error("無法存取 Windows 本機應用程式資料夾，無法建立短路徑 Git 儲存庫。"); });
    for (const part of relative.split(path.sep)) { parent = await checkedDirectory(parent,part); }
    this.resolvedRepositoriesRoot = parent;
    return parent;
  }
  private checkRepositoryPath(repo: string): void {
    const longestPackPath = path.join(repo,"objects","pack",`pack-${"f".repeat(64)}.keep`);
    if (process.platform === "win32" && longestPackPath.length > 240) {
      throw new Error("Windows 本機 Git 儲存位置仍太長。請縮短 LOCALAPPDATA 路徑後再重試。");
    }
  }
  private async validateRepository(repo: string, project: number, signal: AbortSignal): Promise<void> {
    await plainDirectory(repo);
    if (await readMetadata(path.join(repo,"symphony-project")) !== String(project) ||
        await this.text(repo,["rev-parse","--is-bare-repository"],signal) !== "true") {
      throw new Error("共用儲存庫識別資料不符，已保留原資料。");
    }
  }
  private async references(repo: string, signal: AbortSignal): Promise<string> {
    return this.text(repo,["for-each-ref","--format=%(refname) %(objectname)%(symref)"],signal);
  }
  private async worktreePaths(repo: string, signal: AbortSignal): Promise<string[]> {
    const output = await this.text(repo,["worktree","list","--porcelain"],signal);
    const paths = output.split(/\r?\n/).filter(line => line.startsWith("worktree ")).map(line => line.slice("worktree ".length))
      .filter(worktree => !same(worktree,repo));
    if (paths.some(worktree => !path.isAbsolute(worktree)) || new Set(paths.map(worktree => path.resolve(worktree).toLowerCase())).size !== paths.length) {
      throw new Error("無法安全讀取共用儲存庫的 worktree 清單，已保留原資料。");
    }
    return paths;
  }
  private async repairWorktrees(repo: string, paths: string[], signal: AbortSignal): Promise<void> {
    const present: string[] = [];
    for (const worktree of paths) {
      try {
        await plainDirectory(worktree);
        present.push(worktree);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") { continue; }
        throw error;
      }
    }
    for (let i = 0; i < present.length; i += 16) {
      await this.git(repo,["worktree","repair",...present.slice(i,i + 16)],signal,{operation:"修復共用儲存庫 worktree 連結"});
    }
  }
  private migrationFile(repo: string) { return path.join(repo,"symphony-repository-migration.json"); }
  private async updateCheckoutMetadata(project: number, oldRepo: string, newRepo: string, paths: string[], signal: AbortSignal): Promise<void> {
    for (const worktree of paths) {
      signal.throwIfAborted();
      if (!await lstat(worktree).then(() => true, error => error.code === "ENOENT" ? false : Promise.reject(error))) { continue; }
      const file = path.join(path.dirname(worktree),"checkout.json");
      const stored = await readMetadata(file).then(value => JSON.parse(value) as Checkout,
        error => (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : Promise.reject(error));
      if (!stored?.worktree) { continue; }
      if (!same(stored.path,worktree) || stored.worktree.projectId !== project ||
          (!same(stored.worktree.repo,oldRepo) && !same(stored.worktree.repo,newRepo))) {
        throw new Error("Issue 工作目錄中繼資料與共用儲存庫不符，已保留原資料。");
      }
      const next = { ...stored, worktree: { ...stored.worktree, repo: newRepo } };
      await atomicJson(file,next);
    }
    const records = this.records?.();
    if (records) {
      for (const record of Object.values(records)) {
        const checkout = record.checkout;
        if (checkout?.worktree?.projectId === project &&
            (same(checkout.worktree.repo,oldRepo) || same(checkout.worktree.repo,newRepo))) {
          checkout.worktree.repo = newRepo;
        }
      }
      await this.saveRecords?.(records);
    }
    for (const worktree of paths) {
      if (!await lstat(worktree).then(() => true, error => error.code === "ENOENT" ? false : Promise.reject(error))) { continue; }
      const common = await this.text(worktree,["rev-parse","--path-format=absolute","--git-common-dir"],signal,"驗證修復後的 worktree");
      if (!same(common,newRepo)) { throw new Error("worktree 尚未連到新的共用儲存庫，原始儲存庫已保留。"); }
    }
  }
  private async finishMigration(project: number, oldRepo: string, repo: string, signal: AbortSignal): Promise<void> {
    const marker = JSON.parse(await readMetadata(this.migrationFile(repo))) as { version?: number; projectId?: number; source?: string };
    if (marker.version !== 1 || marker.projectId !== project || !same(marker.source ?? "",oldRepo)) {
      throw new Error("共用儲存庫搬遷紀錄不符，已保留所有資料。");
    }
    await this.validateRepository(repo,project,signal);
    const sourceExists = await lstat(oldRepo).then(() => true, error => error.code === "ENOENT" ? false : Promise.reject(error));
    if (sourceExists) {
      await this.validateRepository(oldRepo,project,signal);
      if (await this.references(oldRepo,signal) !== await this.references(repo,signal)) {
        throw new Error("新舊共用儲存庫的分支參照不同，已保留所有資料供復原。");
      }
    }
    const paths = await this.worktreePaths(repo,signal);
    await this.repairWorktrees(repo,paths,signal);
    await this.updateCheckoutMetadata(project,oldRepo,repo,paths,signal);
    let archive: string | undefined;
    if (sourceExists) {
      if (!within(await realpath(this.root()),oldRepo) || !same(oldRepo,await this.legacyRepository(project))) {
        throw new Error("舊共用儲存庫位置不符，已保留原資料。");
      }
      await plainDirectory(oldRepo);
      signal.throwIfAborted();
      archive = path.join(path.dirname(oldRepo),`.m-${randomUUID().replaceAll("-","").slice(0,10)}`);
      await assertVacant(archive);
      await rename(oldRepo,archive);
    }
    await unlink(this.migrationFile(repo)).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (archive) {
      try {
        if (!within(await realpath(this.root()),archive) || !same(path.dirname(archive),path.dirname(oldRepo))) { return; }
        await plainDirectory(archive);
        await rm(archive,{recursive:true,force:false});
      } catch { /* The verified short-path repository is active; leave an undeletable backup for later cleanup. */ }
    }
  }
  private async migrateRepository(project: number, oldRepo: string, repo: string, signal: AbortSignal): Promise<void> {
    const parent = path.dirname(repo);
    await plainTree(oldRepo);
    if (await readMetadata(path.join(oldRepo,"symphony-project")) !== String(project)) {
      throw new Error("舊共用儲存庫識別資料不符，已保留原資料。");
    }
    if (await lstat(path.join(oldRepo,"objects","info","alternates")).then(() => true, error => error.code === "ENOENT" ? false : Promise.reject(error))) {
      throw new Error("共用儲存庫使用外部 Git 物件庫，無法安全自動搬遷；原資料已保留。");
    }
    const staged = path.join(parent,`.m-${randomUUID().replaceAll("-","").slice(0,16)}`);
    try {
      signal.throwIfAborted();
      await cp(oldRepo,staged,{recursive:true,errorOnExist:true,force:false,preserveTimestamps:true});
      await atomicJson(path.join(staged,"symphony-repository-migration.json"),{version:1,projectId:project,source:oldRepo});
      await this.validateRepository(staged,project,signal);
      if (await this.references(oldRepo,signal) !== await this.references(staged,signal)) {
        throw new Error("共用儲存庫搬遷驗證失敗，原資料已保留。");
      }
      signal.throwIfAborted();
      await assertVacant(repo);
      await rename(staged,repo);
    } catch (error) {
      if (within(parent,staged)) { await rm(staged,{recursive:true,force:true}).catch(() => {}); }
      throw error;
    }
  }
  private async ensureRepository(project: number, work?: Checkout, signal = new AbortController().signal,
    options: { createParent?: boolean; migrate?: boolean } = {}): Promise<string> {
    if (process.platform !== "win32") {
      const repo = this.repository(project);
      if (options.createParent) { await checkedDirectory(this.root(),"repositories"); }
      if (work?.worktree) { work.worktree.repo = repo; }
      return repo;
    }
    const canMigrate = this.canMigrate?.() ?? true;
    if (!canMigrate || !options.migrate) {
      const expected = path.join(this.repositoriesRoot(),String(project));
      const current = await lstat(expected).then(() => realpath(expected), error => error.code === "ENOENT" ? undefined : Promise.reject(error));
      if (current) {
        this.resolvedRepositoriesRoot = path.dirname(current);
        const marker = await lstat(this.migrationFile(current)).then(() => true, error => error.code === "ENOENT" ? false : Promise.reject(error));
        if (marker) { throw new Error("共用 Git 儲存庫正在搬遷；請先在管理此工作區的 Symphony 視窗完成復原。"); }
        const legacy = await existingDirectory(this.root(),"repositories").then(async directory =>
          directory ? existingDirectory(directory,String(project)) : undefined);
        if (legacy) { throw new Error("短路徑與舊路徑共用儲存庫同時存在，請在管理此工作區的 Symphony 視窗完成搬遷。"); }
        await this.validateRepository(current,project,signal);
        if (work?.worktree) { work.worktree.repo = current; }
        return current;
      }
      const legacy = await existingDirectory(this.root(),"repositories").then(async directory =>
        directory ? existingDirectory(directory,String(project)) : undefined);
      if (legacy) {
        this.resolvedRepositoriesRoot = path.dirname(legacy);
        await this.validateRepository(legacy,project,signal);
        if (work?.worktree) { work.worktree.repo = legacy; }
        return legacy;
      }
      return expected;
    }
    const parent = await this.repositoryParent();
    const repo = path.join(parent,String(project));
    this.checkRepositoryPath(repo);
    const current = await existingDirectory(parent,String(project));
    const legacy = process.platform === "win32" ? await existingDirectory(this.root(),"repositories").then(async directory =>
      directory ? existingDirectory(directory,String(project)) : undefined) : undefined;
    if (current) {
      await this.validateRepository(repo,project,signal);
      const marker = await readMetadata(this.migrationFile(repo)).then(value => JSON.parse(value) as { version?: number; source?: string },
        error => (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : Promise.reject(error));
      if (marker) {
        const source = await this.legacyRepository(project);
        if (!same(marker.source ?? "",source)) { throw new Error("共用儲存庫搬遷來源不符，已保留所有資料。"); }
        await this.finishMigration(project,source,repo,signal);
      } else if (legacy) {
        throw new Error("短路徑與舊路徑同時存在但沒有搬遷紀錄，已保留所有資料供人工核對。");
      }
    } else if (legacy) {
      await this.validateRepository(legacy,project,signal);
      await this.migrateRepository(project,legacy,repo,signal);
      await this.finishMigration(project,legacy,repo,signal);
    }
    if (work?.worktree) { work.worktree.repo = repo; }
    return repo;
  }
  private async fetch(repo: string,target: string,remote: string,header: string,signal: AbortSignal) {
    if (!target || target.startsWith("-") || /[\0\r\n]/.test(target)) throw new Error("無效的目標分支。");
    await this.git(this.root(),["check-ref-format","refs/heads/"+target],signal,{operation:"檢查目標分支格式"});
    // Keep authentication out of repository-controlled configuration.
    const staging = await mkdtemp(path.join(this.root(),".fetch-"));
    try {
      await this.git(staging,["init","--bare","."],signal,{operation:"準備抓取用暫存儲存庫"});
      await this.git(staging,["fetch","--no-tags","--no-recurse-submodules","--",remote,"refs/heads/"+target+":refs/heads/source"],signal,
        {header,remote,operation:"從 GitLab 抓取目標分支"});
      await this.git(repo,["fetch","--no-tags","--no-recurse-submodules","--",staging,"+refs/heads/source:refs/remotes/origin/"+target],signal,
        {operation:"更新共用儲存庫"});
      const sha = await this.text(repo,["rev-parse","refs/remotes/origin/"+target],signal,"讀取目標分支版本");
      if (!validSha.test(sha)) throw new Error("無法取得分支版本。");
      return sha;
    } finally { if (within(this.root(),staging)) await rm(staging,{recursive:true,force:true}); }
  }
  async verifyTarget(work: Checkout, review: Review, head: string, remote: string, header: string, signal: AbortSignal) {
    const meta = work.worktree;
    if (!meta || head===work.baseSha) return;
    await this.locked(meta.projectId,async()=>{
      const repo = await this.ensureRepository(meta.projectId,work,signal,{migrate:true});
      if (await this.fetch(repo,work.target,remote,header,signal)!==head ||
          await this.text(repo,["merge-base",head,review.sha],signal)!==work.baseSha) throw new Error("目標分支或共同基底已變更，請重新審查。");
    });
  }
  async create(issue: Issue, project: Project,remote: string,header: string,branch: string,signal: AbortSignal,root?: string) {
    if (!project.defaultBranch || project.id!==issue.projectId || !Number.isSafeInteger(project.id) || project.id<=0 ||
        !Number.isSafeInteger(issue.iid) || issue.iid<=0 || !/^symphony\/[1-9]\d*\/[1-9]\d*$/.test(branch) || !branch.endsWith("/"+issue.iid)) throw new Error("無效的任務分支。");
    const target = project.defaultBranch;
    return this.locked(project.id,async()=>{
      const repo = await this.ensureRepository(project.id,undefined,signal,{createParent:true,migrate:true});
      if (!await lstat(repo).then(() => true, error => error.code === "ENOENT" ? false : Promise.reject(error))) {
        await mkdir(repo);
        await this.git(repo,["init","--bare","."],signal,{operation:"初始化共用儲存庫"});
        await writeFile(path.join(repo,"symphony-project"),String(project.id),{flag:"wx"});
      }
      await plainDirectory(repo);
      if (await readMetadata(path.join(repo,"symphony-project"))!==String(project.id)) throw new Error("儲存庫不屬於此專案。");
      const external = root ? {root:await writableRoot(root),projectPath:project.path} : undefined;
      const parent = external ? await externalParent(external,true) : await checkedDirectory(this.root(),String(project.id));
      const folder = path.join(parent,"Issue-"+issue.iid);
      await assertVacant(folder);
      const baseSha = await this.fetch(repo,target,remote,header,signal);
      const work: Checkout = {path:path.join(folder,"repo"),baseSha,target,external,id:randomUUID(),worktree:{repo,branch,projectId:project.id,iid:issue.iid}};
      signal.throwIfAborted();
      await mkdir(folder);
      try {
        await writeFile(path.join(folder,".gitignore"),"*\n",{flag:"wx"});
        await writeFile(path.join(folder,"checkout.json"),JSON.stringify(work),{flag:"wx"});
        await this.git(repo,["worktree","add","-b",branch,work.path,baseSha],AbortSignal.timeout(180000),
          {operation:"建立 Issue 工作目錄"});
        await this.mark(work);
        await this.checkLocked(work,issue);
        return work;
      } catch(error) {
        if (await lstat(work.path).then(()=>false, e=>e.code==="ENOENT")) await this.clearFolder(work);
        throw error;
      }
    });
  }
  private async folder(work: Checkout) {
    const meta = work.worktree!;
    if(!same(meta.repo,this.repository(meta.projectId)) || !/^[a-f0-9-]{36}$/.test(work.id) ||
       !/^symphony\/[1-9]\d*\/[1-9]\d*$/.test(meta.branch) || !meta.branch.endsWith("/"+meta.iid)) throw new Error("工作目錄識別資料不符。");
    await plainDirectory(meta.repo);
    const parent = work.external ? await externalParent(work.external,false) : path.join(this.root(),String(meta.projectId));
    const folder = path.join(parent,"Issue-"+meta.iid);
    await plainDirectory(folder);
    const stored = JSON.parse(await readMetadata(path.join(folder,"checkout.json"))) as Checkout;
    if (!same(path.join(folder,"repo"),work.path) || !same(stored.path,work.path) || stored.worktree?.branch!==meta.branch ||
        !same(stored.worktree?.repo ?? "",meta.repo) ||
        checkoutIdentity(work)!==checkoutIdentity(stored)) throw new Error("此目錄與原任務不符。");
    return folder;
  }
  private async admin(work: Checkout, operation = "檢查 Git worktree 管理資訊") {
    const repo = work.worktree!.repo;
    await plainDirectory(work.path);
    const link = path.join(work.path,".git");
    const admin = (await readMetadata(link)).trim().replace(/^gitdir: /,"");
    if (!same(path.dirname(admin),path.join(repo,"worktrees"))) throw new Error("Git worktree 連結不符。");
    await plainDirectory(admin);
    if (!same(await readMetadata(path.join(admin,"gitdir")).then(s=>s.trim()),link) ||
        !same(await this.text(work.path,["rev-parse","--path-format=absolute","--git-common-dir"],undefined,operation),repo)) throw new Error("Git 目錄已變更。");
    return admin;
  }
  private async mark(work: Checkout) {
    await writeFile(path.join(await this.admin(work,"標記 Issue 工作目錄"),"symphony-id"),work.id,{flag:"wx"});
  }
  async check(work: Checkout,issue: IssueId) {
    const meta = work.worktree;
    if (!meta) { throw new Error("工作目錄識別資料不符。"); }
    await this.locked(meta.projectId,() => this.checkLocked(work,issue));
  }
  private async checkLocked(work: Checkout,issue: IssueId) {
    const meta = work.worktree!;
    await this.ensureRepository(meta.projectId,work);
    await this.folder(work);
    if (meta.projectId!==issue.projectId || meta.iid!==issue.iid ||
        await readMetadata(path.join(await this.admin(work,"驗證 Issue 工作目錄"),"symphony-id"))!==work.id ||
        await this.text(work.path,["symbolic-ref","HEAD"],undefined,"驗證 Issue 工作目錄")!=="refs/heads/"+meta.branch) throw new Error("Git 分支或工作目錄已變更。");
  }
  async prepareRepository(work: Checkout,signal: AbortSignal): Promise<void> {
    if (!work.worktree) { return; }
    await this.locked(work.worktree.projectId,async()=>{
      await this.ensureRepository(work.worktree!.projectId,work,signal,{migrate:true});
    });
  }
  async inspect(work: Checkout,signal: AbortSignal): Promise<Inspection> {
    const meta = work.worktree;
    if (!meta) { throw new Error("此操作僅適用新版 worktree。"); }
    return this.locked(meta.projectId,() => this.inspectLocked(work,signal));
  }
  private async inspectLocked(work: Checkout,signal: AbortSignal): Promise<Inspection> {
    await this.checkLocked(work,work.worktree!);
    const head = await this.text(work.path,["rev-parse","HEAD"],signal);
    const list = async (args: string[]) => (await this.git(work.path,args,signal)).toString("utf8").split("\0").filter(Boolean);
    const changes = await list(["status","--porcelain=v1","-z","--untracked-files=all","--ignore-submodules=none"]);
    const ignored = await list(["ls-files","--others","--ignored","--exclude-standard","-z"]);
    let bytes = 0;
    const fingerprint = createHash("sha256").update(JSON.stringify([work.id,head,changes,ignored]));
    const walk = async (dir: string) => {
      for (const item of await readdir(dir,{withFileTypes:true})) {
        signal.throwIfAborted();
        const p = path.join(dir,item.name);
        if (item.name.toLowerCase()===".git" && dir===work.path && item.isFile()) continue;
        if (item.isSymbolicLink() || item.name.toLowerCase()===".git" ||
            (item.name==="HEAD" && await lstat(path.join(dir,"objects")).then(s=>s.isDirectory(),()=>false))) throw new Error("含連結或巢狀儲存庫，保留工作目錄。");
        const info = await lstat(p);
        if(info.isSymbolicLink() || !within(work.path,await realpath(p))) throw new Error("目錄範圍已變更。");
        if (info.isDirectory()) await walk(p);
        else { bytes += info.size; fingerprint.update(JSON.stringify([p,info.size,info.mtimeMs])); }
      }
    };
    await walk(work.path);
    return {bytes,changes,ignored,head,fingerprint:fingerprint.digest("hex")};
  }
  async align(work: Checkout,review: Review,signal: AbortSignal) {
    if (!work.worktree) return;
    await this.locked(work.worktree.projectId,async()=>{
      await this.checkLocked(work,work.worktree!);
      if ((await this.git(work.path,["diff","--cached","--name-only","HEAD"],signal)).length) return;
      const current = await this.text(work.path,["rev-parse","HEAD"],signal);
      if(current===work.baseSha) {
        await this.git(work.path,["update-ref","refs/heads/"+work.worktree!.branch,review.sha,current],signal);
        await this.git(work.path,["read-tree",review.sha],signal);
      }
    });
  }
  private async clearFolder(work: Checkout) {
    const dir = path.dirname(work.path);
    await plainDirectory(dir);
    for (const file of ["checkout.json",".gitignore"]) await unlink(path.join(dir,file)).catch(e=>{if(e.code!=="ENOENT") throw e;});
    await rmdir(dir);
  }
  async remove(work: Checkout, expected: string, sha: string, discard: boolean, signal: AbortSignal, permit: ()=>boolean) {
    const meta = work.worktree!;
    await this.locked(meta.projectId,async()=>{
      await this.ensureRepository(meta.projectId,work,signal);
      const info = await this.inspectLocked(work,signal);
      if (!permit() || info.fingerprint!==expected || info.head!==sha || (!discard && (info.changes.length || info.ignored.length))) throw new Error("版本、檔案或使用狀態已改變，請重新掃描。");
      if (discard && (await readdir(path.dirname(work.path))).some(f=>!["repo","checkout.json",".gitignore"].includes(f))) throw new Error("任務外層目錄有其他檔案。");
      await this.git(meta.repo,["worktree","remove",...(discard?["--force"]:[]),"--",work.path],signal);
      if(discard) {
        await this.git(meta.repo,["update-ref","-d","refs/heads/"+meta.branch,sha],signal);
        const refs = await this.text(meta.repo,["for-each-ref","--format=%(refname)","refs/symphony/"+work.id+"/"],signal);
        for(const ref of refs.split("\n").filter(Boolean)) await this.git(meta.repo,["update-ref","-d",ref],signal);
        await this.clearFolder(work);
      }
    });
  }
  async restore(work: Checkout,expected: string,signal: AbortSignal) {
    const meta = work.worktree!;
    await this.locked(meta.projectId,async()=>{
      await this.ensureRepository(meta.projectId,work,signal);
      await this.folder(work);
      await assertVacant(work.path);
      if(await this.text(meta.repo,["rev-parse","refs/heads/"+meta.branch],signal)!==expected) throw new Error("分支已變更，無法重建。");
      await this.git(meta.repo,["worktree","add",work.path,meta.branch],signal);
      await this.mark(work);
      await this.checkLocked(work,meta);
    });
  }
}
