const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { Controller } = require("../dist/controller");
const { ExecutionRoots } = require("../dist/execution-root");
const { Git } = require("../dist/git");
const { GitLab, GitLabError, TransientError } = require("../dist/gitlab");
const { publishDraft } = require("../dist/publish");
const { accountKey, ProfileLock, Store } = require("../dist/storage");
const { dashboardActionAllowed, dashboardState } = require("../dist/ui");

const origin = "https://gitlab.example.test/";
const sha = "a".repeat(40);
const baseSha = "b".repeat(40);
const user = { id: 3, username: "dev", name: "Developer", email: "dev@example.test" };
const group = { id: 1, full_path: "group" };
const project = { id: 8, path: "group/nested/repo", defaultBranch: "main", remoteUrl: `${origin}group/nested/repo.git` };
const issue = { key: "8:1", iid: 1, projectId: 8, title: "Change the file", description: null,
  webUrl: `${origin}group/nested/repo/-/issues/1`, createdAt: "2026-01-01T00:00:00Z", labels: ["symphony:ready"], ready: true };
const review = { sha, baseSha, target: "main", treeSha: "c".repeat(40), checkout: JSON.stringify(["fixture",baseSha,"main"]) };
const checkout = { ...review, id: "fixture", path: "unused" };

function wireProject(id, namespace) {
  return { id, path_with_namespace: `${namespace}/repo`, default_branch: "main", namespace: { full_path: namespace },
    http_url_to_repo: `${origin}${namespace}/repo.git` };
}

function wireIssue(id, projectId, userId, ready) {
  return { iid: id, project_id: projectId, title: `Issue ${id}`, description: null, state: "opened", assignees: [{ id: userId }],
    labels: ready ? ["symphony:ready"] : [], created_at: issue.createdAt, web_url: issue.webUrl };
}

function reply(body, options = {}) {
  return { status: options.status ?? 200, headers: options.headers ?? { "x-next-page": "" }, body: JSON.stringify(body) };
}

async function temp(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "symphony-tests-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("GitLab lists only memberships, including subgroups, across all pages in full path order", async () => {
  const pages = [];
  const first = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, full_path: "team/sub-" + (i + 1), description: "unused" }));
  const parent = { id: 101, full_path: "team" };
  const client = new GitLab(origin + "gitlab/", "fixture-token", undefined, async (url, method, token) => {
    assert.equal(method, "GET");
    assert.equal(token, "fixture-token");
    assert.equal(url.pathname, "/gitlab/api/v4/groups");
    assert.equal(url.searchParams.get("all_available"), "false");
    assert.equal(url.searchParams.get("top_level_only"), "false");
    assert.equal(url.searchParams.get("per_page"), "100");
    pages.push(url.searchParams.get("page"));
    return pages.length === 1 ? reply(first, { headers: { "x-next-page": "2" } }) : reply([first[99], parent]);
  });
  const groups = await client.listGroups(new AbortController().signal);
  assert.deepEqual(pages, ["1", "2"]);
  assert.equal(groups.length, 101);
  assert.deepEqual(groups[0], parent);
  assert.deepEqual(groups[1], { id: 1, full_path: "team/sub-1" });
  assert.ok(groups.every((item, i) => !i || groups[i - 1].full_path.localeCompare(item.full_path) < 0));
});

test("group selection rejects malformed data, mismatched IDs and incomplete pages", async () => {
  const signal = new AbortController().signal;
  const client = data => new GitLab(origin, "fixture-token", undefined, async () => reply(data));
  assert.deepEqual(await client([]).listGroups(signal), []);
  for (const invalid of [null, { ...group, id: 0 }, { ...group, full_path: " " }, { ...group, full_path: 7 }]) {
    await assert.rejects(client([group, invalid]).listGroups(signal), /Invalid GitLab Group/);
  }
  await assert.rejects(client(group).group(2, signal), /Invalid GitLab Group/);
  const incomplete = new GitLab(origin, "fixture-token", undefined, async url => url.searchParams.get("page") === "1"
    ? reply([group], { headers: { "x-next-page": "2" } }) : reply({}, { status: 503 }));
  await assert.rejects(incomplete.listGroups(signal), error => error instanceof GitLabError && error.status === 503);
});

test("GitLab pages use the configured origin and limit the group and assignee", async () => {
  const requests = [];
  const client = new GitLab(origin, "fixture-token", undefined, async (url, method, token) => {
    assert.equal(url.origin, new URL(origin).origin);
    assert.equal(token, "fixture-token");
    assert.equal(method, "GET");
    requests.push(url.pathname);
    if (url.pathname === "/api/v4/groups/1") { return reply(group); }
    if (url.pathname === "/api/v4/groups/1/projects") {
      assert.equal(url.searchParams.get("with_shared"), "false");
      assert.equal(url.searchParams.get("include_subgroups"), "true");
      return url.searchParams.get("page") === "1"
        ? reply([wireProject(8, "group/nested"), wireProject(9, "group-other")], { headers: { "x-next-page": "2" } })
        : reply([wireProject(10, "group")]);
    }
    if (url.pathname === "/api/v4/projects/8/issues") {
      assert.equal(url.searchParams.get("assignee_id"), "3");
      return reply([wireIssue(1, 8, 3, true), wireIssue(2, 8, 3, false), wireIssue(3, 8, 6, true)]);
    }
    assert.equal(url.pathname, "/api/v4/projects/10/issues");
    return reply({}, { status: 404 });
  });
  const snapshot = await client.snapshot(1, 3, new AbortController().signal);
  assert.deepEqual([...snapshot.projects.keys()], [8]);
  assert.deepEqual([...snapshot.issues.values()].map(({ key, ready }) => [key, ready]), [["8:1", true], ["8:2", false]]);
  assert.equal(requests.filter((url) => url.endsWith("/projects")).length, 2);
  assert.ok(!requests.some((url) => url.includes("/projects/9/")));
  assert.equal(client.safeLink("https://elsewhere.example.test/repo"), undefined);
});

test("GitLab accepts HTTP and HTTPS hosts and retains URL and origin checks", () => {
  const { instanceUrl } = require("../dist/gitlab");
  for (const [value, expected] of [
    ["http://localhost:8930", "http://localhost:8930/"],
    ["http://192.168.1.2:8930/gitlab", "http://192.168.1.2:8930/gitlab/"],
    ["http://[2001:db8::2]:8080/gitlab", "http://[2001:db8::2]:8080/gitlab/"],
    ["http://127.1:8930", "http://127.0.0.1:8930/"],
    ["https://gitlab.example.test/root", "https://gitlab.example.test/root/"],
  ]) { assert.equal(instanceUrl(value).href, expected); }
  for (const value of ["not a url", "ftp://gitlab.example.test/", "http://user:pass@localhost:8930",
    "http://localhost:8930/?token=test", "http://localhost:8930/#fragment"]) {
    assert.throws(() => instanceUrl(value), /GitLab/);
  }
  const client = new GitLab("http://localhost:8930/gitlab/", "fixture-token");
  const remote = "http://localhost:8930/gitlab/group/repo.git";
  assert.equal(client.safeLink("http://localhost:8930/gitlab/group/repo/-/issues/1"),
    "http://localhost:8930/gitlab/group/repo/-/issues/1");
  assert.equal(client.repoUrl({ ...project, path: "group/repo", remoteUrl: remote }), remote);
  for (const bad of ["https://localhost:8930/gitlab/group/repo.git", "http://localhost:8931/gitlab/group/repo.git",
    "http://localhost:8930/elsewhere/group/repo.git", "http://localhost:8930/gitlab/group/other.git",
    remote + "?token=test", remote + "#fragment"]) {
    assert.throws(() => client.repoUrl({ ...project, path: "group/repo", remoteUrl: bad }), /clone URL/);
  }
});

test("GitLab sends API requests and authentication to an HTTP loopback instance", async (t) => {
  const { createServer, globalAgent } = require("node:http");
  const calls = [];
  const server = createServer((req, res) => {
    calls.push({ path: req.url, token: req.headers["private-token"] });
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/v4/user") { res.end(JSON.stringify({ id: 3, username: "fixture", name: "Fixture" })); }
    else if (req.url === "/api/v4/groups/demo") { res.end(JSON.stringify({ id: 7, full_path: "demo" })); }
    else { res.writeHead(302, { location: "https://other.example.test/" }); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const originalAddRequest = globalAgent.addRequest;
  globalAgent.addRequest = () => { throw new Error("The global HTTP agent must not receive local credentials."); };
  t.after(() => { globalAgent.addRequest = originalAddRequest; });
  const client = new GitLab(`http://127.0.0.1:${server.address().port}/`, "fixture-token");
  const signal = new AbortController().signal;
  assert.equal((await client.user(signal)).username, "fixture");
  assert.equal((await client.group("demo", signal)).id, 7);
  await assert.rejects(client.group("redirect", signal), /redirected/);
  assert.deepEqual(calls, [{ path: "/api/v4/user", token: "fixture-token" },
    { path: "/api/v4/groups/demo", token: "fixture-token" }, { path: "/api/v4/groups/redirect", token: "fixture-token" }]);
  assert.equal(client.safeLink("http://localhost:8930/demo"), undefined);
});

test("GitLab sends API requests to an IPv6 HTTP host", async (t) => {
  const { createServer } = require("node:http");
  const server = createServer((req, res) => {
    assert.equal(req.url, "/gitlab/api/v4/user");
    assert.equal(req.headers["private-token"], "fixture-token");
    res.end(JSON.stringify({ id: 3, username: "fixture", name: "Fixture" }));
  });
  try { await new Promise((resolve, reject) => server.once("error", reject).listen(0, "::1", resolve)); }
  catch (error) {
    if (["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code)) { t.skip("IPv6 is unavailable"); return; }
    throw error;
  }
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const client = new GitLab(`http://[::1]:${server.address().port}/gitlab/`, "fixture-token");
  assert.equal((await client.user(new AbortController().signal)).username, "fixture");
});

test("Git authenticates an HTTP loopback clone directly and rejects invalid transports", async (t) => {
  const { createServer } = require("node:http");
  const root = await temp(t);
  const requests = [];
  const server = createServer((req, res) => { requests.push({ path: req.url, authorization: req.headers.authorization });
    res.writeHead(401, { "www-authenticate": 'Basic realm="fixture"' }); res.end(); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const names = ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => { for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; } });
  process.env.HTTP_PROXY = "http://192.0.2.1:9";
  process.env.http_proxy = "http://192.0.2.1:9";
  process.env.NO_PROXY = "";
  process.env.no_proxy = "";
  const git = new Git(root);
  await git.init();
  const local = `http://127.0.0.1:${server.address().port}/group/repo.git`;
  const header = "Authorization: Basic Zml4dHVyZTpmaXh0dXJl";
  const signal = new AbortController().signal;
  await assert.rejects(git.checkout(issue, project, local, header, signal), /could not clone/i);
  assert.ok(requests.some((request) => request.path.includes("info/refs") && request.authorization === "Basic Zml4dHVyZTpmaXh0dXJl"));
  await assert.rejects(git.checkout(issue, project, "ftp://localhost/repo.git", header, signal), /Invalid GitLab repository URL/);
  await assert.rejects(git.checkout(issue, project, `http://user:pass@127.0.0.1:${server.address().port}/group/repo.git`, header, signal), /Invalid GitLab repository URL/);
});

async function gitHttpFixture(t, secure = false) {
  const root = await temp(t);
  const repositories = path.join(root, "repositories");
  const remote = path.join(repositories, "group", "repo.git");
  const seed = path.join(root, "seed");
  // This certificate and key are public test-only material for the local fixture.
  const caFile = path.join(__dirname, "fixtures", "gitlab-test-cert.pem");
  const options = secure ? { cert: await readFile(caFile), key: await readFile(path.join(__dirname, "fixtures", "gitlab-test-key.pem")) } : {};
  const { createServer } = require(secure ? "node:https" : "node:http");
  const proxyNames = ["NO_PROXY", "no_proxy"];
  const savedProxy = Object.fromEntries(proxyNames.map((name) => [name, process.env[name]]));
  t.after(() => { for (const name of proxyNames) { if (savedProxy[name] === undefined) delete process.env[name]; else process.env[name] = savedProxy[name]; } });
  for (const name of proxyNames) { process.env[name] = "localhost,127.0.0.1,::1"; }
  await mkdir(path.dirname(remote), { recursive: true });
  await mkdir(seed);
  const runGit = (cwd, ...args) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args],
    { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  runGit(root, "init", "--bare", "--initial-branch=main", remote);
  runGit(seed, "init", "--initial-branch=main");
  await writeFile(path.join(seed, "README.md"), "Initial content\n");
  runGit(seed, "add", "README.md");
  runGit(seed, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Initial commit");
  runGit(seed, "push", remote, "main");

  const requests = [];
  const server = createServer(options, (req, res) => {
    requests.push({ path: req.url, authorization: req.headers.authorization, token: req.headers["private-token"] });
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/gitlab/api/v4/user") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: 3, username: "fixture", name: "Fixture" }));
      return;
    }
    if (!url.pathname.startsWith("/gitlab/")) { res.writeHead(404); res.end(); return; }
    const backend = spawn("git", ["http-backend"], { windowsHide: true, env: { ...process.env,
      GIT_PROJECT_ROOT: repositories, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "fixture", REQUEST_METHOD: req.method,
      PATH_INFO: url.pathname.slice("/gitlab".length), QUERY_STRING: url.search.slice(1), CONTENT_TYPE: req.headers["content-type"] ?? "",
      CONTENT_LENGTH: req.headers["content-length"] ?? "" } });
    const chunks = [];
    backend.stdout.on("data", (chunk) => chunks.push(chunk));
    backend.stderr.resume();
    backend.on("error", () => { if (!res.headersSent) res.writeHead(500); res.end(); });
    backend.on("close", () => {
      if (res.writableEnded) return;
      const output = Buffer.concat(chunks);
      let end = output.indexOf("\r\n\r\n");
      let separatorLength = 4;
      if (end < 0) { end = output.indexOf("\n\n"); separatorLength = 2; }
      if (end < 0) { res.writeHead(500); res.end(); return; }
      let status = 200;
      for (const line of output.subarray(0, end).toString().split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        const name = line.slice(0, colon);
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else res.setHeader(name, value);
      }
      res.writeHead(status);
      res.end(output.subarray(end + separatorLength));
    });
    req.pipe(backend.stdin);
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "localhost", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `${secure ? "https" : "http"}://localhost:${server.address().port}/gitlab/`;
  return { root, remote, runGit, server, requests, base, caFile };
}

test("execution root follows a single local folder, remembers a workspace override and handles reset", async t => {
  const folder = await temp(t);
  const selected = await mkdtemp(path.join(folder, "測試 目錄-"));
  const state = new Map();
  const memento = { get: key => state.get(key), update: async (key, value) => state.set(key, value) };
  const workspace = {};
  const roots = new ExecutionRoots(memento, workspace);
  assert.deepEqual(roots.current(), { source: "internal" });
  const local = { scheme: "file", fsPath: folder };
  workspace.workspaceFolders = [{ uri: local }];
  assert.deepEqual(roots.current(), { source: "workspace", path: folder });
  workspace.workspaceFolders.push({ uri: { scheme: "file", fsPath: selected } });
  assert.deepEqual(roots.current(), { source: "internal" });
  await roots.select({ scheme: "file", fsPath: selected });
  const reopened = new ExecutionRoots(memento, workspace);
  assert.deepEqual(reopened.current(), { source: "custom", path: await realpath(selected) });
  await assert.rejects(reopened.select({ scheme: "vscode-remote", fsPath: selected }), /本機/);
  await assert.rejects(reopened.select({ scheme: "file", fsPath: path.join(folder, "missing") }), /無法寫入/);
  assert.equal(reopened.current().source, "custom");
  await reopened.reset();
  assert.equal(reopened.current().source, "internal");
  workspace.workspaceFolders.pop();
  assert.equal(reopened.current().source, "workspace");
  workspace.workspaceFolders = [{ uri: { scheme: "vscode-remote", fsPath: folder } }];
  assert.equal(reopened.current().source, "internal");
});

test("external copies are isolated by namespace and issue, ignored by outer Git, and bound to their original identities", async t => {
  const { root, runGit, base, remote } = await gitHttpFixture(t);
  const parent = await realpath(await mkdtemp(path.join(root, "工作 區-")));
  const other = await mkdtemp(path.join(root, "other-"));
  const git = new Git(path.join(root, "private"));
  await git.init();
  const signal = new AbortController().signal;
  const url = base + "group/repo.git";
  const header = "Authorization: Basic Zml4dHVyZTpmaXh0dXJl";
  const clone = (item, options, target = project) => git.checkout(item, target, url, header, signal, options);
  runGit(parent, "init", "-b", "main");
  await writeFile(path.join(parent, "notes.txt"), "keep me");
  const before = runGit(parent, "status", "--porcelain", "--untracked-files=all");
  const first = await clone(issue, { root: parent });
  assert.equal(first.path, path.join(parent, "group", "nested", "repo", "Issue-1", "repo"));
  await writeFile(path.join(first.path, "README.md"), "work in progress");
  const second = await clone({ ...issue, iid: 2 }, { root: parent });
  assert.equal(second.path, path.join(parent, "group", "nested", "repo", "Issue-2", "repo"));
  assert.match(await readFile(path.join(second.path, "README.md"), "utf8"), /Initial content/);
  const third = await clone({ ...issue, projectId: 9 }, { root: parent }, { ...project, id: 9, path: "group/CON/服務" });
  assert.equal(path.basename(path.dirname(path.dirname(third.path))), "服務");
  assert.equal(runGit(parent, "status", "--porcelain", "--untracked-files=all"), before);
  await assert.rejects(readFile(path.join(parent, ".gitignore")), { code: "ENOENT" });
  const privateCopy = await clone({ ...issue, iid: 3 });
  assert.equal((await clone({ ...issue, iid: 3 }, { root: parent })).path, privateCopy.path);
  await assert.rejects(clone(issue, { root: parent }), /已存在/);
  const resumed = await clone(issue, { root: other, previous: first });
  assert.deepEqual(resumed, first);
  assert.equal(await readFile(path.join(first.path, "README.md"), "utf8"), "work in progress");
  const review = await git.snapshot(resumed, issue, user, signal);
  assert.deepEqual(await git.changes(first, review, signal), [{ status: "M", path: "README.md" }]);
  await git.push(first, review, url, "symphony/3/1", header, signal);
  assert.equal(runGit(root, `--git-dir=${remote}`, "rev-parse", "refs/heads/symphony/3/1"), review.sha);
  await assert.rejects(git.existing(issue, { ...first, id: "different" }), /不符/);
  await rename(first.path, path.join(root, "saved"));
  await rename(second.path, first.path);
  await assert.rejects(git.existing(issue, first), /不符/);
  await rename(first.path, second.path);
  await rename(path.join(root, "saved"), first.path);
  await rename(path.dirname(first.path), path.join(root, "moved"));
  await assert.rejects(clone(issue, { root: other, previous: first }), /原本/);
});

test("dispatch pins the checkout before Codex and reopens it after retry, recovery and handoff", async t => {
  const { root, base } = await gitHttpFixture(t);
  const repo = { ...project, path: "group/repo", remoteUrl: base + "group/repo.git" };
  const store = new Store(path.join(root, "profile"));
  const connection = { url: base, user, group, enabled: false };
  await store.saveConnection(connection);
  const folder = await realpath(await mkdtemp(path.join(root, "original-")));
  const expected = path.join(folder, "group", "repo", "Issue-1", "repo");
  let selected = folder;
  const secrets = { get: async key => key === accountKey(connection) ? "fixture" : undefined,
    store: async () => {}, delete: async () => {} };
  const app = new Controller(store, secrets, () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {},
    () => ({ source: "custom", path: selected }));
  t.after(() => app.close());
  t.mock.method(GitLab.prototype, "snapshot", async () => ({
    group, projects: new Map([[repo.id, repo]]), issues: new Map([[issue.key, issue]]),
  }));
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project: repo, issue }));
  t.mock.method(GitLab.prototype, "verifyDispatchBranch", async () => {});
  t.mock.method(GitLab.prototype,"branch",async()=>app.view().records[issue.key]?.checkout?.baseSha);
  const codex = require("../dist/codex");
  t.mock.method(codex, "findCodex", async () => "fixture-codex");
  const calls = [];
  t.mock.method(codex, "runCodex", async (_, cwd) => {
    calls.push([cwd, (await store.records(connection))[issue.key].checkout.path]);
    if (calls.length === 1) {
      await writeFile(path.join(cwd, "README.md"), "partial");
      throw Error("fixture interruption");
    }
  });
  await app.init();
  await app.claimManagement();
  await app.refresh();
  const run = () => app.runIssue(app.session, issue, new AbortController().signal);
  await run();
  assert.deepEqual(calls, [[expected, expected]]);
  assert.equal(app.view().records[issue.key].job.phase, "blocked");
  selected = await mkdtemp(path.join(root, "elsewhere-"));
  await app.retry(issue.key);
  const snapshot = app.session.git.snapshot.bind(app.session.git);
  t.mock.method(app.session.git, "snapshot", async (...args) => {
    await snapshot(...args);
    throw Error("simulated interruption after snapshot");
  });
  await assert.rejects(run(), /simulated interruption/);
  assert.deepEqual(calls[1], [expected, expected]);
  await app.releaseManagement();
  await app.claimManagement();
  await app.confirmRecovery();
  const record = app.view().records[issue.key];
  assert.equal(record.job.phase, "review");
  assert.equal((await app.visibleIssue(issue.key)).checkout.path, expected);
  app.reviews.opened(app.session, issue.key, record, "README.md");
  const preview = await app.previewPublication(issue.key);
  assert.match(preview.summary, /README\.md/);
  await app.validatePublicationPreview(preview);
});

test("an invalid, conflicting or linked destination stops before cloning and preserves local files", async t => {
  const root = await temp(t);
  const git = new Git(path.join(root, "private"));
  await git.init();
  const clone = (projectPath, folder = root) => git.checkout(issue, { ...project, path: projectPath },
    project.remoteUrl, "", new AbortController().signal, { root: folder });
  const run = t.mock.method(git, "run", async () => { throw Error("unexpected clone"); });
  const existing = path.join(root, "team", "service", "Issue-1");
  await mkdir(existing, { recursive: true });
  const note = path.join(existing, "note.txt");
  await writeFile(note, "keep");
  await assert.rejects(clone("team/service"), /已存在/);
  await assert.rejects(clone("team/service", note), /無法寫入/);
  assert.equal(await readFile(note, "utf8"), "keep");
  for (const name of ["../repo", "team/../repo", "team/.git/foo", "/foo", "team\\other/repo"]) {
    await assert.rejects(clone(name), /路徑無效/);
  }
  await symlink(existing, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(clone("linked/service"), /outside its storage/);
  assert.equal(run.mock.callCount(), 0);
});

test("GitLab API and Git clone and push work over HTTP hostnames without forwarding credentials on redirects", async (t) => {
  const { createServer } = require("node:http");
  const { root, remote, runGit, requests, base } = await gitHttpFixture(t);
  const client = new GitLab(base, "fixture-token");
  const signal = new AbortController().signal;
  assert.equal((await client.user(signal)).username, "fixture");
  assert.ok(requests.some((request) => request.path === "/gitlab/api/v4/user" && request.token === "fixture-token"));
  const git = new Git(path.join(root, "managed"));
  await git.init();
  const url = base + "group/repo.git";
  assert.equal(client.repoUrl({ ...project, path: "group/repo", remoteUrl: url }), url);
  const header = "Authorization: Basic Zml4dHVyZTpmaXh0dXJl";
  const checkout = await git.checkout(issue, project, url, header, signal);
  await writeFile(path.join(checkout.path, "README.md"), "Updated content\n");
  const review = await git.snapshot(checkout, issue, user, signal);
  assert.ok(review);
  await git.push(checkout, review, url, "symphony/8/1", header, signal);
  assert.equal(runGit(root, `--git-dir=${remote}`, "rev-parse", "refs/heads/symphony/8/1"), review.sha);
  assert.ok(requests.some((request) => request.path.includes("git-upload-pack")));
  assert.ok(requests.some((request) => request.path.includes("git-receive-pack")));
  assert.ok(requests.filter((request) => !request.path.includes("/api/v4/"))
    .every((request) => request.authorization === "Basic Zml4dHVyZTpmaXh0dXJl"));

  let redirectedRequests = 0;
  const destination = createServer((req, res) => { redirectedRequests++; res.end(); });
  await new Promise((resolve) => destination.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { destination.closeAllConnections(); destination.close(resolve); }));
  const redirect = createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${destination.address().port}/repo.git` }); res.end();
  });
  await new Promise((resolve) => redirect.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { redirect.closeAllConnections(); redirect.close(resolve); }));
  await assert.rejects(git.checkout({ ...issue, iid: 2 }, project,
    `http://127.0.0.1:${redirect.address().port}/repo.git`, header, signal), /could not clone/i);
  assert.equal(redirectedRequests, 0);
});

test("GitLab API and Git support self-signed HTTPS and optional strict CA validation", async (t) => {
  const { root, remote, runGit, requests, base, caFile } = await gitHttpFixture(t, true);
  const signal = new AbortController().signal;
  const originalTlsEnv = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  const insecure = new GitLab(base, "fixture-token");
  assert.equal((await insecure.user(signal)).username, "fixture");
  const strict = new GitLab(base, "fixture-token", undefined, undefined, { verify: true });
  await assert.rejects(strict.user(signal), /TLS validation failed/);
  const ca = await readFile(caFile, "utf8");
  const trusted = new GitLab(base, "fixture-token", ca, undefined, { verify: true, caFile });
  assert.equal((await trusted.user(signal)).username, "fixture");
  assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, originalTlsEnv);

  const header = "Authorization: Basic Zml4dHVyZTpmaXh0dXJl";
  const url = base + "group/repo.git";
  const git = new Git(path.join(root, "default"));
  await git.init();
  const work = await git.checkout(issue, project, url, header, signal);
  await writeFile(path.join(work.path, "README.md"), "HTTPS change\n");
  const snapshot = await git.snapshot(work, issue, user, signal);
  assert.ok(snapshot);
  await git.push(work, snapshot, url, "symphony/8/1", header, signal);
  assert.equal(runGit(root, `--git-dir=${remote}`, "rev-parse", "refs/heads/symphony/8/1"), snapshot.sha);

  const rejectedGit = new Git(path.join(root, "untrusted"), undefined, true);
  await rejectedGit.init();
  await assert.rejects(rejectedGit.checkout({ ...issue, iid: 2 }, project, url, header, signal), /could not clone/i);
  const trustedGit = new Git(path.join(root, "trusted"), caFile, true);
  await trustedGit.init();
  const trustedWork = await trustedGit.checkout({ ...issue, iid: 3 }, project, url, header, signal);
  await writeFile(path.join(trustedWork.path, "README.md"), "Trusted HTTPS change\n");
  const trustedSnapshot = await trustedGit.snapshot(trustedWork, { ...issue, iid: 3 }, user, signal);
  assert.ok(trustedSnapshot);
  await trustedGit.push(trustedWork, trustedSnapshot, url, "symphony/8/3", header, signal);
  assert.equal(runGit(root, `--git-dir=${remote}`, "rev-parse", "refs/heads/symphony/8/3"), trustedSnapshot.sha);
  assert.ok(requests.some((request) => request.path === "/gitlab/api/v4/user" && request.token === "fixture-token"));
});

test("a failed page preserves the last visible snapshot while a confirmed 401 clears it", async (t) => {
  const dir = await temp(t);
  const snapshots = [async () => ({ group, projects: new Map([[8, project]]), issues: new Map([[issue.key, issue]]) }),
    async () => { throw new GitLabError(503, "projects"); }, async () => { throw new GitLabError(401, "groups"); }];
  t.mock.method(GitLab.prototype, "user", async () => user);
  t.mock.method(GitLab.prototype, "group", async () => group);
  t.mock.method(GitLab.prototype, "snapshot", async () => snapshots.shift()());
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  const secrets = new Map();
  const controller = new Controller(new Store(dir), { get: async (key) => secrets.get(key),
    store: async (key, value) => secrets.set(key, value), delete: async (key) => secrets.delete(key) },
    () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {});
  await controller.init();
  await controller.claimManagement();
  t.after(() => controller.close());
  await controller.connect(origin, "group", "fixture-token");
  assert.deepEqual([...controller.view().snapshot.issues.keys()], [issue.key]);
  await controller.refresh();
  assert.equal(controller.view().status, "GitLab returned HTTP 503 for projects.");
  assert.deepEqual([...controller.view().snapshot.issues.keys()], [issue.key]);
  now += 31_000;
  await controller.refresh();
  assert.equal(controller.view().snapshot, undefined);
  assert.equal(controller.view().status, "GitLab returned HTTP 401 for groups.");
});

test("only one window owns a VS Code profile and ownership can move after release", async (t) => {
  const dir = await temp(t);
  const first = await ProfileLock.acquire(dir);
  assert.ok(first);
  try { assert.equal(await ProfileLock.acquire(dir), undefined); }
  finally { await first.close(); }
  const restarted = await ProfileLock.acquire(dir);
  assert.ok(restarted);
  await restarted.close();
});

test("the review commit includes new and removed files and stays fixed after working tree edits", async (t) => {
  const root = await temp(t);
  const git = new Git(root);
  await git.init();
  const repo = path.join(root, "manual-repo");
  await mkdir(repo);
  const gitExecutable = await git.findGit();
  const localGit = (...args) => execFileSync(gitExecutable, ["-c", "core.fsmonitor=false", ...args],
    { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
  localGit("init", "-b", "main");
  await writeFile(path.join(repo, "before.txt"), "original\n");
  await writeFile(path.join(repo, ".gitignore"), "git.exe\n");
  localGit("add", "before.txt", ".gitignore");
  localGit("-c", "user.email=dev@example.test", "-c", "user.name=Developer", "commit", "-m", "Base");
  const checked = { id: "fixture", path: repo, baseSha: localGit("rev-parse", "HEAD"), target: "main" };
  await writeFile(path.join(repo, "git.exe"), "Repository file that must never be executed\n");
  await rm(path.join(repo, "before.txt"));
  await writeFile(path.join(repo, "new.txt"), "approved\n");
  const signal = new AbortController().signal;
  const tree = await git.reviewTree(checked, signal);
  const snapshot = await git.snapshot(checked, issue, user, signal);
  assert.ok(snapshot);
  await git.archive(checked, snapshot, signal);
  assert.equal(localGit("rev-parse", "refs/symphony/reviews/" + snapshot.sha), snapshot.sha);
  await writeFile(path.join(repo, "new.txt"), "later edit\n");
  assert.equal(await git.commitTree(checked, snapshot, signal), tree);
  assert.equal(snapshot.treeSha, tree);
  await assert.rejects(git.commitTree(checked, { ...snapshot, treeSha: "0".repeat(40) }, signal));
  await assert.rejects(git.commitTree({ ...checked, id: "different" }, snapshot, signal));
  assert.equal(localGit("rev-parse", "refs/symphony/review"), snapshot.sha);
  assert.deepEqual(await git.changes(checked, snapshot, signal), [{ status: "D", path: "before.txt" }, { status: "A", path: "new.txt" }]);
  assert.match(await git.content(checked, snapshot.sha, "new.txt", signal), /^approved\r?\n$/);
  await t.test("T39 T40 archive by immutable SHA without replacing a moved review or conflicting history", async () => {
    const history = "refs/symphony/reviews/" + snapshot.sha;
    localGit("update-ref", "refs/symphony/review", checked.baseSha);
    localGit("update-ref", "-d", history);
    await assert.rejects(git.commitTree(checked, snapshot, signal));
    await git.archive(checked, snapshot, signal, tree);
    await git.archive(checked, snapshot, signal, tree);
    assert.equal(localGit("rev-parse", history), snapshot.sha);
    assert.equal(localGit("rev-parse", "refs/symphony/review"), checked.baseSha);
    await assert.rejects(git.archive(checked, snapshot, signal, "0".repeat(40)));
    await assert.rejects(git.archive(checked, { ...snapshot, sha: "f".repeat(40) }, signal));
    await assert.rejects(git.archive(checked, { ...snapshot, baseSha: snapshot.sha }, signal));
    localGit("update-ref", history, checked.baseSha);
    await assert.rejects(git.archive(checked, snapshot, signal));
    assert.equal(localGit("rev-parse", history), checked.baseSha);
  });
  await t.test("T51 Git stores the candidate identity before moving the live review ref", async () => {
    let saved;
    await assert.rejects(git.snapshot(checked, issue, user, signal, async candidate => {
      saved = candidate;
      throw Error("storage failure");
    }), /storage failure/);
    assert.equal(localGit("rev-parse", "refs/symphony/review"), checked.baseSha);
    assert.equal(localGit("rev-parse", saved.sha), saved.sha);
    await assert.rejects(git.restoreReview(checked, saved, signal));
    localGit("update-ref", "-d", "refs/symphony/review");
    await git.restoreReview(checked, saved, signal);
    assert.equal(await git.commitTree(checked, saved, signal), saved.treeSha);
    await git.restoreReview(checked, saved, signal);
  });
  await t.test("T40 a child ref is not an archive and symbolic review refs cannot overwrite history", async () => {
    const history = "refs/symphony/reviews/" + snapshot.sha;
    localGit("update-ref", "-d", history);
    localGit("update-ref", history + "/child", snapshot.sha);
    await assert.rejects(git.archive(checked, snapshot, signal, tree));
    localGit("update-ref", "-d", history + "/child");
    await git.archive(checked, snapshot, signal, tree);
    localGit("symbolic-ref", "refs/symphony/review", history);
    const next = await git.snapshot(checked, issue, user, signal);
    assert.notEqual(next.sha, snapshot.sha);
    assert.equal(localGit("rev-parse", "refs/symphony/review"), next.sha);
    assert.equal(localGit("rev-parse", history), snapshot.sha);
  });
});

test("review snapshots include force-staged ignored project files without changing the index", async (t) => {
  const root = await temp(t);
  const git = new Git(root);
  await git.init();
  const repo = path.join(root, "repo");
  await mkdir(path.join(repo, "migrations"), { recursive: true });
  const localGit = (...args) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args],
    { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
  localGit("init", "-b", "main");
  await writeFile(path.join(repo, ".gitignore"), "migrations/*.sql\n");
  await writeFile(path.join(repo, "app.ts"), "before\n");
  localGit("add", ".");
  localGit("-c", "user.email=dev@example.test", "-c", "user.name=Developer", "commit", "-m", "Base");
  const checked = { id: "fixture", path: repo, baseSha: localGit("rev-parse", "HEAD"), target: "main" };
  await writeFile(path.join(repo, "migrations", "001.sql"), "SELECT 1;\n");
  localGit("add", "-f", "migrations/001.sql");
  await writeFile(path.join(repo, "app.ts"), "after\n");
  await mkdir(path.join(repo, "bdd-docs"));
  await writeFile(path.join(repo, "bdd-docs", "spec.md"), "Ordinary project file\n");
  await writeFile(path.join(repo, "sdlc.config.json"), "{}");
  const before = localGit("diff", "--cached", "--name-only");
  const snapshot = await git.snapshot(checked, issue, user, new AbortController().signal);
  assert.deepEqual(await git.changes(checked, snapshot, new AbortController().signal), [
    { status: "M", path: "app.ts" }, { status: "A", path: "bdd-docs/spec.md" },
    { status: "A", path: "migrations/001.sql" }, { status: "A", path: "sdlc.config.json" },
  ]);
  assert.equal(localGit("diff", "--cached", "--name-only"), before);
});

test("Codex shutdown does not wait for an unrelated child holding its output pipes", async (t) => {
  const { Rpc } = require("../dist/codex");
  const root = await temp(t);
  const fixture = path.join(root, "inherited-pipes.cjs");
  await writeFile(fixture, `const {spawn}=require('node:child_process');
if(process.argv[2]==='helper'){setTimeout(()=>process.exit(0),5000);}
else {spawn(process.execPath,[__filename,'helper'],{cwd:require('node:os').tmpdir(),stdio:['ignore','inherit','inherit']});
const rl=require('node:readline').createInterface({input:process.stdin});
rl.on('line',line=>{const m=JSON.parse(line);process.stdout.write(JSON.stringify({id:m.id,result:true})+'\\n');});
rl.on('close',()=>process.exit(0));}`);
  const rpc = new Rpc(process.execPath, root, () => {}, { args: [fixture] });
  await rpc.call("ready", new AbortController().signal, {}, 5000);
  const start = Date.now();
  await rpc.close();
  assert.ok(Date.now() - start < 4000, "closing must not wait for the helper to release inherited pipes");
});

test("a forcibly terminated Codex session requires manual recovery", async (t) => {
  const { Rpc, CodexShutdownUncertainError } = require("../dist/codex");
  const root = await temp(t);
  const fixture = path.join(root, "ignores-shutdown.cjs");
  await writeFile(fixture, `const rl=require('node:readline').createInterface({input:process.stdin});
rl.on('line',line=>{const m=JSON.parse(line);process.stdout.write(JSON.stringify({id:m.id,result:true})+'\\n');});
rl.on('close',()=>setInterval(()=>{},1000));`);
  const rpc = new Rpc(process.execPath, root, () => {}, { args: [fixture] });
  await rpc.call("ready", new AbortController().signal, {}, 5000);
  await assert.rejects(rpc.close(), CodexShutdownUncertainError);
});

test("an unkillable Codex session reports uncertain shutdown instead of hanging", async (t) => {
  const { Rpc, CodexShutdownUncertainError } = require("../dist/codex");
  const root = await temp(t);
  const fixture = path.join(root, "unkillable.cjs");
  await writeFile(fixture, `const rl=require('node:readline').createInterface({input:process.stdin});
rl.on('line',line=>{const m=JSON.parse(line);process.stdout.write(JSON.stringify({id:m.id,result:true})+'\\n');});
rl.on('close',()=>setInterval(()=>{},1000));`);
  const rpc = new Rpc(process.execPath, root, () => {}, { args: [fixture] });
  const originalKill = rpc.child.kill.bind(rpc.child);
  try {
    await rpc.call("ready", new AbortController().signal, {}, 5000);
    rpc.child.kill = () => false;
    await assert.rejects(rpc.close(), CodexShutdownUncertainError);
  } finally {
    rpc.child.kill = originalKill;
    const stopped = new Promise((resolve) => rpc.child.once("close", resolve));
    originalKill();
    await stopped;
  }
});

test("package input fingerprints detect changed and newly added source files", async (t) => {
  const { fingerprint, verifyRecordedPackage } = require("../scripts/package-inputs.cjs");
  const { createHash } = require("node:crypto");
  const root = await temp(t);
  await mkdir(path.join(root, "src"));
  await mkdir(path.join(root, "dist"));
  await writeFile(path.join(root, "src", "one.ts"), "original");
  const original = await fingerprint(root, ["src"]);
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  await writeFile(path.join(root, "fixture.vsix"), "archive");
  await writeFile(path.join(root, "dist", "one.js"), "compiled");
  const record = { generatedBy: "symphony-package-v1", schema: 2, file: "fixture.vsix", sha256: hash("archive"),
    sourceDigest: original, files: ["dist/one.js"], fileHashes: { "dist/one.js": hash("compiled") } };
  assert.equal(await verifyRecordedPackage(root, record, ["src"]), path.join(root, "fixture.vsix"));
  await writeFile(path.join(root, "src", "one.ts"), "modified");
  assert.notEqual(await fingerprint(root, ["src"]), original);
  await assert.rejects(verifyRecordedPackage(root, record, ["src"]), /stale/);
  await writeFile(path.join(root, "src", "one.ts"), "original");
  await writeFile(path.join(root, "dist", "one.js"), "old compiled output");
  await assert.rejects(verifyRecordedPackage(root, record, ["src"]), /stale/);
  await writeFile(path.join(root, "dist", "one.js"), "compiled");
  await writeFile(path.join(root, "src", "two.ts"), "new");
  assert.notEqual(await fingerprint(root, ["src"]), original);
  await assert.rejects(verifyRecordedPackage(root, record, ["src"]), /stale/);
  const current = await fingerprint(root, ["src"]);
  await writeFile(path.join(root, "dist", "stale.js"), "old build");
  assert.equal(await fingerprint(root, ["src"]), current);
});

function publicationFixture() {
  const branchName = "symphony/3/1";
  const draft = { iid: 7, web_url: `${origin}group/nested/repo/-/merge_requests/7`, draft: true, sha,
    source_project_id: 8, target_project_id: 8, source_branch: branchName, target_branch: "main", state: "opened" };
  const state = { branch: undefined, drafts: [], pushes: 0, posts: 0 };
  const client = {
    user: async () => user, verifyIssue: async () => ({ project, issue }), safeLink: (url) => url, repoUrl: () => project.remoteUrl,
    gitHeader: () => "fixture", branch: async () => state.branch, mergeRequests: async () => state.drafts,
    createDraft: async () => { state.posts++; state.drafts.push(draft); throw new GitLabError(502, "projects"); },
  };
  const git = { push: async (_, approved, __, name) => { assert.equal(name, branchName); state.pushes++; state.branch = approved.sha; } };
  return { client, git, state, draft };
}

test("T38 T52 distinguish direct POST throttling from throttling during confirmation", async () => {
  const { PublicationUncertainError } = require("../dist/publish");
  for (const phase of ["post", "confirm", "lookup"]) {
    const { client, git, state, draft } = publicationFixture();
    const limited = new GitLabError(429, "projects", 5000);
    client.createDraft = async () => {
      state.posts++;
      if (phase === "post") throw limited;
      return draft;
    };
    if (phase === "lookup") client.mergeRequests = async () => { throw limited; };
    client.branch = async () => { if (state.posts) throw limited; return state.branch; };
    await assert.rejects(publishDraft(client, git, 1, 3, issue, checkout, review, new AbortController().signal),
      error => phase === "confirm" ? error instanceof PublicationUncertainError : error === limited);
    assert.equal(state.posts, phase === "lookup" ? 0 : 1);
  }
});

test("T41 T42 T53 disabled or archived projects support read-only reconciliation without clone metadata", async () => {
  const requests = [];
  const all = [wireProject(8, "group"), { ...wireProject(9, "group/sub"), archived:true, http_url_to_repo: null },
    { ...wireProject(10, "group"), issues_enabled:false }, { ...wireProject(11, "group"), issues_access_level:"disabled" },
    wireProject(12, "group-other")];
  const client = new GitLab(origin, "fixture", undefined, async (url, method) => {
    assert.equal(method, "GET");
    requests.push(url.pathname);
    if (url.pathname.endsWith("/groups/1")) return reply(group);
    if (url.pathname.endsWith("/projects")) {
      assert.equal(url.searchParams.has("archived"), false);
      return reply(all);
    }
    if (url.pathname.endsWith("/8/issues")) return reply([]);
    if (url.pathname.endsWith("/merge_requests")) return reply([{
      ...publicationFixture().draft, source_project_id: 9, target_project_id: 9 }]);
    if (url.pathname.includes("/branches/")) return reply({commit:{id:sha}});
    if (url.pathname.endsWith("/user")) return reply(user);
    const p = all.find(p => url.pathname.endsWith("/projects/" + p.id));
    if (p) return reply(p);
    throw Error(url.pathname);
  });
  const signal = new AbortController().signal;
  const snapshot = await client.snapshot(1, 3, signal);
  assert.deepEqual([...snapshot.projects.keys()], [8]);
  assert.deepEqual([...snapshot.reconciliationProjects.keys()], [8, 9, 10, 11]);
  assert.equal(requests.filter(x => x.endsWith("/issues")).length, 1);
  const query = require("../dist/publish").queryDraft;
  assert.equal((await query(client,1,3,9,1,review,signal)).iid, 7);
  await assert.rejects(query(client,1,3,12,1,review,signal));
  await assert.rejects(client.verifyProject(1,9,signal));
});

test("T18 a concurrent draft cannot skip rechecking eligibility after push", async () => {
  const { client, git, state, draft } = publicationFixture();
  const push = git.push;
  git.push = async (...args) => { await push(...args); state.drafts.push(draft); };
  client.verifyIssue = async () => {
    if (state.pushes) throw Error("unassigned");
    return {project, issue};
  };
  await assert.rejects(publishDraft(client, git, 1, 3, issue, checkout, review, new AbortController().signal), /unassigned/);
  assert.equal(state.posts, 0);
});

test("T19 approval is checked again after preparing the private push repository", async t => {
  const root = await temp(t);
  const git = new Git(root);
  const {client, state} = publicationFixture();
  let valid = true;
  t.mock.method(git, "run", async (_cwd, args) => {
    if (args[0] === "fetch") valid = false;
    if (args[0] === "push") { state.pushes++; state.branch = sha; }
    return Buffer.from(args[0] === "rev-parse" ? sha : "");
  });
  await assert.rejects(publishDraft(client, git, 1, 3, issue, checkout, review, new AbortController().signal, {
    checkApproval: async () => { if (!valid) throw new (require("../dist/publish").ApprovalInvalidatedError)(); },
  }), /審查/);
  assert.deepEqual([state.pushes,state.posts],[0,0]);
});

test("T19 a moved review ref during fetch invalidates approval even if push never starts", async t => {
  const git = new Git(await temp(t));
  const { client, state } = publicationFixture();
  const { ApprovalInvalidatedError } = require("../dist/publish");
  let moved = false;
  t.mock.method(git, "run", async (_cwd, args) => {
    if (args[0] === "fetch") moved = true;
    if (args[0] === "push") state.pushes++;
    return Buffer.from(args[0] === "rev-parse" ? "0".repeat(40) : "");
  });
  await assert.rejects(publishDraft(client, git, 1, 3, issue, checkout, review, new AbortController().signal, {
    checkApproval: async () => { if (moved) throw new ApprovalInvalidatedError(); },
  }), ApprovalInvalidatedError);
  assert.deepEqual([state.pushes, state.posts], [0, 0]);
});

test("T18 a draft appearing while saving the marker is accepted without another POST", async () => {
  const { client, git, state, draft } = publicationFixture();
  const existing = await publishDraft(client, git, 1, 3, issue, checkout, review, new AbortController().signal, {
    beforePost: async () => { state.drafts.push(draft); },
  });
  assert.equal(existing.iid,draft.iid);
  assert.equal(state.posts,0);
});

test("T26 recheck approval after writing the submission marker", async () => {
  const { client, git, state } = publicationFixture();
  let valid = true;
  await assert.rejects(publishDraft(client, git, 1, 3, issue, checkout, review, new AbortController().signal, {
    checkApproval: async () => { if (!valid) throw Error("changed"); },
    beforePost: async () => { valid = false; },
  }), /changed/);
  assert.equal(state.posts, 0);
});

test("an ambiguous Draft MR response is recovered without pushing or posting twice", async () => {
  const { client, git, state } = publicationFixture();
  const signal = new AbortController().signal;
  const result = await publishDraft(client, git, 1, 3, issue, checkout, review, signal);
  assert.equal(result.iid, 7);
  assert.deepEqual(await publishDraft(client, git, 1, 3, issue, checkout, review, signal), result);
  assert.deepEqual([state.pushes, state.posts, state.drafts.length], [1, 1, 1]);
});

test("a different remote commit or GitLab permission denial prevents Draft MR creation", async () => {
  const { client, git, state } = publicationFixture();
  const signal = new AbortController().signal;
  state.branch = baseSha;
  await assert.rejects(publishDraft(client, git, 1, 3, issue, checkout, review, signal), /different commit/);
  assert.deepEqual([state.pushes, state.posts, state.branch], [0, 0, baseSha]);
  state.branch = undefined;
  client.verifyIssue = async () => { throw new GitLabError(403, "projects"); };
  await assert.rejects(publishDraft(client, git, 1, 3, issue, checkout, review, signal), /HTTP 403/);
  assert.deepEqual([state.pushes, state.posts], [0, 0]);
});

test("a historical draft with an unknown commit and missing branch cannot satisfy approval", async () => {
  const { client, git, state } = publicationFixture();
  state.drafts.push({ iid: 9, draft: true, sha: null, state: "closed" });
  await assert.rejects(publishDraft(client, git, 1, 3, issue, checkout, review, new AbortController().signal), /does not match/);
  assert.deepEqual([state.pushes, state.posts], [0, 0]);
});

test("a review rebuild requires a new default branch and retains the old review on a remote conflict", async (t) => {
  const dir = await temp(t);
  const store = new Store(dir);
  const connection = { url: origin, user, group, enabled: false };
  await store.saveConnection(connection);
  await store.saveRecords(connection, { [issue.key]: { job: { phase: "review", attempts: 1 }, review } });
  let target = project.defaultBranch;
  let remote;
  t.mock.method(GitLab.prototype, "snapshot", async () => ({ group, projects: new Map([[8, project]]), issues: new Map([[issue.key, issue]]) }));
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project: { ...project, defaultBranch: target }, issue }));
  t.mock.method(GitLab.prototype, "branch", async () => remote);
  t.mock.method(Git.prototype, "existing", async () => checkout);
  const app = new Controller(store, { get: async (key) => key === accountKey(connection) ? "fixture-token" : undefined,
    store: async () => {}, delete: async () => {} }, () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {});
  await app.init();
  await app.claimManagement();
  t.after(() => app.close());
  await app.refresh();
  await assert.rejects(app.rebuildReview(issue.key), /previous default branch/);
  target = "next";
  remote = sha;
  await assert.rejects(app.rebuildReview(issue.key), /遠端分支/);
  assert.equal((await store.records(connection))[issue.key].review.sha, sha);
  remote = undefined;
  let open = true;
  t.mock.method(GitLab.prototype, "mergeRequests", async () => open ? [{state: "opened"}] : []);
  await assert.rejects(app.rebuildReview(issue.key), /合併請求/);
  assert.equal((await store.records(connection))[issue.key].review.sha, sha);
  open = false;
  await app.rebuildReview(issue.key);
  const record = (await store.records(connection))[issue.key];
  assert.equal(record.job.phase, "queued");
  assert.equal(record.review, undefined);
});

test("ready label updates use PUT without replacing unrelated GitLab labels", async () => {
  let labels = ["bug", "important"];
  const requests = [];
  const client = new GitLab(origin, "fixture-token", undefined, async (url, method, token, body) => {
    assert.equal(url.pathname, "/api/v4/projects/8/issues/1");
    assert.equal(method, "PUT");
    assert.equal(token, "fixture-token");
    const payload = JSON.parse(body);
    requests.push(payload);
    if (payload.add_labels) { labels = [...labels, payload.add_labels]; }
    if (payload.remove_labels) { labels = labels.filter((label) => label !== payload.remove_labels); }
    return reply({ ...wireIssue(1, 8, 3, false), labels });
  });
  const signal = new AbortController().signal;
  const marked = await client.setReady(3, issue, true, signal);
  assert.equal(marked.ready, true);
  assert.deepEqual(marked.labels, ["bug", "important", "symphony:ready"]);
  const unmarked = await client.setReady(3, issue, false, signal);
  assert.equal(unmarked.ready, false);
  assert.deepEqual(unmarked.labels, ["bug", "important"]);
  assert.deepEqual(requests, [{ add_labels: "symphony:ready" }, { remove_labels: "symphony:ready" }]);

  const forbidden = new GitLab(origin, "fixture-token", undefined, async () => reply({}, { status: 403 }));
  await assert.rejects(forbidden.setReady(3, issue, true, signal), (error) => error instanceof GitLabError && error.status === 403);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("removing a ready label stops the active issue before a stale poll completes", async (t) => {
  const dir = await temp(t);
  let current = { ...issue, labels: ["bug", "symphony:ready"] };
  let waitForOldPoll = false;
  const polling = deferred();
  const releasePoll = deferred();
  const labelWritten = deferred();
  const snapshot = () => ({ group, projects: new Map([[8, project]]), issues: new Map([[current.key, { ...current }]]) });
  t.mock.method(GitLab.prototype, "user", async () => user);
  t.mock.method(GitLab.prototype, "group", async () => group);
  t.mock.method(GitLab.prototype, "snapshot", async () => {
    const result = snapshot();
    if (waitForOldPoll) { waitForOldPoll = false; polling.resolve(); await releasePoll.promise; }
    return result;
  });
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project, issue: { ...current } }));
  t.mock.method(GitLab.prototype, "setReady", async (_userId, _issue, ready) => {
    current = { ...current, ready, labels: ready ? ["bug", "symphony:ready"] : ["bug"] };
    labelWritten.resolve();
    return { ...current };
  });
  const secrets = new Map();
  const app = new Controller(new Store(dir), { get: async (key) => secrets.get(key),
    store: async (key, value) => secrets.set(key, value), delete: async (key) => secrets.delete(key) },
    () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {});
  await app.init();
  await app.claimManagement();
  t.after(() => app.close());
  await app.connect(origin, "group", "fixture-token");
  const stop = new AbortController();
  app.session.active = { key: issue.key, stop, done: Promise.resolve() };
  waitForOldPoll = true;
  const oldRefresh = app.refresh();
  await polling.promise;
  const update = app.setReady(issue.key, false);
  await labelWritten.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stop.signal.aborted, true, "the active task is stopped without waiting for the stale poll");
  assert.equal(app.view().snapshot.issues.get(issue.key).ready, false);
  releasePoll.resolve();
  await Promise.all([oldRefresh, update]);
  assert.equal(app.view().snapshot.issues.get(issue.key).ready, false, "an older snapshot cannot restore the label");
  assert.deepEqual(app.view().snapshot.issues.get(issue.key).labels, ["bug"]);
});

test("label changes and publication are mutually exclusive for the same issue", async (t) => {
  const dir = await temp(t);
  const gate = deferred();
  const started = deferred();
  t.mock.method(GitLab.prototype, "user", async () => user);
  t.mock.method(GitLab.prototype, "group", async () => group);
  t.mock.method(GitLab.prototype, "snapshot", async () => ({ group, projects: new Map([[8, project]]), issues: new Map([[issue.key, issue]]) }));
  t.mock.method(GitLab.prototype, "verifyIssue", async () => { started.resolve(); await gate.promise; return { project, issue }; });
  t.mock.method(GitLab.prototype, "setReady", async () => ({ ...issue, ready: false, labels: [] }));
  const secrets = new Map();
  const app = new Controller(new Store(dir), { get: async (key) => secrets.get(key),
    store: async (key, value) => secrets.set(key, value), delete: async (key) => secrets.delete(key) },
    () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {});
  await app.init();
  await app.claimManagement();
  t.after(() => app.close());
  await app.connect(origin, "group", "fixture-token");
  const update = app.setReady(issue.key, false);
  await started.promise;
  await assert.rejects(app.publish(issue.key, sha), /current issue operation/);
  gate.resolve();
  await update;

  const publishGate = deferred();
  const publishStarted = deferred();
  t.mock.method(app, "visibleIssue", async () => {
    publishStarted.resolve();
    await publishGate.promise;
    return { session: app.session, checkout, project, issue, review };
  });
  t.mock.method(app.reviews, "publish", async () => ({ iid: 7, url: `${origin}mr/7`, state: "opened" }));
  app.view().records[issue.key] = { job: { phase: "review", attempts: 1, retryAt: null, message: null }, review };
  const preview = Object.freeze({ key: issue.key, sha, projectPath: project.path, identity: "fixture", summary: "fixture" });
  app.previews.set(issue.key, preview);
  t.mock.method(app.reviews, "preview", async () => preview);
  const publishing = app.publish(issue.key, preview);
  await publishStarted.promise;
  await assert.rejects(app.setReady(issue.key, false), /current issue operation/);
  publishGate.resolve();
  assert.equal((await publishing).iid, 7);
});

test("an ambiguous label response is reconciled without repeating the write", async (t) => {
  const dir = await temp(t);
  let current = { ...issue, ready: false, labels: ["bug"] };
  let writes = 0;
  t.mock.method(GitLab.prototype, "user", async () => user);
  t.mock.method(GitLab.prototype, "group", async () => group);
  t.mock.method(GitLab.prototype, "snapshot", async () => ({ group, projects: new Map([[8, project]]),
    issues: new Map([[current.key, { ...current }]]) }));
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project, issue: { ...current } }));
  t.mock.method(GitLab.prototype, "setReady", async (_userId, _issue, ready) => {
    writes++;
    current = { ...current, ready, labels: ready ? ["bug", "symphony:ready"] : ["bug"] };
    if (writes === 1) { throw new TransientError("Simulated lost response"); }
    throw new GitLabError(502, "projects");
  });
  const secrets = new Map();
  const app = new Controller(new Store(dir), { get: async (key) => secrets.get(key),
    store: async (key, value) => secrets.set(key, value), delete: async (key) => secrets.delete(key) },
    () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {});
  await app.init();
  await app.claimManagement();
  t.after(() => app.close());
  await app.connect(origin, "group", "fixture-token");
  await app.setReady(issue.key, true);
  assert.equal(writes, 1);
  assert.equal(app.view().snapshot.issues.get(issue.key).ready, true);
  await app.setReady(issue.key, false);
  assert.equal(writes, 2, "a server error does not repeat a completed write");
  assert.equal(app.view().snapshot.issues.get(issue.key).ready, false);
});

test("an unconfirmed label update remains uncertain when GitLab cannot be refreshed", async (t) => {
  const dir = await temp(t);
  let offline = false;
  let writes = 0;
  const current = { ...issue, ready: false, labels: ["bug"] };
  t.mock.method(GitLab.prototype, "user", async () => user);
  t.mock.method(GitLab.prototype, "group", async () => group);
  t.mock.method(GitLab.prototype, "snapshot", async () => {
    if (offline) { throw new GitLabError(503, "projects"); }
    return { group, projects: new Map([[8, project]]), issues: new Map([[current.key, { ...current }]]) };
  });
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project, issue: { ...current } }));
  t.mock.method(GitLab.prototype, "setReady", async () => {
    writes++;
    offline = true;
    throw new TransientError("Simulated lost response");
  });
  const secrets = new Map();
  const app = new Controller(new Store(dir), { get: async (key) => secrets.get(key),
    store: async (key, value) => secrets.set(key, value), delete: async (key) => secrets.delete(key) },
    () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {});
  await app.init();
  await app.claimManagement();
  t.after(() => app.close());
  await app.connect(origin, "group", "fixture-token");
  await assert.rejects(app.setReady(issue.key, true), /could not be confirmed/);
  assert.equal(writes, 1);
  assert.equal(app.view().snapshot.issues.get(issue.key).ready, false);
  assert.match(app.view().status, /HTTP 503/);
  assert.equal(app.redact("token=fixture-token"), "token=[已隱藏權杖]");
});

test("dashboard state limits actions to current ownership, trust and issue identity", () => {
  const view = { connection: { url: origin, user, group, enabled: false, token: "fixture-token" }, owner: true,
    hasSession: true, connecting: false, refreshing: false, trusted: true, busyIssues: [],
    snapshot: { group, projects: new Map([[8, project]]), issues: new Map([[issue.key, { ...issue, title: "fixture-token title" }]]) },
    records: { [issue.key]: { job: { phase: "review", attempts: 1, retryAt: null, message: null }, review,
    } } };
  const state = dashboardState(view, [{ at: "2026-01-01T00:00:00.000Z", text: "fixture-token" }],
    (text) => text.replaceAll("fixture-token", "[已隱藏權杖]"));
  assert.ok(!JSON.stringify(state).includes("fixture-token"));
  assert.equal(dashboardActionAllowed(state, "publish", issue.key), true);
  assert.equal(dashboardActionAllowed(state, "publish", "9:1"), false);
  assert.equal(dashboardActionAllowed(state, "__proto__", issue.key), false);
  assert.equal(dashboardActionAllowed(state, "publish", "8:1/../../"), false);
  assert.equal(dashboardActionAllowed(dashboardState({ ...view, trusted: false }, []), "publish", issue.key), false);
  assert.equal(dashboardActionAllowed(dashboardState({ ...view, publishing: true }, []), "publish", issue.key), false);
  assert.equal(dashboardActionAllowed(dashboardState({ ...view, owner: false }, []), "unmarkReady", issue.key), false);
  assert.equal(dashboardActionAllowed(dashboardState({ ...view, busyIssues: [issue.key] }, []), "unmarkReady", issue.key), false);
});

test("T11 closed or merged drafts and missing branches cannot satisfy approval", async () => {
  for (const status of ["closed", "merged", "opened"]) {
    const { client, git, state } = publicationFixture();
    await client.createDraft().catch(() => {});
    state.drafts[0].state = status;
    if (status !== "opened") { state.branch = sha; }
    await assert.rejects(publishDraft(client, git, 1, 3, issue, checkout, review, new AbortController().signal));
    assert.deepEqual([state.pushes, state.posts], [0, 1]);
  }
});

test("T12 eligibility lost during push prevents creating a draft", async () => {
  const { client, git, state } = publicationFixture();
  client.verifyIssue = async () => { if (state.pushes) { throw new Error("unassigned"); } return { project, issue }; };
  await assert.rejects(publishDraft(client, git, 1, 3, issue, checkout, review, new AbortController().signal), /unassigned/);
  assert.equal(state.posts, 0);
});

test("publication summary includes target, all changes and unique unopened count", () => {
  const { publicationSummary } = require("../dist/review-service");
  const summary = publicationSummary(project.path, issue, user.id, review,
    [{ status: "M", path: "a.ts" }, { status: "D", path: "b.ts" }], new Set(["a.ts", "a.ts"]));
  for (const value of [project.path, "#1", "symphony/3/1", "main", sha, "未開啟 1 個", 'M  "a.ts"', 'D  "b.ts"']) {
    assert.ok(summary.includes(value), value);
  }
});

test("snapshot caps concurrent projects and stops admitting work after a 429", async () => {
  const { measure } = require("../scripts/benchmark-sync.cjs");
  const normal = await measure(10);
  assert.equal(normal.requests, 12);
  assert.equal(normal.peak, 4);
  const limited = await measure(50, true);
  assert.equal(limited.throttled, 1);
  assert.equal(limited.requests, 6);
});

test("T02 T03 WORKFLOW.md uses the bundled instructions only for a missing file and reloads project text", async t => {
  const { workflowBody } = require("../dist/codex");
  const fs = require("node:fs/promises");
  const cwd = await temp(t);
  const file = path.join(cwd, "WORKFLOW.md");
  const bundled = await fs.readFile(path.resolve(__dirname, "../WORKFLOW.md"), "utf8");
  assert.equal(await workflowBody(cwd), bundled.trim());
  await assert.rejects(fs.access(file), { code: "ENOENT" });
  await writeFile(file, "\uFEFF---\r\ntracker: ignored\r\n---\r\n  專案自訂 {{issue.title}}  \n");
  assert.equal(await workflowBody(cwd), "專案自訂 {{issue.title}}");
  await writeFile(file, "  \r\n");
  assert.equal(await workflowBody(cwd), "");
  await writeFile(file, "---\n---\nNow updated");
  assert.equal(await workflowBody(cwd), "Now updated");
  for (const eol of ["\n", "\r\n"]) {
    const body = ["Required steps", "", "- Run tests", "", "---", "Footer"].join(eol);
    await writeFile(file, ["---", "---", body].join(eol));
    assert.equal(await workflowBody(cwd), body);
    await writeFile(file, ["---", "key: value", "---", body].join(eol));
    assert.equal(await workflowBody(cwd), body);
  }
  await writeFile(file, Buffer.from([0xff]));
  await assert.rejects(workflowBody(cwd), /UTF-?8/i);
  await writeFile(file, Buffer.alloc(128 * 1024 + 1));
  await assert.rejects(workflowBody(cwd), /128 KiB/);
  await rm(file);
  await mkdir(file);
  await assert.rejects(workflowBody(cwd), /regular file/);
  await fs.rmdir(file);
  const outside = await temp(t);
  await fs.symlink(outside, file, "junction");
  await assert.rejects(workflowBody(cwd), /regular file/);
});

test("T04 Codex refuses an operator request without forwarding any answer", async t => {
  const { Rpc } = require("../dist/codex");
  const rpc = new Rpc(process.execPath, await temp(t), () => {}, { args: ["-e", `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    rl.once("line", () => console.log(JSON.stringify({ id: 82, method: "item/tool/requestUserInput" }))); `] });
  try { await assert.rejects(rpc.call("turn/start", new AbortController().signal), /operator input/); }
  finally { await rpc.close(); }
});

test("T04 sandbox, policy, tool and hook checks happen before a turn", async t => {
  const { runCodex, Rpc } = require("../dist/codex");
  const cwd = await temp(t);
  const proc = require("node:child_process");
  const spawnProcess = proc.spawn;
  t.mock.method(proc, "spawn", (_executable, _args, options) =>
    spawnProcess(process.execPath, ["-e", "process.stdin.resume()"], options));
  const rules = { cwd, thread: { id: "thread" }, approvalPolicy: "never", sandbox: { type: "workspaceWrite", networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } };
  const ok = { initialize: {}, "account/read": {}, "windowsSandbox/readiness": { status: "ready" },
    "config/read": { config: { plugins: { x: {} }, mcp_servers: { y: {} } } },
    "thread/start": rules, "mcpServerStatus/list": { data: [] }, "hooks/list": { data: [] } };
  let simulation, turns = 0;
  t.mock.method(Rpc.prototype, "call", async (method, _, params) => {
    if (method === "thread/start") {
      assert.equal(params.ephemeral, true);
      assert.equal(params.config.plugins.x.enabled, false);
      assert.equal(params.config.mcp_servers.y.enabled, false);
      assert.equal(params.config.web_search, "disabled");
      assert.equal(params.config.features.multi_agent, false);
    }
    if (method === "turn/start") turns++;
    return simulation[method];
  });
  for (const override of [
    { "thread/start": { ...rules, approvalPolicy: "on-request" } },
    { "thread/start": { ...rules, cwd: path.dirname(cwd) } },
    { "thread/start": { ...rules, sandbox: { type: "dangerFullAccess" } } },
    { "thread/start": { ...rules, sandbox: { ...rules.sandbox, networkAccess: true } } },
    { "thread/start": { ...rules, sandbox: { ...rules.sandbox, excludeSlashTmp: false } } },
    { "thread/start": { ...rules, sandbox: { ...rules.sandbox, writableRoots: [path.dirname(cwd)] } } },
    { "mcpServerStatus/list": { data: [{ runtimeStatus: "ready" }] } },
    { "mcpServerStatus/list": { data: [], nextCursor: "next" } },
    { "hooks/list": { data: [{ errors: [], hooks: [{ enabled: true }] }] } },
    { "hooks/list": { data: [{ errors: ["unavailable"], hooks: [] }] } },
  ]) {
    simulation = { ...ok, ...override };
    await assert.rejects(runCodex("mock", cwd, "test", new AbortController().signal, () => {}), /sandbox|external tools|hooks/);
  }
  assert.equal(turns, 0);
});

test("T11 a new state directory isolates earlier jobs, workspaces, recovery and automation", async t => {
  const dir = await temp(t);
  const store = new Store(dir);
  const old = { url: origin, group, user, enabled: true };
  const account = path.join(dir, "accounts", accountKey(old));
  await mkdir(account, { recursive: true });
  await writeFile(path.join(dir, "connection.json"), JSON.stringify(old));
  await writeFile(path.join(dir, "dispatch-lease.json"), "true");
  await writeFile(path.join(dir, "run-guard.json"), "invalid");
  await writeFile(path.join(account, "runs.json"), "legacy");
  assert.deepEqual(await store.connection(), { ...old, enabled: false });
  assert.deepEqual(await store.records(old), {});
  assert.equal(await store.runGuard(), null);
  assert.equal(await store.dispatchLease(), false);
  assert.equal(store.account(old), path.join(dir, "v3", "accounts", accountKey(old)));
  await store.saveRecords(old, { [issue.key]: { job: { phase: "queued" } } });
  assert.equal(await require("node:fs/promises").readFile(path.join(account, "runs.json"), "utf8"), "legacy");
  await store.saveConnection(null);
  assert.equal(await store.connection(), null);
});

test("T11 inspect all open targets and only the current target's history before dispatch", async t => {
  const name = "symphony/3/1";
  const previous = { source_project_id: 8, source_branch: name, target_project_id: 8, target_branch: "old-default", state: "opened" };
  let requests = [previous];
  const client = new GitLab(origin, "fixture-token", undefined, async (url, method) => {
    assert.equal(method, "GET");
    assert.equal(url.pathname, "/api/v4/projects/8/merge_requests");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      state: "all", source_branch: name, scope: "all", page: "1", per_page: "100",
    });
    return reply(requests);
  });
  t.mock.method(client, "branch", async () => undefined);
  const preflight = () => client.verifyDispatchBranch(project, name, new AbortController().signal);
  await assert.rejects(preflight(), /開啟中合併請求/);
  for (const state of ["merged", "closed"]) {
    requests = [{ ...previous, state, target_branch: project.defaultBranch }];
    await assert.rejects(preflight(), /歷史紀錄/);
    requests = [{ ...previous, state }, { ...previous, source_project_id: 9 }];
    await preflight();
  }
});

for (const when of ["preview", "pre-push", "pre-post"]) {
  test("T07 a competing MR against another target blocks publication at " + when, async () => {
    const { client, state, draft, git } = publicationFixture();
    const other = { ...draft, target_branch: "release" };
    const conflict = () => { state.drafts.push(other); };
    const api = new GitLab(origin, "fixture-token", undefined, async (url, method) => {
      assert.equal(method, "GET");
      assert.equal(url.searchParams.get("source_branch"), draft.source_branch);
      assert.ok(!url.searchParams.has("target_branch"));
      return reply(state.drafts);
    });
    client.mergeRequests = api.mergeRequests.bind(api);
    if (when !== "pre-push") state.branch = sha;
    if (when === "preview") conflict();
    git.push = async (...args) => {
      if (when === "pre-push") conflict();
      if (await args.at(-1)()) state.pushes++;
    };
    await assert.rejects(publishDraft(client, git, group.id, user.id, issue, checkout, review,
      new AbortController().signal, { beforePost: async () => { if (when === "pre-post") conflict(); } }), /does not match/);
    assert.deepEqual([state.posts, state.pushes], [0, 0]);
  });
}

test("T07 an exact draft appearing during private fetch skips the remote write", async t => {
  const git = new Git(await temp(t));
  const { client, state, draft } = publicationFixture();
  t.mock.method(git, "run", async (_cwd, args) => {
    if (args[0] === "fetch") { state.branch = sha; state.drafts.push(draft); }
    if (args[0] === "push") state.pushes++;
    return Buffer.from(args[0] === "rev-parse" ? sha : "");
  });
  const result = await publishDraft(client, git, group.id, user.id, issue, checkout, review, new AbortController().signal);
  assert.equal(result.iid, draft.iid);
  assert.deepEqual([state.pushes, state.posts], [0, 0]);
});

test("T62 parallel worktrees isolate heads, review references and safe deletion",async t=>{
  const {root,base,runGit}=await gitHttpFixture(t);
  const git=new Git(path.join(root,"profile"));
  await git.init();
  const signal=AbortSignal.timeout(90000);
  const remote=base+"group/repo.git";
  const header="Authorization: Basic Zml4dHVyZTpmaXh0dXJl";
  const other={...issue,key:"8:2",iid:2};
  const create=item=>git.checkout(item,project,remote,header,signal,{branch:"symphony/3/"+item.iid});
  const [a,b]=await Promise.all([create(issue),create(other)]);
  assert.equal(a.worktree.repo,b.worktree.repo);
  assert.notEqual(a.worktree.branch,b.worktree.branch);
  await Promise.all([a,b].map(work=>writeFile(path.join(work.path,"README.md"),work.id)));
  const [rev,otherRev]=await Promise.all([git.snapshot(a,issue,user,signal),git.snapshot(b,other,user,signal)]);
  assert.notEqual(rev.treeSha,otherRev.treeSha);
  assert.equal(await git.commitTree(a,rev,signal),rev.treeSha);
  await assert.rejects(git.existing(other,a));
  const scan=()=>git.worktrees.inspect(a,signal);
  const clean=async()=>git.worktrees.remove(a,(await scan()).fingerprint,rev.sha,false,signal,()=>true);
  await assert.rejects(clean());
  await git.worktrees.align(a,rev,signal);
  const ignored=path.join(a.path,"private.tmp");
  await writeFile(path.join(a.worktree.repo,"info","exclude"),"private.tmp\n");
  await writeFile(ignored,"user data");
  assert.deepEqual((await scan()).ignored,["private.tmp"]);
  await assert.rejects(clean());
  await require("node:fs/promises").unlink(ignored);
  await clean();
  await git.worktrees.restore(a,rev.sha,signal);
  assert.equal(await readFile(path.join(a.path,"README.md"),"utf8"),a.id);
  assert.equal(await git.commitTree(b,otherRev,signal),otherRev.treeSha);
  const discard=x=>git.worktrees.remove(b,x,b.baseSha,true,signal,()=>true);
  const old=await git.worktrees.inspect(b,signal);
  await writeFile(path.join(b.path,"unexpected"),"preserve me");
  await assert.rejects(discard(old.fingerprint));
  assert.equal(await readFile(path.join(b.path,"unexpected"),"utf8"),"preserve me");
  await discard((await git.worktrees.inspect(b,signal)).fingerprint);
  assert.equal(runGit(a.path,"rev-parse","HEAD").trim(),rev.sha);
  const fresh=await create(other);
  assert.notEqual(fresh.id,b.id);
  assert.match(await readFile(path.join(fresh.path,"README.md"),"utf8"),/Initial content/);
});
