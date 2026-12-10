const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtemp, mkdir, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { Controller } = require("../dist/controller");
const { Git } = require("../dist/git");
const { GitLab, GitLabError } = require("../dist/gitlab");
const { publishDraft } = require("../dist/publish");
const { accountKey, ProfileLock, Store } = require("../dist/storage");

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
  const localGit = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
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
  const snapshot = await git.snapshot(checked, issue, user, signal);
  assert.ok(snapshot);
  await writeFile(path.join(repo, "new.txt"), "later edit\n");
  assert.deepEqual(await git.changes(checked, snapshot, signal), [{ status: "D", path: "before.txt" }, { status: "A", path: "new.txt" }]);
  assert.match(await git.content(checked, snapshot.sha, "new.txt", signal), /^approved\r?\n$/);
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
  return { client, git, state };
}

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
