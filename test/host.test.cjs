const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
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
  const localGit = (...args) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args],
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
  t.mock.method(app, "publishReview", async () => ({ iid: 7, url: `${origin}mr/7`, state: "opened" }));
  app.view().records[issue.key] = { job: { phase: "review", attempts: 1, retryAt: null, message: null }, review };
  const publishing = app.publish(issue.key, sha);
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
    records: { [issue.key]: { job: { phase: "review", attempts: 1, retryAt: null, message: null }, review } } };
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
