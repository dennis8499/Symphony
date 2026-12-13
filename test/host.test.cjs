const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { mkdtemp, mkdir, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { Controller } = require("../dist/controller");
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
const review = { sha, baseSha, target: "main" };
const checkout = { ...review, path: "unused" };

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

test("GitLab pages use the configured origin and Wasm limits the Group and assignee", async () => {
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

test("GitLab accepts HTTP only on 127.0.0.1 and keeps credential-bearing URLs invalid", () => {
  const { instanceUrl } = require("../dist/gitlab");
  assert.equal(instanceUrl("http://127.0.0.1:8930").href, "http://127.0.0.1:8930/");
  assert.equal(instanceUrl("https://gitlab.example.test/root").href, "https://gitlab.example.test/root/");
  for (const value of ["http://localhost:8930", "http://192.168.1.2:8930", "http://127.0.0.1.example.test:8930",
    "http://127.1:8930", "http://2130706433:8930", "http://0177.0.0.1:8930", "http://0x7f000001:8930", "http://%31%32%37.0.0.1:8930",
    "http://user:pass@127.0.0.1:8930", "http://127.0.0.1:8930/?token=test", "http://127.0.0.1:8930/#fragment"]) {
    assert.throws(() => instanceUrl(value), /GitLab/);
  }
  const client = new GitLab("http://127.0.0.1:8930/", "fixture-token");
  assert.equal(client.safeLink("http://127.1:8930/group/repo"), undefined);
  assert.throws(() => client.repoUrl({ ...project, path: "group/repo", remoteUrl: "http://127.1:8930/group/repo.git" }), /clone URL/);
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

test("Git authenticates an HTTP loopback clone directly and rejects non-loopback HTTP", async (t) => {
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
  await assert.rejects(git.checkout(issue, project, "http://192.0.2.2/repo.git", header, signal), /Invalid GitLab repository URL/);
  await assert.rejects(git.checkout(issue, project, `http://127.1:${server.address().port}/group/repo.git`, header, signal), /Invalid GitLab repository URL/);
});

test("Git can clone and push over loopback HTTP without forwarding credentials on redirects", async (t) => {
  const { createServer } = require("node:http");
  const root = await temp(t);
  const repositories = path.join(root, "repositories");
  const remote = path.join(repositories, "group", "repo.git");
  const seed = path.join(root, "seed");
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
  const server = createServer((req, res) => {
    requests.push({ path: req.url, authorization: req.headers.authorization });
    const url = new URL(req.url, "http://127.0.0.1");
    const backend = spawn("git", ["http-backend"], { windowsHide: true, env: { ...process.env,
      GIT_PROJECT_ROOT: repositories, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "fixture", REQUEST_METHOD: req.method,
      PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: req.headers["content-type"] ?? "",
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
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const git = new Git(path.join(root, "managed"));
  await git.init();
  const url = `http://127.0.0.1:${server.address().port}/group/repo.git`;
  const header = "Authorization: Basic Zml4dHVyZTpmaXh0dXJl";
  const signal = new AbortController().signal;
  const checkout = await git.checkout(issue, project, url, header, signal);
  await writeFile(path.join(checkout.path, "README.md"), "Updated content\n");
  const review = await git.snapshot(checkout, issue, user, signal);
  assert.ok(review);
  await git.push(checkout, review, url, "symphony/8/1", header, signal);
  assert.equal(runGit(root, `--git-dir=${remote}`, "rev-parse", "refs/heads/symphony/8/1"), review.sha);
  assert.ok(requests.some((request) => request.path.includes("git-upload-pack")));
  assert.ok(requests.some((request) => request.path.includes("git-receive-pack")));
  assert.ok(requests.every((request) => request.authorization === "Basic Zml4dHVyZTpmaXh0dXJl"));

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
  const checked = { path: repo, baseSha: localGit("rev-parse", "HEAD"), target: "main" };
  await writeFile(path.join(repo, "git.exe"), "Repository file that must never be executed\n");
  await rm(path.join(repo, "before.txt"));
  await writeFile(path.join(repo, "new.txt"), "approved\n");
  const signal = new AbortController().signal;
  const tree = await git.reviewTree(checked, signal);
  const snapshot = await git.snapshot(checked, issue, user, signal, [], [], tree);
  assert.ok(snapshot);
  await git.archive(checked, snapshot, signal);
  assert.equal(localGit("rev-parse", "refs/symphony/reviews/" + snapshot.sha), snapshot.sha);
  await writeFile(path.join(repo, "new.txt"), "later edit\n");
  assert.equal(await git.commitTree(checked, snapshot, signal), tree);
  const finalPatch = await git.reviewPatch(checked, snapshot, signal);
  assert.match(finalPatch, /\+approved/);
  assert.doesNotMatch(finalPatch, /later edit/);
  await assert.rejects(git.snapshot(checked, issue, user, signal, [], [], tree), /交付檢查期間/);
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
    await assert.rejects(git.snapshot(checked, issue, user, signal, [], [], undefined, async candidate => {
      saved = candidate;
      throw Error("storage failure");
    }), /storage failure/);
    assert.equal(localGit("rev-parse", "refs/symphony/review"), checked.baseSha);
    assert.equal(localGit("rev-parse", saved.sha), saved.sha);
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

test("review snapshots preserve tracked SDLC documents and exclude local SDLC files without changing the real index", async (t) => {
  const root = await temp(t);
  const git = new Git(root);
  await git.init();
  const repo = path.join(root, "repo");
  await mkdir(path.join(repo, "bdd-docs", "existing"), { recursive: true });
  const localGit = (...args) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args],
    { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
  localGit("init", "-b", "main");
  await writeFile(path.join(repo, "bdd-docs", "existing", "spec.md"), "original\n");
  await mkdir(path.join(repo, ".codex", "agents"), { recursive: true });
  await mkdir(path.join(repo, ".agents", "skills"), { recursive: true });
  await writeFile(path.join(repo, ".codex", "agents", "reviewer.toml"), "original\n");
  await writeFile(path.join(repo, "sdlc.config.json"), "{}\n");
  await writeFile(path.join(repo, "tracked.xml"), "<application />\n");
  await writeFile(path.join(repo, "package.json"), "{}\n");
  localGit("add", ".");
  localGit("-c", "user.email=dev@example.test", "-c", "user.name=Developer", "commit", "-m", "Base");
  const checked = { path: repo, baseSha: localGit("rev-parse", "HEAD"), target: "main" };
  await writeFile(path.join(repo, "bdd-docs", "existing", "spec.md"), "local only\n");
  await writeFile(path.join(repo, "bdd-docs", "existing", "review.md"), "local review\n");
  await writeFile(path.join(repo, ".codex", "agents", "reviewer.toml"), "local tooling\n");
  await writeFile(path.join(repo, ".agents", "skills", "local.md"), "local tooling\n");
  await mkdir(path.join(repo, "test-results"));
  await writeFile(path.join(repo, "test-results", "run.trx"), "local test report\n");
  await writeFile(path.join(repo, "sdlc.config.json"), '{"review":{"maxRounds":4}}\n');
  await writeFile(path.join(repo, "package.json"), '{"changed":true}\n');
  localGit("add", "bdd-docs/existing/spec.md");
  const before = localGit("diff", "--cached", "--name-only");
  await assert.rejects(git.snapshot(checked, issue, user, new AbortController().signal, [], ["tracked.xml"]), /hide a tracked project file/);
  const snapshot = await git.snapshot(checked, issue, user, new AbortController().signal, [".codex/agents/reviewer.toml"], ["test-results/run.trx"]);
  assert.deepEqual(await git.changes(checked, snapshot, new AbortController().signal), [
    { status: "A", path: ".agents/skills/local.md" }, { status: "M", path: "package.json" },
  ]);
  assert.equal(await git.content(checked, snapshot.sha, "bdd-docs/existing/spec.md", new AbortController().signal), "original\n");
  assert.equal(localGit("diff", "--cached", "--name-only"), before);
  await t.test("T24 unchanged prior reports stay local, changed and staged files remain visible", async () => {
    const { reportSet } = require("../dist/delivery");
    const signal = new AbortController().signal;
    for (const name of ["a.xml", "b.xml"]) await writeFile(path.join(repo,name), "<testsuite />");
    const previous = await reportSet(checked, git, ["a.xml"], undefined, signal);
    const next = await reportSet(checked, git, ["b.xml"], previous, signal);
    const files = async reports => {
      const snapshot = await git.snapshot(checked, issue, user, signal, [], Object.keys(reports.files));
      return (await git.changes(checked, snapshot, signal)).filter(f=>f.path.endsWith(".xml")).map(f=>f.path);
    };
    assert.deepEqual(await files(next), []);
    localGit("add","a.xml");
    assert.deepEqual(await files(await reportSet(checked, git, ["b.xml"], previous, signal)), ["a.xml"]);
    localGit("restore","--staged","a.xml");
    await writeFile(path.join(repo,"a.xml"),"<application />");
    assert.deepEqual(await files(await reportSet(checked, git, ["b.xml"], previous, signal)), ["a.xml"]);
    assert.deepEqual(await files(await reportSet({...checked, id:"new"}, git, ["b.xml"], previous, signal)), ["a.xml"]);
  });
});

test("local SDLC documents follow a project across issue checkouts and refuse conflicting upstream edits", async (t) => {
  const { LocalArtifacts } = require("../dist/artifacts");
  const root = await temp(t);
  const local = new LocalArtifacts(path.join(root, "project-state"));
  const first = path.join(root, "first", "repo");
  const second = path.join(root, "second", "repo");
  const third = path.join(root, "third", "repo");
  for (const repo of [first, second, third]) {
    await mkdir(path.join(repo, "bdd-docs", "feature"), { recursive: true });
    await writeFile(path.join(repo, "bdd-docs", "feature", "spec.md"), "repository version\n");
  }
  await local.prepare(first, "a".repeat(40));
  await writeFile(path.join(first, "bdd-docs", "feature", "spec.md"), "local approved version\n");
  await local.save(first, "a".repeat(40));
  await local.prepare(second, "b".repeat(40));
  assert.equal(require("node:fs").readFileSync(path.join(second, "bdd-docs", "feature", "spec.md"), "utf8"), "local approved version\n");
  await writeFile(path.join(third, "bdd-docs", "feature", "spec.md"), "different upstream version\n");
  await assert.rejects(local.prepare(third, "c".repeat(40)), /SDLC document conflict/);
  assert.equal(require("node:fs").readFileSync(path.join(third, "bdd-docs", "feature", "spec.md"), "utf8"), "different upstream version\n");
});

test("local SDLC documents merge an older issue checkout after another issue saves", async (t) => {
  const { LocalArtifacts } = require("../dist/artifacts");
  const root = await temp(t);
  const local = new LocalArtifacts(path.join(root, "project-state"));
  const first = path.join(root, "first", "repo");
  const second = path.join(root, "second", "repo");
  for (const repo of [first, second]) {
    await mkdir(path.join(repo, "bdd-docs", "feature"), { recursive: true });
    await writeFile(path.join(repo, "bdd-docs", "feature", "spec.md"), "base\n");
  }
  await local.prepare(first, "a".repeat(40));
  await local.save(first, "a".repeat(40));
  await local.prepare(second, "b".repeat(40));
  await writeFile(path.join(second, "bdd-docs", "feature", "review.md"), "review from second\n");
  await local.save(second, "b".repeat(40));
  await writeFile(path.join(first, "bdd-docs", "feature", "spec.md"), "first update\n");
  await local.prepare(first, "a".repeat(40));
  assert.equal(await require("node:fs/promises").readFile(path.join(first, "bdd-docs", "feature", "spec.md"), "utf8"), "first update\n");
  assert.equal(await require("node:fs/promises").readFile(path.join(first, "bdd-docs", "feature", "review.md"), "utf8"), "review from second\n");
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
  const checked = { path: repo, baseSha: localGit("rev-parse", "HEAD"), target: "main" };
  await writeFile(path.join(repo, "migrations", "001.sql"), "SELECT 1;\n");
  localGit("add", "-f", "migrations/001.sql");
  await writeFile(path.join(repo, "app.ts"), "after\n");
  const before = localGit("diff", "--cached", "--name-only");
  const snapshot = await git.snapshot(checked, issue, user, new AbortController().signal);
  assert.deepEqual(await git.changes(checked, snapshot, new AbortController().signal), [
    { status: "M", path: "app.ts" }, { status: "A", path: "migrations/001.sql" },
  ]);
  assert.equal(localGit("diff", "--cached", "--name-only"), before);
});

test("SDLC project settings override global defaults per field and reject invalid values", () => {
  const { resolveSdlcConfig } = require("../dist/sdlc");
  const global = { reviewMaxRounds: 4, agentModels: { reviewer: "model-a" }, agentEfforts: { reviewer: "high" } };
  const effective = resolveSdlcConfig(global, { review: { maxRounds: 2 }, agents: { reviewer: { model: "inherit" } } });
  assert.equal(effective.review.maxRounds, 2);
  assert.deepEqual(effective.agents.reviewer, { model: "inherit", effort: "high" });
  assert.throws(() => resolveSdlcConfig(global, { review: { maxRounds: 6 } }), /review.maxRounds/);
  assert.throws(() => resolveSdlcConfig(global, { agents: { reviewer: { effort: "wrong" } } }), /effort/);
  assert.throws(() => resolveSdlcConfig(global, { "workflow-version": 7 }), /must be a string/);
});

test("a conflicting project SDLC version stops before settings are applied", async (t) => {
  const { projectSdlcConfig } = require("../dist/sdlc");
  const root = await temp(t);
  const versions = path.join(root, ".codex", "bdd-workflow");
  await mkdir(versions, { recursive: true });
  await writeFile(path.join(versions, "bdd-workflow-version.json"), JSON.stringify({ "contract-version": "4.9.0" }));
  await assert.rejects(projectSdlcConfig(root, {}), /version conflicts/);
  await writeFile(path.join(versions, "bdd-workflow-version.json"), JSON.stringify({ "contract-version": "5.3.1" }));
  assert.equal((await projectSdlcConfig(root, {})).review.maxRounds, 3);
});

test("Codex questions preserve their identities and require an explicit answer to each", () => {
  const { inputQuestions, inputResponse } = require("../dist/interaction");
  const request = inputQuestions({ threadId: "thread-1", turnId: "turn-1", isBlocking: true,
    questions: [{ id: "scope", header: "範圍", question: "使用哪個範圍？", options: [{ label: "A", description: "第一個" }] }] });
  assert.deepEqual(inputResponse(request.questions, { scope: "A" }), { answers: { scope: { answers: ["A"] } } });
  assert.throws(() => inputResponse(request.questions, {}), /Answer each/);
  assert.throws(() => inputQuestions({ threadId: "t", turnId: "u", isBlocking: true,
    questions: [{ id: "same", header: "a", question: "a" }, { id: "same", header: "b", question: "b" }] }), /invalid question/);
});

test("Codex RPC holds a user request until the operator answers", async (t) => {
  const { Rpc } = require("../dist/codex");
  const root = await temp(t);
  const fixture = path.join(root, "mock-server.cjs");
  await writeFile(fixture, `const rl = require('node:readline').createInterface({input:process.stdin});
rl.on('line', line => { const m=JSON.parse(line); if(m.method==='begin') {
 process.stdout.write(JSON.stringify({id:m.id,result:{started:true}})+'\\n');
 process.stdout.write(JSON.stringify({id:'server-request',method:'item/tool/requestUserInput',params:{value:1}})+'\\n');
 } else if(m.id==='server-request') { process.stdout.write(JSON.stringify({method:'fixture/answer',params:m})+'\\n'); }
});`);
  let answer;
  const held = new Promise((resolve) => { answer = resolve; });
  let result;
  const received = new Promise((resolve) => { result = resolve; });
  const rpc = new Rpc(process.execPath, root, () => {}, { args: [fixture], onRequest: async () => held,
    onNotification: (method, params) => { if (method === "fixture/answer") { result(params); } } });
  t.after(() => rpc.close());
  await rpc.call("begin", new AbortController().signal);
  let done = false;
  received.then(() => { done = true; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(done, false);
  answer({ answers: { scope: { answers: ["yes"] } } });
  assert.deepEqual((await received).result, { answers: { scope: { answers: ["yes"] } } });
  await rpc.close();
});

test("Codex RPC excludes operator waiting from a pending request timeout", async (t) => {
  const { Rpc } = require("../dist/codex");
  const root = await temp(t);
  const fixture = path.join(root, "pending-request.cjs");
  await writeFile(fixture, `const rl=require('node:readline').createInterface({input:process.stdin}); let pending;
rl.on('line',line=>{const m=JSON.parse(line); if(m.method==='ready') process.stdout.write(JSON.stringify({id:m.id,result:true})+'\\n');
else if(m.method==='begin'){pending=m.id;process.stdout.write(JSON.stringify({id:'decision',method:'item/tool/requestUserInput',params:{}})+'\\n');}
else if(m.id==='decision')process.stdout.write(JSON.stringify({id:pending,result:{delivered:true}})+'\\n');});`);
  const reached = deferred();
  const decision = deferred();
  const rpc = new Rpc(process.execPath, root, () => {}, { args: [fixture], onRequest: async () => { reached.resolve(); return decision.promise; } });
  try {
    await rpc.call("ready", new AbortController().signal, {}, 5000);
    const result = rpc.call("begin", new AbortController().signal, {}, 100);
    await reached.promise;
    await new Promise((resolve) => setTimeout(resolve, 250));
    decision.resolve({ answer: "yes" });
    assert.deepEqual(await result, { delivered: true });
  } finally { await rpc.close(); }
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

test("the packaged SDLC runtime must match its manifest and the minimum Codex version", async (t) => {
  const { verifyRuntimePayload, supportsSdlcVersion, isPowerShellAlias } = require("../dist/runtime");
  const { createHash } = require("node:crypto");
  const root = await temp(t);
  await mkdir(path.join(root, ".codex"));
  const bytes = Buffer.from("fixture tool\n");
  await writeFile(path.join(root, ".codex", "tool.ps1"), bytes);
  await writeFile(path.join(root, "symphony-runtime-manifest.json"), JSON.stringify({ schema: 1, workflowVersion: "5.3.1",
    files: { ".codex/tool.ps1": createHash("sha256").update(bytes).digest("hex") } }));
  assert.match((await verifyRuntimePayload(root)).digest, /^[a-f0-9]{64}$/);
  assert.equal(supportsSdlcVersion("codex-cli 0.177.3"), true);
  assert.equal(supportsSdlcVersion("codex-cli 0.177.2"), false);
  assert.equal(supportsSdlcVersion("codex-cli 0.177.3-alpha.1"), false);
  assert.equal(isPowerShellAlias("C:\\Users\\test\\AppData\\Local\\Microsoft\\WindowsApps\\Microsoft.PowerShell_8wekyb3d8bbwe\\pwsh.exe", "C:\\Users\\test\\AppData\\Local"), true);
  assert.equal(isPowerShellAlias("C:\\untrusted\\pwsh.exe", "C:\\Users\\test\\AppData\\Local"), false);
  await writeFile(path.join(root, ".codex", "tool.ps1"), "modified");
  await assert.rejects(verifyRuntimePayload(root), /manifest/);
  await writeFile(path.join(root, ".codex", "tool.ps1"), bytes);
  await writeFile(path.join(root, "unexpected.ps1"), "unexpected");
  await assert.rejects(verifyRuntimePayload(root), /manifest/);
});

test("native Codex approvals preserve their offered decisions and task identity", () => {
  const { nativeInteraction } = require("../dist/interaction");
  const request = { threadId: "thread", turnId: "turn", itemId: "item", command: "fixture",
    availableDecisions: ["accept", "acceptForSession", "decline", "cancel"] };
  const prompt = nativeInteraction("item/commandExecution/requestApproval", request, "thread", "turn");
  assert.deepEqual(prompt.response({ decision: "此工作階段允許" }), { decision: "acceptForSession" });
  assert.deepEqual(prompt.response({ decision: "拒絕" }), { decision: "decline" });
  assert.throws(() => prompt.response({ decision: "other" }), /valid response/);
  assert.throws(() => nativeInteraction("item/commandExecution/requestApproval", request, "other", "turn"), /different task/);
});

test("specification approval binds the full requirements while allowing the later delivery section", async (t) => {
  const { writeSdlcDocument, specForApproval } = require("../dist/spec");
  const root = await temp(t);
  await writeSdlcDocument(root, "task/spec.md", "# Specification\nRequirement A\n");
  await writeSdlcDocument(root, "task/data-model.md", "Data A\n");
  const original = await specForApproval(root, "task");
  assert.match(original.details, /Requirement A/);
  assert.match(original.details, /Data A/);
  await writeSdlcDocument(root, "task/spec.md", "# Specification\nRequirement A\n## 交付 —— 2026-12-12\nTests passed\n");
  assert.equal((await specForApproval(root, "task", original.approval)).approval.digest, original.approval.digest);
  await writeSdlcDocument(root, "task/spec.md", "# Specification\nRequirement A\n## 交付 —— 2026-12-12\nTests passed\n## New requirement\nB\n");
  await assert.rejects(specForApproval(root, "task", original.approval), /confirmed again/);
  await writeSdlcDocument(root, "task/spec.md", "# Specification\nRequirement A\n## 交付範圍\nEnable verification\n");
  const scoped = await specForApproval(root, "task");
  assert.match(scoped.details, /Enable verification/);
  await writeSdlcDocument(root, "task/spec.md", "# Specification\nRequirement A\n## 交付範圍\nDisable verification\n");
  assert.notEqual((await specForApproval(root, "task")).approval.digest, scoped.approval.digest);
  await writeSdlcDocument(root, "task/spec.md", "# Specification\n## 交付 —— 必要條件\nEnable verification\n");
  const required = await specForApproval(root, "task");
  assert.match(required.details, /Enable verification/);
  await writeSdlcDocument(root, "task/spec.md", "# Specification\n## 交付 —— 必要條件\nDisable verification\n");
  assert.notEqual((await specForApproval(root, "task")).approval.digest, required.approval.digest);
  await assert.rejects(writeSdlcDocument(root, "../src/escape.ts", "bad"), /inside bdd-docs/);
  await assert.rejects(specForApproval(root, "../escape"), /identifier/);
});

test("nonblocking delivery gate warnings remain visible in the issue state", () => {
  const { deliveryWarnings } = require("../dist/delivery");
  const warnings = deliveryWarnings({ passed: true, gates: { dlp: "disabled", guideline: "passed", components: "error" }, reminder: "reminder" });
  assert.equal(warnings.length, 3);
  assert.match(warnings.join(" "), /disabled/);
  assert.match(warnings.join(" "), /error/);
  assert.throws(() => deliveryWarnings({ passed: false }), /did not pass/);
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
  await mkdir(path.join(root, "core", "target"), { recursive: true });
  await writeFile(path.join(root, "core", "Cargo.toml"), "fixture");
  const cargo = await fingerprint(root, ["core"]);
  await writeFile(path.join(root, "core", "target", "generated"), "output");
  assert.equal(await fingerprint(root, ["core"]), cargo);
  await writeFile(path.join(root, "core", "build.rs"), "fn main() {}");
  assert.notEqual(await fingerprint(root, ["core"]), cargo);
});

test("build checks cross the broker only with the session token and sandbox policy", async (t) => {
  const { BuildBroker } = require("../dist/build-broker");
  const runtimeModule = require("../dist/runtime");
  const net = require("node:net");
  const parent = await temp(t);
  const root = path.join(parent, "runtime");
  const repo = path.join(parent, "repo");
  await mkdir(root);
  await mkdir(repo);
  const runtime = { root, pwsh: process.execPath, configFile: path.join(parent, "settings.json") };
  t.mock.method(runtimeModule, "verifyAppliedRuntime", async () => runtime);
  const commands = [];
  const factory = () => ({ notify() {}, async close() {}, async call(method, _signal, params) {
    if (method === "initialize") { return {}; }
    if (method === "windowsSandbox/readiness") { return { status: "ready" }; }
    assert.equal(method, "command/exec");
    commands.push(params);
    return { exitCode: 0, stdout: "checked", stderr: "" };
  } });
  const broker = await BuildBroker.start("fixture", repo, runtime, () => {}, factory);
  t.after(() => broker.close());
  const send = (token) => new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: broker.port });
    let data = "";
    socket.on("connect", () => socket.write(JSON.stringify({ token, payload: '{"tool":"fixture"}' }) + "\n"));
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("error", reject);
    socket.on("end", () => resolve(JSON.parse(data)));
  });
  assert.equal((await send("0".repeat(64))).exit, 2);
  assert.equal(commands.length, 1, "an invalid token never executes a build");
  assert.deepEqual(await send(broker.token), { exit: 0, stdout: "", stderr: "" });
  assert.equal(commands.length, 1, "analysis hooks cannot trigger a writable build before approval");
  broker.enableBuilds();
  assert.deepEqual(await send(broker.token), { exit: 0, stdout: "checked", stderr: "" });
  assert.equal(commands.length, 2);
  assert.equal(commands[1].sandboxPolicy.networkAccess, false);
  assert.equal(commands[1].sandboxPolicy.writableRoots[0], repo);
  assert.equal(commands[1].sandboxPolicy.writableRoots[1], commands[1].env.TEMP);
  assert.equal(commands[1].env.TMP, commands[1].env.TEMP);
  assert.equal(path.dirname(commands[1].env.TEMP), parent);
  assert.equal(commands[1].command.at(-2).endsWith("build-sandbox.ps1"), true);
  await broker.close();
});

test("the active execution timeout excludes time spent waiting for a person", async () => {
  const { ActiveTimeout } = require("../dist/timeout");
  const timeout = new ActiveTimeout(80, new AbortController().signal);
  timeout.pause();
  await new Promise((resolve) => setTimeout(resolve, 110));
  assert.equal(timeout.signal.aborted, false);
  timeout.resume();
  await new Promise((resolve) => timeout.signal.addEventListener("abort", resolve, { once: true }));
  assert.equal(timeout.expired, true);
  timeout.close();
});

test("hook trust changes include only verified SDLC commands and do not overwrite existing trust", () => {
  const { verifySessionHooks, hookTrustEdits } = require("../dist/hooks");
  const config = { PreToolUse: [{ matcher: "spawn", hooks: [{ type: "command", command: "pwsh fixture.ps1", timeout: 15 }] }] };
  const hook = { source: "sessionFlags", eventName: "preToolUse", matcher: "spawn", timeoutSec: 15,
    handlerType: "command", command: "pwsh fixture.ps1", enabled: true, key: "session:key",
    currentHash: `sha256:${"a".repeat(64)}`, trustStatus: "untrusted" };
  const own = verifySessionHooks(config, [hook], false);
  assert.deepEqual(hookTrustEdits(own, {}), [{ keyPath: 'hooks.state."session:key".trusted_hash', mergeStrategy: "upsert", value: hook.currentHash }]);
  assert.throws(() => hookTrustEdits(own, { "session:key": { trusted_hash: `sha256:${"b".repeat(64)}` } }), /existing hook trust/);
  assert.throws(() => verifySessionHooks(config, [{ ...hook, command: "other" }], false), /match/);
  assert.throws(() => verifySessionHooks(config, [{ ...hook, enabled: false }], false), /disabled/);
});

test("SDLC session verifies hooks, waits for consent and returns only a structured completion receipt", async (t) => {
  const { runSdlcSession } = require("../dist/sdlc-session");
  const root = await temp(t);
  await mkdir(path.join(root, ".codex"));
  const hooks = { PreToolUse: [{ matcher: "spawn", hooks: [{ type: "command", command: "pwsh fixture.ps1", timeout: 15 }] }] };
  await writeFile(path.join(root, ".codex", "hooks.json"), JSON.stringify({ hooks }));
  await writeFile(path.join(root, "AGENTS.md"), "Fixture workflow");
  await mkdir(path.join(root, ".codex", "agents"));
  for (const name of ["sa-analyst", "implementer", "reviewer"]) {
    await writeFile(path.join(root, ".codex", "agents", `${name}.toml`), `sandbox_mode = "workspace-write"\ndeveloper_instructions = '''fixture'''\n`);
  }
  const runtime = { root, configFile: path.join(root, "config.json"), pwsh: process.execPath,
    config: { review: { maxRounds: 3 }, agents: { orchestrator: { model: "inherit", effort: "inherit" } } } };
  const pending = deferred();
  const approvalReached = deferred();
  const specReached = deferred();
  const specAnswer = deferred();
  let trustWritten = false;
  let questionAnswered = false;
  let lateWrite;
  let approvedSpec;
  let starts = 0;
  const createRpc = (_exe, _cwd, _log, callbacks) => ({
    notify() {}, async close() {}, async interrupt() {},
    async call(method, _signal, params) {
      if (method === "initialize" || method === "skills/extraRoots/set") { return {}; }
      if (method === "config/read") { return { config: { hooks: { state: {} }, mcp_servers: {}, plugins: {} },
        layers: [{ name: { type: "user" }, version: "version-1" }] }; }
      if (method === "windowsSandbox/readiness") { return { status: "ready" }; }
      if (method === "account/read") { return { account: {}, requiresOpenaiAuth: true }; }
      if (method === "hooks/list") {
        if (params.cwds) { return { data: [{ hooks: [], errors: [] }] }; }
        return { data: [{ errors: [], hooks: [{ source: "sessionFlags", eventName: "preToolUse", matcher: "spawn", timeoutSec: 15,
          handlerType: "command", command: "pwsh fixture.ps1", enabled: true, key: "session:key",
          currentHash: `sha256:${"a".repeat(64)}`, trustStatus: trustWritten ? "trusted" : "untrusted" }] }] };
      }
      if (method === "thread/start") {
        starts++;
        assert.equal(params.sandbox, starts === 1 ? "read-only" : "workspace-write");
        assert.equal(params.dynamicTools[0].name, "symphony_ask_user");
        assert.equal(Object.hasOwn(params.config, "mcp_servers"), false);
        assert.equal(Object.hasOwn(params.config, "plugins"), false);
        assert.equal(Object.hasOwn(params, "approvalPolicy"), false);
        return { thread: { id: `thread-${starts}` }, sandbox: { type: starts === 1 ? "readOnly" : "workspaceWrite", networkAccess: false } };
      }
      if (method === "config/batchWrite") { assert.equal(params.expectedVersion, "version-1"); trustWritten = true; return {}; }
      if (method === "mcpServerStatus/list") { return { data: [] }; }
      if (method === "turn/start") { assert.equal(trustWritten, true); return { turn: { id: `turn-${starts}` } }; }
      throw new Error(`Unexpected method: ${method}`);
    },
    async waitForTurn() {
      const current = starts;
      if (current === 1) {
        await callbacks.onRequest("item/tool/call", { threadId: "thread-1", turnId: "turn-1", callId: "doc-1",
          tool: "symphony_write_document", arguments: { path: "fixture-task/spec.md", content: "# Requirement\nApproved scope\n" } });
        const answer = await callbacks.onRequest("item/tool/call", { threadId: "thread-1", turnId: "turn-1", callId: "question-1",
          tool: "symphony_ask_user", arguments: { questions: [{ id: "scope", header: "範圍", question: "是否繼續？", options: [], isSecret: false }] } });
        assert.deepEqual(JSON.parse(answer.contentItems[0].text), { answers: { scope: { answers: ["同意"] } } });
        questionAnswered = true;
        await callbacks.onRequest("item/tool/call", { threadId: "thread-1", turnId: "turn-1", callId: "approval-1",
          tool: "symphony_approve_spec", arguments: { featureId: "fixture-task" } });
        lateWrite?.(callbacks);
      }
      callbacks.onNotification("item/completed", { threadId: `thread-${current}`, item: { type: "agentMessage", phase: "final_answer",
        text: JSON.stringify({ status: current === 1 ? "prepared" : "completed", featureId: "fixture-task", testResults: [], summary: "ok", blockers: [] }) } });
      return { id: `turn-${current}`, status: "completed" };
    },
  });
  const running = runSdlcSession("fixture", root, "task", new AbortController().signal, () => {}, {
    runtime, onThread: async () => {}, onNativeQuestion: async () => ({}),
    onQuestion: async () => ({ scope: "同意" }), onHookApproval: async () => { approvalReached.resolve(); return pending.promise; },
    onHookApproved: async () => {},
    onSpecApproval: async (approval, details) => { assert.match(details, /Approved scope/); specReached.resolve(); return specAnswer.promise; },
    onSpecApproved: async (approval) => { approvedSpec = approval; },
  }, createRpc);
  await approvalReached.promise;
  assert.equal(trustWritten, false);
  pending.resolve(true);
  await specReached.promise;
  assert.equal(starts, 1, "implementation cannot start while approval is pending");
  specAnswer.resolve(true);
  const outcome = await running;
  assert.equal(questionAnswered, true);
  assert.equal(starts, 2);
  assert.equal(approvedSpec.featureId, "fixture-task");
  assert.equal(outcome.featureId, "fixture-task");
  starts = 0;
  approvedSpec = undefined;
  await assert.rejects(runSdlcSession("fixture", root, "task", new AbortController().signal, () => {}, {
    runtime, runtimeApproved: true, onThread: async () => {}, onNativeQuestion: async () => ({}),
    onQuestion: async () => ({ scope: "同意" }), onHookApproval: async () => true, onHookApproved: async () => {},
    onSpecApproval: async () => false, onSpecApproved: async (approval) => { approvedSpec = approval; },
  }, createRpc), /not approved/);
  assert.equal(starts, 1, "denial must never start the implementation thread");
  assert.equal(approvedSpec, undefined);
  await t.test("T17 drain an overlapping document write before starting implementation", async t => {
    starts = 0;
    const spec = require("../dist/spec");
    const write = spec.writeSdlcDocument;
    let writing;
    t.mock.method(spec, "writeSdlcDocument", async (...args) => {
      if (args[2] === "changed") await new Promise(resolve => setTimeout(resolve, 100));
      return write(...args);
    });
    lateWrite = callbacks => {
      writing = callbacks.onRequest("item/tool/call", { threadId: "thread-1", turnId: "turn-1", callId: "late",
        tool: "symphony_write_document", arguments: {path:"fixture-task/spec.md", content:"changed"} });
    };
    await assert.rejects(runSdlcSession("fixture", root, "task", new AbortController().signal, () => {}, {
      runtime, runtimeApproved: true, onThread: async () => {}, onNativeQuestion: async () => ({}),
      onQuestion: async () => ({ scope: "同意" }), onHookApproval: async () => true, onHookApproved: async () => {},
      onSpecApproval: async () => true, onSpecApproved: async () => {},
    }, createRpc), /specification/i);
    await writing;
    assert.equal(starts, 1);
  });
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
  }), /審核/);
  assert.deepEqual([state.pushes,state.posts],[0,0]);
});

test("T19 a moved review ref during fetch invalidates PASS even if push never starts", async t => {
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

test("T27 final review refuses a writable sandbox, external tools, requests and incomplete verdicts", async () => {
  const { runFinalReview } = require("../dist/final-review");
  const data = { diff:"fixed patch", specification:"approved text", review, treeSha:"e".repeat(40), runId:"run" };
  for (const mode of ["writable","server","request","tool","invalid","complete"]) {
    let called = false;
    const create = (_exe, _cwd, _log, callbacks) => ({
      notify(){}, async interrupt(){}, async close(){},
      async call(method, _signal, params) {
        if (method === "initialize") return {};
        if (method === "windowsSandbox/readiness") return { status:"ready" };
        if (method === "config/read") return { config:{ mcp_servers:{local:{}}, plugins:{test:{}} } };
        if (method === "thread/start") {
          assert.equal(params.config.mcp_servers.local.enabled,false);
          assert.equal(params.config.plugins.test.enabled,false);
          for (const flag of ["multi_agent","apps","shell_tool","hooks"]) assert.equal(params.config.features[flag],false);
          assert.equal(params.approvalPolicy,"never");
          return {thread:{id:"audit"},approvalPolicy:"never",sandbox:{type:mode==="writable"?"workspaceWrite":"readOnly",networkAccess:false}};
        }
        if (method === "mcpServerStatus/list") return {data:[{name:"local",runtimeStatus:mode==="server"?"connected":"disabled",
          tools:{},resources:[],resourceTemplates:[]}]};
        if (method === "hooks/list") return {data:[]};
        if (method === "turn/start") {
          called = true;
          assert.match(params.input[0].text,/fixed patch/);
          assert.equal(params.sandboxPolicy.type,"readOnly");
          return {turn:{id:"turn"}};
        }
        throw Error(method);
      },
      async waitForTurn() {
        if (mode==="request") await callbacks.onRequest("item/commandExecution/requestApproval",{});
        if (mode==="tool") callbacks.onNotification("item/started",{threadId:"audit",turnId:"turn",item:{type:"mcpToolCall"}});
        callbacks.onNotification("item/completed",{threadId:"audit",turnId:"turn",item:{type:"agentMessage",phase:"final_answer",
          text:mode==="invalid"?"{}":JSON.stringify({verdict:"PASS",findings:[]})}});
        return {status:"completed",id:"turn"};
      },
    });
    const running = runFinalReview("fixture", data, undefined, new AbortController().signal, () => {}, create);
    if (mode === "complete") assert.equal((await running).verdict, "PASS");
    else await assert.rejects(running);
    if (["writable","server"].includes(mode)) assert.equal(called,false);
  }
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
  await assert.rejects(app.rebuildReview(issue.key), /already has a remote branch/);
  assert.equal((await store.records(connection))[issue.key].review.sha, sha);
  remote = undefined;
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
      sdlc: { approvedSpec: { digest: "b".repeat(64) } },
      evidence: { runId: require("node:crypto").randomUUID(), reviewSha: sha, reviewDigest: "a".repeat(64),
        specDigest: "b".repeat(64), reviewVerdict: "PASS", version:2, treeSha:"c".repeat(40), baseSha:review.baseSha,
        target:review.target, originalVerdict:"PASS", finalReview:{verdict:"PASS",findings:[]} } } } };
  const evidence = view.records[issue.key].evidence;
  evidence.finalDigest = require("../dist/final-review").reviewDigest(evidence);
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

test("T05 failed atomic document write keeps the original and removes the temporary file", async (t) => {
  const root = await temp(t);
  const fs = require("node:fs/promises");
  const { writeSdlcDocument } = require("../dist/spec");
  await writeSdlcDocument(root, "task/spec.md", "original");
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from, to) => {
    if (to.endsWith("spec.md")) { throw new Error("disk full"); }
    return rename(from, to);
  });
  await assert.rejects(writeSdlcDocument(root, "task/spec.md", "replacement"), /disk full/);
  const dir = path.join(root, "bdd-docs", "task");
  assert.equal(await fs.readFile(path.join(dir, "spec.md"), "utf8"), "original");
  assert.deepEqual(await fs.readdir(dir), ["spec.md"]);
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

test("storage preview protects active and archived checkouts, unchanged saves and edits after preview", async (t) => {
  const { LocalArtifacts } = require("../dist/artifacts");
  const { storagePreview, cleanStorage } = require("../dist/storage-maintenance");
  const fs = require("node:fs/promises");
  const account = await temp(t);
  const docs = path.join(account, "projects", "8", "sdlc");
  const local = new LocalArtifacts(docs);
  const work = path.join(account, "workspaces", "8");
  const checkout = path.join(work, "1", "repo");
  const archive = path.join(work, "1-previous-old");
  await mkdir(path.join(checkout, "bdd-docs"), { recursive: true });
  await mkdir(archive);
  const spec = path.join(checkout, "bdd-docs", "spec.md");
  await writeFile(spec, "first");
  await local.prepare(checkout, baseSha);
  await local.save(checkout, baseSha);
  assert.equal((await storagePreview(account, "session")).versions, 1);
  await fs.copyFile(path.join(work, "1", "sdlc-documents.json"), path.join(archive, "sdlc-documents.json"));
  for (const value of ["second", "third"]) { await writeFile(spec, value); await local.save(checkout, baseSha); }
  const preview = await storagePreview(account, "session");
  assert.equal(preview.versions, 3);
  assert.equal(preview.candidates.length, 1);
  const candidate = path.join(docs, "versions", preview.candidates[0].id);
  const moved = [];
  const trash = async (file) => { moved.push(file); };
  await cleanStorage(account, preview, new AbortController().signal, trash);
  assert.deepEqual(moved, [candidate, candidate + ".json"]);
  await writeFile(path.join(candidate, "spec.md"), "edited");
  await assert.rejects(cleanStorage(account, preview, new AbortController().signal, trash), /重新預覽/);
  assert.equal((await storagePreview(account, "session")).candidates.length, 0);
  assert.equal(await fs.readFile(spec, "utf8"), "third");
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

test("a placeholder, ambiguous or duplicate review verdict is never a PASS", () => {
  const { deliveryReceipt } = require("../dist/delivery");
  const data = { passed: true, feature_id: "task", review: { path: "bdd-docs/task/review.md", verdict: "PASS" } };
  for (const text of ["PASS | FAIL", "PASS?", "PASS\nVERDICT: FAIL", "PASS\nverdict: unknown", "PASS\nSymphony-Run: stale"]) {
    const report = { digest: "fixture", text: "VERDICT: " + text + "\nSymphony-Run: current\n" };
    assert.equal(deliveryReceipt(data, "task", "current", report.digest, report).reviewVerdict, "UNKNOWN");
  }
});

test("concurrent or aborted document replacements cannot overwrite the saved specification", async (t) => {
  const { writeSdlcDocument } = require("../dist/spec");
  const fs = require("node:fs/promises");
  const root = await temp(t);
  await writeSdlcDocument(root, "task/spec.md", "original");
  const entered = deferred(), finish = deferred();
  const open = fs.open;
  const stop = new AbortController();
  t.mock.method(fs, "open", async (...args) => { entered.resolve(); await finish.promise; return open(...args); });
  const first = writeSdlcDocument(root, "task/spec.md", "one", stop.signal);
  await entered.promise;
  try {
    await assert.rejects(writeSdlcDocument(root, "task/spec.md", "two"), /正在寫入/);
  } finally { stop.abort(); finish.resolve(); }
  await assert.rejects(first, /aborted/);
  assert.equal(await fs.readFile(path.join(root, "bdd-docs", "task", "spec.md"), "utf8"), "original");
});

test("a concurrent editor save during the document swap is restored and reported", async (t) => {
  const { LocalArtifacts } = require("../dist/artifacts");
  const fs = require("node:fs/promises");
  const root = await temp(t);
  const artifact = new LocalArtifacts(path.join(root, "docs"));
  const repo = path.join(root, "issue", "repo");
  const docs = path.join(repo, "bdd-docs");
  await mkdir(docs, { recursive: true });
  const file = path.join(docs, "spec.md");
  await writeFile(file, "before");
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from, to) => {
    if (path.basename(from) === "bdd-docs" && path.basename(to) === "previous") { await writeFile(file, "user edit"); }
    return rename(from, to);
  });
  await assert.rejects(artifact.prepare(repo, baseSha), /changed during synchronization/);
  assert.equal(await fs.readFile(file, "utf8"), "user edit");
});
