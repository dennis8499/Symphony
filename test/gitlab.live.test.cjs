const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { request } = require("node:https");
const { tmpdir } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const path = require("node:path");
const { test } = require("node:test");
const { Git } = require("../dist/git");
const { GitLab, TransientError } = require("../dist/gitlab");
const { publishDraft, queryDraft } = require("../dist/publish");

function fixtureApi(base, ca, token) {
  return (resource, method = "GET", value) => new Promise((resolve, reject) => {
    const url = new URL(`api/v4/${resource}`, base);
    const body = value === undefined ? undefined : JSON.stringify(value);
    const headers = { "Private-Token": token, Accept: "application/json" };
    if (body !== undefined) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = Buffer.byteLength(body); }
    const req = request(url, { ca, method, headers, signal: AbortSignal.timeout(30_000) }, (res) => {
      res.setEncoding("utf8");
      let chunks = "";
      res.on("error", reject);
      res.on("data", (chunk) => { chunks += chunk; });
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode > 299) {
          reject(Object.assign(new Error(`Fixture ${method} ${url.pathname} returned ${res.statusCode}.`), { status: res.statusCode }));
        }
        else {
          try { resolve(JSON.parse(chunks)); } catch { reject(new Error(`Invalid fixture response for ${url.pathname}.`)); }
        }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function waitForAccess(actor, resource) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { return await actor.api(resource); }
    catch (error) {
      // GitLab's Sidekiq worker updates project authorizations after membership and sharing writes.
      if (![403, 404].includes(error.status) || Date.now() >= deadline) { throw error; }
      await delay(1000);
    }
  }
}

// Includes user/project setup plus the additional eligibility checks at each remote write.
test("GitLab CE 16.11.10 honors Group membership and publishes one approved draft under the developer PAT", { timeout: 240_000 }, async (t) => {
  const base = new URL(process.env.SYMPHONY_GITLAB_TEST_URL || "https://localhost:18443/");
  assert.equal(base.protocol, "https:");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname), "Use a disposable loopback GitLab fixture");
  const tokenFile = process.env.SYMPHONY_GITLAB_TEST_ADMIN_FILE;
  const caFile = process.env.SYMPHONY_GITLAB_TEST_CA_FILE;
  assert.ok(tokenFile && caFile, "Set SYMPHONY_GITLAB_TEST_ADMIN_FILE and SYMPHONY_GITLAB_TEST_CA_FILE for the fixture");
  const [adminToken, ca] = await Promise.all([readFile(tokenFile, "utf8"), readFile(caFile, "utf8")]);
  const admin = fixtureApi(base, ca, adminToken.trim());
  assert.match((await admin("version")).version, /^16\.11\.10(?:-ce)?$/);
  const suffix = randomUUID().slice(0, 8);
  const expiry = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);

  async function actor(role) {
    const username = `symphony_${role}_${suffix}`;
    const person = await admin("users", "POST", { username, name: `Symphony ${role}`, email: `${username}@example.test`,
      password: `Fixture-${randomUUID()}-1a!`, skip_confirmation: true });
    const { token } = await admin(`users/${person.id}/personal_access_tokens`, "POST", { name: "Symphony E2E", scopes: ["api"], expires_at: expiry });
    return { person, token, client: new GitLab(base.href, token, ca, undefined, { verify: true, caFile }), api: fixtureApi(base, ca, token) };
  }

  const [developer, reporter] = await Promise.all([actor("dev"), actor("reporter")]);
  const group = await admin("groups", "POST", { name: `Symphony ${suffix}`, path: `symphony-${suffix}`, visibility: "private" });
  const nested = await admin("groups", "POST", { name: "Nested", path: "nested", parent_id: group.id, visibility: "private" });
  const outside = await admin("groups", "POST", { name: `Shared ${suffix}`, path: `shared-${suffix}`, visibility: "private" });
  const unrelated = await admin("groups", "POST", { name: `Public ${suffix}`, path: `public-${suffix}`, visibility: "public" });

  await Promise.all([
    admin(`groups/${group.id}/members`, "POST", { user_id: developer.person.id, access_level: 30 }),
    admin(`groups/${group.id}/members`, "POST", { user_id: reporter.person.id, access_level: 20 }),
  ]);
  const makeProject = (namespace_id, name) => admin("projects", "POST", { namespace_id, name, visibility: "private", initialize_with_readme: true });
  const [direct, child, shared] = await Promise.all([makeProject(group.id, "direct"), makeProject(nested.id, "child"), makeProject(outside.id, "shared")]);
  await admin(`projects/${shared.id}/share`, "POST", { group_id: group.id, group_access: 30 });
  await Promise.all([waitForAccess(developer, `projects/${shared.id}`), waitForAccess(developer, `projects/${child.id}`),
    waitForAccess(reporter, `projects/${direct.id}`)]);
  const createIssue = (project, assignee_id, title, ready) => admin(`projects/${project.id}/issues`, "POST",
    { assignee_ids: [assignee_id], title, labels: ready ? "symphony:ready" : "" });
  const [devIssue, reportIssue, unmarked, sharedIssue] = await Promise.all([
    createIssue(child, developer.person.id, "Ready in subgroup", true),
    createIssue(direct, reporter.person.id, "Reporter issue", true),
    createIssue(direct, developer.person.id, "Visible but not ready", false),
    createIssue(shared, developer.person.id, "Ready in project shared into Group", true),
  ]);
  const signal = new AbortController().signal;
  const sharedAccess = await waitForAccess(developer, `projects/${shared.id}/issues/${sharedIssue.iid}`);
  assert.equal(sharedAccess.project_id, shared.id, "GitLab grants access to the shared project");
  assert.ok(sharedAccess.assignees.some((assignee) => assignee.id === developer.person.id), "The shared issue is assigned to the developer");
  const devUser = await developer.client.user(signal);
  const reportUser = await reporter.client.user(signal);
  const memberships = await developer.client.listGroups(signal);
  assert.ok(memberships.some(entry => entry.id === group.id && entry.full_path === group.full_path));
  assert.ok(memberships.some(entry => entry.id === nested.id && entry.full_path === nested.full_path));
  assert.ok(!memberships.some(entry => entry.id === unrelated.id), "public visibility alone must not grant membership");
  const devSnapshot = await developer.client.snapshot(group.id, devUser.id, signal);
  const reportSnapshot = await reporter.client.snapshot(group.id, reportUser.id, signal);
  assert.deepEqual([...devSnapshot.projects.keys()].sort(), [direct.id, child.id].sort());
  assert.equal(devSnapshot.issues.get(`${direct.id}:${unmarked.iid}`).ready, false);
  assert.equal(devSnapshot.issues.get(`${child.id}:${devIssue.iid}`).ready, true);
  assert.deepEqual([...reportSnapshot.issues.keys()], [`${direct.id}:${reportIssue.iid}`]);
  assert.equal(devSnapshot.issues.size, 2);

  await admin(`projects/${direct.id}/issues/${unmarked.iid}`, "PUT", { labels: "existing" });
  const candidate = await developer.client.verifyIssue(group.id, devUser.id, { projectId: direct.id, iid: unmarked.iid }, signal, false);
  const marked = await developer.client.setReady(devUser.id, candidate.issue, true, signal);
  assert.equal(marked.ready, true);
  assert.ok(marked.labels.includes("existing"));
  assert.ok(marked.labels.includes("symphony:ready"));
  const cleared = await developer.client.setReady(devUser.id, candidate.issue, false, signal);
  assert.equal(cleared.ready, false);
  assert.deepEqual(cleared.labels, ["existing"]);

  const scratch = await mkdtemp(path.join(tmpdir(), "symphony-gitlab-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  async function prepare(actor, user, projectId, iid, root) {
    assert.ok(user.email, "The fixture users have a GitLab commit email");
    const git = new Git(path.join(scratch, user.username), caFile, true);
    await git.init();
    const item = await actor.client.verifyIssue(group.id, user.id, { projectId, iid }, signal);
    const work = await git.checkout(item.issue, item.project, actor.client.repoUrl(item.project), actor.client.gitHeader(), signal, { root });
    if (root) {
      assert.equal(path.relative(root, work.path), path.join(item.project.path, `Issue-${iid}`, "repo"));
      assert.deepEqual(await git.existing(item.issue, work), work);
    }
    await writeFile(path.join(work.path, "symphony-fixture.txt"), `Fixture review for ${user.username}\n`);
    const review = await git.snapshot(work, item.issue, user, signal);
    assert.ok(review, "A review includes the new file");
    const branch = `symphony/${user.id}/${iid}`;
    assert.equal(await actor.client.branch(projectId, branch, signal), undefined);
    assert.deepEqual(await actor.client.mergeRequests(projectId, branch, review.target, signal), []);
    return { git, branch, item, work, review };
  }

  const readOnly = await prepare(reporter, reportUser, direct.id, reportIssue.iid);
  assert.equal(readOnly.item.project.canDispatch,false);
  await assert.rejects(publishDraft(reporter.client, readOnly.git, group.id, reportUser.id, readOnly.item.issue,
    readOnly.work, readOnly.review, signal), /rejected|permission|HTTP 403|Developer/i);
  assert.equal(await reporter.client.branch(direct.id, readOnly.branch, signal), undefined);
  assert.deepEqual(await reporter.client.mergeRequests(direct.id, readOnly.branch, readOnly.review.target, signal), []);

  const approved = await prepare(developer, devUser, child.id, devIssue.iid, await mkdtemp(path.join(scratch, "工作區-")));
  const originalCreate = developer.client.createDraft.bind(developer.client);
  let posts = 0;
  developer.client.createDraft = async (...args) => { posts++; await originalCreate(...args); throw new TransientError("Simulated lost response"); };
  const draft = await publishDraft(developer.client, approved.git, group.id, devUser.id, approved.item.issue,
    approved.work, approved.review, signal);
  const same = await publishDraft(developer.client, approved.git, group.id, devUser.id, approved.item.issue,
    approved.work, approved.review, signal);
  assert.deepEqual(same, draft);
  assert.equal(posts, 1);
  assert.equal(await developer.client.branch(child.id, approved.branch, signal), approved.review.sha);
  const [created, ...duplicates] = await developer.client.mergeRequests(child.id, approved.branch, approved.review.target, signal);
  assert.equal(created.iid, draft.iid);
  assert.equal(created.draft, true);
  assert.equal(created.state, "opened");
  assert.equal(duplicates.length, 0);

  async function assertReadOnly() {
    const snapshot = await developer.client.snapshot(group.id, devUser.id, signal);
    assert.equal(snapshot.projects.has(child.id), false);
    assert.ok(snapshot.reconciliationProjects.has(child.id));
    assert.equal(snapshot.reconciliationProjects.has(shared.id), false);
    await assert.rejects(developer.client.verifyProject(group.id, child.id, signal));
    assert.deepEqual(await queryDraft(developer.client, group.id, devUser.id, child.id, devIssue.iid, approved.review, signal), draft);
    assert.equal(posts, 1);
  }
  await admin(`projects/${child.id}`, "PUT", { issues_access_level: "disabled" });
  await assertReadOnly();
  await admin(`projects/${child.id}`, "PUT", { issues_access_level: "enabled" });
  await admin(`projects/${child.id}/archive`, "POST");
  await assertReadOnly();

  await t.test("T13 dispatch, fixed diff, manual confirmation and one Draft MR through the controller", async t => {
    const { Controller } = require("../dist/controller");
    const { Store } = require("../dist/storage");
    const codex = require("../dist/codex");
    const key = direct.id + ":" + unmarked.iid;
    const branch = "symphony/" + devUser.id + "/" + unmarked.iid;
    const values = new Map();
    const secrets = { get: async k => values.get(k), store: async (k,v) => values.set(k,v), delete: async k => values.delete(k) };
    const app = new Controller(new Store(path.join(scratch, "dispatch")), secrets, () => ({ codex: "", caFile, verifyTls: true }),
      () => true, () => {}, () => {});
    let turns = 0;
    t.mock.method(codex, "findCodex", async () => "fixture");
    t.mock.method(codex, "runCodex", async (_, cwd, prompt) => {
      turns++;
      assert.ok(prompt.includes(unmarked.title) && prompt.includes("GitLab Issue 工作指引"));
      await writeFile(path.join(cwd, "review.txt"), "review me\n");
    });
    try {
      await app.init();
      await app.claimManagement();
      const selected = (await app.listGroups(base.href, developer.token, signal)).find(entry => entry.id === group.id);
      assert.ok(selected);
      await app.connect(base.href, selected.id, developer.token);
      await app.refresh();
      await app.setReady(key, true);
      const scope=app.workspace();
      await app.configure({...scope.prefs,projects:{[direct.id]:{auto:true}}},scope.settingsRevision);
      await app.setEnabled(true);
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline && (!app.view().records[key] || app.view().activeIssue)) await delay(150);
      const record = app.view().records[key];
      assert.equal(record?.job.phase, "review", record?.job.message);
      assert.equal(turns, 1);
      assert.equal(await developer.client.branch(direct.id, branch, signal), undefined);
      assert.deepEqual(await developer.client.mergeRequests(direct.id, branch, record.review.target, signal), []);
      await assert.rejects(app.previewPublication(key), /差異檔/);
      await app.exclusive(key,s=>app.tasks.edit(s,key));
      assert.equal(app.view().records[key].history.at(-1).sha,record.review.sha);
      await writeFile(path.join(record.checkout.path,"review.txt"),"review me after editing\n");
      await app.exclusive(key,s=>app.tasks.capture(s,key));
      const { session, checkout, review } = await app.visibleIssue(key);
      assert.notEqual(review.sha,record.review.sha);
      const transcript=await app.tasks.data(session,key);
      transcript.title="Edited change";
      transcript.description="Reviewed manually";
      await app.tasks.save(session,key);
      assert.match(await session.git.content(checkout, review.sha, "review.txt", signal), /^review me/);
      app.reviews.opened(session, key, app.view().records[key], "review.txt");
      const preview = await app.previewPublication(key);
      assert.ok(preview.summary.includes(review.sha));
      assert.match(preview.summary,/Reviewed manually/);
      assert.equal(await developer.client.branch(direct.id, branch, signal), undefined);
      const result = await app.publish(key, preview);
      assert.equal(app.view().records[key].job.phase, "published");
      await assert.rejects(app.publish(key, preview));
      assert.equal(await developer.client.branch(direct.id, branch, signal), review.sha);
      const items = await developer.client.mergeRequests(direct.id, branch, review.target, signal);
      assert.equal(items.length, 1);
      assert.equal(items[0].iid, result.iid);
      assert.equal(items[0].draft, true);
      assert.match(items[0].title,/Edited change/);
      const scan=await app.tasks.inspect(session,key);
      assert.equal(scan.head,review.sha);
      assert.deepEqual(scan.changes,[]);
      await app.exclusive(key,s=>app.tasks.remove(s,key,"clean",scan));
      assert.ok(app.view().records[key].cleaned);
      await app.exclusive(key,s=>app.tasks.restore(s,key));
      assert.equal((await readFile(path.join(checkout.path,"review.txt"),"utf8")).trim(),"review me after editing");
      assert.equal(turns, 1);
    } finally { await app.close(); }
  });
});
