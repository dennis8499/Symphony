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
    t.mock.method(GitLab.prototype, "user", async () => user);
    t.mock.method(GitLab.prototype, "group", async () => group);
    t.mock.method(GitLab.prototype, "snapshot", async () => ({ group, projects: new Map([[8, project]]), issues: new Map([[issue.key, issue]]) }));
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
  const pending = first.askOperator(session, issue.key, "question", question, undefined, { save: async () => {} },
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

test("a failed state write keeps the owner until the write can be retried", async (t) => {
  const { first, second } = await fixture(t, true);
  let fail = true;
  const original = fsPromises.rename;
  t.mock.method(fsPromises, "rename", async (source, target) => {
    if (fail && String(target).endsWith("connection.json")) { throw Object.assign(new Error("simulated write failure"), { code: "EACCES" }); }
    return original(source, target);
  });
  await assert.rejects(first.setEnabled(true), /simulated write failure/);
  await assert.rejects(second.claimManagement());
  assert.equal(first.view().owner, true);
  assert.equal(second.view().owner, false);
  fail = false;
  assert.equal((await second.claimManagement()).kind, "acquired");
  assert.equal(second.view().connection.enabled, true);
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
  stop.abort(new Error("restart"));
  await running;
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
  t.mock.method(first, "launch", (_session, selected, resume) => { launch = { selected, resume }; });
  assert.equal(first.pendingInput(issue.key).restartRequired, true);
  await first.answerInput(issue.key, "old");
  assert.equal(launch.selected.key, issue.key);
  assert.equal(launch.resume, false);
  assert.equal(first.session.records[issue.key].job.phase, "queued");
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

test("a waiting SDLC issue outside the current snapshot still blocks dispatch", async (t) => {
  const { first } = await fixture(t, true);
  first.session.records["99:2"] = { job: { phase: "waitingForInput", attempts: 1, retryAt: null, message: null } };
  t.mock.method(GitLab.prototype, "inspectAssignedIssue", async () => ({
    project: { ...project, id: 99, path: "other/repo" }, issue: { ...issue, key: "99:2", projectId: 99, iid: 2 },
  }));
  let launched = 0;
  t.mock.method(first, "launch", () => { launched++; });
  await first.setEnabled(true);
  assert.equal(launched, 0);
  assert.ok(first.view().snapshot.issues.has("99:2"));
});

test("an ineligible waiting issue is stopped and no longer blocks the queue", async (t) => {
  const { first } = await fixture(t, true);
  const session = first.session;
  const waitingKey = "99:2";
  session.records[waitingKey] = { job: { phase: "waitingForInput", attempts: 1, retryAt: null, message: null },
    sdlc: { runtime: {}, pending: { id: "old", kind: "question" } } };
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
