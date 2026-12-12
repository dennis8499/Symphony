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
  const create = (store) => new Controller(store, secrets, () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {});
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
