const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { readFile, writeFile, mkdir } = require("node:fs/promises");
const path = require("node:path");
const { makeTemp, removeTemp } = require("./fixtures/safe-temp.cjs");
const { defaults, validate, resolveWorkflow, effective, preset, advanced } = require("../dist/workflow");
const { TaskScheduler, DispatchCoordinator } = require("../dist/dispatch-coordinator");
const { transition } = require("../dist/core");
const { CodexSession, usageOf, scrub } = require("../dist/agent");
const { compare, encode, decode } = require("../dist/encoding");
const { Store, accountKey } = require("../dist/storage");
const { SessionManager } = require("../dist/session-manager");
function issue(id = 8, iid = 1) {
  return {
    key: id + ":" + iid,
    projectId: id,
    iid,
    title: "處理訂單",
    labels: ["symphony:ready", "bug"],
    ready: true,
    createdAt: "2026-01-0" + iid,
  };
}
function session() {
  const issues = [issue(8, 2), issue(8), issue(9), issue(10), issue(11), issue(11, 2)];
  return {
    runs: new Map(),
    busyIssues: new Set(),
    connection: { group: { id: 1 }, enabled: false },
    prefs: defaults(),
    records: {},
    lifetime: new AbortController(),
    snapshot: { issues: new Map(issues.map((x) => [x.key, x])) },
  };
}
test("manual by default, explicit project opt-in, waiting counts, oldest eligible first, no duplicate", async () => {
  const s = session();
  const plan = () => TaskScheduler.plan(s, 30).map((i) => i.key);
  assert.deepEqual(plan(), []);
  s.connection.enabled = true;
  assert.deepEqual(plan(), []);
  for (const id of [8, 9, 10]) s.prefs.projects[id] = { auto: true };
  assert.deepEqual(plan(), ["8:1", "9:1", "10:1"]);
  s.records["11:2"] = { manual: true, job: { phase: "queued" } };
  assert.deepEqual(plan(), ["11:2", "8:1", "9:1"]);
  s.runs.set("8:2", { key: "8:2" });
  s.records["8:2"] = { job: { phase: "waiting" } };
  s.records["9:1"] = { job: { phase: "retryWaiting", retryAt: 31 } };
  assert.deepEqual(plan(), ["11:2", "10:1"]);
  s.pausedQuota = 45;
  assert.deepEqual(plan(), []);
  delete s.pausedQuota;
  s.records["10:1"] = { manualOnly: true };
  s.prefs.perProject = 2;
  assert.deepEqual(plan(), ["11:2", "8:1"]);
  const coordinator = new DispatchCoordinator(
    () => true,
    () => {},
    (e) => assert.fail(e),
  );
  let release;
  const barrier = new Promise((done) => {
    release = done;
  });
  await coordinator.launch(s, issue(), () => barrier);
  await assert.rejects(coordinator.launch(s, issue(), () => barrier));
  const done = s.runs.get("8:1").done;
  release();
  await done;
  assert.equal(s.runs.size, 1);
});
test("task phase lifecycle includes questions, takeover, version capture and merging", () => {
  let state;
  for (const type of [
    "enqueue",
    "start",
    "wait",
    "resume",
    "wait",
    "interrupt",
    "edit",
    "capture",
    "readyForReview",
    "enqueue",
    "start",
    "readyForReview",
    "publish",
    "published",
    "merged",
  ])
    state = transition(state, { type });
  assert.equal(state.phase, "merged");
  for (const type of ["start", "enqueue", "edit", "publish"]) assert.throws(() => transition(state, { type }));
});
test("workflow priority, explicit skills, Liquid isolation, retry, policy and hooks", () => {
  const p = defaults(),
    item = issue();
  p.policy = preset("development");
  p.rules.push({
    project: 8,
    label: "bug",
    enabled: true,
    workflow: "symphony-bugfix",
    skills: ["library:symphony-verify", "project:check"],
  });
  p.projects[8] = {
    workflow:
      "---\nagent:\n  max_turns: 3\nhooks:\n  before_run: 'Write-Output ok'\n---\n{{ issue.identifier }} / {{ attempt }}",
    policy: { model: "model-a" },
  };
  validate(p);
  const resolve = (auto = false) =>
    resolveWorkflow(p, item, "group/repo", "repo {{ issue.title }}", "fallback", 2, auto);
  const w = resolve();
  assert.match(w.text, /repo 處理訂單/);
  assert.match(w.text, /group\/repo#1 \/ 2/);
  assert.match(w.reason, /bugfix/);
  assert.equal(w.turns, 3);
  assert.equal(w.skills[0].version, 1);
  assert.equal(w.scripts.before_run, "Write-Output ok");
  assert.throws(() => resolve(true), /進階/);
  assert.equal(effective(p, 8, true).network, false);
  assert.equal(effective(p, 8, true).model, "model-a");
  p.projects[8].advancedAuto = true;
  assert.equal(effective(p, 8, true).network, true);
  p.projects[8].workflow = "---\nprompt_mode: replace\n---\n{{ issue.title }}";
  assert.deepEqual(resolve(true).skills, []);
  assert.equal(resolve().text, item.title);
  for (const invalid of ["{{ unknown }}", "{% include 'secret' %}", "---\nagent:\n  max_turns: 0\n---", "---\na: 1"]) {
    p.projects[8].workflow = invalid;
    assert.throws(() => resolve());
  }
  assert.throws(() => advanced({ ...preset("restricted"), toml: "sandbox_mode = 'danger-full-access'" }));
  assert.throws(() => advanced({ ...preset("development"), toml: "[mcp_servers.demo]\ntoken='dummy'" }));
  assert.throws(() => validate({ ...defaults(), max: 33 }));
  assert.throws(() => validate({ ...defaults(), projects: { 8: { policy: { network: "yes" } } } }));
});
test("server requests are scoped, cancellable and do not log entered secrets", async () => {
  const waits = [],
    events = [];
  const agent = new CodexSession(
    preset("development"),
    {},
    { thread: "one" },
    { changed: () => {}, event: (kind, text) => events.push(text), waiting: async (b) => waits.push(b) },
  );
  const stop = new AbortController();
  const request = (method, data) => agent.decision(method, data, 3, stop.signal);
  await assert.rejects(request("unknown", {}));
  await assert.rejects(request("item/fileChange/requestApproval", { threadId: "two" }));
  assert.equal(
    (await request("mcpServer/elicitation/request", { mode: "url", url: "file:///untrusted" })).action,
    "decline",
  );
  const pending = request("mcpServer/elicitation/request", {
    serverName: "fixture",
    message: "Details",
    requestedSchema: { properties: { secret: { type: "string" }, confirmed: { type: "boolean" } } },
  });
  await Promise.resolve();
  const id = agent.pending.id;
  assert.ok(agent.pending.fields[0].secret);
  assert.throws(() => agent.answer("stale", { ok: true }));
  agent.answer(id, { ok: true, values: { secret: "test-secret", confirmed: "true" } });
  const answer = await pending;
  assert.equal(answer.content.confirmed, true);
  assert.equal(events.join("").includes("test-secret"), false);
  assert.deepEqual(waits, [true, false]);
  assert.throws(() => agent.answer(id, { ok: true }));
  const next = request("item/commandExecution/requestApproval", { command: "test" });
  await Promise.resolve();
  stop.abort();
  await assert.rejects(next);
  assert.equal(agent.pending, undefined);
  assert.doesNotMatch(scrub("token=glpat-sample password=test"), /glpat|=test/);
});
test("quota percentages alone do not block dispatch", () => {
  const data = { rateLimits: { primary: { usedPercent: 80 }, secondary: { usedPercent: 100, resetsAt: 123 } } };
  assert.deepEqual(usageOf(data), { percent: 100, reset: 123000, exhausted: false });
  assert.equal(usageOf({ ...data, ordinaryUsageAllowed: false }).exhausted, true);
});
test("text codecs round trip Traditional Chinese, endings, BOM, binary and unsupported edits", () => {
  const text = "繁體中文\r\n測試";
  for (const encoding of ["cp950", "utf8", "utf16le", "utf16be"]) {
    const bom = encoding !== "cp950";
    const bytes = encode(text, encoding, bom);
    assert.deepEqual(decode(bytes), { text, encoding, bom, eol: "CRLF" });
    assert.ok(encode(decode(bytes).text, encoding, bom).equals(bytes));
  }
  assert.throws(() => encode("text\n🎼", "cp950", false), /第 2 行/);
  assert.equal(decode(Buffer.from([0, 1, 2])), undefined);
  assert.equal(decode(Buffer.from("a\r\nb\n")).eol, "混合");
  assert.match(compare(encode(text, "utf8", true), Buffer.from("中文\n�"), false), /BOM.*CRLF.*替代/);
});
test("v2 migration leaves source intact, isolates settings, authenticates transcripts and serializes guards", async (t) => {
  const root = await makeTemp("symphony-v3-");
  t.after(() => removeTemp(root, "symphony-v3-"));
  const store = new Store(root);
  const values = new Map();
  const secrets = { get: async (k) => values.get(k), store: async (k, v) => values.set(k, v) };
  const c = { url: "https://example.test/", user: { id: 7 }, group: { id: 4 }, enabled: true };
  const account = accountKey(c),
    folder = path.join(root, "v2", "accounts", account);
  await mkdir(folder, { recursive: true });
  const records = { "8:1": { job: { phase: "queued" } } };
  await writeFile(path.join(folder, "runs.json"), JSON.stringify(records));
  const old = await store.records(c);
  assert.equal(old["8:1"].legacy, true);
  assert.equal(old["8:1"].job.phase, "paused");
  await store.saveRecords(c, old);
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, "runs.json"), "utf8")), records);
  const a = new SessionManager(store, secrets, "a".repeat(24)),
    b = new SessionManager(store, secrets, "b".repeat(24));
  const client = { tls: {} };
  const s = await a.create(c, client, false);
  await a.save(s, { ...defaults(), max: 9 });
  assert.equal((await b.create(c, client, false)).prefs.max, 3);
  assert.equal((await a.create(c, client, false)).prefs.max, 9);
  const transcript = { messages: ["private-content"] };
  await store.savePrivate(secrets, c, "task-8-1", transcript);
  assert.deepEqual(await new Store(root).loadPrivate(secrets, c, "task-8-1", null), transcript);
  const raw = await readFile(path.join(store.account(c), "task-8-1.enc"), "utf8");
  assert.doesNotMatch(raw, /private-content/);
  await writeFile(path.join(store.account(c), "task-8-2.enc"), raw);
  await assert.rejects(store.loadPrivate(secrets, c, "task-8-2", null));
  const guards = [1, 2, 3].map((i) => ({ account, issue: "8:" + i, id: randomUUID() }));
  await Promise.all(guards.map((g) => store.saveRunGuard(g)));
  await Promise.all(guards.slice(1).map((g) => store.saveRunGuard(null, g.id)));
  assert.deepEqual(await store.runGuards(), [guards[0]]);
});

test("structured template generation preserves tracker, scripts and markdown, TOML merges by field", () => {
  const { templateForm, builtins } = require("../dist/workflow");
  const doc = builtins[0];
  const form = templateForm(doc.name, doc.kind, doc.text);
  const edited = templateForm(doc.name, doc.kind, doc.text, {
    ...form,
    body: "中文",
    turns: 4,
    before_run: "echo test",
  });
  assert.match(edited, /tracker:/);
  const next = templateForm(doc.name, doc.kind, edited);
  assert.equal(next.turns, 4);
  assert.equal(next.body, "中文");
  assert.equal(next.before_run, "echo test");
  assert.throws(() => templateForm(doc.name, doc.kind, "---\n# preserve\nagent: {}\n---\nhello"), /註解/);
  const p = defaults();
  p.policy = { ...preset("development"), toml: "[mcp_servers.demo]\ncommand='example'\nargs=['first']" };
  p.projects[8] = { policy: { toml: "[mcp_servers.demo]\nargs=['second']" } };
  validate(p);
  const merged = advanced(effective(p, 8));
  assert.deepEqual(merged.mcp_servers.demo.args, ["second"]);
  assert.equal(merged.mcp_servers.demo.command, "example");
  assert.equal(advanced(effective(p, 8, true)).mcp_servers, undefined);
});

test("two simultaneous initial Codex identity checks share the same decision", async () => {
  const { Tasks } = require("../dist/tasks");
  const s = session();
  s.settingsRevision = 0;
  let writes = 0;
  const tasks = new Tasks(
    {},
    {},
    {},
    {
      save: async (session, prefs, identity) => {
        writes++;
        await new Promise((r) => setTimeout(r, 15));
        session.identity = identity;
        session.settingsRevision++;
      },
    },
    () => ({}),
    (x) => x,
    () => {},
  );
  const id = { fingerprint: "a" };
  await Promise.all([tasks.identify(s, id), tasks.identify(s, id)]);
  assert.equal(writes, 1);
  await assert.rejects(tasks.identify(s, { fingerprint: "b" }));
  assert.equal(s.proposed.fingerprint, "b");
  await tasks.identify(s, s.proposed, true);
  assert.equal(s.identity.fingerprint, "b");
  assert.equal(s.proposed, undefined);
});
