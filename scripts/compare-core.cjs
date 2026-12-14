const assert = require("node:assert/strict");
const path = require("node:path");

// Optional migration check. The regular test suite only needs this checkout.
if (!process.argv[2]) throw new Error("Pass the dist directory of a trusted pre-migration build.");
const baseline = require(path.resolve(process.argv[2], "core"));
const current = require("../dist/core");
assert.notEqual(baseline, current, "Choose a different build as the reference.");

let count = 0, seed = 873;
function pick(items) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return items[seed % items.length];
}
function result(core, name, args) {
  try { return { value: core[name](...args) }; }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: message.replace(/^Invalid input at line \d+, column \d+$/, "Invalid input") };
  }
}
function compare(name, ...args) {
  count++;
  assert.deepEqual(result(current, name, args), result(baseline, name, args), name + " case " + count);
}

const phases = ["queued", "running", "retryWaiting", "blocked", "review", "publishing", "published", "noChanges"];
const events = ["start", "pause", "retry", "rebuild", "recover", "runFailed", "readyForReview", "noChanges",
  "publish", "publishFailed", "published"];
for (const phase of phases) for (const type of events) {
  for (const attempts of [0, 1, 2, 3, 255, 256]) for (const transient of [true, false]) {
    compare("transition", { phase, attempts, message: "x", retryAt: 42 }, { type, now: 123, transient, message: "oops" });
  }
}

const variations = [null, "", 0, -1, 1, 1.25, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1,
  false, true, undefined, {}, [], [2], ["foo"], "test\n色"];
const project = { id: 3, path_with_namespace: "grp/sub/repo", namespace: { full_path: "grp/sub" },
  http_url_to_repo: "https://example.test/", default_branch: "main", archived: false, issues_enabled: true,
  issues_access_level: "enabled" };
const issue = { project_id: 3, iid: 5, title: "🌍\n", description: null, labels: ["symphony:ready"],
  web_url: "https://example.test/", created_at: "2026", state: "opened", assignees: [{ id: 9 }], assignee: null };
for (const [row, name] of [[project, "projects"], [project, "reconciliationProjects"], [issue, "issues"]]) {
  for (const field of Object.keys(row)) for (const value of variations) {
    compare(name, ...(name === "issues" ? [9, 3] : ["grp"]), [row, { ...row, [field]: value }]);
  }
}
const full = baseline.issues(9, 3, [issue])[0];
for (const field of Object.keys(full)) for (const value of variations) {
  compare("buildPrompt", { ...full, [field]: value }, pick([" \n", "\u0085", "\ufeff", "keep\n", "\u3000"]));
}

for (let i = 0; i < 1000; i++) {
  const candidates = Array.from({ length: 1 + i % 14 }, (_, j) => ({
    key: "8:" + (j + 1), ready: pick([false, true, true]), createdAt: pick(["2025", "2026", "2027"]),
    job: pick([null, undefined, { phase: pick(phases), attempts: 1, retryAt: pick([99, 100, 101, null]) }]),
  }));
  const args = [pick([true, true, false]), pick([undefined, undefined, undefined, "8:1", "8:3"]), 100];
  compare("planTick", candidates, ...args);
  const index = new Map(candidates.map(({ job, ...item }) => [item.key, item]));
  const records = Object.fromEntries(candidates.filter(c => c.job).map(c => [c.key, { job: c.job }]));
  count++;
  assert.deepEqual(current.planSnapshot(index, records, ...args), baseline.planTick(candidates, ...args),
    "planSnapshot case " + count);
}
console.log(count + " comparisons matched.");
