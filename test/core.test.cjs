const { test } = require("node:test");
const assert = require("node:assert/strict");
const { projects, reconciliationProjects, issues, transition, planTick, buildPrompt } = require("../dist/core");

const repo = { id: 1, path_with_namespace: "team/sub/repo", http_url_to_repo: "https://example.test/team/sub/repo.git" };
const raw = { project_id: 8, iid: 2, title: "中文 🎵\n\"Issue\"", state: "opened", assignees: [{ id: 4 }],
  created_at: "2026-01-01T00:00:00Z", web_url: "https://example.test/team/sub/repo/-/issues/2" };
const issue = { key: "8:2", projectId: 8, iid: 2, title: raw.title, description: null, labels: [],
  createdAt: raw.created_at, webUrl: raw.web_url, ready: false };
const job = (phase, attempts = 1) => ({ phase, attempts, retryAt: null, message: null });
const phases = ["queued", "running", "retryWaiting", "blocked", "review", "publishing", "published", "noChanges"];

test("group membership follows the exact namespace including nested projects", () => {
  const list = ["team", "team/sub", "teams", "another"].map((p, i) => ({
    ...repo, id: i + 1, namespace: { full_path: p }, path_with_namespace: p + "/repo",
  }));
  list.push({ ...repo, id: 5, namespace: { id: 9, path: "sub" } },
    { ...repo, id: 6, namespace: { full_path: "team" } }, { ...repo, path_with_namespace: "team/" });
  assert.deepEqual(projects("team", list).map(p => p.id), [1, 2, 5]);
  assert.deepEqual(projects("", list), []);
  assert.deepEqual(projects("team", [repo]), [{ id: 1, path: repo.path_with_namespace, defaultBranch: null, remoteUrl: repo.http_url_to_repo }]);
});

test("archived, disabled and non-cloneable projects remain readable only", () => {
  const list = [repo, { ...repo, id: 2, archived: true }, { ...repo, id: 3, issues_enabled: false },
    { ...repo, id: 4, issues_access_level: "disabled" }, { ...repo, id: 5, http_url_to_repo: null },
    { ...repo, id: 6, http_url_to_repo: "" }];
  assert.deepEqual(projects("team", list).map(p => p.id), [1]);
  assert.deepEqual(reconciliationProjects("team", list), list.map(p => ({ id: p.id, path: p.path_with_namespace })));
});

test("open issues prefer assignees over legacy assignee and match ready exactly", () => {
  const list = [raw, { ...raw, iid: 3, labels: ["symphony:ready"], assignees: [], assignee: { id: 4 } },
    { ...raw, iid: 4, assignees: [{ id: 5 }], assignee: { id: 4 } }, { ...raw, state: "closed" },
    { ...raw, project_id: 9 }, { ...raw, assignees: [], assignee: null }, { ...raw, iid: 5, labels: ["Symphony:ready"] }];
  assert.deepEqual(issues(4, 8, list), [issue, { ...issue, key: "8:3", iid: 3, labels: ["symphony:ready"], ready: true },
    { ...issue, key: "8:5", iid: 5, labels: ["Symphony:ready"] }]);
});

test("positional records preserve exact field order and reject partial tuples", () => {
  assert.deepEqual(issues(4, 8, [[8, 2, raw.title, null, "opened", [], [[4]], null, raw.created_at, raw.web_url]]), [issue]);
  assert.deepEqual(projects("team", [{ ...repo, namespace: ["elsewhere"] }]), []);
  assert.throws(() => projects("team", [{ ...repo, namespace: [] }]), /Invalid input/);
  assert.deepEqual(transition(["queued", 0, null, null], { type: "start" }), job("running"));
  assert.equal(planTick([["8:2", true, "2026", null]], true, undefined, 1).next, "8:2");
});

test("malformed rows reject the batch even outside the filter; invalid IDs cannot dispatch", () => {
  for (const partial of [{ archived: null }, { namespace: 42 }, { namespace: { full_path: 5 } }, { default_branch: 0 },
    { id: "8" }, { id: -1 }, { issues_enabled: 1 }, { http_url_to_repo: false }]) {
    assert.throws(() => projects("team", [repo, { ...repo, path_with_namespace: "other/repo", ...partial }]), /Invalid input/);
  }
  for (const partial of [{ labels: null }, { labels: [2] }, { assignees: null }, { assignees: [{ id: 4 }, {}] },
    { title: null }, { iid: 2.5 }, { description: {} }, { assignee: { id: false } }, { web_url: undefined }]) {
    assert.throws(() => issues(4, 8, [raw, { ...raw, state: "closed", ...partial }]), /Invalid input/);
  }
  for (const id of [0, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(projects("team", [{ ...repo, id }]), []);
    assert.deepEqual(issues(4, 8, [{ ...raw, iid: id }]), []);
    assert.throws(() => issues(id, 8, []), /Invalid GitLab/);
    assert.throws(() => issues(4, id, []), /Invalid GitLab/);
  }
  assert.equal(issues(4, 8, [{ ...raw, iid: Number.MAX_SAFE_INTEGER }]).length, 1);
});

test("all 88 phase/event combinations preserve transitions and reject illegal operations", () => {
  const rules = {
    start: { queued: "running", retryWaiting: "running" }, pause: { running: "queued", retryWaiting: "queued" },
    retry: { blocked: "queued", retryWaiting: "queued" }, rebuild: { review: "queued" },
    recover: { queued: "queued", running: "queued", retryWaiting: "retryWaiting", blocked: "blocked", review: "review",
      publishing: "review", published: "published", noChanges: "noChanges" },
    runFailed: { running: "retryWaiting" }, readyForReview: { running: "review" }, noChanges: { running: "noChanges" },
    publish: { review: "publishing" }, publishFailed: { publishing: "review" }, published: { publishing: "published" },
  };
  for (const phase of phases) for (const [type, allowed] of Object.entries(rules)) {
    const before = Object.freeze(job(phase));
    const step = () => transition(before, { type, message: "offline", transient: true, now: 123 });
    if (!allowed[phase]) { assert.throws(step, /Invalid operation in phase/, phase + "/" + type); continue; }
    const expected = job(allowed[phase], type === "start" ? 2 : 1);
    if (expected.phase === "queued" && !(type === "recover" && phase === "queued")) expected.attempts = 0;
    if (type === "runFailed") Object.assign(expected, { message: "offline", retryAt: 30123 });
    if (type === "publishFailed") expected.message = "offline";
    if (type === "recover" && phase === "publishing") {
      expected.message = "Publishing was interrupted. Review and retry to check the remote result.";
    }
    assert.deepEqual(step(), expected, phase + "/" + type);
  }
});

test("transient retries wait 30/60 seconds and stop on third failure", () => {
  let state;
  for (const [attempts, at] of [[1, 30123], [2, 60123], [3, null]]) {
    state = transition(state, { type: "start" });
    assert.deepEqual(state, job("running", attempts));
    state = transition(state, { type: "runFailed", transient: true, now: 123, message: "bad" });
    assert.equal(state.retryAt, at);
    const list = [{ ...issue, ready: true, job: state }];
    if (at) {
      assert.equal(planTick(list, true, undefined, at - 1).next, null);
      assert.equal(planTick(list, true, undefined, at).next, issue.key);
    } else assert.equal(state.phase, "blocked");
  }
  assert.equal(transition(job("running"), { type: "runFailed", transient: false, now: 0, message: "stop" }).phase, "blocked");
  assert.equal(transition(job("queued", 255), { type: "start" }).attempts, 255);
  assert.throws(() => transition(job("queued", 256), { type: "start" }), /Invalid input/);
  assert.throws(() => transition(job("running"), { type: "runFailed", message: "bad" }), /Invalid input/);
});

test("rebuild resets review; published work cannot be reopened", () => {
  const review = transition(transition(undefined, { type: "start" }), { type: "readyForReview" });
  assert.deepEqual(transition(review, { type: "rebuild" }), job("queued", 0));
  const published = transition(transition(review, { type: "publish" }), { type: "published" });
  assert.throws(() => transition(published, { type: "rebuild" }), /Invalid operation/);
});

test("scheduler skips completed, blocked and undated retries and breaks ties lexically", () => {
  const a = { key: "1:2", createdAt: "2026-01-01", ready: true };
  const b = { ...a, key: "1:10" };
  const ignored = phases.filter(p => p !== "queued").map((phase, i) =>
    ({ ...a, key: "2:" + (i + 1), createdAt: "2025", job: job(phase) }));
  assert.deepEqual(planTick(ignored, true, undefined, 123), { stop: false, next: null });
  assert.equal(planTick([...ignored, a, b], true, undefined, 123).next, b.key);
  assert.equal(planTick([b, { ...a, createdAt: "2024" }], true, undefined, 123).next, a.key);
  assert.deepEqual(planTick([a], false, undefined, 123), { stop: false, next: null });
  for (const [items, enabled, stop] of [[[a, b], true, false], [[b], true, true],
    [[a], false, true], [[{ ...a, ready: false }], true, true]]) {
    assert.deepEqual(planTick(items, enabled, a.key, 123), { stop, next: null });
  }
  assert.throws(() => planTick([{ ...a, job: { phase: "blocked" } }], false, undefined, 0), /Invalid input/);
});

test("prompt includes canonical JSON only, preserves workflow text and Unicode whitespace rules", () => {
  const input = { extra: "exclude-me", ready: false, ...issue };
  const prefix = "Implement the GitLab issue described in the JSON below in this repository. " +
    "Review the repository instructions, make the smallest complete change, run available local " +
    "checks, and summarize the result and any blockers. Leave the result in the local checkout for " +
    "the user to review. The extension handles publishing.\n\nIssue context (JSON):\n" + JSON.stringify(issue) + "\n";
  assert.equal(buildPrompt(input, " \n\u0085"), prefix);
  for (const body of ["\ufeff", "  內容\n  "]) {
    assert.equal(buildPrompt(input, body), prefix + "\nRepository WORKFLOW.md instructions:\n" + body);
  }
});
