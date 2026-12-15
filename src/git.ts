import { access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { childEnvironment, command, CommandError } from "./process";
import { isLoopbackHttp, type GitLabUser } from "./gitlab";
import type { Issue, Project } from "./core";
import { writableRoot } from "./execution-root";

const reviewRef = "refs/symphony/review";
const validSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

interface ExternalLocation { root: string; projectPath: string; }
export interface Checkout { path: string; baseSha: string; target: string; id: string; external?: ExternalLocation; }
interface CheckoutOptions { root?: string; previous?: Checkout; }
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
  constructor(private readonly root: string, private readonly caFile?: string, private readonly verifyTls = false) {}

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

  private async run(cwd: string, args: string[], signal: AbortSignal, options: {
    header?: string; remote?: string; identity?: GitLabUser; input?: Buffer; indexFile?: string;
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
    return command(await this.findGit(), [...config, ...args], { cwd, env, signal, input: options.input });
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await checkedDirectory(this.root, "empty-hooks");
    await writeFile(path.join(this.root, "empty.gitconfig"), "", { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") { throw error; }
    });
  }

  async existing(issue: IssueId, previous?: Checkout): Promise<Checkout | undefined> {
    if (![issue.projectId, issue.iid].every((id) => Number.isSafeInteger(id) && id > 0)) { throw new Error("Invalid issue identifiers."); }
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
    if (checkout.external) { await this.existing(issue, checkout); }
    const tree = await this.reviewTree(checkout, signal);
    if (!tree) { return undefined; }
    const sha = (await this.run(checkout.path, ["commit-tree", tree, "-p", checkout.baseSha,
      "-m", `Symphony: ${issue.title.replace(/[\r\n]+/g, " ").slice(0, 200)}`], signal, { identity: user })).toString().trim();
    if (!validSha.test(sha)) { throw new Error("Git returned an invalid review commit."); }
    const review = { baseSha: checkout.baseSha, sha, target: checkout.target, treeSha: tree, checkout: checkoutIdentity(checkout) };
    await beforeRef?.(review);
    signal.throwIfAborted();
    await this.run(checkout.path, ["update-ref", "--no-deref", reviewRef, sha], signal);
    return review;
  }

  async archive(checkout: Checkout, review: Review, signal: AbortSignal, expectedTree?: string): Promise<void> {
    const tree = await this.inspectCommit(checkout, review, review.sha, signal);
    if (expectedTree !== undefined && tree !== expectedTree) { throw new Error("待封存的審查內容與原始紀錄不符。"); }
    const ref = `refs/symphony/reviews/${review.sha}`;
    // Compare-and-create the archive without depending on, or overwriting, the live review ref.
    try { await this.run(checkout.path, ["update-ref", "--no-deref", ref, review.sha, "0".repeat(review.sha.length)], signal); }
    catch {
      signal.throwIfAborted();
      const found = (await this.run(checkout.path, ["for-each-ref", "--format=%(refname) %(objectname)%(symref)", ref], signal)).toString().trim();
      if (found !== `${ref} ${review.sha}`) { throw new Error(`無法封存 ${review.sha}，請確認歷史參照及本機儲存空間。`); }
    }
  }

  async commitTree(checkout: Checkout, review: Review, signal: AbortSignal): Promise<string> {
    const ref = (await this.run(checkout.path, ["for-each-ref", "--format=%(refname) %(objectname)%(symref)", reviewRef], signal)).toString().trim();
    if (ref !== `${reviewRef} ${review.sha}`) { throw new Error("審查參照已變更，請先核對本機 commit。"); }
    return this.inspectCommit(checkout, review, reviewRef, signal);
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
      await this.run(checkout.path, ["update-ref", "--no-deref", reviewRef, review.sha, "0".repeat(review.sha.length)], signal);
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
      await this.run(staged, ["fetch", "--no-tags", "--", checkout.path, reviewRef], signal);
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
