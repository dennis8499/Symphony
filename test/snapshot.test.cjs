const assert = require("node:assert/strict");
const { test } = require("node:test");
const { GitLab, GitLabError } = require("../dist/gitlab");
const { planSnapshot, planTick } = require("../dist/core");
const { issueIndex, matchingIssues, updateSnapshotIssue } = require("../dist/issue-index");
const { actionRevision, currentAction, dashboardState, dashboardActionAllowed } = require("../dist/ui");

const url = "https://gitlab.example.test/";
const group = { id: 7, full_path: "team" };
const project = { id: 8, path: "team/Alpha", defaultBranch: "main", remoteUrl: url + "team/Alpha.git" };
const rawProject = { id: 8, path_with_namespace: project.path, http_url_to_repo: project.remoteUrl, default_branch: "main" };
const row = iid => ({ project_id: 8, iid, state: "opened", title: "Title " + iid, labels: ["symphony:ready"], assignees: [{ id: 3 }],
  created_at: "2026-01-01", web_url: url + "issue/" + iid, description: "full text " + iid });
const reply = (data, next = "", status = 200) => ({ body: JSON.stringify(data), headers: { "x-next-page": next }, status });

function clientWithPages(second) {
  return new GitLab(url, "fixture", undefined, async request => {
    const path = request.pathname;
    if (path.endsWith("/groups/7")) return reply(group);
    if (path.endsWith("/projects")) return reply([rawProject]);
    if (path.endsWith("/projects/8")) return reply(rawProject);
    if (path.endsWith("/issues/2")) return reply(row(2));
    assert.ok(path.endsWith("/projects/8/issues"));
    return request.searchParams.get("page") === "1" ? reply([row(1)], "2") : second();
  });
}

test("all pages commit at once, snapshots omit descriptions and verification refreshes the complete issue", async () => {
  const api = clientWithPages(() => reply([row(2), { ...row(1), title: "Updated" }]));
  const signal = new AbortController().signal;
  const snapshot = await api.snapshot(7, 3, signal);
  assert.deepEqual([...snapshot.issues.keys()], ["8:1", "8:2"]);
  assert.equal(snapshot.issues.get("8:1").title, "Updated");
  const summary = snapshot.issues.get("8:2");
  assert.ok(!Object.hasOwn(summary, "description"));
  assert.equal((await api.verifyIssue(7, 3, summary, signal)).issue.description, "full text 2");
});

test("a failed second page discards earlier issues, without dropping readable projects", async () => {
  for (const status of [403, 404, 429, 503]) {
    const request = clientWithPages(() => reply({}, "", status)).snapshot(7, 3, new AbortController().signal);
    if (status === 403 || status === 404) {
      const snapshot = await request;
      assert.equal(snapshot.issues.size, 0);
      assert.equal(snapshot.projects.size, 0);
      assert.equal(snapshot.reconciliationProjects.get(8).path, project.path);
    } else {
      await assert.rejects(request, error => error instanceof GitLabError && error.status === status);
    }
  }
  const signal = new AbortController().signal;
  await assert.rejects(clientWithPages(() => reply([23])).snapshot(7, 3, signal), /Invalid input/);
  await assert.rejects(clientWithPages(() => reply([], "2")).snapshot(7, 3, signal), /non-advancing/);
  const abort = new AbortController();
  const cancelled = clientWithPages(() => { abort.abort(new Error("stop now")); return reply([row(2)]); });
  await assert.rejects(cancelled.snapshot(7, 3, abort.signal), /stop now/);
});

test("multiple MR pages retain cross-target open requests and same-target history only", async () => {
  const mr = { source_project_id: 8, target_project_id: 8, source_branch: "topic", target_branch: "main", state: "merged" };
  const api = new GitLab(url, "fixture", undefined, async request => request.searchParams.get("page") === "1"
    ? reply([{ ...mr, iid: 1 }, { ...mr, iid: 2, target_branch: "next" }], "2")
    : reply([{ ...mr, iid: 3, target_branch: "next", state: "opened" }]));
  assert.deepEqual((await api.mergeRequests(8, "topic", "main", new AbortController().signal)).map(m => m.iid), [1, 3]);
});

function fixture(count) {
  const issues = new Map();
  for (let iid = count; iid > 0; iid--) {
    const key = "8:" + iid;
    issues.set(key, { key, iid, projectId: 8, title: iid === 51 ? "題目 ABc" : "Task " + iid,
      ready: true, labels: ["symphony:ready"], createdAt: iid === 51 ? "2025" : "2026", webUrl: url + iid });
  }
  return { sessionId: "local", connection: { group, url, user: { id: 3, username: "dev" }, enabled: true },
    owner: true, management: "owner", trusted: true, hasSession: true, busyIssues: [], records: {},
    snapshot: { group, issues, projects: new Map([[8, project]]), reconciliationProjects: new Map([[8, project]]) } };
}

function state(view, query = "", page = 1, pendingPage = 1) {
  return dashboardState(view, [], value => value, { query, page, pendingPage });
}

test("paging and search leave global counts, active task, scheduling and native actions independent", () => {
  const view = fixture(51);
  const key = "8:51";
  const { issues } = view.snapshot;
  assert.equal(planSnapshot(issues, view.records, true, undefined, 0).next, key);
  view.activeIssue = key;
  view.records[key] = { job: { phase: "running", attempts: 1 }, revision: 2 };
  const first = state(view);
  assert.deepEqual(first.counts, { queued: 50, running: 1, review: 0, attention: 0 });
  assert.equal(first.activeTask.key, key);
  assert.equal(first.issues.length, 50);
  assert.equal(first.issues.at(-1).iid, 50);
  assert.equal(dashboardActionAllowed(first, "openIssue", key), false);
  assert.equal(dashboardActionAllowed(first, "openWorkspace", key), false);
  view.executionRoot = { source: "custom", path: "D:\\new-root" };
  view.records[key].checkout = { path: "D:\\original\\team\\Alpha\\Issue-51\\repo" };
  const filtered = state(view, "no such issue");
  assert.equal(filtered.activeTask.checkoutPath, view.records[key].checkout.path);
  assert.equal(filtered.activeTask.revision, actionRevision(view, key));
  assert.deepEqual(filtered.executionRoot, view.executionRoot);
  assert.equal(dashboardActionAllowed(filtered, "openWorkspace", key), true);
  assert.equal(currentAction(view, "openWorkspace", key, filtered.activeTask.revision), true);
  assert.equal(dashboardActionAllowed(filtered, "openWorkspace", "8:1"), false);
  assert.equal(dashboardActionAllowed(filtered, "resetExecutionRoot"), true);
  assert.equal(dashboardActionAllowed(first, "resetExecutionRoot"), false);
  assert.equal(dashboardActionAllowed(filtered, "selectExecutionRoot", key), false);
  assert.equal(currentAction(view, "selectExecutionRoot", undefined, filtered.revision), true);
  const revision = actionRevision(view, key);
  assert.equal(currentAction(view, "openIssue", key, revision), true);
  for (const term of ["題目", "aBC", "#51", "8:51"]) {
    const result = state(view, term, 10);
    assert.equal(result.page, 1);
    assert.deepEqual(result.issues.map(i => i.key), [key]);
    assert.deepEqual(result.counts, first.counts);
  }
  assert.equal(state(view, " TEAM/alpha ", 2).total, 51);
  assert.equal(state(view, "", 3).issues[0].key, key);
  const none = state(view, "absent");
  assert.equal(none.total, 0);
  assert.equal(none.activeTask.key, key);
  assert.deepEqual(none.counts, first.counts);
  assert.equal(view.snapshot.issues.size, 51);
  assert.deepEqual(planSnapshot(issues, view.records, true, key, 0), { stop: false, next: null });
  view.records[key].revision++;
  assert.equal(currentAction(view, "openIssue", key, revision), false);
  assert.equal(currentAction(view, "__proto__", key, revision), false);
});

test("label updates and removals invalidate sorted and search indexes immediately", () => {
  const { snapshot } = fixture(51);
  const key = "8:51";
  const old = issueIndex(snapshot);
  const search = term => matchingIssues(snapshot, term, s => s);
  assert.equal(search("abc").length, 1);
  updateSnapshotIssue(snapshot, key, { ...snapshot.issues.get(key), ready: false, title: "Replaced", labels: ["bug"], description: "private" });
  assert.notEqual(issueIndex(snapshot), old);
  assert.equal(search("abc").length, 0);
  assert.deepEqual(search("replaced")[0].labels, ["bug"]);
  assert.ok(!Object.hasOwn(snapshot.issues.get(key), "description"));
  assert.equal(issueIndex(snapshot).byProject.get(8).at(-1).ready, false);
  assert.deepEqual(planSnapshot(snapshot.issues, {}, true, key, 0), { stop: true, next: null });
  updateSnapshotIssue(snapshot, key, undefined);
  assert.equal(search("replaced").length, 0);
  assert.equal(issueIndex(snapshot).ordered.length, 50);
  const next = fixture(1).snapshot;
  updateSnapshotIssue(next, "8:1", undefined);
  assert.deepEqual(issueIndex(next).projects, []);
});

test("pending publications page independently even after an issue disappears", () => {
  const view = fixture(1);
  for (let i = 1; i <= 51; i++) {
    view.records["8:" + i] = { publicationPending: true, job: { phase: "review", attempts: 1 },
      review: { sha: "a".repeat(40), target: "main" } };
  }
  const second = state(view, "", 1, 2);
  assert.equal(second.pendingTotal, 51);
  assert.equal(second.pending.length, 1);
  assert.ok(!second.issues[0].actions.includes("reconcile"));
  const key = second.pending[0].key;
  const revision = actionRevision(view, key);
  assert.equal(key, "8:51");
  assert.deepEqual(second.pending[0].actions, ["reconcile"]);
  assert.equal(currentAction(view, "reconcile", key, revision), true);
  assert.equal(currentAction(view, "publish", key, revision), false);
  view.snapshot.reconciliationProjects.clear();
  assert.equal(currentAction(view, "reconcile", key, revision), false);
  assert.equal(state(view, "", 1, 2).pendingPage, 1);
});

test("direct poll decision matches the array interface across phases, times and active tasks", () => {
  const { snapshot: { issues }, records } = fixture(10000);
  const phases = ["queued", "running", "retryWaiting", "blocked", "review", "publishing", "published", "noChanges"];
  for (const issue of issues.values()) {
    if (issue.iid % 11) records[issue.key] = { job: { phase: phases[issue.iid % 8], attempts: 1, retryAt: 100 } };
    issue.ready = !!(issue.iid % 5);
  }
  const candidates = [...issues.values()].map(({ key, ready, createdAt }) => ({ key, ready, createdAt, job: records[key]?.job }));
  for (const running of [undefined, "8:5", "8:51", "8:10001"]) for (const now of [99, 100]) for (const enabled of [true, false]) {
    assert.deepEqual(planSnapshot(issues, records, enabled, running, now), planTick(candidates, enabled, running, now));
  }
});
