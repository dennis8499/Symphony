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
const { GitLab, GitLabError } = require("../dist/gitlab");
const { Git } = require("../dist/git");
const codex = require("../dist/codex");
const { Store, ProfileLock, accountKey, profilePipe, profileEndpoint, profileCandidates } = require("../dist/storage");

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
    t.mock.method(GitLab.prototype, "branch", async () => undefined);
    t.mock.method(GitLab.prototype, "mergeRequests", async () => []);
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

test("group discovery and failed login leave the active connection and its secret untouched", async t => {
  const { first, second, stores, secrets } = await fixture(t, true);
  const previous = first.view();
  const signal = new AbortController().signal;
  const nested = { id: 9, full_path: "group/nested" };
  let lookups = 0;
  const started = deferred();
  t.mock.method(GitLab.prototype, "listGroups", async function (active) {
    lookups++;
    if (lookups === 1) { return []; }
    if (lookups === 2) {
      started.resolve();
      await new Promise(resolve => active.addEventListener("abort", resolve, { once: true }));
      active.throwIfAborted();
    }
    return [nested];
  });
  await assert.rejects(second.listGroups(origin, "new-token", signal), /管理權/);
  const rejectLogin = t.mock.method(GitLab.prototype, "user", async () => { throw new GitLabError(401, "user"); });
  await assert.rejects(first.listGroups(origin, "invalid-token", signal), /HTTP 401/);
  rejectLogin.mock.restore();
  assert.equal(lookups, 0);
  assert.deepEqual(await first.listGroups(origin, "new-token", signal), []);
  const cancel = new AbortController();
  const pending = first.listGroups(origin, "new-token", cancel.signal);
  await started.promise;
  cancel.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(await first.listGroups(origin, "new-token", signal), [nested]);
  t.mock.method(GitLab.prototype, "group", async id => {
    assert.equal(id, nested.id);
    throw new GitLabError(403, "groups");
  });
  await assert.rejects(first.connect(origin, nested.id, "new-token"), /HTTP 403/);
  assert.equal(first.view().sessionId, previous.sessionId);
  assert.equal(first.view().snapshot, previous.snapshot);
  assert.equal(first.view().connecting, false);
  assert.deepEqual(await stores[0].connection(), previous.connection);
  assert.equal(await secrets.get(accountKey(previous.connection)), "fixture-token");
});

test("a failed connection write restores the previous token and session on reconnect", async t => {
  const { first, stores, secrets } = await fixture(t, true);
  const previous = await stores[0].connection();
  const key = accountKey(previous);
  const other = { id: 7, full_path: "group/other" };
  t.mock.method(GitLab.prototype, "group", async () => other);
  t.mock.method(stores[0], "saveConnection", async () => { throw new Error("connection write failed"); });
  await assert.rejects(first.connect(origin, other.id, "replacement-token"), /connection write failed/);
  assert.equal(await secrets.get(key), "fixture-token");
  assert.deepEqual(await stores[0].connection(), previous);
  assert.deepEqual(first.view().connection, previous);
  assert.ok(first.view().hasSession);
  await first.refresh();
  assert.ok(first.view().snapshot);
});

test("HTTP connection and restoration do not require an unrelated TLS CA file", async (t) => {
  const { first, stores, secrets, dir } = await fixture(t, true);
  const settings = () => ({ codex: "", caFile: path.join(dir, "missing-ca.pem"), verifyTls: true });
  first.settings = settings;
  await first.connect("http://gitlab.example.test:8930/gitlab", "group", "fixture-token-local");
  assert.equal(first.view().connection.url, "http://gitlab.example.test:8930/gitlab/");
  assert.equal(first.view().hasSession, true);
  await first.close();
  const reopened = new Controller(stores[0], secrets, settings, () => true, () => {}, () => {});
  t.after(() => reopened.close());
  await reopened.init();
  assert.equal(reopened.view().connection.url, "http://gitlab.example.test:8930/gitlab/");
  assert.equal(reopened.view().hasSession, true);
});

test("HTTPS TLS settings are shared by API and Git and applied on reconnect and restoration", async (t) => {
  const { first, stores, secrets, dir } = await fixture(t, true);
  const config = { codex: "", caFile: path.join(dir, "missing-ca.pem"), verifyTls: false };
  const settings = () => ({ ...config });
  first.settings = settings;
  await first.connect("https://gitlab.example.test/gitlab", "group", "fixture-token-tls");
  assert.equal(first.session.client.tls.verify, false);
  assert.equal(first.session.git.verifyTls, false);
  assert.equal(first.session.git.caFile, undefined);
  config.verifyTls = true;
  assert.equal(first.session.client.tls.verify, false);
  await assert.rejects(first.connect("https://gitlab.example.test/gitlab", "group", "fixture-token-tls"), { code: "ENOENT" });
  assert.equal(first.session.client.tls.verify, false);
  config.caFile = path.join(__dirname, "fixtures", "gitlab-test-cert.pem");
  await first.connect("https://gitlab.example.test/gitlab", "group", "fixture-token-tls");
  assert.deepEqual(first.session.client.tls, { verify: true, caFile: config.caFile });
  assert.equal(first.session.git.verifyTls, true);
  assert.equal(first.session.git.caFile, config.caFile);
  await first.close();
  const reopened = new Controller(stores[0], secrets, settings, () => true, () => {}, () => {});
  t.after(() => reopened.close());
  await reopened.init();
  assert.equal(reopened.view().connection.url, "https://gitlab.example.test/gitlab/");
  assert.deepEqual(reopened.session.client.tls, { verify: true, caFile: config.caFile });
  assert.equal(reopened.session.git.verifyTls, true);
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
    if (!seen.has(port)) { seen.set(port, identity); continue; }
    // Windows may reserve a range of TCP ports. This fixture needs both the collision
    // port and the second profile's fallback to be bindable before simulating Unix.
    const [primary, fallback] = profileCandidates(identity, "owner", "darwin");
    const reservation = await ProfileLock.acquireEndpoint(primary);
    if (!reservation) { continue; }
    try {
      const alternate = await ProfileLock.acquireEndpoint(fallback);
      if (alternate) {
        await alternate.close();
        pair = [seen.get(port), identity];
      }
    } finally { await reservation.close(); }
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

test("a missing control credential still reports the held manager lock", async (t) => {
  const { first, second, secrets } = await fixture(t);
  await first.claimManagement();
  await secrets.delete("symphony.management.control");
  await second.refresh();
  assert.equal(second.view().management, "other");
  await assert.rejects(second.claimManagement(), /此資料夾已由另一個 Symphony 視窗管理/);
  assert.equal(first.view().owner, true);
});

test("an unprobeable held lock is unknown and cannot be claimed", async (t) => {
  const { first, second, secrets } = await fixture(t);
  await first.claimManagement();
  await secrets.delete("symphony.management.control");
  t.mock.method(ProfileLock, "present", async () => undefined);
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
  assert.deepEqual(launched, []);
  assert.equal(first.view().records[issue.key].job.phase, "blocked");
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
  assert.equal(first.view().records[issue.key].job.phase, "blocked");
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

async function reviewFixture(t, skipRun = false) {
  const { first, second, stores, dir } = await fixture(t, true);
  t.mock.method(GitLab.prototype, "verifyReconciliationProject", async () => project);
  const checkout = { id: randomUUID(), path: path.join(dir, "work", "repo"), target: "main", baseSha: "a".repeat(40) };
  await fsPromises.mkdir(checkout.path, { recursive: true });
  const state = { runs: 0, posts: 0, pushes: 0, branch: undefined, drafts: [], timeout: false };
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
  t.mock.method(Git.prototype, "commitTree", async () => state.tree ?? "e".repeat(40));
  t.mock.method(Git.prototype, "restoreReview", async (current, review) => {
    if (state.invalid || current !== checkout || review.treeSha !== "e".repeat(40)) throw Error("invalid review");
    state.restored = review.sha;
  });
  t.mock.method(Git.prototype, "snapshot", async (_, item, author, signal, beforeRef) => {
    const review = { target: checkout.target, baseSha: checkout.baseSha, sha: "c".repeat(40), treeSha: "e".repeat(40),
      checkout: require("../dist/git").checkoutIdentity(checkout) };
    await beforeRef(review);
    if (state.beforeRef) await state.beforeRef();
    return review;
  });
  t.mock.method(Git.prototype, "push", async (_, review) => { state.pushes++; state.branch = review.sha; });
  t.mock.method(codex, "runCodex", async (_exe, cwd, prompt) => {
    state.runs++;
    state.prompt = prompt;
  });
  const run = () => first.runIssue(first.session, issue, new AbortController().signal);
  const record = () => first.view().records[issue.key];
  const open = () => first.reviews.opened(first.session, issue.key, record(), "a.ts");
  const publish = async () => first.publish(issue.key, await first.previewPublication(issue.key));
  if (!skipRun) {
    await run();
    assert.equal(record().job.phase, "review");
  }
  return { first, second, stores, state, record, open, publish, checkout, run };
}

test("T35 failed candidate and recovery writes retain the manual fence", async t => {
  const { first, stores, state, record, run } = await reviewFixture(t, true);
  const store = stores[0], save = store.saveRunGuard.bind(store);
  t.mock.method(store, "saveRunGuard", async guard => {
    if (guard?.snapshot?.review) throw Error("disk full");
    return save(guard);
  });
  await assert.rejects(run(), /disk full/);
  assert.equal(state.runs, 1);
  const failure = t.mock.method(store, "saveRecordsForAccount", async () => { throw Error("disk full"); });
  await assert.rejects(first.confirmRecovery(), /disk full/);
  assert.ok(await store.runGuard());
  failure.mock.restore();
  await first.confirmRecovery();
  assert.equal(record().job.phase, "blocked");
  assert.equal(await store.runGuard(), null);
});

test("T35 stopping during the first failed checkpoint survives a fresh manager without replaying implementation", async t => {
  const { first, second, stores, state } = await reviewFixture(t, true);
  const stop = new AbortController();
  const store = stores[0], save = store.saveRunGuard.bind(store);
  t.mock.method(store, "saveRunGuard", async guard => {
    if (guard?.snapshot && !guard.snapshot.review) {
      stop.abort(new Error("stop"));
      throw Error("disk full");
    }
    return save(guard);
  });
  await assert.rejects(first.runIssue(first.session, issue, stop.signal), /disk full/);
  assert.equal((await store.runGuard()).snapshot, undefined);
  await first.releaseManagement();
  await second.claimManagement();
  await second.confirmRecovery();
  assert.equal(second.session.records[issue.key].job.phase, "blocked");
  assert.equal(state.runs, 1);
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
  assert.equal(open().size, 0, "viewing a diff during the cooldown does not satisfy the next confirmation");
  const until = record().publicationRetryAt;
  t.mock.method(Date, "now", () => until + 1);
  await assert.rejects(first.publish(issue.key, preview));
  await assert.rejects(first.previewPublication(issue.key), /差異檔/);
  assert.deepEqual([state.pushes, state.posts], [0, 0]);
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

test("T19 approval invalidation after POST preserves the query-only state", async t => {
  const { first, record, checkout, state, open, publish } = await reviewFixture(t);
  const client = first.session.client, create = client.createDraft.bind(client);
  t.mock.method(client, "createDraft", async (...args) => {
    const result = await create(...args);
    state.tree = "f".repeat(40);
    return result;
  });
  open();
  await assert.rejects(publish(), /核對發布結果/);
  assert.equal(record().publicationPending,true);
  await assert.rejects(publish());
  assert.equal((await first.reconcile(issue.key)).iid,7);
  assert.equal(state.posts,1);
});

for (const moment of ["lookup", "push", "marker"]) {
  test("T19 invalidate a changed tree during " + moment + " without posting", async t => {
    const { first, record, checkout, state, open, publish, stores } = await reviewFixture(t);
    const change = () => { state.tree = "f".repeat(40); };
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
    await assert.rejects(publish(), /審查/);
    assert.equal(state.posts, 0);
    assert.ok(!record().publicationPending);
    assert.equal(first.reviews.opened(first.session, issue.key, record()).size, 0);
  });
}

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

test("T07 a branch rebuild retains the previous review and starts from the new default branch", async t => {
  const { first, state, record, run, checkout } = await reviewFixture(t);
  const old = record().review.sha;
  const updated = {...project, defaultBranch:"next"};
  t.mock.method(first.session.client, "verifyIssue", async () => ({ project:updated, issue }));
  await first.rebuildReview(issue.key);
  checkout.target = "next";
  checkout.id = "new-checkout";
  await run();
  assert.equal(record().history[0].sha, old);
  assert.ok(!state.prompt.includes(old));
  assert.equal(record().review.target, "next");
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

test("overlapping recovery requests cannot overwrite a newly reserved run", async (t) => {
  const { first, stores } = await fixture(t, true);
  const guard = { id: randomUUID(), issue: issue.key, account: accountKey(first.session.connection) };
  await stores[0].saveRunGuard(guard);
  first.recovery = guard;
  first.session.connection.enabled = true;
  first.session.prefs.projects[issue.projectId]={auto:true};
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

for (const invalid of [false, true]) {
  test("T08 a saved candidate is verified after interruption before ref update, valid=" + !invalid, async t => {
    const { first, state, record, run, stores } = await reviewFixture(t, true);
    state.beforeRef = () => { throw Error("interrupted"); };
    await assert.rejects(run(), /interrupted/);
    const saved = (await stores[0].runGuard()).snapshot.review;
    assert.ok(saved.sha);
    state.invalid = invalid;
    await first.confirmRecovery();
    assert.equal(record().job.phase, invalid ? "blocked" : "review");
    assert.equal(record().review?.sha, invalid ? undefined : saved.sha);
    assert.equal(state.restored, invalid ? undefined : saved.sha);
    assert.equal(await stores[0].runGuard(), null);
    assert.equal(state.runs, 1);
  });
}

test("T08 a completed review survives failure to clear its guard without another turn", async t => {
  const { first, state, record, run, stores } = await reviewFixture(t, true);
  const save = stores[0].saveRunGuard.bind(stores[0]);
  const fail = t.mock.method(stores[0], "saveRunGuard", async guard => {
    if (!guard) throw Error("disk full");
    await save(guard);
  });
  await assert.rejects(run(), /disk full/);
  fail.mock.restore();
  const revision = record().revision;
  await first.confirmRecovery();
  assert.equal(record().job.phase, "review");
  assert.equal(record().revision, revision);
  assert.equal(state.runs, 1);
});

test("T05 a Codex operator request blocks the issue until manual retry", async t => {
  const { first, record, state, run } = await reviewFixture(t, true);
  const stop = t.mock.method(codex, "runCodex", async () => { throw Error("Codex requested operator input or approval."); });
  await run();
  assert.equal(record().job.phase, "blocked");
  assert.ok(!record().review);
  stop.mock.restore();
  await first.retry(issue.key);
  assert.equal(record().job.phase, "queued");
  await run();
  assert.equal(record().job.phase, "review");
  assert.equal(state.runs, 1);
});

test("T08 uncertain Codex shutdown survives a management transfer without replay", async t => {
  const { first, second, run, stores } = await reviewFixture(t, true);
  const runner = t.mock.method(codex, "runCodex", async () => { throw new codex.CodexShutdownUncertainError("uncertain"); });
  await assert.rejects(run(), /uncertain/);
  assert.ok(await stores[0].runGuard());
  await first.releaseManagement();
  await second.claimManagement();
  assert.equal(second.view().recovering, issue.key);
  await second.confirmRecovery();
  assert.equal(second.view().records[issue.key].job.phase, "blocked");
  assert.equal(runner.mock.callCount(), 1);
});

for (const conflict of ["branch", "opened", "merged", "closed"]) {
  test("T11 existing remote " + conflict + " blocks dispatch before checkout and on manual retry", async t => {
    const { first, state, run, record } = await reviewFixture(t, true);
    const checkout = t.mock.method(first.session.git, "checkout", async () => { throw Error("unexpected checkout"); });
    if (conflict === "branch") state.branch = "d".repeat(40);
    else state.drafts.push({ source_project_id: project.id, source_branch: "symphony/3/1", state: conflict });
    await run();
    assert.equal(record().job.phase, "blocked");
    assert.match(record().job.message, /symphony\/3\/1/);
    await first.retry(issue.key);
    await run();
    assert.equal(record().job.phase, "blocked");
    assert.equal(checkout.mock.callCount(), 0);
    assert.equal(state.runs, 0);
  });
}

test("T06 T07 manual publication requires a diff and rejects a changed checkout or tree", async t => {
  const { first, checkout, open, state, record } = await reviewFixture(t);
  const ui = require("../dist/ui").issueModel(first.view(), issue);
  assert.equal(ui.status, "待審查");
  assert.ok(ui.actions.includes("publish"));
  await assert.rejects(first.previewPublication(issue.key), /差異檔/);
  open();
  const preview = await first.previewPublication(issue.key);
  assert.ok(preview.summary.includes(record().review.sha));
  const previous = checkout.id;
  checkout.id = "changed";
  await assert.rejects(first.publish(issue.key, preview), /審查/);
  checkout.id = previous;
  open();
  const second = await first.previewPublication(issue.key);
  state.tree = "f".repeat(40);
  await assert.rejects(first.publish(issue.key, second), /審查/);
  assert.deepEqual([state.posts, state.pushes], [0, 0]);
});

test("T07 publication re-reads checkout metadata immediately before the remote write", async t => {
  const { first, open, publish, checkout, state } = await reviewFixture(t);
  const git = first.session.git;
  let replaced = false;
  t.mock.method(git, "existing", async () => replaced ? { ...checkout, id: randomUUID() } : checkout);
  t.mock.method(git, "push", async (_checkout, _review, _remote, _branch, _header, _signal, beforePush) => {
    replaced = true;
    await beforePush();
    state.pushes++;
  });
  open();
  await assert.rejects(publish(), /審查/);
  assert.equal(replaced, true);
  assert.deepEqual([state.pushes, state.posts], [0, 0]);
});

test("T63 manual queue fills a freed slot while automatic dispatch is off and stopping fences pending work",async t=>{
  const {first}=await fixture(t,true);
  const s=first.workspace();
  const other={...issue,iid:2,key:"8:2"};
  const third={...issue,iid:3,key:"8:3"};
  s.snapshot.issues.set(other.key,other);
  s.snapshot.issues.set(third.key,third);
  s.prefs.max=1;
  const launches=[];
  const start=[deferred(),deferred()];
  const finish=deferred();
  t.mock.method(first,"runIssue",async (session,item,signal)=>{
    launches.push(item.key);
    await first.move(session,item.key,{type:"start"});
    start[launches.length-1]?.resolve();
    if(item.key===issue.key)await finish.promise;
    else if(!signal.aborted)await new Promise(resolve=>signal.addEventListener("abort",resolve,{once:true}));
    await first.move(session,item.key,{type:signal.aborted?"interrupt":"noChanges"});
  });
  assert.equal(s.connection.enabled,false);
  await first.enqueue(issue.key,"main","manual");
  await start[0].promise;
  await first.enqueue(other.key,"main","also manual");
  await first.enqueue(third.key,"main","pending");
  assert.deepEqual(launches,[issue.key]);
  assert.equal(s.records[other.key].job.phase,"queued");
  finish.resolve();
  await start[1].promise;
  await first.setEnabled(false);
  assert.deepEqual(launches,[issue.key,other.key]);
  assert.equal(s.runs.size,0);
  assert.equal(s.records[other.key].job.phase,"paused");
  assert.equal(s.records[third.key].job.phase,"paused");
});
