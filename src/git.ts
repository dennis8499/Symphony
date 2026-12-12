import { access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { childEnvironment, command, CommandError } from "./process";
import { isLiteralLoopbackHttp, isLoopbackHttp, type GitLabUser } from "./gitlab";
import type { Issue, Project } from "./core";

const reviewRef = "refs/symphony/review";
const validSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export interface Checkout { path: string; baseSha: string; target: string; }
export interface Review { baseSha: string; sha: string; target: string; }
export interface ChangedFile { status: string; path: string; }

export function within(parent: string, file: string): boolean {
  const relative = path.relative(parent, file);
  return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function checkedDirectory(parent: string, name: string): Promise<string> {
  const dir = path.join(parent, name);
  await mkdir(dir, { recursive: true });
  const info = await lstat(dir);
  const target = await realpath(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || !within(await realpath(parent), target)) {
    throw new Error("The Symphony working directory is outside its storage location.");
  }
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

export class Git {
  private executable?: string;
  constructor(private readonly root: string, private readonly caFile?: string) {}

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
    env.GIT_CONFIG_GLOBAL = path.join(this.root, "empty.gitconfig");
    env.GIT_TERMINAL_PROMPT = "0";
    env.GIT_LFS_SKIP_SMUDGE = "1";
    if (options.indexFile) { env.GIT_INDEX_FILE = options.indexFile; }
    if (options.header) {
      let remote: URL;
      try { remote = new URL(options.remote ?? ""); } catch { throw new Error("Invalid GitLab repository URL."); }
      if ((remote.protocol !== "https:" && (!isLoopbackHttp(remote) || !isLiteralLoopbackHttp(options.remote ?? ""))) ||
        remote.username || remote.password || remote.search || remote.hash) {
        throw new Error("Invalid GitLab repository URL.");
      }
      env.SYMPHONY_GIT_AUTH_HEADER = options.header;
      config.push("-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "--config-env=http.extraHeader=SYMPHONY_GIT_AUTH_HEADER");
      if (isLoopbackHttp(remote)) {
        config.push("-c", "protocol.http.allow=always", "-c", "http.proxy=");
        for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) { delete env[key]; }
      }
      if (this.caFile && remote.protocol === "https:") { config.push("-c", `http.sslCAInfo=${this.caFile}`, "-c", "http.schannelUseSSLCAInfo=true"); }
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
    return command(await this.findGit(), [...config, ...args], { cwd, env, signal, input: options.input });
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await checkedDirectory(this.root, "empty-hooks");
    await writeFile(path.join(this.root, "empty.gitconfig"), "", { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") { throw error; }
    });
  }

  private async issueParent(issue: Pick<Issue, "projectId" | "iid">): Promise<string> {
    if (![issue.projectId, issue.iid].every((id) => Number.isSafeInteger(id) && id > 0)) { throw new Error("Invalid issue identifiers."); }
    return checkedDirectory(this.root, String(issue.projectId));
  }

  async existing(issue: Pick<Issue, "projectId" | "iid">): Promise<Checkout | undefined> {
    if (![issue.projectId, issue.iid].every((id) => Number.isSafeInteger(id) && id > 0)) { throw new Error("Invalid issue identifiers."); }
    const parent = await existingDirectory(this.root, String(issue.projectId));
    if (!parent) { return undefined; }
    const managed = await existingDirectory(parent, String(issue.iid));
    if (!managed) { return undefined; }
    const checkout = await realpath(path.join(managed, "repo"));
    if (!within(managed, checkout)) { throw new Error("The issue checkout is outside its working directory."); }
    const info = JSON.parse(await readFile(path.join(managed, "checkout.json"), "utf8")) as Omit<Checkout, "path">;
    if (!validSha.test(info.baseSha) || !info.target) { throw new Error("The issue checkout metadata is invalid."); }
    return { ...info, path: checkout };
  }

  async checkout(issue: Issue, project: Project, remote: string, header: string, signal: AbortSignal): Promise<Checkout> {
    if (!project.defaultBranch) { throw new Error("The project needs a default branch before it can be dispatched."); }
    const old = await this.existing(issue);
    if (old?.target === project.defaultBranch) { return old; }
    const parent = await this.issueParent(issue);
    const destination = path.join(parent, String(issue.iid));
    const staged = await mkdtemp(path.join(parent, ".clone-"));
    try {
      const repo = path.join(staged, "repo");
      try {
        await this.run(staged, ["clone", "--no-recurse-submodules", "--no-tags", "--single-branch",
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
      await writeFile(path.join(staged, "checkout.json"), JSON.stringify({ baseSha, target: project.defaultBranch }), { flag: "wx" });
      signal.throwIfAborted();
      const previous = old ? path.join(parent, `${issue.iid}-previous-${randomUUID()}`) : undefined;
      if (previous) { await rename(destination, previous); }
      try { await rename(staged, destination); }
      catch (error) {
        if (previous) { await rename(previous, destination); }
        throw error;
      }
      return { path: path.join(destination, "repo"), baseSha, target: project.defaultBranch };
    } finally {
      if (within(parent, staged)) { await rm(staged, { recursive: true, force: true }).catch(() => {}); }
    }
  }

  async snapshot(checkout: Checkout, issue: Issue, user: GitLabUser, signal: AbortSignal,
    localTools: string[] = [], testResults: string[] = []): Promise<Review | undefined> {
    const parent = await realpath(this.root);
    const temporary = await mkdtemp(path.join(parent, ".snapshot-"));
    const indexFile = path.join(temporary, "index");
    try {
      // A separate index preserves existing staging and keeps SDLC documents and known tooling local.
      if (localTools.some((name) => !/^(?:\.codex|\.agents)\/(?!.*(?:^|\/)\.\.(?:\/|$))[^\\\0]+$/.test(name))) {
        throw new Error("Invalid local SDLC tool path.");
      }
      const resultPaths = testResults.map((name) => name.replace(/\\/g, "/"));
      if (resultPaths.some((name) => !name || path.posix.isAbsolute(name) || /^[A-Za-z]:/.test(name) || name.includes("\0") ||
        !/\.(?:trx|xml)$/i.test(name) || name.split("/").some((part) => !part || part === "." || part === ".."))) {
        throw new Error("Invalid local SDLC test result path.");
      }
      const unresolved = await this.run(checkout.path, ["ls-files", "--unmerged", "-z"], signal);
      if (unresolved.length) { throw new Error("Resolve the Git index conflicts before preparing a review."); }
      const staged = (await this.run(checkout.path, ["diff", "--cached", "--diff-filter=A", "--name-only", "--no-renames", "-z",
        checkout.baseSha, "--"], signal)).toString("utf8").split("\0").filter(Boolean);
      await this.run(checkout.path, ["read-tree", checkout.baseSha], signal, { indexFile });
      if (resultPaths.length) {
        const tracked = await this.run(checkout.path, ["ls-tree", "-r", "--name-only", "-z", checkout.baseSha, "--",
          ...resultPaths.map((name) => `:(literal)${name}`)], signal, { indexFile });
        const indexed = await this.run(checkout.path, ["ls-files", "--cached", "-z", "--",
          ...resultPaths.map((name) => `:(literal)${name}`)], signal);
        if (tracked.length || indexed.length) { throw new Error("An SDLC test result would hide a tracked project file from review."); }
      }
      await this.run(checkout.path, ["add", "-A", "--", ".", ":(exclude)bdd-docs", ":(exclude)bdd-docs/**",
        ":(exclude)sdlc.config.json", ...[...localTools, ...resultPaths].map((name) => `:(exclude,literal)${name}`)], signal, { indexFile });
      const excluded = new Set([...localTools, ...resultPaths, "sdlc.config.json"]);
      const additions: string[] = [];
      for (const name of staged) {
        if (name === "bdd-docs" || name.startsWith("bdd-docs/") || excluded.has(name)) { continue; }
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
      if (changed.length === 0) { return undefined; }
      const attrs = await this.run(checkout.path, ["check-attr", "--cached", "-z", "--stdin", "filter"], signal, { input: changed, indexFile });
      const fields = attrs.toString().split("\0");
      if (fields.some((field, index) => index % 3 === 2 && field === "lfs")) {
        throw new Error("The changes include Git LFS files. Review and publish these changes manually from the issue checkout.");
      }
      const tree = (await this.run(checkout.path, ["write-tree"], signal, { indexFile })).toString().trim();
      if (!validSha.test(tree)) { throw new Error("Git returned an invalid review tree."); }
      const sha = (await this.run(checkout.path, ["commit-tree", tree, "-p", checkout.baseSha,
        "-m", `Symphony: ${issue.title.replace(/[\r\n]+/g, " ").slice(0, 200)}`], signal, { identity: user, indexFile })).toString().trim();
      if (!validSha.test(sha)) { throw new Error("Git returned an invalid review commit."); }
      await this.run(checkout.path, ["update-ref", reviewRef, sha], signal);
      return { baseSha: checkout.baseSha, sha, target: checkout.target };
    } finally {
      if (within(parent, temporary)) { await rm(temporary, { recursive: true, force: true }).catch(() => {}); }
    }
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
    if (!validSha.test(review.sha) || review.baseSha !== checkout.baseSha || review.target !== checkout.target) {
      throw new Error("The review commit does not match the issue checkout.");
    }
  }

  async push(checkout: Checkout, review: Review, remote: string, branch: string, header: string, signal: AbortSignal): Promise<void> {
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
