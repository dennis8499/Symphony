const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fork } = require("node:child_process");
const fsPromises = require("node:fs/promises");
const { access, mkdtemp, rm } = require("node:fs/promises");
const { createConnection } = require("node:net");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { Controller } = require("../dist/controller");
const { GitLab } = require("../dist/gitlab");
const { Git } = require("../dist/git");
const codex = require("../dist/codex");
const { Store, ProfileLock, accountKey, profilePipe, profileEndpoint } = require("../dist/storage");
const { writeSdlcDocument, specForApproval } = require("../dist/spec");

const origin = "https://gitlab.example.test/";
const user = { id: 3, username: "dev", name: "Developer", email: "dev@example.test" };
const group = { id: 1, full_path: "group" };
const project = { id: 8, path: "group/repo", defaultBranch: "main", remoteUrl: `${origin}group/repo.git` };
const issue = { key: "8:1", iid: 1, projectId: 8, title: "Task", description: null,
  webUrl: `${origin}group/repo/-/issues/1`, createdAt: "2026-01-01T00:00:00Z", labels: ["symphony:ready"], ready: true };

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function approveFixtureSpec(checkout, options) {
  await writeSdlcDocument(checkout, "fixture-task/spec.md", "# Approved fixture\n");
  await options.onSpecApproved((await specForApproval(checkout, "fixture-task")).approval);
}

async function until(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) { throw new Error("Timed out waiting for management state"); }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function fixture(t, connected = false) {
  const dir = await mkdtemp(path.join(tmpdir(), "symphony-management-test-"));
  const values = new Map();
  const secrets = { get: async (key) => values.get(key), store: async (key, value) => values.set(key, value),
    delete: async (key) => values.delete(key) };
  const stores = [new Store(dir), new Store(dir)];
  const create = (store) => new Controller(store, secrets, () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {}, "");
  const [first, second] = stores.map(create);
  t.after(async () => { await Promise.allSettled([first.close(), second.close()]); await rm(dir, { recursive: true, force: true }); });
  if (connected) {
    t.mock.method(Git.prototype, "reviewTree", async () => "e".repeat(40));
    t.mock.method(GitLab.prototype, "user", async () => user);
    t.mock.method(GitLab.prototype, "group", async () => group);
    t.mock.method(GitLab.prototype, "snapshot", async () => ({ group, projects: new Map([[8, project]]),
      reconciliationProjects: new Map([[8, project]]), issues: new Map([[issue.key, issue]]) }));
  }
  await first.init();
  await second.init();
  if (connected) {
    await first.claimManagement();
    await first.connect(origin, "group", "fixture-token");
    await second.refresh();
  }
  return { dir, first, second, stores, secrets };
}

test("local HTTP connection and restoration do not require an unrelated TLS CA file", async (t) => {
  const { first, stores, secrets, dir } = await fixture(t, true);
  const settings = () => ({ codex: "", caFile: path.join(dir, "missing-ca.pem") });
  first.settings = settings;
  await first.connect("http://127.0.0.1:8930/", "group", "fixture-token-local");
  assert.equal(first.view().connection.url, "http://127.0.0.1:8930/");
  assert.equal(first.view().hasSession, true);
  await first.close();
  const reopened = new Controller(stores[0], secrets, settings, () => true, () => {}, () => {}, "");
  t.after(() => reopened.close());
  await reopened.init();
  assert.equal(reopened.view().connection.url, "http://127.0.0.1:8930/");
  assert.equal(reopened.view().hasSession, true);
});

test("windows start without an owner; an idle owner can be switched and release never auto-acquires", async (t) => {
  const { first, second } = await fixture(t);
  assert.equal(first.view().owner, false);
  assert.equal(second.view().owner, false);
  await first.refresh();
  assert.equal(first.view().owner, false);
  assert.equal((await first.claimManagement()).kind, "acquired");
  assert.equal((await second.claimManagement()).kind, "acquired");
  assert.equal(first.view().owner, false);
  assert.equal(second.view().owner, true);
  assert.equal((await second.releaseManagement()).kind, "released");
  await first.refresh();
  assert.equal(first.view().owner, false);
  assert.equal(second.view().owner, false);
  assert.equal((await first.claimManagement()).kind, "acquired");
});

test("simultaneous manual claims leave exactly one manager", async (t) => {
  const { first, second } = await fixture(t);
  const results = await Promise.allSettled([first.claimManagement(), second.claimManagement()]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(Number(first.view().owner) + Number(second.view().owner), 1);
});

test("Unix endpoints are independent of TMPDIR and have short control paths", () => {
  const identity = "/Users/example/Library/Application Support/Code/User/globalStorage/symphony-local.symphony-gitlab";
  const owner = profileEndpoint(identity, "owner", "darwin");
  const gate = profileEndpoint(identity, "handoff", "darwin");
  const control = profileEndpoint(identity, `control-${randomUUID()}`, "darwin");
  assert.deepEqual(owner, profileEndpoint(identity, "owner", "darwin"));
  assert.equal(owner.host, "127.0.0.1");
  assert.notEqual(owner.port, gate.port);
  assert.ok(Buffer.byteLength(control) < 100);
  assert.ok(control.startsWith("/tmp/"));
});

test("different Unix profiles with the same first port remain independently exclusive", async () => {
  const seen = new Map();
  let pair;
  for (let index = 0; index < 5000 && !pair; index++) {
    const identity = `/profiles/profile-${index}/globalStorage/symphony`;
    const port = profileEndpoint(identity, "owner", "darwin").port;
    if (seen.has(port)) { pair = [seen.get(port), identity]; } else { seen.set(port, identity); }
  }
  assert.ok(pair, "the fixture includes two profiles with a colliding first port");
  const first = await ProfileLock.acquireIdentity(pair[0], "owner", "darwin");
  assert.ok(first);
  const second = await ProfileLock.acquireIdentity(pair[1], "owner", "darwin");
  assert.ok(second);
  try {
    assert.equal(await ProfileLock.acquireIdentity(pair[0], "owner", "darwin"), undefined);
    await first.close();
    assert.equal(await ProfileLock.acquireIdentity(pair[1], "owner", "darwin"), undefined,
      "a newly free earlier port cannot create a second owner for the second profile");
  } finally { await second.close(); }
});

test("Unix-style ownership and handoff locks are released when a process exits", async (t) => {
  let endpoint;
  let reservation;
  for (let attempt = 0; attempt < 10 && !reservation; attempt++) {
    endpoint = profileEndpoint(randomUUID(), "owner", "darwin");
    reservation = await ProfileLock.acquireEndpoint(endpoint);
  }
  assert.ok(reservation);
  assert.equal(await ProfileLock.acquireEndpoint(endpoint), undefined);
  await reservation.close();
  const child = fork(path.join(__dirname, "lock.child.cjs"), [JSON.stringify(endpoint)], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) { child.kill(); } });
  await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`Lock child exited before listening: ${code}`)));
  });
  assert.equal(await ProfileLock.acquireEndpoint(endpoint), undefined);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill();
  await exited;
  const recovered = await ProfileLock.acquireEndpoint(endpoint);
  assert.ok(recovered);
  await recovered.close();
});

test("waiting keeps the running task alive, releases after completion and requires another manual claim", async (t) => {
  const { first, second } = await fixture(t, true);
  const done = deferred();
  const stop = new AbortController();
  first.session.active = { key: issue.key, stop, done: done.promise };
  const busy = await second.claimManagement();
  assert.equal(busy.kind, "busy");
  assert.equal(busy.running, true);
  assert.equal(busy.publishing, false);
  assert.equal((await second.claimManagement("wait", busy)).kind, "waiting");
  assert.equal(first.view().draining, true);
  assert.equal(stop.signal.aborted, false);
  assert.equal(first.view().owner, true);
  first.session.active = undefined;
  done.resolve();
  await until(() => !first.view().owner);
  assert.equal(second.view().owner, false);
  assert.equal((await second.claimManagement()).kind, "acquired");
});

test("an owner can answer the active question while waiting to hand over", async (t) => {
  const { first, second } = await fixture(t, true);
  const session = first.session;
  const { transition } = require("../dist/core");
  session.records[issue.key] = { job: transition(undefined, { type: "start" }), sdlc: { runtime: {} } };
  const stop = new AbortController();
  const question = [{ id: "answer", header: "確認", question: "Continue?", isSecret: false, options: [] }];
  const pending = first.runner().askOperator(session, issue.key, "question", question, undefined, { save: async () => {} },
    { path: "fixture", baseSha: "a".repeat(40) }, stop.signal);
  const done = pending.finally(() => { if (first.session === session) { session.active = undefined; } });
  session.active = { key: issue.key, stop, done };
  await until(() => first.pendingInput(issue.key));
  const claim = await second.claimManagement();
  assert.equal((await second.claimManagement("wait", claim)).kind, "waiting");
  assert.equal(first.view().draining, true);
  assert.ok(require("../dist/ui").issueModel(first.view(), issue).actions.includes("answerInput"));
  await first.answerInput(issue.key, first.pendingInput(issue.key).id, { answer: "yes" });
  assert.deepEqual(await pending, { answer: "yes" });
  await until(() => !first.view().owner);
});

test("a third window opened during handover can claim once the owner releases", async (t) => {
  const { first, second, dir, secrets } = await fixture(t, true);
  const done = deferred();
  const stop = new AbortController();
  first.session.active = { key: issue.key, stop, done: done.promise };
  const busy = await second.claimManagement();
  assert.equal((await second.claimManagement("wait", busy)).kind, "waiting");
  const third = new Controller(new Store(dir), secrets, () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {});
  t.after(() => third.close());
  try {
    await third.init();
    assert.equal(third.view().management, "waiting");
    first.session.active = undefined;
    done.resolve();
    await until(() => !first.view().owner);
    await until(() => third.view().management === "available");
    assert.equal((await third.claimManagement()).kind, "acquired");
  } finally { await third.close(); }
});

test("stopping a task waits for it to finish and does not automatically grant ownership", async (t) => {
  const { first, second } = await fixture(t, true);
  const done = deferred();
  const stop = new AbortController();
  first.session.active = { key: issue.key, stop, done: done.promise };
  stop.signal.addEventListener("abort", () => { first.session.active = undefined; done.resolve(); }, { once: true });
  const busy = await second.claimManagement();
  assert.equal(busy.kind, "busy");
  assert.equal((await second.claimManagement("stop", busy)).kind, "waiting");
  assert.equal(stop.signal.aborted, true);
  await until(() => !first.view().owner);
  assert.equal(second.view().owner, false);
  assert.equal((await second.claimManagement()).kind, "acquired");
});

test("a stale stop choice cannot interrupt a different task started while the prompt was open", async (t) => {
  const { first, second } = await fixture(t, true);
  const previousDone = deferred();
  const previousStop = new AbortController();
  first.session.active = { key: issue.key, stop: previousStop, done: previousDone.promise };
  const original = await second.claimManagement();
  assert.equal(original.kind, "busy");
  const currentDone = deferred();
  const currentStop = new AbortController();
  first.session.active = { key: "8:2", stop: currentStop, done: currentDone.promise };
  currentStop.signal.addEventListener("abort", () => { first.session.active = undefined; currentDone.resolve(); }, { once: true });
  previousDone.resolve();
  const result = await second.claimManagement("stop", original);
  const currentWasStopped = currentStop.signal.aborted;
  if (!currentWasStopped) { first.session.active = undefined; currentDone.resolve(); }
  assert.equal(result.kind, "changed");
  assert.equal(currentWasStopped, false);
});

test("a stale stop choice cannot interrupt a new manager's task", async (t) => {
  const { first, second, dir, secrets } = await fixture(t, true);
  const previousDone = deferred();
  first.session.active = { key: issue.key, stop: new AbortController(), done: previousDone.promise };
  const original = await second.claimManagement();
  const third = new Controller(new Store(dir), secrets, () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {});
  t.after(() => third.close());
  try {
    await third.init();
    first.session.active = undefined;
    previousDone.resolve();
    assert.equal((await third.claimManagement()).kind, "acquired");
    const currentDone = deferred();
    const currentStop = new AbortController();
    third.session.active = { key: "8:2", stop: currentStop, done: currentDone.promise };
    currentStop.signal.addEventListener("abort", () => { third.session.active = undefined; currentDone.resolve(); }, { once: true });
    const result = await second.claimManagement("stop", original);
    const currentWasStopped = currentStop.signal.aborted;
    if (!currentWasStopped) { third.session.active = undefined; currentDone.resolve(); }
    assert.equal(result.kind, "changed");
    assert.equal(currentWasStopped, false);
    assert.equal(third.view().owner, true);
  } finally { await third.close(); }
});

test("a user can stop the same task after first choosing to wait", async (t) => {
  const { first, second } = await fixture(t, true);
  const done = deferred();
  const stop = new AbortController();
  first.session.active = { key: issue.key, stop, done: done.promise };
  stop.signal.addEventListener("abort", () => { first.session.active = undefined; done.resolve(); }, { once: true });
  const busy = await second.claimManagement();
  assert.equal((await second.claimManagement("wait", busy)).kind, "waiting");
  const stillRunning = await second.checkManagement();
  assert.equal(stillRunning.kind, "waiting");
  assert.equal(stillRunning.running, true);
  assert.equal((await second.claimManagement("stop", stillRunning)).kind, "waiting");
  assert.equal(stop.signal.aborted, true);
  await until(() => !first.view().owner);
  assert.equal(second.view().owner, false);
});

test("checking handover progress after release does not acquire management", async (t) => {
  const { first, second } = await fixture(t, true);
  const done = deferred();
  const stop = new AbortController();
  first.session.active = { key: issue.key, stop, done: done.promise };
  const busy = await second.claimManagement();
  await second.claimManagement("wait", busy);
  first.session.active = undefined;
  done.resolve();
  await until(() => !first.view().owner);
  assert.equal((await second.checkManagement()).kind, "released");
  assert.equal(second.view().owner, false);
  assert.equal(second.view().management, "available");
  assert.equal((await second.claimManagement()).kind, "acquired");
});

test("a delayed progress check cannot overwrite a newly acquired owner state", async (t) => {
  const { second } = await fixture(t);
  const started = deferred();
  const unblock = deferred();
  t.mock.method(second.management, "check", async () => { started.resolve(); await unblock.promise; return { kind: "released" }; });
  const checking = second.checkManagement();
  await started.promise;
  assert.equal((await second.claimManagement()).kind, "acquired");
  unblock.resolve();
  assert.equal((await checking).kind, "changed");
  assert.equal(second.view().owner, true);
  assert.equal(second.view().management, "owner");
});

test("publication completes before ownership is released", async (t) => {
  const { first, second } = await fixture(t, true);
  const done = deferred();
  const lifetime = first.session.lifetime.signal;
  first.session.publishing = done.promise;
  const busy = await second.claimManagement();
  assert.equal(busy.kind, "busy");
  assert.equal(busy.running, false);
  assert.equal(busy.publishing, true);
  assert.equal((await second.claimManagement("wait", busy)).kind, "waiting");
  assert.equal(lifetime.aborted, false);
  assert.equal(first.view().owner, true);
  first.session.publishing = undefined;
  done.resolve({ iid: 1, url: origin, state: "opened" });
  await until(() => !first.view().owner);
  assert.equal(second.view().owner, false);
});

test("closing the managing window waits for publication before ending its session", async (t) => {
  const { first } = await fixture(t, true);
  const done = deferred();
  const signal = first.session.lifetime.signal;
  first.session.publishing = done.promise;
  const closing = first.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signal.aborted, false);
  first.session.publishing = undefined;
  done.resolve({ iid: 1, url: origin, state: "opened" });
  await closing;
  assert.equal(signal.aborted, true);
});

test("closing while a task is waiting for handover stops it and releases management", async (t) => {
  const { first, second } = await fixture(t, true);
  const done = deferred();
  const stop = new AbortController();
  first.session.active = { key: issue.key, stop, done: done.promise };
  stop.signal.addEventListener("abort", () => { first.session.active = undefined; done.resolve(); }, { once: true });
  const busy = await second.claimManagement();
  await second.claimManagement("wait", busy);
  await first.close();
  assert.equal(stop.signal.aborted, true);
  assert.equal(first.view().owner, false);
  assert.equal(second.view().owner, false);
});

test("idle transfer blocks new writes and waits for an in-progress connection write", async (t) => {
  const { first, second, stores } = await fixture(t, true);
  const started = deferred();
  const unblock = deferred();
  const original = stores[0].saveConnection.bind(stores[0]);
  t.mock.method(stores[0], "saveConnection", async (connection) => {
    if (connection?.enabled) { started.resolve(); await unblock.promise; }
    return original(connection);
  });
  const writing = first.setEnabled(true);
  await started.promise;
  const switching = second.claimManagement();
  await until(() => first.view().draining);
  assert.equal(first.view().owner, true);
  await assert.rejects(first.setEnabled(false), /正在釋放管理權/);
  unblock.resolve();
  await writing;
  assert.equal((await switching).kind, "acquired");
  assert.equal(first.view().owner, false);
  assert.equal(second.view().connection.enabled, true);
});

test("closing during an idle handover cannot clear a new manager's metadata", async (t) => {
  const { first, second, stores } = await fixture(t);
  await first.claimManagement();
  const started = deferred();
  const unblock = deferred();
  const original = stores[0].saveManagerInfo.bind(stores[0]);
  let releases = 0;
  t.mock.method(stores[0], "saveManagerInfo", async (info) => {
    if (!info) { releases++; started.resolve(); await unblock.promise; }
    return original(info);
  });
  const switching = second.claimManagement();
  await started.promise;
  const closing = first.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(releases, 1);
  unblock.resolve();
  assert.equal((await switching).kind, "acquired");
  await closing;
  assert.equal(releases, 1);
  assert.equal((await stores[1].managerInfo()).id, second.management.instanceId);
});

test("T03 failed enable is never applied or replayed on handover", async (t) => {
  const { first, second, stores } = await fixture(t, true);
  const original = fsPromises.rename;
  let launches = 0;
  t.mock.method(first, "launch", () => { launches++; });
  t.mock.method(fsPromises, "rename", async (source, target) => {
    if (String(target).endsWith("connection.json")) { throw new Error("simulated write failure"); }
    return original(source, target);
  });
  await assert.rejects(first.setEnabled(true), /simulated write failure/);
  await first.refresh();
  assert.equal(first.view().connection.enabled, false);
  assert.equal(launches, 0);
  assert.equal((await stores[0].connection()).enabled, false);
  assert.equal((await second.claimManagement()).kind, "acquired");
  assert.equal(second.view().connection.enabled, false);
});

test("T04 failed stop fences the next owner until explicit recovery", async (t) => {
  const { first, second, stores } = await fixture(t, true);
  t.mock.method(first, "launch", () => {});
  let starts = 0;
  t.mock.method(second, "launch", () => { starts++; });
  await first.setEnabled(true);
  t.mock.method(stores[0], "saveConnection", async () => { throw new Error("disk full"); });
  await assert.rejects(first.setEnabled(false), /disk full/);
  assert.equal(first.view().connection.enabled, false);
  await first.close();
  await second.claimManagement();
  await second.refresh();
  assert.equal(starts, 0);
  assert.ok(second.view().recovering);
  await second.confirmRecovery();
  assert.equal(second.view().connection.enabled, false);
  assert.equal(starts, 0);
});

test("T22 stopping twice cannot clear an inherited lease without explicit recovery", async (t) => {
  const { first, second, stores } = await fixture(t, true);
  await first.releaseManagement();
  await stores[0].saveDispatchLease(true);
  await second.claimManagement();
  await second.setEnabled(false);
  await second.setEnabled(false);
  assert.equal(await stores[0].dispatchLease(), true);
  await assert.rejects(second.setEnabled(true), /復原/);
  await second.releaseManagement();
  await first.claimManagement();
  assert.ok(first.view().recovering);
  await first.confirmRecovery();
  assert.equal(await stores[0].dispatchLease(), false);
  assert.equal(first.view().connection.enabled, false);
});

test("T23 failed ownership release keeps an enabled owner's lease durable", async (t) => {
  const { first, stores } = await fixture(t, true);
  t.mock.method(first, "launch", () => {});
  await first.setEnabled(true);
  const save = stores[0].saveManagerInfo.bind(stores[0]);
  let fail = true;
  t.mock.method(stores[0], "saveManagerInfo", async info => {
    if (fail && !info) { fail = false; throw Error("cannot release"); }
    await save(info);
  });
  await assert.rejects(first.releaseManagement(), /cannot release/);
  assert.equal(first.view().owner, true);
  assert.equal(await stores[0].dispatchLease(), true);
});

test("T31 handoff cannot acknowledge a guarded run just because a waiting record was retried", async t => {
  const { first, second, stores } = await fixture(t, true);
  const session = first.session;
  const guard = {id:randomUUID(), account:accountKey(session.connection), issue:issue.key};
  await stores[0].saveRunGuard(guard);
  first.recovery = guard;
  await first.state.move(session, issue.key, {type:"start"});
  const fail = t.mock.method(stores[0], "saveRecords", async () => {throw Error("disk full");});
  await assert.rejects(first.state.move(session, issue.key, {type:"awaitInput"},
    {sdlc:{pending:{id:"durable",kind:"spec",groupId:group.id},threadId:"thread",stage:"analysis",runtime:{}}}));
  fail.mock.restore();
  await first.releaseManagement();
  await second.claimManagement();
  assert.equal(second.view().recovering,issue.key);
  assert.equal(second.view().records[issue.key].sdlc.pending.id,"durable");
  await second.confirmRecovery();
  assert.equal(await stores[0].runGuard(),null);
});

test("T32 closing the outgoing window cannot clear the next window's lease", async t => {
  const {first, second, stores} = await fixture(t, true);
  for (const app of [first, second]) t.mock.method(app, "launch", () => {});
  await first.setEnabled(true);
  const entered = deferred(), release = deferred();
  const save = stores[0].saveManagerInfo.bind(stores[0]);
  t.mock.method(stores[0], "saveManagerInfo", async info => {
    if (!info) { entered.resolve(); await release.promise; }
    await save(info);
  });
  const claim = second.claimManagement();
  await entered.promise;
  const closing = first.close();
  try { assert.equal(await stores[0].dispatchLease(), true); }
  finally { release.resolve(); await Promise.all([closing, claim]); }
  assert.ok(second.view().owner && second.view().connection.enabled);
  assert.equal(await stores[0].dispatchLease(), true);
});

test("an unavailable owner is reported without breaking its lock", async (t) => {
  const { first, second, secrets } = await fixture(t);
  await first.claimManagement();
  await secrets.delete("symphony.management.control");
  await second.refresh();
  assert.equal(second.view().management, "unknown");
  await assert.rejects(second.claimManagement(), /無法聯絡管理視窗/);
  assert.equal(first.view().owner, true);
});

test("an interrupted task blocks dispatch until the user confirms recovery", async (t) => {
  const { first, stores, secrets } = await fixture(t, true);
  await first.releaseManagement();
  const connection = await stores[0].connection();
  connection.enabled = true;
  await stores[0].saveConnection(connection);
  await stores[0].saveRecords(connection, { [issue.key]: { job: { phase: "running", attempts: 1, retryAt: null, message: null } } });
  const guard = { id: randomUUID(), account: accountKey(connection), issue: issue.key };
  await stores[0].saveRunGuard(guard);
  assert.equal(await secrets.get(accountKey(connection)), "fixture-token");
  const launched = [];
  t.mock.method(first, "launch", (_session, item) => { launched.push(item.key); });
  await first.claimManagement();
  await first.refresh();
  assert.equal(first.view().recovering, issue.key);
  assert.deepEqual(launched, []);
  await first.confirmRecovery();
  assert.equal(await stores[0].runGuard(), null);
  assert.equal(first.view().recovering, undefined);
  assert.deepEqual(launched, [issue.key]);
});

test("management cannot be claimed before the initial recovery state has loaded", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "symphony-management-init-"));
  const store = new Store(dir);
  const values = new Map();
  const secrets = { get: async (key) => values.get(key), store: async (key, value) => values.set(key, value),
    delete: async (key) => values.delete(key) };
  const app = new Controller(store, secrets, () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {});
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const started = deferred();
  const unblock = deferred();
  const original = store.runGuard.bind(store);
  let firstRead = true;
  t.mock.method(store, "runGuard", async () => {
    if (firstRead) { firstRead = false; started.resolve(); await unblock.promise; return null; }
    return original();
  });
  const initialization = app.init();
  await started.promise;
  await assert.rejects(app.claimManagement(), /正在初始化/);
  await store.saveRunGuard({ id: randomUUID(), account: "a".repeat(64), issue: issue.key });
  unblock.resolve();
  await initialization;
  await app.claimManagement();
  assert.equal(app.view().recovering, issue.key);
});

test("closing while a claim is initializing waits for it and does not leave stale manager metadata", async (t) => {
  const { first, second, stores } = await fixture(t);
  const started = deferred();
  const unblock = deferred();
  const original = second.management.ensureServer.bind(second.management);
  t.mock.method(second.management, "ensureServer", async () => { started.resolve(); await unblock.promise; await original(); });
  const claim = second.claimManagement();
  await started.promise;
  let closed = false;
  const closing = second.close().then(() => { closed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false);
  unblock.resolve();
  await assert.rejects(claim, /closing/);
  await closing;
  assert.equal(await stores[1].managerInfo(), null);
  assert.equal((await first.claimManagement()).kind, "acquired");
});

test("an in-flight viewer refresh cannot dispatch while ownership is still initializing", async (t) => {
  const { second, stores } = await fixture(t);
  const connection = { url: origin, user, group, enabled: true };
  await stores[1].saveConnection(connection);
  const guard = { id: randomUUID(), account: accountKey(connection), issue: issue.key };
  await stores[1].saveRunGuard(guard);
  const snapshotStarted = deferred();
  const snapshotReady = deferred();
  const initializationStarted = deferred();
  const finishInitialization = deferred();
  second.connection = connection;
  second.session = { connection, client: { snapshot: async () => { snapshotStarted.resolve(); return snapshotReady.promise; } },
    records: {}, lifetime: new AbortController(), busyIssues: new Set(), labelUpdates: new Map(),
    updateVersion: 0, syncVersion: 0, failures: 0, nextPoll: 0 };
  const launched = [];
  t.mock.method(second, "launch", (_session, item) => { launched.push(item.key); });
  const startServer = second.management.ensureServer.bind(second.management);
  t.mock.method(second.management, "ensureServer", async () => {
    initializationStarted.resolve();
    await finishInitialization.promise;
    await startServer();
  });
  const refresh = second.refresh();
  await snapshotStarted.promise;
  const claim = second.claimManagement();
  await initializationStarted.promise;
  snapshotReady.resolve({ group, projects: new Map([[8, project]]), issues: new Map([[issue.key, issue]]) });
  await refresh;
  const launchedDuringInitialization = [...launched];
  finishInitialization.resolve();
  await claim;
  assert.deepEqual(launchedDuringInitialization, []);
  assert.equal(second.view().recovering, issue.key);
});

test("an older viewer refresh cannot replace the session after ownership is acquired", async (t) => {
  const { first, second, stores } = await fixture(t, true);
  await first.releaseManagement();
  const oldConnection = await stores[1].connection();
  const newConnection = { ...oldConnection, enabled: true };
  await stores[0].saveConnection(newConnection);
  const started = deferred();
  const unblock = deferred();
  const original = stores[1].connection.bind(stores[1]);
  let firstRead = true;
  t.mock.method(stores[1], "connection", async () => {
    if (firstRead) { firstRead = false; started.resolve(); await unblock.promise; return oldConnection; }
    return original();
  });
  t.mock.method(second, "launch", () => {});
  const refresh = second.refresh();
  await started.promise;
  const claim = second.claimManagement();
  await until(() => second.management.owned);
  unblock.resolve();
  await refresh;
  await claim;
  assert.equal(second.view().owner, true);
  assert.equal(second.view().connection.enabled, true);
  assert.equal(second.session.lifetime.signal.aborted, false);
});

test("the run marker exists while Codex is working and is cleared after the result is saved", async (t) => {
  const { first, stores } = await fixture(t, true);
  const started = deferred();
  const finish = deferred();
  t.mock.method(codex, "findCodex", async () => "fixture-codex");
  t.mock.method(codex, "workflowBody", async () => "");
  t.mock.method(codex, "runCodex", async () => { started.resolve(); await finish.promise; });
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project, issue }));
  t.mock.method(Git.prototype, "checkout", async () => ({ path: "unused", target: "main", baseSha: "a".repeat(40) }));
  t.mock.method(Git.prototype, "snapshot", async () => undefined);
  const running = first.runIssue(first.session, issue, new AbortController().signal);
  await started.promise;
  assert.equal((await stores[0].runGuard()).issue, issue.key);
  finish.resolve();
  await running;
  assert.equal(await stores[0].runGuard(), null);
  assert.equal((await stores[0].records(first.view().connection))[issue.key].job.phase, "noChanges");
});

test("SDLC waits for an identified human answer and runs delivery checks before creating a review", async (t) => {
  const { first, stores, dir } = await fixture(t, true);
  const runtime = require("../dist/runtime");
  const sessionRunner = require("../dist/sdlc-session");
  const delivery = require("../dist/delivery");
  const checkoutPath = path.join(dir, "fixture-checkout", "repo");
  await fsPromises.mkdir(checkoutPath, { recursive: true });
  first.sdlcPayload = "fixture-sdlc";
  t.mock.method(codex, "findCodex", async () => "fixture-codex");
  t.mock.method(codex, "workflowBody", async () => "");
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project, issue }));
  t.mock.method(Git.prototype, "checkout", async () => ({ path: checkoutPath, target: "main", baseSha: "a".repeat(40) }));
  t.mock.method(runtime, "prepareSdlcRuntime", async () => ({ root: "fixture-runtime", configFile: "fixture-config",
    pwsh: "fixture-pwsh", digest: "fixture", integrity: {}, configDigest: "fixture", config: { review: { maxRounds: 3 }, agents: {} } }));
  t.mock.method(runtime, "verifyAppliedRuntime", async (value) => value);
  const enteredDelivery = deferred();
  const allowDelivery = deferred();
  t.mock.method(sessionRunner, "runSdlcSession", async (_exe, _cwd, _prompt, _signal, _log, options) => {
    await options.onThread("thread-1", "analysis");
    const answer = await options.onQuestion({ threadId: "thread-1", turnId: "turn-1", questions: [
      { id: "decision", header: "確認", question: "是否繼續？", isSecret: true, options: [] },
    ] });
    assert.equal(answer.decision, "sensitive-answer");
    await approveFixtureSpec(checkoutPath, options);
    return { status: "completed", featureId: "fixture-task", testResults: [], summary: "ok", blockers: [] };
  });
  t.mock.method(delivery, "deliveryCheck", async () => { enteredDelivery.resolve(); await allowDelivery.promise; });
  let snapshots = 0;
  t.mock.method(Git.prototype, "snapshot", async () => { snapshots++; return undefined; });
  const running = first.runIssue(first.session, issue, new AbortController().signal);
  await until(() => first.pendingInput(issue.key));
  const question = first.pendingInput(issue.key);
  assert.equal(question.stale, false);
  assert.equal(first.view().records[issue.key].job.phase, "waitingForInput");
  await assert.rejects(first.answerInput(issue.key, "stale-id", { decision: "sensitive-answer" }), /question has changed/);
  await first.answerInput(issue.key, question.id, { decision: "sensitive-answer" });
  await enteredDelivery.promise;
  assert.equal(snapshots, 0);
  const saved = await stores[0].records(first.view().connection);
  assert.equal(JSON.stringify(saved).includes("sensitive-answer"), false);
  allowDelivery.resolve();
  await running;
  assert.equal(snapshots, 1);
  assert.equal(first.view().records[issue.key].job.phase, "noChanges");
});

test("an interrupted SDLC question is reissued on the saved thread without reusing an approval", async (t) => {
  const { first, stores, dir } = await fixture(t, true);
  const runtime = require("../dist/runtime");
  const sessionRunner = require("../dist/sdlc-session");
  const delivery = require("../dist/delivery");
  const checkoutPath = path.join(dir, "restart-checkout", "repo");
  await fsPromises.mkdir(checkoutPath, { recursive: true });
  first.sdlcPayload = "fixture-sdlc";
  const prepared = { root: "fixture-runtime", configFile: "fixture-config", pwsh: "fixture-pwsh", digest: "fixture",
    integrity: {}, configDigest: "fixture", config: { review: { maxRounds: 3 }, agents: {} } };
  t.mock.method(codex, "findCodex", async () => "fixture-codex");
  t.mock.method(codex, "workflowBody", async () => "");
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project, issue }));
  t.mock.method(Git.prototype, "checkout", async () => ({ path: checkoutPath, target: "main", baseSha: "a".repeat(40) }));
  t.mock.method(Git.prototype, "snapshot", async () => undefined);
  t.mock.method(runtime, "prepareSdlcRuntime", async () => prepared);
  let failResumeValidation = true;
  t.mock.method(runtime, "verifyAppliedRuntime", async () => {
    if (failResumeValidation) { failResumeValidation = false; throw new Error("resume preflight failed"); }
    return prepared;
  });
  t.mock.method(delivery, "deliveryCheck", async () => {});
  let runs = 0;
  t.mock.method(sessionRunner, "runSdlcSession", async (_exe, _cwd, _prompt, _signal, _log, options) => {
    runs++;
    if (runs === 2) {
      assert.equal(options.threadId, "thread-1");
      assert.match(options.resumeInput, /重新提出/);
    }
    await options.onThread("thread-1", "analysis");
    await options.onQuestion({ threadId: "thread-1", turnId: `turn-${runs}`, questions: [
      { id: "approve", header: "確認", question: "是否繼續？", isSecret: false, options: [] },
    ] });
    await approveFixtureSpec(checkoutPath, options);
    return { status: "completed", featureId: "fixture-task", testResults: [], summary: "ok", blockers: [] };
  });
  const stop = new AbortController();
  const running = first.runIssue(first.session, issue, stop.signal);
  await until(() => first.pendingInput(issue.key));
  const original = first.pendingInput(issue.key);
  const entered = deferred(), complete = deferred();
  const save = stores[0].saveRecords.bind(stores[0]);
  const stalled = t.mock.method(stores[0], "saveRecords", async (...args) => {
    entered.resolve(); await complete.promise; return save(...args);
  });
  const answering = first.answerInput(issue.key, original.id, { approve: "yes" });
  await entered.promise;
  stop.abort(new Error("restart"));
  await until(() => !first.session.waiting);
  complete.resolve();
  await assert.rejects(answering, /重新回答/);
  await running;
  stalled.mock.restore();
  const interrupted = (await stores[0].records(first.session.connection))[issue.key];
  assert.equal(interrupted.job.phase, "waitingForInput");
  assert.equal(interrupted.sdlc.pending.groupId, group.id);
  assert.equal(await stores[0].runGuard(), null);
  assert.equal(first.pendingInput(issue.key).stale, true);
  await first.setEnabled(true);
  await first.answerInput(issue.key, original.id);
  await until(() => !first.session.active);
  assert.equal(first.pendingInput(issue.key).id, original.id);
  assert.equal(first.pendingInput(issue.key).stale, true);
  assert.equal(first.view().status, "resume preflight failed");
  await first.answerInput(issue.key, original.id);
  await until(() => first.pendingInput(issue.key)?.stale === false && first.pendingInput(issue.key).id !== original.id);
  const renewed = first.pendingInput(issue.key);
  await assert.rejects(first.answerInput(issue.key, original.id, { approve: "yes" }), /question has changed/);
  await first.answerInput(issue.key, renewed.id, { approve: "yes" });
  await until(() => !first.session.active);
  assert.equal(first.view().records[issue.key].job.phase, "noChanges");
  assert.equal(runs, 2);
});

test("an approved analysis question is cleared when implementation starts", async (t) => {
  const { first, dir } = await fixture(t, true);
  const runtime = require("../dist/runtime");
  const runner = require("../dist/sdlc-session");
  const checkoutPath = path.join(dir, "approved-analysis", "repo");
  await fsPromises.mkdir(checkoutPath, { recursive: true });
  first.sdlcPayload = "fixture-sdlc";
  t.mock.method(codex, "findCodex", async () => "fixture-codex");
  t.mock.method(codex, "workflowBody", async () => "");
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project, issue }));
  t.mock.method(Git.prototype, "checkout", async () => ({ path: checkoutPath, target: "main", baseSha: "a".repeat(40) }));
  t.mock.method(runtime, "prepareSdlcRuntime", async () => ({ root: "fixture", digest: "fixture", integrity: {}, config: {} }));
  t.mock.method(runtime, "verifyAppliedRuntime", async (value) => value);
  t.mock.method(runner, "runSdlcSession", async (_exe, _cwd, _prompt, _signal, _log, options) => {
    await options.onThread("analysis-thread", "analysis");
    await writeSdlcDocument(checkoutPath, "fixture-task/spec.md", "# Approved fixture\n");
    const candidate = await specForApproval(checkoutPath, "fixture-task");
    assert.equal(await options.onSpecApproval(candidate.approval, candidate.details), true);
    await options.onSpecApproved(candidate.approval);
    await options.onThread("implementation-thread", "implementation");
    throw new Error("implementation stopped");
  });
  const running = first.runIssue(first.session, issue, new AbortController().signal);
  await until(() => first.pendingInput(issue.key)?.kind === "spec");
  const pending = first.pendingInput(issue.key);
  await first.answerInput(issue.key, pending.id, { spec: "批准本次" });
  await running;
  assert.equal(first.view().records[issue.key].job.phase, "blocked");
  assert.equal(first.pendingInput(issue.key), undefined);
  assert.equal(first.view().records[issue.key].sdlc.analysisThreadId, "analysis-thread");
});

test("a runner exit makes its outstanding question stale instead of accepting a lost answer", async (t) => {
  const { first, dir } = await fixture(t, true);
  const runtime = require("../dist/runtime");
  const runner = require("../dist/sdlc-session");
  const checkoutPath = path.join(dir, "runner-exit", "repo");
  await fsPromises.mkdir(checkoutPath, { recursive: true });
  first.sdlcPayload = "fixture";
  t.mock.method(codex, "findCodex", async () => "fixture-codex");
  t.mock.method(codex, "workflowBody", async () => "");
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project, issue }));
  t.mock.method(Git.prototype, "checkout", async () => ({ path: checkoutPath, target: "main", baseSha: "a".repeat(40) }));
  t.mock.method(runtime, "prepareSdlcRuntime", async () => ({ root: "fixture", integrity: {}, config: {} }));
  t.mock.method(runtime, "verifyAppliedRuntime", async (value) => value);
  const fail = deferred();
  t.mock.method(runner, "runSdlcSession", async (_exe, _cwd, _prompt, _signal, _log, options) => {
    await options.onThread("thread-1", "analysis");
    void options.onQuestion({ threadId: "thread-1", turnId: "turn-1", questions: [
      { id: "q", header: "確認", question: "Continue?", isSecret: false, options: [] },
    ] }).catch(() => {});
    await fail.promise;
    throw new Error("runner exited");
  });
  const running = first.runIssue(first.session, issue, new AbortController().signal);
  await until(() => first.pendingInput(issue.key)?.stale === false);
  fail.resolve();
  await running;
  assert.equal(first.pendingInput(issue.key).stale, true);
  assert.equal(first.session.waiting, undefined);
  assert.equal(first.view().records[issue.key].job.phase, "waitingForInput");
});

test("resuming a question retains its durable pending record until it is reissued", async (t) => {
  const { first, stores } = await fixture(t, true);
  const started = deferred();
  const release = deferred();
  const { transition } = require("../dist/core");
  const waiting = transition(transition(undefined, { type: "start" }), { type: "awaitInput" });
  first.session.records[issue.key] = { job: waiting, sdlc: { runtime: {}, threadId: "old-thread",
    pending: { id: "old-question", kind: "question" } } };
  await stores[0].saveRecords(first.session.connection, first.session.records);
  t.mock.method(codex, "findCodex", async () => { started.resolve(); await release.promise; throw new Error("preflight stopped"); });
  const running = first.runIssue(first.session, issue, new AbortController().signal, true);
  await started.promise;
  const saved = (await stores[0].records(first.session.connection))[issue.key];
  assert.equal(saved.job.phase, "waitingForInput");
  assert.equal(saved.sdlc.pending.id, "old-question");
  assert.equal(saved.sdlc.threadId, "old-thread");
  release.resolve();
  await running;
  assert.equal(first.pendingInput(issue.key).id, "old-question");
});

test("confirming recovery replays a failed state write and releases the dispatch fence", async (t) => {
  const { first, stores } = await fixture(t, true);
  const original = stores[0].saveRecords.bind(stores[0]);
  let fail = true;
  t.mock.method(stores[0], "saveRecords", async (...args) => {
    if (fail) { fail = false; throw new Error("disk full"); }
    return original(...args);
  });
  await assert.rejects(first.runIssue(first.session, issue, new AbortController().signal), /disk full/);
  assert.ok(first.failedWrite);
  assert.ok(first.recovery);
  await first.confirmRecovery();
  assert.equal(first.failedWrite, undefined);
  assert.equal(first.recovery, null);
  assert.equal(first.view().records[issue.key].job.phase, "queued");
});

test("recovery reissues an answer that may not have reached Codex before the crash", async (t) => {
  const { first, stores } = await fixture(t, true);
  const { transition } = require("../dist/core");
  const job = transition(undefined, { type: "start" });
  const record = { job, sdlc: { runtime: {}, threadId: "thread-1", stage: "analysis",
    pending: { id: "unconfirmed-answer", kind: "spec" } } };
  first.session.records[issue.key] = record;
  await stores[0].saveRecords(first.session.connection, first.session.records);
  const guard = { id: randomUUID(), account: accountKey(first.session.connection), issue: issue.key };
  await stores[0].saveRunGuard(guard);
  first.recovery = guard;
  await first.confirmRecovery();
  assert.equal(first.view().records[issue.key].job.phase, "waitingForInput");
  assert.equal(first.pendingInput(issue.key).id, "unconfirmed-answer");
  assert.equal(first.pendingInput(issue.key).stale, true);
});

test("an old waiting workflow can be restarted without losing its thread identity", async (t) => {
  const { first, stores } = await fixture(t, true);
  const { transition } = require("../dist/core");
  const job = transition(transition(undefined, { type: "start" }), { type: "awaitInput" });
  first.session.records[issue.key] = { job, sdlc: { runtime: {}, threadId: "legacy-thread", pending: { id: "old", kind: "mcp" } } };
  await stores[0].saveRecords(first.session.connection, first.session.records);
  await first.setEnabled(true);
  let launch;
  t.mock.method(first, "runIssue", async (_session, selected, _signal, resume) => { launch = { selected, resume }; });
  assert.equal(first.pendingInput(issue.key).restartRequired, true);
  await first.answerInput(issue.key, "old");
  await until(() => launch);
  assert.equal(launch.selected.key, issue.key);
  assert.equal(launch.resume, false);
  assert.equal(first.session.records[issue.key].job.phase, "waitingForInput", "the mock runner has not started a guarded turn");
  assert.equal(first.session.records[issue.key].sdlc.legacyThreadId, "legacy-thread");
});

test("a resumed task that never reissues its question offers a safe restart", async (t) => {
  const { first, stores, dir } = await fixture(t, true);
  const runtime = require("../dist/runtime");
  const runner = require("../dist/sdlc-session");
  const { transition } = require("../dist/core");
  const checkoutPath = path.join(dir, "missing-question", "repo");
  await fsPromises.mkdir(checkoutPath, { recursive: true });
  first.sdlcPayload = "fixture";
  first.session.records[issue.key] = { job: transition(transition(undefined, { type: "start" }), { type: "awaitInput" }),
    sdlc: { runtime: { integrity: {}, digest: "fixture" }, threadId: "thread-1", stage: "analysis", pending: { id: "old", kind: "native" } } };
  await stores[0].saveRecords(first.session.connection, first.session.records);
  t.mock.method(codex, "findCodex", async () => "fixture-codex");
  t.mock.method(codex, "workflowBody", async () => "");
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project, issue }));
  t.mock.method(Git.prototype, "checkout", async () => ({ path: checkoutPath, target: "main", baseSha: "a".repeat(40) }));
  t.mock.method(runtime, "verifyAppliedRuntime", async (value) => value);
  t.mock.method(runner, "runSdlcSession", async () => ({ status: "completed", featureId: "fixture-task", testResults: [], summary: "ok", blockers: [] }));
  await first.runIssue(first.session, issue, new AbortController().signal, true);
  assert.equal(first.pendingInput(issue.key).id, "old");
  assert.equal(first.pendingInput(issue.key).restartRequired, true);
  assert.equal(first.view().records[issue.key].job.phase, "waitingForInput");
});

test("a failed SDLC delivery check never creates a review snapshot", async (t) => {
  const { first, dir } = await fixture(t, true);
  const runtime = require("../dist/runtime");
  const sessionRunner = require("../dist/sdlc-session");
  const delivery = require("../dist/delivery");
  const checkoutPath = path.join(dir, "failed-delivery", "repo");
  await fsPromises.mkdir(checkoutPath, { recursive: true });
  first.sdlcPayload = "fixture-sdlc";
  t.mock.method(codex, "findCodex", async () => "fixture-codex");
  t.mock.method(codex, "workflowBody", async () => "");
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project, issue }));
  t.mock.method(Git.prototype, "checkout", async () => ({ path: checkoutPath, target: "main", baseSha: "a".repeat(40) }));
  t.mock.method(runtime, "prepareSdlcRuntime", async () => ({ root: "fixture-runtime", configFile: "fixture-config",
    pwsh: "fixture-pwsh", digest: "fixture", integrity: {}, configDigest: "fixture", config: { review: { maxRounds: 3 }, agents: {} } }));
  t.mock.method(sessionRunner, "runSdlcSession", async (_exe, _cwd, _prompt, _signal, _log, options) => {
    await approveFixtureSpec(checkoutPath, options);
    return { status: "completed", featureId: "fixture-task", testResults: [], summary: "ok", blockers: [] };
  });
  t.mock.method(delivery, "deliveryCheck", async () => { throw new Error("delivery failed"); });
  let snapshots = 0;
  t.mock.method(Git.prototype, "snapshot", async () => { snapshots++; });
  await first.runIssue(first.session, issue, new AbortController().signal);
  assert.equal(snapshots, 0);
  assert.equal(first.view().records[issue.key].job.phase, "blocked");
});

function pendingRecord(groupId = 1) {
  return { job: { phase: "waitingForInput", attempts: 1, retryAt: null, message: null },
    sdlc: { runtime: {}, threadId: "legacy", pending: { id: "old", kind: "mcp", groupId } } };
}

for (const stop of [false, true]) {
  test(stop ? "T02 stopping during restart cancels the preparation" : "T01 restart reserves the issue before a concurrent sync", async (t) => {
    const { first, stores } = await fixture(t, true);
    first.session.records[issue.key] = pendingRecord();
    await first.setEnabled(true);
    const started = deferred(), release = deferred(), finish = deferred();
    const save = stores[0].saveRecords.bind(stores[0]);
    t.mock.method(stores[0], "saveRecords", async (...args) => { started.resolve(); await release.promise; return save(...args); });
    let runs = 0;
    t.mock.method(first, "runIssue", async () => { runs++; await finish.promise; });
    const restart = first.answerInput(issue.key, "old", undefined, true);
    await started.promise;
    try {
      if (stop) { await first.setEnabled(false); } else { await first.refresh(); }
      assert.equal(runs, 0);
      assert.equal(first.view().activeIssue, issue.key);
    } finally {
      release.resolve();
      finish.resolve();
      await restart;
      await first.session.active?.done;
    }
    assert.equal(runs, stop ? 0 : 1);
    if (stop) {
      const saved = (await stores[0].records(first.session.connection))[issue.key];
      assert.equal(saved.job.phase, "waitingForInput");
      assert.deepEqual(saved.sdlc.pending, pendingRecord().sdlc.pending);
      await first.setEnabled(true);
      assert.equal(runs, 0);
    }
  });
}

for (const overlap of [false, true]) {
  test(overlap ? "T07 overlap never adopts another group's pending issue" : "T06 foreign pending does not block this group", async (t) => {
    const { first } = await fixture(t, true);
    first.session.records["99:2"] = pendingRecord(2);
    const foreign = { ...issue, key: "99:2", projectId: 99, iid: 2 };
    if (overlap) {
      t.mock.method(first.session.client, "snapshot", async () => ({ group, projects: new Map([[8, project]]),
        issues: new Map([[foreign.key, foreign], [issue.key, issue]]) }));
    }
    const inspect = t.mock.method(first.session.client, "inspectAssignedIssue", async () => undefined);
    const starts = [];
    t.mock.method(first, "launch", (_, selected) => starts.push(selected.key));
    await first.setEnabled(true);
    assert.deepEqual(starts, [issue.key]);
    assert.equal(inspect.mock.callCount(), 0);
    assert.equal(first.pendingInput(foreign.key), undefined);
    await assert.rejects(first.answerInput(foreign.key, "old"));
    assert.equal(first.session.records[foreign.key].sdlc.pending.groupId, 2);
    assert.equal(first.view().snapshot.issues.has(foreign.key), overlap);
  });
}

test("a missing same-group issue still blocks dispatch after verification", async (t) => {
  const { first } = await fixture(t, true);
  first.session.records["99:2"] = pendingRecord();
  t.mock.method(first.session.client, "inspectAssignedIssue", async () => ({
    project: { ...project, id: 99, path: "group/other" }, issue: { ...issue, key: "99:2", projectId: 99, iid: 2 },
  }));
  const launch = t.mock.method(first, "launch", () => {});
  await first.setEnabled(true);
  assert.equal(launch.mock.callCount(), 0);
  assert.ok(first.view().snapshot.issues.has("99:2"));
});

test("an ineligible waiting issue is stopped and no longer blocks the queue", async (t) => {
  const { first } = await fixture(t, true);
  const session = first.session;
  const waitingKey = "99:2";
  session.records[waitingKey] = { job: { phase: "waitingForInput", attempts: 1, retryAt: null, message: null },
    sdlc: { runtime: {}, pending: { id: "old", kind: "question", groupId: 1 } } };
  t.mock.method(GitLab.prototype, "inspectAssignedIssue", async () => undefined);
  const stop = new AbortController();
  const done = new Promise((resolve) => stop.signal.addEventListener("abort", () => { session.active = undefined; resolve(); }, { once: true }));
  session.active = { key: waitingKey, stop, done };
  let launched = 0;
  t.mock.method(first, "launch", () => { launched++; });
  await first.setEnabled(true);
  assert.equal(stop.signal.aborted, true);
  assert.equal(session.records[waitingKey].job.phase, "blocked");
  assert.equal(session.records[waitingKey].sdlc.pending, undefined);
  assert.equal(launched, 1);
});

test("an unauthenticated control request cannot release another window's ownership", async (t) => {
  const { first, stores, dir } = await fixture(t);
  await first.claimManagement();
  const info = await stores[0].managerInfo();
  const pipe = await profilePipe(dir, `control-${info.id}`);
  await new Promise((resolve, reject) => {
    const socket = createConnection(pipe);
    socket.setTimeout(2000, () => { socket.destroy(); reject(new Error("Control request timed out")); });
    socket.once("error", reject);
    socket.once("close", resolve);
    socket.once("connect", () => socket.write(`${JSON.stringify({ token: "0".repeat(64), mode: "inspect" })}\n`));
  });
  assert.equal(first.view().owner, true);
});

test("looking up a missing issue workspace does not create directories in a view-only window", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "symphony-view-only-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, "workspaces");
  assert.equal(await new Git(workspace).existing(issue), undefined);
  await assert.rejects(access(workspace), (error) => error.code === "ENOENT");
});

function childWindow(dir) {
  const child = fork(path.join(__dirname, "management.child.cjs"), [dir], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
  let nextId = 0;
  const pending = new Map();
  let errors = "";
  child.stderr.on("data", (chunk) => { errors += chunk.toString(); });
  child.on("message", (message) => {
    const entry = pending.get(message.id);
    if (!entry) { return; }
    pending.delete(message.id);
    if (message.error) { entry.reject(new Error(message.error)); } else { entry.resolve(message.result); }
  });
  child.on("exit", () => { for (const entry of pending.values()) { entry.reject(new Error(`Child exited: ${errors}`)); } pending.clear(); });
  return {
    child,
    call(action, extra = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        child.send({ id, action, ...extra }, (error) => { if (error) { pending.delete(id); reject(error); } });
      });
    },
  };
}

test("handover works between separate extension-host processes", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "symphony-management-process-"));
  const first = childWindow(dir);
  const second = childWindow(dir);
  t.after(async () => {
    await Promise.allSettled([first.call("close"), second.call("close")]);
    await rm(dir, { recursive: true, force: true });
  });
  await Promise.all([first.call("init"), second.call("init")]);
  assert.equal((await first.call("claim")).kind, "acquired");
  await first.call("start");
  assert.equal((await second.call("claim")).kind, "busy");
  assert.equal((await second.call("claim", { mode: "wait" })).kind, "waiting");
  await first.call("finish");
  const deadline = Date.now() + 5000;
  while ((await first.call("status")).owner) {
    if (Date.now() > deadline) { throw new Error("Owner did not release after the task finished"); }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal((await second.call("status")).owner, false);
  assert.equal((await second.call("claim")).kind, "acquired");
});

test("an abrupt owner exit leaves the running-task marker for manual recovery", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "symphony-management-crash-"));
  const first = childWindow(dir);
  const second = childWindow(dir);
  t.after(async () => {
    if (first.child.exitCode === null && first.child.signalCode === null) { first.child.kill(); }
    await Promise.allSettled([second.call("close")]);
    await rm(dir, { recursive: true, force: true });
  });
  await Promise.all([first.call("init"), second.call("init")]);
  await first.call("claim");
  await first.call("start", { guard: true });
  const exited = new Promise((resolve) => first.child.once("exit", resolve));
  first.child.kill();
  await exited;
  assert.equal((await second.call("claim")).kind, "acquired");
  assert.equal((await second.call("status")).recovering, "8:1");
  await second.call("confirm");
  assert.equal((await second.call("status")).recovering, undefined);
});

async function reviewFixture(t, initial = "PASS", final) {
  const { first, second, stores, dir } = await fixture(t, true);
  t.mock.method(GitLab.prototype, "verifyReconciliationProject", async () => project);
  const delivery = require("../dist/delivery");
  const checkout = { path: path.join(dir, "work", "repo"), target: "main", baseSha: "a".repeat(40) };
  await fsPromises.mkdir(checkout.path, { recursive: true });
  const state = { verdict: initial, final, posts: 0, pushes: 0, archives: [], branch: undefined, drafts: [], timeout: false };
  first.sdlcPayload = "fixture-sdlc";
  t.mock.method(codex, "findCodex", async () => "fixture-codex");
  t.mock.method(codex, "workflowBody", async () => "");
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project, issue }));
  t.mock.method(GitLab.prototype, "branch", async () => state.branch);
  t.mock.method(GitLab.prototype, "mergeRequests", async () => state.drafts);
  t.mock.method(GitLab.prototype, "createDraft", async (id, source, target) => {
    state.posts++;
    const draft = { iid: 7, web_url: origin + "group/repo/-/merge_requests/7", draft: true, sha: state.branch,
      source_project_id: id, target_project_id: id, source_branch: source, target_branch: target, state: "opened" };
    state.draft = draft;
    if (state.timeout) { throw new Error("timeout"); }
    state.drafts.push(draft);
    return draft;
  });
  t.mock.method(Git.prototype, "checkout", async () => checkout);
  t.mock.method(Git.prototype, "existing", async () => checkout);
  t.mock.method(Git.prototype, "changes", async () => [{ path: "a.ts", status: "M" }, { path: "b.ts", status: "D" }]);
  t.mock.method(Git.prototype, "archive", async (_, review) => { state.archives.push(review.sha); });
  t.mock.method(Git.prototype, "commitTree", async () => state.tree ?? "e".repeat(40));
  t.mock.method(Git.prototype, "reviewPatch", async () => state.patch ?? "fixed patch");
  t.mock.method(require("../dist/final-review"), "runFinalReview", async (_, input) => {
    state.input = input;
    if (state.final instanceof Error) throw state.final;
    return state.final ?? {verdict:"PASS",findings:[]};
  });
  t.mock.method(Git.prototype, "snapshot", async (...args) => {
    const review = { target: checkout.target, baseSha: checkout.baseSha, sha: (state.verdict === "FAIL" ? "b" : "c").repeat(40) };
    if (state.beforeCheckpoint) await state.beforeCheckpoint();
    await args[7]?.(review);
    if (state.beforeRef) await state.beforeRef();
    return review;
  });
  t.mock.method(Git.prototype, "push", async (_, review) => { state.pushes++; state.branch = review.sha; });
  t.mock.method(require("../dist/runtime"), "prepareSdlcRuntime", async () => ({ integrity: {}, digest: "fixture" }));
  t.mock.method(require("../dist/sdlc-session"), "runSdlcSession", async (_exe, cwd, _prompt, _signal, _log, options) => {
    state.runs = (state.runs ?? 0) + 1;
    state.prompt = _prompt;
    await approveFixtureSpec(cwd, options);
    await writeSdlcDocument(cwd, "fixture-task/review.md", "VERDICT: " + state.verdict + "\nSymphony-Run: " + options.runId + "\n");
    return { status: "completed", featureId: "fixture-task", testResults: [], summary: "ok", blockers: [] };
  });
  t.mock.method(delivery, "deliveryCheck", async (cwd, _, outcome, _signal, id) => {
    const review = await delivery.readReview(cwd, outcome.featureId);
    return delivery.deliveryReceipt({ passed: true, feature_id: outcome.featureId,
      review: { path: "bdd-docs/fixture-task/review.md", verdict: state.verdict } }, outcome.featureId, id, review.digest, review);
  });
  const run = () => first.runIssue(first.session, issue, new AbortController().signal);
  const record = () => first.view().records[issue.key];
  const open = () => first.reviews.opened(first.session, issue.key, record(), "a.ts");
  const publish = async () => first.publish(issue.key, await first.previewPublication(issue.key));
  await run();
  assert.equal(record().job.phase, "review");
  return { first, second, stores, state, record, open, publish, checkout, run };
}

test("T33 T34 uncertain final shutdown preserves UNKNOWN and cannot schedule a second implementation", async t => {
  const { first, second, stores, state, record, run } = await reviewFixture(t, "FAIL");
  await first.requestRework(issue.key);
  state.verdict = "PASS";
  state.final = new codex.CodexShutdownUncertainError("uncertain shutdown");
  const { LocalArtifacts } = require("../dist/artifacts");
  const save = LocalArtifacts.prototype.save, saving = deferred(), finish = deferred();
  const slow = t.mock.method(LocalArtifacts.prototype, "save", async function (...args) {
    if (record().job.phase === "review") {
      saving.resolve();
      await finish.promise;
    }
    return save.apply(this, args);
  });
  const failed = assert.rejects(run(), /uncertain shutdown/);
  try {
    await Promise.race([saving.promise, failed.then(() => assert.fail("expected pending artifact save"))]);
    assert.equal(first.view().recovering, issue.key);
    assert.equal(record().evidence.reviewVerdict, "UNKNOWN");
    const actions = require("../dist/ui").issueModel(first.view(), issue).actions;
    assert.ok(actions.includes("review") && !actions.includes("requestRework") && !actions.includes("publish"));
    await assert.rejects(first.requestRework(issue.key));
  } finally { finish.resolve(); await failed; slow.mock.restore(); }
  assert.ok(first.view().recovering);
  assert.equal(record().review?.sha, "c".repeat(40));
  assert.equal(record().evidence.reviewVerdict, "UNKNOWN");
  assert.equal(record().job.phase, "review");
  await assert.rejects(first.requestRework(issue.key));
  await assert.rejects(first.rebuildReview(issue.key), /復原/);
  await first.releaseManagement();
  await second.claimManagement();
  assert.ok((await stores[1].runGuard()).finalReviewCheckpoint);
  await second.confirmRecovery();
  await second.setEnabled(true);
  await second.refresh();
  assert.equal(second.session.records[issue.key].job.phase, "review");
  assert.equal(state.runs, 2);
  assert.equal(second.session.active, undefined);
  await second.setEnabled(false);
  await second.requestRework(issue.key);
  assert.equal(second.session.records[issue.key].job.phase, "queued");
  assert.equal(state.runs, 2);
});

for (const step of ["beforeCheckpoint", "beforeRef"]) {
  test((step === "beforeRef" ? "T51" : "T50") + " interruption " + step + " never queues writable work", async t => {
    const { first, stores, state, record, run } = await reviewFixture(t, "FAIL");
    await first.requestRework(issue.key);
    state.verdict = "PASS";
    state[step] = () => { throw Error("crash"); };
    await assert.rejects(run(), /crash/);
    const checkpoint = (await stores[0].runGuard()).finalReviewCheckpoint;
    assert.equal(checkpoint.stage, step === "beforeRef" ? "saved" : "preparing");
    await first.confirmRecovery();
    assert.equal(record().job.phase, step === "beforeRef" ? "review" : "blocked");
    if (step === "beforeRef") {
      assert.equal(record().review.sha, checkpoint.review.sha);
      assert.equal(record().evidence.reviewVerdict, "UNKNOWN");
    }
    assert.equal(state.input, undefined);
    assert.equal(state.runs, 2);
  });
}

test("T35 failed candidate and recovery writes retain the manual fence", async t => {
  const { first, stores, state, record, run } = await reviewFixture(t, "FAIL");
  await first.requestRework(issue.key);
  state.verdict = "PASS";
  const store = stores[0], save = store.saveRunGuard.bind(store);
  t.mock.method(store, "saveRunGuard", async guard => {
    if (guard?.finalReviewCheckpoint?.stage === "saved") throw Error("disk full");
    return save(guard);
  });
  await assert.rejects(run(), /disk full/);
  assert.equal(state.input, undefined);
  const failure = t.mock.method(store, "saveRecordsForAccount", async () => { throw Error("disk full"); });
  await assert.rejects(first.confirmRecovery(), /disk full/);
  assert.ok(await store.runGuard());
  failure.mock.restore();
  await first.confirmRecovery();
  assert.equal(record().job.phase, "blocked");
  assert.equal(await store.runGuard(), null);
});

test("T35 stopping during the first failed checkpoint survives a fresh manager without replaying implementation", async t => {
  const { first, second, stores, state } = await reviewFixture(t, "FAIL");
  await first.requestRework(issue.key);
  const stop = new AbortController();
  const store = stores[0], save = store.saveRunGuard.bind(store);
  t.mock.method(store, "saveRunGuard", async guard => {
    if (guard?.finalReviewCheckpoint?.stage === "preparing") {
      stop.abort(new Error("stop"));
      throw Error("disk full");
    }
    return save(guard);
  });
  await assert.rejects(first.runIssue(first.session, issue, stop.signal), /disk full/);
  assert.equal((await store.runGuard()).finalReviewCheckpoint, undefined);
  await first.releaseManagement();
  await second.claimManagement();
  await second.confirmRecovery();
  assert.equal(second.session.records[issue.key].job.phase, "blocked");
  assert.equal(state.runs, 2);
});

test("T36 T37 POST 429 persists the cooldown across handoff without automatic retries", async t => {
  const { first, second, record, state, open, publish } = await reviewFixture(t);
  const { GitLabError } = require("../dist/gitlab");
  const now = Date.now();
  const reject = t.mock.method(first.session.client, "createDraft", async () => { throw new GitLabError(429, "projects", 60000); });
  open();
  await assert.rejects(publish(), /429/);
  assert.equal(record().publicationPending, false);
  assert.ok(record().publicationRetryAt >= now + 60000);
  assert.equal(record().evidence.reviewVerdict, "PASS");
  open();
  await assert.rejects(publish(), /限流|429/);
  reject.mock.restore();
  const until = record().publicationRetryAt;
  await first.releaseManagement();
  await second.claimManagement();
  await second.refresh();
  const row = () => require("../dist/ui").issueModel(second.view(), issue);
  assert.equal(second.session.records[issue.key].publicationRetryAt, until);
  assert.equal(row().actions.includes("publish"), false);
  t.mock.method(Date, "now", () => until + 1);
  assert.ok(row().actions.includes("publish"));
  assert.equal(state.posts, 0);
  second.reviews.opened(second.session, issue.key, second.session.records[issue.key], "a.ts");
  const preview = await second.previewPublication(issue.key);
  await second.publish(issue.key, preview);
  assert.equal(state.posts, 1);
  assert.equal(state.pushes, 1);
});

test("T37 preflight throttling waits 30 seconds without a Retry-After value, then requires fresh review", async t => {
  const { first, open, record, state } = await reviewFixture(t);
  const { GitLabError } = require("../dist/gitlab");
  open();
  const preview = await first.previewPublication(issue.key);
  const start = Date.now();
  const fail = t.mock.method(first.session.client, "user", async () => { throw new GitLabError(429, "user"); });
  await assert.rejects(first.validatePublicationPreview(preview), /限流/);
  assert.ok(record().publicationRetryAt >= start + 30000);
  assert.ok(!record().publicationPending);
  await assert.rejects(first.previewPublication(issue.key), /限流/);
  assert.equal(fail.mock.callCount(), 1);
  fail.mock.restore();
  const until = record().publicationRetryAt;
  t.mock.method(Date, "now", () => until + 1);
  await assert.rejects(first.publish(issue.key, preview));
  await assert.rejects(first.previewPublication(issue.key), /差異檔/);
  assert.deepEqual([state.pushes, state.posts], [0, 0]);
});

test("T43 T54 live document writes block recovery, a journaled orphan is preserved outside the checkout", async t => {
  const { first, stores, checkout } = await reviewFixture(t);
  const guard = { id: randomUUID(), account: accountKey(first.session.connection), issue: issue.key };
  await stores[0].saveRunGuard(guard);
  first.recovery = guard;
  const directory = path.join(checkout.path, "bdd-docs", "fixture-task");
  const target = path.join(directory, "spec.md");
  const original = await fsPromises.readFile(target);
  const wait = deferred(), saving = deferred();
  const move = fsPromises.rename, remove = fsPromises.unlink;
  const rename = t.mock.method(fsPromises, "rename", async (source, dest) => {
    if (dest !== target) return move(source, dest);
    saving.resolve(source);
    await wait.promise;
    throw new Error("interrupted");
  });
  const unlink = t.mock.method(fsPromises, "unlink", async file => {
    if (path.dirname(file) === directory) throw new Error("interrupted");
    return remove(file);
  });
  const tracked = t.mock.method(Git.prototype, "trackedReports", async () => new Set());
  const writing = writeSdlcDocument(checkout.path, "fixture-task/spec.md", "interrupted draft", undefined,
    { runId: guard.id, checkout: require("../dist/git").checkoutIdentity(checkout) });
  const temp = await saving.promise;
  try { await assert.rejects(first.confirmRecovery(async () => true), /寫入/); }
  finally { wait.resolve(); await assert.rejects(writing); rename.mock.restore(); unlink.mock.restore(); }
  assert.equal((await stores[0].runGuard()).id, guard.id);
  await first.confirmRecovery();
  assert.equal(await stores[0].runGuard(), null);
  assert.ok(tracked.mock.callCount());
  await assert.rejects(access(temp), { code: "ENOENT" });
  assert.deepEqual(await fsPromises.readFile(target), original);
  const root = path.join(path.dirname(checkout.path), "sdlc-quarantine");
  const files = await fsPromises.readdir(root, {recursive:true});
  const retained = files.find(file => file.endsWith("document.tmp"));
  assert.equal(await fsPromises.readFile(path.join(root, retained), "utf8"), "interrupted draft");
  const manifest = JSON.parse(await fsPromises.readFile(path.join(root, path.dirname(retained), "manifest.json"), "utf8"));
  assert.equal(manifest.runId, guard.id);
  assert.equal(manifest.digest, require("node:crypto").createHash("sha256").update("interrupted draft").digest("hex"));
});

test("T44 T55 legacy documents require explicit consent, revalidation and an untracked regular file", async t => {
  const { first, stores, checkout, state } = await reviewFixture(t, "FAIL");
  const directory = path.join(checkout.path, "bdd-docs", "fixture-task");
  const original = await fsPromises.readFile(path.join(directory, "review.md"));
  const file = path.join(directory, ".symphony-" + randomUUID() + ".tmp");
  await fsPromises.writeFile(file, "previous attempt");
  await first.requestRework(issue.key);
  await assert.rejects(first.runIssue(first.session, issue, new AbortController().signal), /寫入/);
  assert.equal(state.runs, 1);
  assert.deepEqual(await fsPromises.readFile(path.join(directory, "review.md")), original);
  const guard = await stores[0].runGuard();
  assert.ok(guard);
  let tracked = true;
  t.mock.method(Git.prototype, "trackedReports", async (_, names) => new Set(tracked ? names : []));
  await assert.rejects(first.confirmRecovery(async () => true), /追蹤/);
  tracked = false;
  await assert.rejects(first.confirmRecovery(), /確認/);
  await assert.rejects(first.confirmRecovery(async paths => { assert.ok(paths[0].includes(path.basename(file))); return false; }));
  await assert.rejects(first.confirmRecovery(async () => { await fsPromises.writeFile(file, "other"); return true; }), /變更/);
  assert.equal((await stores[0].runGuard()).id, guard.id);
  assert.equal(await fsPromises.readFile(file, "utf8"), "other");
  await first.confirmRecovery(async () => true);
  await assert.rejects(access(file), { code: "ENOENT" });
  assert.equal(await stores[0].runGuard(), null);
  const { LocalArtifacts } = require("../dist/artifacts");
  await new LocalArtifacts(path.join(stores[0].account(first.session.connection), "projects", "8", "sdlc"))
    .save(checkout.path, checkout.baseSha);
});

test("T45 inspection is read only, includes every path and ends on close or replacement", async t => {
  const { first, open, state } = await reviewFixture(t);
  open();
  const files = [{ path: "a.ts", status: "M" }, ...Array.from({ length: 125 }, (_, n) => ({ path: "src/" + n + ".ts", status: "A" }))];
  t.mock.method(first.session.git, "changes", async () => files);
  const create = () => first.previewPublication(issue.key);
  const old = await create();
  for (const file of files) assert.ok(old.summary.includes(JSON.stringify(file.path)));
  assert.match(old.summary, /未開啟 125 個/);
  await first.validatePublicationPreview(old);
  const active = await create();
  await assert.rejects(first.publish(issue.key, old));
  await assert.rejects(first.publish(issue.key, { ...active }));
  await first.validatePublicationPreview(active);
  first.discardPreview(active);
  await assert.rejects(first.publish(issue.key, active));
  assert.deepEqual([state.pushes, state.posts], [0, 0]);
});

test("T46 T56 T47 stale publication previews and concurrent confirmations fail closed", async t => {
  const { first, state, open, record } = await reviewFixture(t);
  open();
  const preview = await first.previewPublication(issue.key);
  const rename = t.mock.method(first.session.client, "verifyIssue", async () => ({ issue, project: { ...project, path: "group/new" } }));
  await assert.rejects(first.publish(issue.key, preview));
  rename.mock.restore();
  const outdated = await first.previewPublication(issue.key);
  record().revision++;
  await assert.rejects(first.publish(issue.key, outdated));
  assert.deepEqual([state.pushes, state.posts], [0, 0]);
  open();
  const current = await first.previewPublication(issue.key);
  const attempts = await Promise.allSettled([first.publish(issue.key, current), first.publish(issue.key, current)]);
  assert.equal(attempts.filter(x => x.status === "fulfilled").length, 1);
  assert.deepEqual([state.pushes, state.posts], [1, 1]);
});

test("T48 T49 T57 a read-only picker survives JSON reloads without granting publication credit", async t => {
  const { first, second } = await reviewFixture(t);
  await second.refresh();
  const session = second.session, original = session.records[issue.key];
  await second.refresh();
  assert.notEqual(session.records[issue.key], original);
  assert.equal(second.reviews.opened(session, issue.key, original, "a.ts").size, 0);
  session.records[issue.key].revision++;
  assert.throws(() => second.reviews.opened(session, issue.key, original));
  await first.releaseManagement();
  await second.claimManagement();
  await second.refresh();
  await assert.rejects(second.previewPublication(issue.key), /差異/);
});

test("T08 FAIL stays reviewable and cannot publish from any entry point", async (t) => {
  const { first, record, open, state, publish } = await reviewFixture(t, "FAIL");
  const model = require("../dist/ui").issueModel(first.view(), issue);
  assert.equal(record().evidence.reviewVerdict, "FAIL");
  assert.ok(model.actions.includes("review") && model.actions.includes("requestRework"));
  assert.ok(!model.actions.includes("publish"));
  open();
  await assert.rejects(publish(), /PASS/);
  assert.deepEqual([state.pushes, state.posts], [0, 0]);
});

test("T09 rework archives FAIL and requires opening the new PASS before publishing", async (t) => {
  const { first, state, run, record, open, publish } = await reviewFixture(t, "FAIL");
  open();
  const prior = record();
  await first.requestRework(issue.key);
  assert.equal(record().job.phase, "queued");
  assert.deepEqual(state.archives, [prior.review.sha]);
  state.verdict = "PASS";
  await run();
  assert.equal(record().history[0].evidence.reviewVerdict, "FAIL");
  assert.notEqual(record().evidence.runId, prior.evidence.runId);
  assert.equal(record().evidence.reviewVerdict, "PASS");
  await assert.rejects(publish(), /差異檔/);
  open();
  assert.equal((await publish()).iid, 7);
  assert.deepEqual([state.pushes, state.posts, record().job.phase], [1, 1, "published"]);
});

test("T10 stale or changed review evidence cannot authorize publication", async (t) => {
  const { record, checkout, open, publish, state } = await reviewFixture(t);
  const { deliveryReceipt, readReview } = require("../dist/delivery");
  const file = await readReview(checkout.path, "fixture-task");
  const old = { passed: true, feature_id: "fixture-task", review: { path: "bdd-docs/fixture-task/review.md", verdict: "PASS" } };
  assert.equal(deliveryReceipt(old, "fixture-task", randomUUID(), file.digest, file).reviewVerdict, "UNKNOWN");
  open();
  await writeSdlcDocument(checkout.path, "fixture-task/review.md", "VERDICT: PASS\n");
  await assert.rejects(publish(), /重新審核/);
  assert.equal(record().evidence.reviewVerdict, "UNKNOWN");
  assert.equal(state.pushes, 0);
});

test("T16 an original PASS has no publication authority without the reviewed tree", async t => {
  const { record, open, publish, state } = await reviewFixture(t);
  assert.equal(record().evidence.treeSha, "e".repeat(40));
  open();
  record().evidence.treeSha = "d".repeat(40);
  await assert.rejects(publish());
  assert.equal(require("../dist/review-service").verdict(record()), "UNKNOWN");
  assert.equal(state.pushes, 0);
});

test("T16 a change between original PASS and capture is reviewed before it can be published", async t => {
  const { first, state, run, record, open, publish, checkout } = await reviewFixture(t,"FAIL");
  assert.equal(state.input, undefined);
  await first.requestRework(issue.key);
  state.verdict = "PASS";
  t.mock.method(first.session.git, "reviewTree", async () => {
    assert.match((await fsPromises.readFile(path.join(checkout.path,"bdd-docs/fixture-task/review.md"),"utf8")),/VERDICT: PASS/);
    state.patch = "+changed-after-original";
    state.tree = "d".repeat(40);
    return state.tree;
  });
  t.mock.method(require("../dist/final-review"), "runFinalReview", async (_, input) => {
    state.input = input;
    return input.diff.includes("changed-after-original") ? {verdict:"FAIL", findings:["unexpected edit"]} : {verdict:"PASS", findings:[]};
  });
  await run();
  assert.equal(state.input.treeSha,"d".repeat(40));
  assert.equal(record().evidence.reviewVerdict,"FAIL");
  open();
  await assert.rejects(publish(), /PASS/);
  assert.equal(state.pushes,0);
});

test("T16 readonly findings survive rework, and a failed final audit never unlocks a draft", async t => {
  const {first, record, state, run, open, publish} = await reviewFixture(t, "PASS", {verdict:"FAIL", findings:["repair missing check"]});
  assert.equal(state.input.treeSha,record().evidence.treeSha);
  assert.equal(state.input.review.sha,record().review.sha);
  assert.equal(state.input.diff,"fixed patch");
  assert.equal(record().evidence.reviewVerdict,"FAIL");
  open();
  await assert.rejects(publish(), /PASS/);
  await first.requestRework(issue.key);
  state.final = new Error("timeout");
  await run();
  assert.match(state.prompt,/repair missing check/);
  assert.equal(record().evidence.reviewVerdict,"UNKNOWN");
  assert.ok(record().review);
  assert.equal(state.pushes,0);
});

test("T19 approval invalidation after POST preserves the query-only state", async t => {
  const { first, record, checkout, state, open, publish } = await reviewFixture(t);
  const client = first.session.client, create = client.createDraft.bind(client);
  t.mock.method(client, "createDraft", async (...args) => {
    const result = await create(...args);
    await writeSdlcDocument(checkout.path, "fixture-task/spec.md", "unapproved");
    return result;
  });
  open();
  await assert.rejects(publish(), /核對發布結果/);
  assert.equal(record().evidence.reviewVerdict,"UNKNOWN");
  assert.equal(record().publicationPending,true);
  await assert.rejects(publish());
  assert.equal((await first.reconcile(issue.key)).iid,7);
  assert.equal(state.posts,1);
});

for (const moment of ["lookup", "push", "marker"]) {
  test("T19 invalidate changed evidence during " + moment + " without posting", async t => {
    const { first, record, checkout, state, open, publish, stores } = await reviewFixture(t);
    const change = () => writeSdlcDocument(checkout.path, "fixture-task/review.md", "stale");
    if (moment === "lookup") t.mock.method(first.session.client, "mergeRequests", async () => { await change(); return []; });
    if (moment === "push") t.mock.method(first.session.git, "push", async () => { state.branch = record().review.sha; await change(); });
    if (moment === "marker") {
      const save = stores[0].saveRecords.bind(stores[0]);
      t.mock.method(stores[0], "saveRecords", async (connection, records) => {
        await save(connection, records);
        if (records[issue.key].publicationPending) await change();
      });
    }
    open();
    await assert.rejects(publish(), /審核/);
    assert.equal(state.posts, 0);
    assert.equal(record().evidence.reviewVerdict, "UNKNOWN");
    assert.ok(!record().publicationPending);
    assert.equal(first.reviews.opened(first.session, issue.key, record()).size, 0);
    if (moment !== "lookup") await assert.rejects(first.requestRework(issue.key), /GitLab/);
  });
}

test("T20 answer persistence failure releases live waiter and reissues the question", async t => {
  const { first, dir, stores } = await fixture(t, true);
  const cwd = path.join(dir, "question", "repo");
  await fsPromises.mkdir(cwd, {recursive:true});
  first.sdlcPayload = "fixture";
  t.mock.method(codex, "findCodex", async () => "fixture");
  t.mock.method(codex, "workflowBody", async () => "");
  t.mock.method(GitLab.prototype, "verifyIssue", async () => ({ project, issue }));
  t.mock.method(Git.prototype, "checkout", async () => ({path:cwd, target:"main", baseSha:"a".repeat(40)}));
  t.mock.method(require("../dist/runtime"), "prepareSdlcRuntime", async () => ({integrity:{}}));
  let delivered = false;
  t.mock.method(require("../dist/sdlc-session"), "runSdlcSession", async (_exe,_cwd,_prompt,_signal,_log,options) => {
    await options.onThread("thread", "analysis");
    await options.onSpecApproval({}, "approve?");
    delivered = true;
  });
  await first.setEnabled(true);
  await until(() => first.pendingInput(issue.key)?.kind === "spec");
  const id = first.pendingInput(issue.key).id;
  const save = stores[0].saveRecords.bind(stores[0]);
  let fail = true;
  t.mock.method(stores[0], "saveRecords", async (...args) => {
    if (fail) { fail = false; throw Error("disk full"); }
    await save(...args);
  });
  await assert.rejects(first.answerInput(issue.key, id, {spec:"批准本次"}), /disk full/);
  await until(() => !first.session.active);
  await first.confirmRecovery();
  assert.equal(delivered, false);
  assert.equal(first.pendingInput(issue.key).id, id);
  assert.equal(first.pendingInput(issue.key).stale, true);
  assert.equal(first.session.records[issue.key].sdlc.pending.groupId, 1);
});

test("T21 T31 orphaned publication remains recoverable after another write fails twice", async t => {
  const { first, record, state, open, publish, stores } = await reviewFixture(t);
  const client = first.session.client, create = client.createDraft.bind(client);
  const save = stores[0].saveRecords.bind(stores[0]);
  let failures = 0;
  t.mock.method(stores[0], "saveRecords", async (...args) => {
    if (failures > 0) { failures--; throw Error("disk full"); }
    await save(...args);
  });
  t.mock.method(client, "createDraft", async (...args) => {
    const result = await create(...args);
    failures = 2;
    await assert.rejects(first.state.move(first.session, "8:3", {type:"start"}), /disk full/);
    return result;
  });
  open();
  await assert.rejects(publish());
  await assert.rejects(first.confirmRecovery(), /disk full/);
  assert.ok(first.view().recovering);
  await first.confirmRecovery();
  assert.equal(record().job.phase, "review");
  assert.equal(record().publicationPending, true);
  await first.reconcile(issue.key);
  assert.equal(state.posts, 1);
});

for (const handoff of [false, true]) {
  test("T30 a different write failing after the marker but before POST can still recover on " + (handoff ? "handoff" : "retry"), async t => {
    const { first, second, record, state, open, publish, stores } = await reviewFixture(t);
    const session = first.session;
    const verify = session.client.verifyIssue.bind(session.client);
    session.records["8:3"] = {job:{phase:"blocked", attempts:1, message:"retry", retryAt:null}};
    let failed = false;
    t.mock.method(session.client, "verifyIssue", async (...args) => {
      if (record().publicationPending && !failed) {
        failed = true;
        const stub = t.mock.method(stores[0],"saveRecords",async () => {throw Error("disk full");});
        await assert.rejects(first.state.move(session,"8:3",{type:"retry"}));
        stub.mock.restore();
      }
      return verify(...args);
    });
    open();
    await assert.rejects(publish());
    assert.equal(state.posts,0);
    if (handoff) {
      await first.releaseManagement();
      await second.claimManagement();
      await second.refresh();
      const recovered = second.session.records[issue.key];
      assert.equal(recovered.job.phase, "review");
      assert.equal(recovered.publicationPending, false);
      assert.equal(state.posts, 0);
      return;
    }
    await first.confirmRecovery();
    assert.equal(record().publicationPending,false);
    open();
    await publish();
    assert.equal(state.posts,1);
  });
}

test("T25 a branch rebuild retains archives without prompting for superseded work", async t => {
  const { first, state, record, run, checkout } = await reviewFixture(t, "FAIL");
  const old = record().review.sha;
  await first.requestRework(issue.key);
  state.verdict = "PASS";
  await run();
  assert.ok(state.prompt?.includes(old));
  const updated = {...project, defaultBranch:"next"};
  t.mock.method(first.session.client, "verifyIssue", async () => ({ project:updated, issue }));
  await first.rebuildReview(issue.key);
  checkout.target = "next";
  await run();
  assert.equal(record().history[0].review.sha, old);
  assert.ok(!state.prompt.includes(old));
  assert.equal(record().activeRework, undefined);
});

test("T28 T29 query-only recovery can outlive assignment and checkout, never project access", async t => {
  const { first, state, record, open, publish } = await reviewFixture(t);
  const {dashboardState, dashboardActionAllowed} = require("../dist/ui");
  state.timeout = true;
  open();
  await assert.rejects(publish());
  first.session.snapshot.issues.clear();
  const model = () => dashboardState(first.view(), []);
  assert.ok(dashboardActionAllowed(model(), "reconcile", issue.key));
  assert.ok(!dashboardActionAllowed(model(), "publish", issue.key));
  first.session.snapshot.projects.clear();
  assert.ok(dashboardActionAllowed(model(), "reconcile", issue.key));
  first.session.snapshot.reconciliationProjects.clear();
  assert.ok(!dashboardActionAllowed(model(), "reconcile", issue.key));
  await assert.rejects(first.reconcile(issue.key));
  first.session.snapshot.reconciliationProjects.set(project.id, project);
  const client = first.session.client;
  t.mock.method(first.session.git, "existing", async () => { throw Error("no checkout"); });
  const account = t.mock.method(client, "user", async () => ({...user,id:17}));
  await assert.rejects(first.reconcile(issue.key));
  account.mock.restore();
  const denied = t.mock.method(client, "verifyReconciliationProject", async () => {throw Error("no access");});
  await assert.rejects(first.reconcile(issue.key), /no access/);
  assert.ok(record().publicationPending);
  denied.mock.restore();
  state.drafts.push(state.draft);
  assert.equal((await first.reconcile(issue.key)).iid, 7);
  assert.deepEqual([state.posts, state.pushes],[1,1]);
});

test("T13 timeout survives ownership changes and reconciliation never posts twice", async (t) => {
  const { first, second, record, open, publish, state } = await reviewFixture(t);
  state.timeout = true;
  open();
  await assert.rejects(publish(), /核對發布結果/);
  assert.equal(record().publicationPending, true);
  await assert.rejects(publish(), /核對/);
  await first.releaseManagement();
  await second.claimManagement();
  await second.refresh();
  await assert.rejects(second.reconcile(issue.key), /核對發布結果/);
  state.drafts.push(state.draft);
  assert.equal((await second.reconcile(issue.key)).iid, 7);
  assert.deepEqual([state.pushes, state.posts], [1, 1]);
});

test("T14 action revisions fence old records, profiles and reconnects", async (t) => {
  const { first } = await fixture(t, true);
  const { actionRevision, currentAction } = require("../dist/ui");
  const old = actionRevision(first.view(), issue.key);
  assert.equal(currentAction(first.view(), "unmarkReady", issue.key, old), true);
  await first.connect(origin, "group", "fixture-token");
  assert.equal(currentAction(first.view(), "unmarkReady", issue.key, old), false);
  const revision = actionRevision(first.view(), issue.key);
  first.session.records[issue.key] = { job: { phase: "queued" }, revision: 1 };
  assert.equal(currentAction(first.view(), "unmarkReady", issue.key, revision), false);
});

test("T15 legacy reviews are read-only until rework, interrupted publishing only reconciles", async (t) => {
  const { first, second, stores } = await fixture(t, true);
  const { issueModel } = require("../dist/ui");
  const legacy = { job: { phase: "review", attempts: 1 }, review: { sha: "a".repeat(40), baseSha: "b".repeat(40), target: "main" } };
  first.session.records[issue.key] = legacy;
  const model = issueModel(first.view(), issue);
  assert.ok(model.actions.includes("review") && model.actions.includes("requestRework"));
  assert.ok(!model.actions.includes("publish"));
  legacy.job.phase = "publishing";
  await stores[0].saveRecords(first.session.connection, first.session.records);
  await first.releaseManagement();
  await second.claimManagement();
  await second.refresh();
  const recovered = issueModel(second.view(), issue);
  assert.ok(recovered.actions.includes("reconcile") && !recovered.actions.includes("publish"));
});

test("overlapping recovery requests cannot overwrite a newly reserved run", async (t) => {
  const { first, stores } = await fixture(t, true);
  const guard = { id: randomUUID(), issue: issue.key, account: accountKey(first.session.connection) };
  await stores[0].saveRunGuard(guard);
  first.recovery = guard;
  first.session.connection.enabled = true;
  const entered = deferred(), finish = deferred();
  const load = stores[0].recordsForAccount.bind(stores[0]);
  const read = t.mock.method(stores[0], "recordsForAccount", async (id) => {
    entered.resolve();
    await finish.promise;
    return load(id);
  });
  let launches = 0;
  t.mock.method(first, "launch", () => { launches++; });
  const pending = first.confirmRecovery();
  await entered.promise;
  try {
    await assert.rejects(first.confirmRecovery(), /正在復原/);
    await first.refresh();
    assert.equal(launches, 0);
  } finally { finish.resolve(); await pending; }
  assert.equal(read.mock.callCount(), 1);
  assert.equal(launches, 1);
});

test("T30 a failed write before POST returns to review after recovery without creating a draft", async (t) => {
  const { first, stores, record, open, state, publish } = await reviewFixture(t);
  const save = stores[0].saveRecords.bind(stores[0]);
  let fail = true;
  t.mock.method(stores[0], "saveRecords", async (connection, records) => {
    if (fail && records[issue.key]?.publicationPending) { fail = false; throw new Error("disk full"); }
    await save(connection, records);
  });
  open();
  await assert.rejects(publish(), /disk full/);
  assert.equal(state.posts, 0);
  await first.confirmRecovery();
  assert.equal(record().job.phase, "review");
  assert.equal(record().publicationPending, false);
  open();
  assert.equal((await publish()).iid, 7);
  assert.deepEqual([state.pushes, state.posts], [1, 1]);
});

test("T30 an authorization error during post-create confirmation keeps publication query-only", async (t) => {
  const { first, record, state, open, publish } = await reviewFixture(t);
  const { GitLabError } = require("../dist/gitlab");
  let deny = true;
  t.mock.method(first.session.client, "branch", async () => {
    if (deny && state.posts) { throw new GitLabError(403, "projects"); }
    return state.branch;
  });
  open();
  await assert.rejects(publish(), /核對發布結果/);
  assert.equal(record().publicationPending, true);
  await assert.rejects(publish(), /核對/);
  deny = false;
  assert.equal((await first.reconcile(issue.key)).iid, 7);
  assert.deepEqual([state.pushes, state.posts], [1, 1]);
});
