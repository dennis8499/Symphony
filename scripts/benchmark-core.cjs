const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");

// Point the optional argument at another extension's dist to compare identical fixtures.
const dist = path.resolve(process.argv[2] || path.join(__dirname, "../dist"));
const origin = "https://gitlab.example.test/";
const group = { id: 1, full_path: "team" };
const projects = Array.from({ length: 100 }, (_, i) => ({
  id: i + 1, path_with_namespace: "team/repo" + i, namespace: { full_path: "team" },
  default_branch: "main", http_url_to_repo: origin + "team/repo" + i + ".git",
}));

function payload(project, count) {
  return Array.from({ length: count }, (_, i) => ({
    project_id: project, iid: i + 1, title: "Fix issue " + (i + 1), description: "a".repeat(1024), state: "opened",
    assignees: [{ id: 3 }], labels: ["symphony:ready", "support"], created_at: "2026-01-01T00:00:00Z",
    web_url: origin + "team/repo" + (project - 1) + "/-/issues/" + (i + 1),
  }));
}

function stats(times) {
  times.sort((a, b) => a - b);
  const at = p => +times[Math.ceil(times.length * p) - 1].toFixed(4);
  return { medianMs: at(0.5), p95Ms: at(0.95) };
}

function measure(fn, repeat = 1) {
  for (let i = 0; i < 5; i++) fn();
  return stats(Array.from({ length: 21 }, () => {
    const start = performance.now();
    for (let i = 0; i < repeat; i++) fn();
    return (performance.now() - start) / repeat;
  }));
}

async function snapshotTest(count) {
  const { GitLab } = require(path.join(dist, "gitlab"));
  const wire = new Map([["/api/v4/groups/1", JSON.stringify(group)], ["/api/v4/groups/1/projects", JSON.stringify(projects)]]);
  for (const { id } of projects) wire.set(`/api/v4/projects/${id}/issues`, JSON.stringify(payload(id, count / 100)));
  const peaks = { heapMiB: 0, rssMiB: 0 };
  function sample() {
    const { heapUsed, rss } = process.memoryUsage();
    peaks.heapMiB = Math.max(peaks.heapMiB, +(heapUsed / 1048576).toFixed(2));
    peaks.rssMiB = Math.max(peaks.rssMiB, +(rss / 1048576).toFixed(2));
  }
  const client = new GitLab(origin, "fixture", undefined, async url => ({
    status: 200, headers: { "x-next-page": "" }, body: wire.get(url.pathname),
  }));
  const times = [], delays = [];
  for (let i = 0; i < 24; i++) {
    await nextTurn();
    const start = performance.now();
    let previous = start, longest = 0, done = false;
    const turns = (async () => {
      do {
        await nextTurn();
        const now = performance.now();
        longest = Math.max(longest, now - previous);
        previous = now;
      } while (!done);
    })();
    const snapshot = await client.snapshot(1, 3, new AbortController().signal).finally(() => { done = true; });
    const elapsed = performance.now() - start;
    assert.equal(snapshot.issues.size, count);
    sample();
    await turns;
    if (i >= 3) { times.push(elapsed); delays.push(longest); }
  }
  return { ...stats(times), longestTurn: stats(delays), sampledPeak: peaks, peakRssMiB: +(process.resourceUsage().maxRSS / 1024).toFixed(2) };
}

function localTest(count) {
  const core = require(path.join(dist, "core"));
  const ui = require(path.join(dist, "ui"));
  const raw = payload(1, count);
  const issues = core.issues(3, 1, raw);
  const candidates = issues.map(({ key, ready, createdAt }) => ({ key, ready, createdAt }));
  const snapshot = { group, projects: new Map([[1, core.projects("team", projects)[0]]]),
    issues: new Map(issues.map(issue => [issue.key, issue])) };
  const view = { snapshot, sessionId: "bench", records: {}, connection: { group, user: { id: 3, username: "dev" },
    enabled: true, url: origin }, owner: true, hasSession: true, trusted: true, busyIssues: [], management: "owner" };
  const key = issues.at(-1).key;
  const revision = ui.actionRevision(view, key);
  assert.equal(core.planTick(candidates, true, undefined, 100).next, "1:1");
  assert.equal(ui.currentAction(view, "openIssue", key, revision), true);
  return {
    issues: measure(() => core.issues(3, 1, raw)),
    planTick: measure(() => core.planTick(candidates, true, undefined, 100)),
    pollDecision: measure(() => core.planSnapshot
      ? core.planSnapshot(snapshot.issues, view.records, true, undefined, 100)
      : core.planTick([...snapshot.issues.values()].map(({ key, ready, createdAt }) =>
        ({ key, ready, createdAt, job: view.records[key]?.job })), true, undefined, 100)),
    dashboard: measure(() => ui.dashboardState(view, [])),
    action: measure(() => ui.currentAction(view, "openIssue", key, revision), 5),
  };
}

async function main() {
  if (process.argv[3] === "snapshot") {
    console.log(JSON.stringify(await snapshotTest(Number(process.argv[4]))));
    return;
  }
  const run = args => execFileSync(process.execPath, args, { encoding: "utf8", windowsHide: true });
  const cold = stats(Array.from({ length: 15 }, () => Number(run(["-e",
    "const t=performance.now();require(process.argv[1]);console.log(performance.now()-t)", path.join(dist, "core")]))));
  const results = { node: process.version, platform: process.platform, cold };
  for (const n of [1000, 10000]) {
    results[n] = { snapshot: JSON.parse(run([__filename, dist, "snapshot", String(n)])), ...localTest(n) };
  }
  console.log(JSON.stringify(results, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
