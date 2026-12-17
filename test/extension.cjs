const assert = require("node:assert/strict");
const { writeFile } = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");

async function inspectLargeSnapshot(fromExtension) {
  const { IssueTree } = fromExtension("extension");
  const { Dashboard } = fromExtension("dashboard");
  const group = { id: 1, full_path: "team" };
  const project = { id: 7, path: "team/example" };
  const issues = new Map();
  for (let iid = 1001; iid > 0; iid--) {
    const key = "7:" + iid;
    issues.set(key, { key, projectId: 7, iid, title: "Example " + iid, ready: false });
  }
  const snapshot = { group, projects: new Map([[7, project]]), issues, reconciliationProjects: new Map() };
  const view = { sessionId: "a", hasSession: true, owner: true, management: "owner", trusted: true, busyIssues: [],
    connection: { group, url: "https://gitlab.example.test/", user: { username: "dev" } }, snapshot, records: {} };
  const tree = new IssueTree(() => view, text => text);
  const dashboard = new Dashboard({}, () => view, () => [], text => text);
  const sent = [];
  const panel = { visible: true, dispose() {}, webview: { postMessage(message) { sent.push(message); } } };
  dashboard.panel = panel;
  const tick = () => new Promise(resolve => setImmediate(resolve));
  try {
    tree.refresh();
    const repo = tree.getChildren().find(item => item.kind === "project");
    assert.equal(tree.getTreeItem(repo).collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    tree.setExpanded(repo, true);
    tree.refresh();
    assert.equal(tree.getTreeItem(repo).collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
    assert.equal(tree.getChildren(repo)[0].issue.iid, 1);
    assert.equal(tree.getChildren(repo).at(-1).issue.iid, 1001);
    dashboard.update();
    dashboard.update();
    await tick();
    assert.equal(sent.length, 1);
    const first = sent[0].state;
    assert.equal(first.issues.length, 50);
    const filter = { type: "filter", revision: first.revision, query: "", page: 21, pendingPage: 1 };
    for (const invalid of [{ query: "x".repeat(257) }, { page: 1.5 }, { pendingPage: -1 }, { revision: "stale" }]) {
      await dashboard.receive(panel, { ...filter, ...invalid });
      await tick();
      assert.equal(sent.at(-1).state.page, 1);
    }
    await dashboard.receive(panel, filter);
    await tick();
    assert.equal(sent.at(-1).state.issues.length, 1);
    await dashboard.receive(panel, { ...filter, query: "#1001" });
    await tick();
    assert.equal(sent.at(-1).state.page, 1);
    assert.equal(sent.at(-1).state.issues[0].key, "7:1001");
    dashboard.updateEvents();
    await tick();
    assert.equal(sent.at(-1).type, "events");
    view.sessionId = "b";
    tree.refresh();
    assert.equal(tree.getTreeItem(repo).collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    await dashboard.receive(panel, filter);
    await tick();
    assert.equal(sent.at(-1).state.query, "");
    assert.equal(sent.at(-1).state.page, 1);
    view.snapshot = { ...snapshot, issues: new Map([...issues].slice(0, 1000)) };
    assert.equal(tree.getTreeItem(repo).collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
  } finally { tree.dispose(); dashboard.dispose(); }
}

async function inspectGroupPicker(store) {
  const { showWarningMessage, showInputBox, createQuickPick, showInformationMessage, showErrorMessage } = vscode.window;
  const prompts = [], requests = [];
  const token = "fixture-token";
  let inputToken = token, info, error;
  const nested = { id: 9, full_path: "team/backend" };
  let groups = [{ id: 1, full_path: "team" }, nested];
  const server = require("node:http").createServer((req, res) => {
    const resource = req.url.split("?")[0];
    requests.push(resource);
    if (req.headers["private-token"] !== token) { res.writeHead(401).end(); return; }
    const data = {
      "/api/v4/user": { id: 3, username: "dev", name: "Developer" },
      "/api/v4/groups": groups,
      "/api/v4/groups/9": nested,
      "/api/v4/groups/9/projects": [],
    }[resource];
    res.writeHead(data ? 200 : 404, { "Content-Type": "application/json" }).end(JSON.stringify(data));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  let picker;
  const waitFor = async predicate => {
    const deadline = Date.now() + 5000;
    while (!predicate() && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 25)); }
    assert.ok(predicate(), "expected the native GitLab group picker to update");
  };
  try {
    vscode.window.showWarningMessage=async (message,opts,choice)=>{assert.match(message,/HTTP/);assert.ok(opts.modal);return choice;};
    // Keep the native picker and the command. Supply test credentials without using the clipboard.
    vscode.window.showInputBox = async options => {
      prompts.push(options);
      return options.password ? inputToken : url;
    };
    vscode.window.createQuickPick = () => (picker = createQuickPick());
    vscode.window.showInformationMessage = async message => { info = message; };
    vscode.window.showErrorMessage = async message => { error = message; };
    const login = vscode.commands.executeCommand("symphony.connect");
    await waitFor(() => picker?.activeItems[0]?.id === 1);
    assert.deepEqual(prompts.map(options => Boolean(options.password)), [false, true]);
    assert.deepEqual(requests, ["/api/v4/user", "/api/v4/groups"]);
    assert.equal(await store.connection(), null);
    assert.deepEqual(picker.items.map(item => item.label), ["team", "team/backend"]);
    picker.value = "backend";
    await waitFor(() => picker.activeItems[0]?.id === 9);
    await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
    await waitFor(() => requests.includes("/api/v4/groups/9/projects"));
    assert.notEqual(await login, false);
    const settingsTabs=()=>vscode.window.tabGroups.all.flatMap(group=>group.tabs).filter(tab=>tab.input instanceof vscode.TabInputWebview&&tab.input.viewType.endsWith("symphony.settings"));
    await vscode.commands.executeCommand("symphony.workspaceSettings");
    await waitFor(()=>settingsTabs().length===1);
    await vscode.commands.executeCommand("symphony.templates");
    assert.equal(settingsTabs().length,1);
    await vscode.window.tabGroups.close(settingsTabs());
    const previous = await store.connection();
    assert.deepEqual(previous.group, nested);
    assert.ok(!JSON.stringify(previous).includes(token));
    groups = [nested];
    picker = undefined;
    const cancelled = vscode.commands.executeCommand("symphony.connect");
    await waitFor(() => picker?.activeItems[0]?.id === 9);
    assert.equal(prompts[2].value, url);
    assert.equal(picker.items.length, 1);
    picker.hide();
    assert.notEqual(await cancelled, false);
    assert.deepEqual(await store.connection(), previous, "cancelling a single result keeps the original connection");
    groups = [];
    await vscode.commands.executeCommand("symphony.connect");
    assert.match(info, /尚未加入任何 GitLab 群組/);
    assert.equal(error, undefined);
    inputToken = "invalid-fixture-token";
    assert.equal(await vscode.commands.executeCommand("symphony.connect"), false);
    assert.match(error, /401.*個人存取權杖/);
    assert.ok(!error.includes(inputToken));
    assert.equal(requests.at(-1), "/api/v4/user");
    assert.deepEqual(await store.connection(), previous, "empty results and invalid credentials do not replace the connection");
  } finally {
    picker?.dispose();
    Object.assign(vscode.window, { showWarningMessage,showInputBox, createQuickPick, showInformationMessage, showErrorMessage });
    await new Promise(resolve => server.close(resolve));
    if (await store.connection()) { await vscode.commands.executeCommand("symphony.disconnect"); }
  }
}

async function inspectPublication(extension) {
  // VS Code and the test loader can spell the same Windows drive letter differently.
  const fromExtension = name => {
    const id = path.join(extension.extensionPath, "dist", name + ".js").toLowerCase();
    const loaded = Object.keys(require.cache).find(file => file.toLowerCase() === id);
    assert.ok(loaded, "expected the activated extension to have loaded " + name);
    return require.cache[loaded].exports;
  };
  await inspectLargeSnapshot(fromExtension);
  const { Controller } = fromExtension("controller");
  const { actionRevision } = fromExtension("ui");
  const { checkoutIdentity } = fromExtension("git");
  const issue = { key: "8:1", projectId: 8, iid: 1, title: "Preview", ready: true };
  const project = { id: 8, path: "group/repo", defaultBranch: "main" };
  const review = { id: "fixture", target: "main", sha: "a".repeat(40), baseSha: "b".repeat(40) };
  review.treeSha = "c".repeat(40);
  review.checkout = checkoutIdentity(review);
  const record = { review, revision: 4, job: {phase:"review"} };
  const group = { id: 1, full_path: "group" };
  const connection = { user: {id: 3, username: "dev"}, group, url: "https://gitlab.example.test/" };
  const snapshot = { group, projects: new Map([[8, project]]), issues: new Map([[issue.key, issue]]) };
  const files = Array.from({length: 126}, (_, n) => ({path: "src/" + n + ".ts", status: "M"}));
  const session = { id: "fixture", managing: true, connection, records: { [issue.key]: record }, snapshot,
    lifetime: new AbortController(), git: { changes: async () => files, commitTree: async () => review.treeSha } };
  const view = { sessionId: session.id, connection, owner: true, hasSession: true, trusted: true,
    busyIssues: [], records: session.records, snapshot };
  // Use the actual editor, provider, commands and summary. No network or publication is possible in this fixture.
  const proto = Controller.prototype;
  const saved = {};
  let writes = 0, validations = 0, lastDiagnostic, requested = false;
  const overrides = {
    workspace() { return session; },
    view() { return view; },
    redact(message) { lastDiagnostic ??= message; return message; },
    async visibleIssue() {
      this.reviews.opened(session, issue.key, record, files[0].path);
      return { session, project, issue, review };
    },
    async previewPublication() {
      requested = true;
      this.reviews.opened(session, issue.key, record, files[0].path);
      return this.reviews.preview(session, review, issue, project);
    },
    async validatePublicationPreview() { validations++; throw Error("stale fixture"); },
    async publish() { writes++; throw Error("unexpected publication"); },
  };
  try {
    for (const [name, method] of Object.entries(overrides)) { saved[name] = proto[name]; proto[name] = method; }
    const entry = { kind:"issue", issue, revision:actionRevision(view, issue.key) };
    assert.equal(fromExtension("ui").currentAction(view, "publish", issue.key, entry.revision), true);
    const result = await vscode.commands.executeCommand("symphony.publish", entry);
    assert.notEqual(result, false, `Preview command failed (requested=${requested}): ${lastDiagnostic}`);
    const until = Date.now() + 5000;
    while (!vscode.window.activeTextEditor && Date.now() < until) { await new Promise(resolve => setTimeout(resolve, 50)); }
    const editor = vscode.window.activeTextEditor;
    assert.equal(editor?.document.uri.scheme, "symphony-review");
    assert.equal(editor.document.uri.path, "/publish-summary.txt");
    assert.match(editor.document.getText(), /未開啟 125 個/);
    // Target this editor explicitly. A global cursor command can go to a startup view instead.
    const last = editor.document.lineAt(editor.document.lineCount - 1);
    assert.match(last.text, /src\/125\.ts/);
    editor.revealRange(last.range, vscode.TextEditorRevealType.InCenter);
    const visible = () => editor.visibleRanges.some(range => range.contains(last.range.start));
    const deadline = Date.now() + 5000;
    while (!visible() && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 50)); }
    assert.ok(visible(), "the last file in the summary is visible after scrolling");
    assert.equal(validations, 0);
    assert.equal(await vscode.commands.executeCommand("symphony.confirmPublish"), false);
    assert.equal(validations, 1);
    assert.equal(writes, 0);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    const fs=require("node:fs/promises");
    const dir=await fs.realpath(await fs.mkdtemp(path.join(process.env.SYMPHONY_EXTENSION_TEST_PROFILE,"editor-")));
    const name="測試.txt",target=path.join(dir,name),codec=fromExtension("encoding");
    await fs.writeFile(target,codec.encode("繁體中文\r\n第二行","utf16le",true));
    session.prefs=fromExtension("workflow").defaults();
    session.runs=new Map();
    session.conversations=new Map([[issue.key,{messages:[]}]]);
    session.busyIssues=new Set();
    record.checkout={path:dir,id:"fixture"};
    record.job.phase="editing";
    session.git.existing=async()=>record.checkout;
    const ref={kind:"issue",issue,revision:actionRevision(view,issue.key)};
    await vscode.commands.executeCommand("symphony.task",ref);
    const tasks=()=>vscode.window.tabGroups.all.flatMap(group=>group.tabs).filter(tab=>tab.input instanceof vscode.TabInputWebview&&tab.input.viewType.endsWith("symphony.task"));
    for(let n=0;n<100&&!tasks().length;n++)await new Promise(r=>setTimeout(r,30));
    assert.equal(tasks().length,1);
    await vscode.commands.executeCommand("symphony.task",ref);
    assert.equal(tasks().length,1);
    await vscode.window.tabGroups.close(tasks());
    const pick=vscode.window.showQuickPick;
    try {
      vscode.window.showQuickPick=async rows=>rows.find(r=>r.name===name);
      assert.notEqual(await vscode.commands.executeCommand("symphony.browse",ref),false);
    } finally {vscode.window.showQuickPick=pick;}
    const active=vscode.window.activeTextEditor;
    assert.equal(active.document.uri.scheme,"symphony-edit");
    assert.equal(active.document.getText(),"繁體中文\r\n第二行");
    await active.edit(e=>e.insert(new vscode.Position(0,0),"新增"));
    assert.ok(await active.document.save());
    assert.deepEqual(await fs.readFile(target),codec.encode("新增繁體中文\r\n第二行","utf16le",true));
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
  } finally { Object.assign(proto, saved); }
}

exports.run = async () => {
  const extension = vscode.extensions.getExtension("symphony-local.symphony-gitlab");
  assert.ok(extension, "Symphony is available to the desktop Extension Host");
  const start = performance.now();
  const alreadyActive = extension.isActive;
  await extension.activate();
  console.log("Symphony activation", { alreadyActive, ms: performance.now() - start });
  assert.equal(extension.isActive, true);
  const commands = await vscode.commands.getCommands();
  assert.ok(commands.includes("symphony.connect"));
  assert.ok(commands.includes("symphony.review"));
  assert.ok(commands.includes("symphony.rebuild"));
  assert.ok(commands.includes("symphony.publish"));
  assert.ok(commands.includes("symphony.confirmPublish"));
  for (const menu of ["editor/title", "commandPalette"]) {
    const action = extension.packageJSON.contributes.menus[menu].find(item => item.command === "symphony.confirmPublish");
    assert.match(action.when, /resourceScheme == symphony-review/);
    assert.match(action.when, /resourceFilename == publish-summary.txt/);
  }
  assert.equal(await vscode.commands.executeCommand("symphony.confirmPublish"), false, "no confirmation outside a live summary");
  assert.ok(commands.includes("symphony.reconcile"));
  assert.ok(commands.includes("symphony.dashboard"));
  for (const name of ["symphony.selectExecutionRoot", "symphony.resetExecutionRoot"]) {
    assert.ok(commands.includes(name));
    assert.ok(extension.packageJSON.contributes.menus["view/title"].some(item => item.command === name));
  }
  assert.notEqual(await vscode.commands.executeCommand("symphony.resetExecutionRoot"), false);
  assert.ok(commands.includes("symphony.markReady"));
  assert.ok(commands.includes("symphony.unmarkReady"));
  assert.ok(commands.includes("symphony.claimManagement"));
  assert.ok(commands.includes("symphony.checkManagement"));
  assert.ok(commands.includes("symphony.releaseManagement"));
  assert.ok(commands.includes("symphony.confirmRecovery"));
  for (const name of ["answerInput", "configureSdlcAgent", "sdlcDiagnostics", "requestRework", "storage", "configureMcp"]) {
    assert.equal(commands.includes("symphony." + name), false, name);
  }
  const settings = extension.packageJSON.contributes.configuration.properties;
  assert.deepEqual(Object.keys(settings).sort(), ["symphony.codexExecutable", "symphony.gitlabCaFile", "symphony.gitlabVerifyTls"]);
  assert.equal(settings["symphony.gitlabVerifyTls"].default, false);
  assert.equal(settings["symphony.gitlabVerifyTls"].scope, "application");
  const { ProfileLock, Store } = require("../dist/storage");
  const storage = path.join(process.env.SYMPHONY_EXTENSION_TEST_PROFILE, "User", "globalStorage", "symphony-local.symphony-gitlab");
  const freeAtStartup = await ProfileLock.acquire(storage);
  assert.ok(freeAtStartup, "activation does not automatically claim management");
  await freeAtStartup.close();
  await vscode.commands.executeCommand("symphony.claimManagement");
  assert.equal(await ProfileLock.acquire(storage), undefined, "the command claims management");
  await inspectGroupPicker(new Store(storage));
  await inspectPublication(extension);
  await vscode.commands.executeCommand("symphony.releaseManagement");
  const freeAfterRelease = await ProfileLock.acquire(storage);
  assert.ok(freeAfterRelease, "the command releases management");
  await freeAfterRelease.close();
  assert.ok(extension.packageJSON.contributes.viewsContainers.activitybar.some((view) => view.id === "symphony"));
  assert.ok(extension.packageJSON.contributes.views.symphony.some((view) => view.id === "symphony.issues"));
  const welcome = extension.packageJSON.contributes.viewsWelcome;
  for (const state of ["available", "other", "unknown", "waiting", "initializing"]) {
    assert.ok(welcome.some((entry) => entry.when.includes(`symphony.management == ${state}`)), `${state} has a distinct welcome state`);
  }
  assert.ok(welcome.some((entry) => entry.when.includes("symphony.recovering") && entry.contents.includes("symphony.confirmRecovery")));
  const { planTick } = require("../dist/core");
  assert.deepEqual(planTick([{ key: "4:10", ready: true, createdAt: "2026-01-01" }], true, undefined, 1), { stop: false, next: "4:10" });
  await vscode.commands.executeCommand("symphony.refresh");
  await vscode.commands.executeCommand("symphony.dashboard");
  await vscode.commands.executeCommand("symphony.dashboard");
  const dashboards = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs)
    .filter((tab) => tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("symphony.dashboard"));
  const deadline = Date.now() + 5000;
  while (dashboards().length === 0 && Date.now() < deadline) { await new Promise((resolve) => setTimeout(resolve, 50)); }
  assert.equal(dashboards().length, 1, "reopening the dashboard reuses the existing panel");
  await vscode.window.tabGroups.close(dashboards()[0]);
  await vscode.commands.executeCommand("symphony.dashboard");
  const reopenDeadline = Date.now() + 5000;
  while (dashboards().length === 0 && Date.now() < reopenDeadline) { await new Promise((resolve) => setTimeout(resolve, 50)); }
  assert.equal(dashboards().length, 1, "a closed dashboard can be opened again");
  await writeFile(process.env.SYMPHONY_EXTENSION_TEST_RESULT, "passed");
  console.log("PASS: VS Code activated Symphony, registered commands and ran its TypeScript scheduler.");
};
