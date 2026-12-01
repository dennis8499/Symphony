const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const { RunManager } = require('../out/runner');
const { RunStore } = require('../out/runStore');
const { alternateToken, fixtureResponse, gid, issues, projectBoard, token } = require('./gitlab-fixture.cjs');

const site = 'http://gitlab.example.test:8929/gitlab';
const workspaceKey = 'gitlab-group-workspace';
const prefix = 'symphonyGitLabBoard.';
const titles = {
  address: 'GitLab 站台網址（HTTP 或 HTTPS）', password: '具 api 範圍的 GitLab Personal Access Token', auth: 'GitLab PAT',
  group: '選擇 GitLab Group', board: '選擇 Issue Board', ready: '選擇待辦欄位', progress: '選擇處理中欄位',
  review: '選擇待人工審查欄位', mr: '選擇 Merge Request',
};
const legacy = {
  baseUrl: site, projectId: 22, projectPath: 'team/first', userId: 5, board: projectBoard(22),
  ready: gid('List', 13), progress: gid('List', 14), review: gid('List', 15), secretKey: 'legacy-pat',
};
const boardKey = (project, user = 5, base = site) => JSON.stringify([base, user, project]);
const prefKey = (group, user = 5) => 'gitlab-group-work/' + JSON.stringify([site, user, group]);
const disposable = { dispose() {} };

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function until(check) {
  for (let tries = 0; tries < 30; tries++) {
    if (check()) return;
    await new Promise(setImmediate);
  }
  assert.fail('Expected extension state did not arrive');
}

function environment(t) {
  if (process.platform !== 'win32') {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    t.after(() => Object.defineProperty(process, 'platform', platform));
  }
  const server = { requests: [], starts: [], actions: [], storedRuns: new Map() };
  t.mock.method(RunStore.prototype, 'lock', async () => async () => {});
  t.mock.method(RunStore.prototype, 'get', async id => server.storedRuns.get(id));
  t.mock.method(RunManager.prototype, 'recover', async () => {});
  t.mock.method(RunManager.prototype, 'start', async function (context, issue) {
    server.starts.push({ settings: context.settings, issue });
    if (server.simulateMove) this.issueChanged();
    return { status: 'waiting' };
  });
  t.mock.method(RunManager.prototype, 'retry', async (context, id) => { server.actions.push({ method: 'retry', settings: context.settings, id }); });
  t.mock.method(RunManager.prototype, 'act', async (context, id, revision, action) => {
    server.actions.push({ method: 'act', settings: context.settings, id, revision, action });
  });
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    const request = {
      route: url.pathname.slice(url.pathname.lastIndexOf('/api/')), url, options,
      pat: options.headers['PRIVATE-TOKEN'] ?? options.headers.Authorization?.slice(7),
      graphql: options.body ? JSON.parse(options.body) : undefined,
    };
    server.requests.push(request);
    return (await server.intercept?.(request)) ?? fixtureResponse(input, options);
  });
  return server;
}

function fakeUri(value) { return { toString: () => value }; }

async function openWorkspace({ state = new Map(), secrets = new Map() } = {}) {
  const commands = new Map(), trees = new Map(), subscriptions = [];
  const host = { state, secrets, errors: [], info: [], opened: [], inputs: [], picks: [], choice: {}, messages: [], contexts: new Map() };
  const vscode = {
    commands: {
      registerCommand(id, handler) { commands.set(id, handler); return disposable; },
      async executeCommand(command, key, value) { if (command === 'setContext') host.contexts.set(key, value); },
    },
    env: { async openExternal(uri) { host.opened.push(uri); return true; } },
    Uri: {
      parse: uri => uri,
      from: ({ scheme, path }) => fakeUri(scheme + ':' + path),
      joinPath: (folder, name) => fakeUri(folder.toString() + '/' + name),
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { scheme: 'file' } }],
      registerTextDocumentContentProvider: () => disposable,
      onDidCloseTextDocument: () => disposable,
      async openTextDocument(uri) { return { uri }; },
      getConfiguration: () => ({ get: (_key, fallback) => fallback }),
    },
    window: {
      createOutputChannel: () => ({ ...disposable, appendLine() {} }),
      createTreeView(id, { treeDataProvider }) {
        const view = { ...disposable, onDidChangeVisibility: () => disposable };
        trees.set(id, treeDataProvider);
        return view;
      },
      createWebviewPanel(_id, _title, _column, options) {
        host.panelOptions = options;
        let receive, dispose, viewState;
        const panel = {
          visible: true,
          webview: {
            cspSource: 'mock-webview-src',
            asWebviewUri: uri => uri,
            onDidReceiveMessage(listener) { receive = listener; return disposable; },
            async postMessage(message) {
              host.view = structuredClone(message);
              host.messages.push(host.view);
              return true;
            },
          },
          reveal() { if (!this.visible) this.setVisible(true); },
          setVisible(visible) { this.visible = visible; viewState?.({ webviewPanel: this }); },
          onDidChangeViewState(listener) { viewState = listener; return disposable; },
          onDidDispose(listener) { dispose = listener; return disposable; },
          dispose() { dispose?.(); },
          send(message) { return receive(message); },
        };
        host.panel = panel;
        return panel;
      },
      async showTextDocument() {},
      async showErrorMessage(message) { host.errors.push(message); },
      async showWarningMessage(message) { host.info.push(message); },
      async showInformationMessage(message) { host.info.push(message); },
      async showInputBox({ title, password }) {
        host.inputs.push({ title, password });
        if (host.choice.cancelAt === title) return;
        if (title === titles.address) return host.choice.address ?? site;
        if (title === titles.password) return host.choice.pat ?? token;
        throw new Error('Unexpected input ' + title);
      },
      async showQuickPick(items, { title }) {
        const choices = await items;
        host.picks.push({ title, choices });
        const intercepted = await host.beforePick?.(title, choices);
        if (intercepted) return intercepted;
        if (host.choice.cancelAt === title) return;
        const labels = {
          [titles.auth]: host.choice.replacePat ? '輸入新 PAT' : '沿用已儲存 PAT',
          [titles.group]: host.choice.group ?? 'team', [titles.board]: host.choice.board ?? 'Development',
          [titles.ready]: 'Open', [titles.progress]: 'Doing', [titles.review]: 'Review',
          [titles.mr]: host.choice.mr ?? '!7 Fork contribution',
        };
        if (title.startsWith('#')) return choices[0];
        return choices.find(item => (typeof item === 'string' ? item : item.label) === labels[title]);
      },
      async withProgress(_options, task) {
        let cancel;
        const cancellation = { isCancellationRequested: false, onCancellationRequested(listener) { cancel = listener; return disposable; } };
        host.cancelRead = () => { cancellation.isCancellationRequested = true; cancel?.(); };
        return task({}, cancellation);
      },
    },
    EventEmitter: class {
      listeners = new Set();
      event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
      fire(value) { for (const listener of this.listeners) listener(value); }
      dispose() { this.listeners.clear(); }
    },
    TreeItem: class { constructor(label) { this.label = typeof label === 'string' ? label : label.label; } },
    TreeItemCollapsibleState: { Collapsed: 1, Expanded: 2, None: 0 },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    ViewColumn: { Active: -1 },
    ProgressLocation: { Notification: 15 },
  };
  const load = Module._load;
  Module._load = function(request, ...args) { return request === 'vscode' ? vscode : load.call(this, request, ...args); };
  let extension;
  try {
    for (const module of ['extension', 'workItems', 'workbench']) delete require.cache[require.resolve('../out/' + module)];
    extension = require('../out/extension');
  } finally {
    Module._load = load;
  }
  await extension.activate({
    subscriptions, extensionUri: fakeUri('file:///fixture-extension'), storageUri: { scheme: 'file', fsPath: 'fixture-workspace' },
    globalState: { get() {} },
    workspaceState: {
      get: key => state.get(key),
      async update(key, value) {
        if (value === undefined) state.delete(key);
        else state.set(key, structuredClone(value));
        await host.afterUpdate?.(key, value);
      },
    },
    secrets: {
      async get(key) {
        const value = secrets.get(key);
        await host.beforeSecretGet?.(key);
        return value;
      },
      async store(key, value) { secrets.set(key, value); },
      async delete(key) { secrets.delete(key); },
    },
  });
  host.call = (command, ...args) => commands.get(prefix + command)(...args);
  host.tree = trees.get(prefix + 'issues');
  host.nodes = async (kind = 'issue') => {
    const root = (await host.tree.getChildren()).find(node => node.section === kind);
    return root ? host.tree.getChildren(root) : [];
  };
  host.rows = async kind => (await host.nodes(kind)).filter(node => node.kind === 'item');
  host.openPanel = async () => {
    await host.call('openWorkbench');
    await host.panel.send({ type: 'ready' });
  };
  host.send = (type, payload = {}) => host.panel.send({
    type, revision: host.view.revision, groupRevision: host.view.groupRevision, ...payload,
  });
  host.filter = (name, value) => host.send('filter', { name, value });
  host.select = (key, preview = false) => host.send('select', { key, preview });
  host.action = type => host.send(type, { selection: host.view.selection.revision });
  host.close = async () => {
    await extension.deactivate();
    for (const subscription of subscriptions) subscription.dispose();
  };
  return host;
}

async function connect(host, group = 'team') {
  await host.call('configure');
  host.choice.group = group;
  await host.call('selectGroup');
}

function legacyWorkspace(group) {
  return {
    state: new Map([['gitlab-board', { ...legacy, group }]]),
    secrets: new Map([[legacy.secretKey, token]]),
  };
}

function runRecord(settings, status = 'waiting') {
  return {
    id: 'fixture-run', iid: 42, title: 'Historical rollout', status, phase: 'enter', settings, revision: 'known',
    workflow: { state: 'phaseReview', phaseIndex: 0, path: 'WORKFLOW.md', plans: [], events: [] }, log: [],
  };
}

test('connecting GitLab allows Group browsing before any project board is configured', async t => {
  const server = environment(t);
  const host = await openWorkspace();
  await host.call('configure');
  assert.deepEqual(server.requests.map(request => request.route), ['/api/v4/personal_access_tokens/self']);
  assert.deepEqual(await host.tree.getChildren(), []);
  assert.equal(host.contexts.get(prefix + 'connected'), true);
  assert.equal(host.contexts.get(prefix + 'groupSelected'), false);
  await host.call('selectGroup');
  assert.equal(host.contexts.get(prefix + 'groupSelected'), true);
  const rows = await host.rows();
  assert.deepEqual(rows.map(row => row.ref.key), ['issue/22/42', 'issue/23/42', 'issue/22/43']);
  assert.equal(host.tree.getTreeItem(rows[1]).description, 'team/subgroup/second');
  assert.equal(server.requests.some(request => request.route.includes('/projects') || request.route === '/api/graphql'), false);
  assert.deepEqual(host.state.get(workspaceKey).boards, {});
  await host.close();
});

test('reuses PAT only on the same site and keeps the Group after canceled or denied selection', async t => {
  const server = environment(t);
  const host = await openWorkspace();
  await connect(host);
  const original = (await host.rows())[0].ref.key;
  host.choice = { group: 'other', cancelAt: titles.group };
  await host.call('selectGroup');
  assert.equal((await host.rows())[0].ref.key, original);
  host.choice = { group: 'other' };
  server.intercept = request => request.route === '/api/v4/groups' ? Response.json({}, { status: 403 }) : undefined;
  await host.call('selectGroup');
  assert.equal((await host.rows())[0].ref.key, original);
  assert.match(host.errors.at(-1), /403|權限/);
  server.intercept = undefined;
  host.choice = {};
  await host.call('configure');
  assert.equal(host.inputs.filter(input => input.password).length, 1);
  assert.equal(server.requests.at(-1).pat, token);
  host.choice = { address: 'http://gitlab.example.test:8929/other-gitlab', pat: alternateToken };
  await host.call('configure');
  assert.equal(host.inputs.filter(input => input.password).length, 2);
  assert.equal(server.requests.at(-1).pat, alternateToken);
  assert.equal(host.state.get(workspaceKey).login.userId, 6);
  assert.equal(host.contexts.get(prefix + 'groupSelected'), false);
  await host.close();
});

test('opens same-numbered Issue and MR details on their own projects and restores Group preferences', async t => {
  const server = environment(t);
  const host = await openWorkspace();
  await connect(host);
  await host.openPanel();
  await host.rows();
  const [, subgroup] = await host.rows();
  await host.call('openWorkItem', subgroup.ref);
  assert.equal(host.view.selection.detail.projectPath, 'team/subgroup/second');
  assert.match(host.view.selection.detail.title, /deployment notes/);
  await host.filter('issueSearch', 'subgroup');
  assert.deepEqual(host.view.issue.items.map(item => item.projectId), [23]);
  host.choice.mr = '!7 Update subgroup tooling';
  await host.call('selectMr');
  assert.equal(host.view.kind, 'mr');
  assert.equal(host.view.selection.detail.projectId, 23);
  await host.action('external');
  assert.equal(host.opened.at(-1), site + '/team/subgroup/second/-/merge_requests/7');
  assert.ok(server.requests.some(request => request.route === '/api/v4/projects/23/merge_requests/7'));
  await host.close();

  const reopened = await openWorkspace(host);
  await reopened.openPanel();
  const items = await reopened.rows();
  assert.deepEqual(items.map(row => row.ref.key), ['issue/23/42']);
  assert.match(reopened.tree.getTreeItem(items[0]).description, /上次選取/);
  assert.equal(reopened.view.preferences.lastMr, 'mr/23/7');
  assert.ok(server.requests.some(request => request.route === '/api/v4/groups/4' && request.url.searchParams.get('with_projects') === 'false'));
  const independent = await openWorkspace();
  assert.deepEqual(await independent.rows(), []);
  await independent.close();
  await reopened.close();
});

test('reselecting a Group restores preferences that are still waiting for persistence', async t => {
  environment(t);
  const host = await openWorkspace();
  await connect(host);
  await host.openPanel();
  await host.rows();
  const writing = deferred(), acknowledge = deferred();
  host.afterUpdate = async (key, value) => {
    if (key === prefKey(4) && value?.issueSearch === 'rollout') {
      writing.resolve();
      await acknowledge.promise;
    }
  };
  try {
    await host.filter('issueSearch', 'rollout');
    await writing.promise;
    await host.filter('issueSearch', 'subgroup');
    host.choice.group = 'other';
    await host.call('selectGroup');
    assert.equal(host.view.group, 'other');
    assert.equal(host.view.preferences.issueSearch, '');
    host.choice.group = 'team';
    await host.call('selectGroup');
    assert.equal(host.state.get(prefKey(4)).issueSearch, 'rollout');
    assert.equal(host.view.preferences.issueSearch, 'subgroup');
    assert.deepEqual((await host.rows()).map(row => row.ref.key), ['issue/23/42']);
  } finally {
    acknowledge.resolve();
    await host.close();
  }
  assert.equal(host.state.get(prefKey(4)).issueSearch, 'subgroup');
});

test('retries pages and filters by actual visible Group Board members across pages', async t => {
  const server = environment(t);
  const host = await openWorkspace();
  await connect(host);
  await host.openPanel();
  await host.filter('issueScope', 'all');
  await until(() => host.view.issue.loaded === 3);
  server.intercept = request => request.route.endsWith('/issues') && request.url.searchParams.get('page') === '2'
    ? Response.json({}, { status: 503 }) : undefined;
  await host.send('page', { action: 'next' });
  assert.equal(host.view.issue.loaded, 3);
  assert.match(host.view.issue.error, /503/);
  server.intercept = undefined;
  await host.send('page', { action: 'retry' });
  assert.deepEqual(host.view.issue.items.map(item => item.id), [101, 102, 103, 105]);
  assert.deepEqual(server.requests.filter(request => request.route === '/api/v4/groups/4/issues').slice(-2)
    .map(request => request.url.searchParams.get('page')), ['2', '2']);

  await host.send('facet', { name: 'boards', action: 'first' });
  assert.deepEqual(host.view.boards.items, [{ id: 77, title: 'Release Board' }]);
  await host.filter('board', 77);
  assert.deepEqual(host.view.issue.items.map(item => item.id), [101]);
  assert.equal(host.view.membership.complete, false);
  server.intercept = request => request.graphql?.variables.after === 'more-issues' ? Response.json({}, { status: 503 }) : undefined;
  await host.send('moreBoard');
  assert.deepEqual(host.view.issue.items.map(item => item.id), [101]);
  assert.match(host.view.membership.error, /503/);
  server.intercept = undefined;
  await host.send('moreBoard');
  await host.send('moreBoard');
  assert.deepEqual(host.view.issue.items.map(item => item.id), [101, 102, 105]);
  assert.equal(host.view.membership.complete, true);
  assert.ok(!server.requests.some(request => request.graphql?.variables.list === gid('List', 72)));

  await host.send('facet', { name: 'milestones', action: 'first' });
  await host.filter('milestone', 91);
  assert.deepEqual(host.view.issue.items.map(item => item.id), [101, 105]);
  await host.filter('project', 22);
  assert.deepEqual(host.view.issue.items.map(item => item.id), [101]);
  await host.filter('label', 'Docs');
  assert.equal(host.view.issue.items.length, 0);
  await host.close();
});

test('keeps confirmed Group Board rows through a failed refresh until new membership is complete', async t => {
  const server = environment(t);
  const host = await openWorkspace();
  await connect(host);
  await host.openPanel();
  await host.rows();
  await host.filter('board', 77);
  await host.send('moreBoard');
  await host.send('moreBoard');
  const visibleIds = () => host.view.issue.items.map(item => item.id);
  assert.deepEqual(visibleIds(), [101, 102]);
  assert.equal(host.view.membership.complete, true);

  const reading = deferred(), reply = deferred();
  server.intercept = request => {
    if (request.route === '/api/v4/groups/4/issues') {
      reading.resolve();
      return reply.promise;
    }
    if (request.graphql?.query.includes('SymphonyGroupBoardLists')) return Response.json({}, { status: 503 });
  };
  const refresh = host.send('page', { action: 'refresh' });
  try {
    await reading.promise;
    assert.deepEqual(visibleIds(), [101, 102]);
  } finally {
    reply.resolve(Response.json({}, { status: 503 }));
    await refresh;
  }
  assert.match(host.view.issue.error, /503/);
  assert.match(host.view.membership.error, /503/);
  assert.deepEqual(visibleIds(), [101, 102]);

  server.intercept = request => {
    const list = gid('List', 73);
    if (request.graphql?.variables.list === list) {
      return Response.json({ data: { boardList: { id: list,
        issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } });
    }
  };
  await host.send('page', { action: 'retry' });
  await host.send('moreBoard');
  assert.equal(host.view.membership.complete, false);
  assert.deepEqual(visibleIds(), [101, 102]);
  await host.select('issue/22/42');
  assert.equal(host.view.selection?.detail?.id, 101);
  await host.send('moreBoard');
  assert.equal(host.view.membership.complete, true);
  assert.deepEqual(visibleIds(), [102]);
  assert.equal(host.view.selection, undefined);
  await host.close();
});

test('re-entering the workbench and Quick Pick respects expiry and card movement invalidation', async t => {
  const server = environment(t);
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const host = await openWorkspace();
  await connect(host);
  await host.openPanel();
  await host.rows();
  await host.select('issue/22/42');
  const calls = kind => server.requests.filter(request => request.route === '/api/v4/groups/4/' + kind).length;
  const issuesRead = () => calls('issues');
  await host.call('openWorkbench');
  assert.equal(issuesRead(), 1);
  time += 60_001;
  await host.call('openWorkbench');
  await until(() => issuesRead() === 2 && !host.view.issue.pending);
  assert.equal(host.view.selection.detail.id, 101);
  server.simulateMove = true;
  await host.action('run');
  assert.equal(host.view.selection.detail.id, 101);
  await host.call('openWorkbench');
  await until(() => issuesRead() === 3 && !host.view.issue.pending);
  assert.equal(host.view.selection.detail.id, 101);

  await host.call('selectMr');
  assert.equal(calls('merge_requests'), 1);
  time += 60_001;
  await host.call('selectMr');
  assert.equal(calls('merge_requests'), 2);
  assert.equal(host.view.selection.detail.id, 201);
  await host.close();
});

test('native work-item selection publishes details with the matching workbench tab', async t => {
  environment(t);
  const host = await openWorkspace();
  await connect(host);
  await host.openPanel();
  const [mr] = await host.rows('mr');
  const before = host.messages.length;
  await host.call('openWorkItem', mr.ref);
  const selected = host.messages.slice(before).find(message => message.selection);
  assert.equal(selected?.kind, 'mr');
  assert.equal(selected.selection.kind, 'mr');
  assert.equal(host.view.selection.detail.projectId, 22);
  await host.close();
});

test('opening a loaded second-page row preserves its details across expired cache and panel reveal', async t => {
  const server = environment(t);
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const host = await openWorkspace();
  await connect(host);
  await host.openPanel();
  await host.filter('issueScope', 'all');
  await host.send('page', { action: 'next' });
  const item = (await host.rows()).find(row => row.item.id === 105);
  assert.ok(item);
  const loaded = server.requests.filter(request => request.route === '/api/v4/groups/4/issues').length;
  time += 60_001;
  host.panel.setVisible(false);
  await host.call('openWorkItem', item.ref);
  await host.panel.send({ type: 'ready' });
  await new Promise(setImmediate);
  assert.equal(host.view.selection?.detail?.id, 105);
  assert.equal(server.requests.filter(request => request.route === '/api/v4/groups/4/issues').length, loaded);
  await host.close();
});

test('selecting a visible row wins over an already-pending first-page refresh', async t => {
  const server = environment(t);
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const host = await openWorkspace();
  await connect(host);
  await host.openPanel();
  await host.filter('issueScope', 'all');
  await host.send('page', { action: 'next' });
  time += 60_001;
  const reading = deferred(), firstPage = deferred();
  server.intercept = request => {
    if (request.route === '/api/v4/groups/4/issues' && request.url.searchParams.get('page') === '1') {
      reading.resolve(request);
      return firstPage.promise;
    }
  };
  await host.call('openWorkbench');
  const refresh = await reading.promise;
  const item = (await host.rows()).find(row => row.item.id === 105);
  await host.call('openWorkItem', item.ref);
  assert.equal(host.view.selection?.detail?.id, 105);
  firstPage.resolve(fixtureResponse(refresh.url, refresh.options));
  await new Promise(setImmediate);
  assert.equal(host.view.selection?.detail?.id, 105);
  assert.equal(host.view.issue.pending, false);
  assert.equal(refresh.options.signal.aborted, true);
  await host.close();
});

test('opening an expired Group Board row keeps verified membership for that selection', async t => {
  const server = environment(t);
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const host = await openWorkspace();
  await connect(host);
  await host.openPanel();
  await host.rows();
  await host.filter('board', 77);
  const [item] = await host.rows();
  assert.equal(item.item.id, 101);
  const before = server.requests.filter(request => request.graphql?.query.includes('SymphonyGroupBoardLists')).length;
  time += 60_001;
  const reply = deferred();
  server.intercept = request => request.graphql?.query.includes('SymphonyGroupBoardLists') ? reply.promise : undefined;
  await host.call('openWorkItem', item.ref);
  const newBoardRead = server.requests.findLast(request => request.graphql?.query.includes('SymphonyGroupBoardLists'));
  reply.resolve(fixtureResponse(newBoardRead.url, newBoardRead.options));
  await new Promise(setImmediate);
  assert.equal(host.view.selection?.detail?.id, 101);
  assert.equal(server.requests.filter(request => request.graphql?.query.includes('SymphonyGroupBoardLists')).length, before);
  await host.close();
});

test('discards stale responses after rapid filter changes, refresh and Group switching', async t => {
  const server = environment(t);
  const host = await openWorkspace();
  await connect(host);
  const slow = deferred(), started = deferred();
  let old;
  server.intercept = request => {
    if (!old && request.route === '/api/v4/groups/4/issues') {
      old = request;
      started.resolve();
      return slow.promise;
    }
  };
  await host.openPanel();
  await started.promise;
  await host.filter('issueState', 'closed');
  assert.deepEqual(host.view.issue.items.map(item => item.iid), [44]);
  await host.filter('issueState', 'opened');
  const current = () => host.view.issue.items.map(item => item.title);
  assert.ok(current().includes('Track the Windows rollout'));
  assert.equal(old.options.signal.aborted, true);
  slow.resolve(Response.json([{ ...issues[0], title: 'Delayed obsolete content' }]));
  await new Promise(setImmediate);
  assert.ok(!current().includes('Delayed obsolete content'));

  const refresh = deferred(), refreshing = deferred();
  server.intercept = request => {
    if (request.route === '/api/v4/groups/4/issues') {
      server.intercept = undefined;
      refreshing.resolve(request);
      return refresh.promise;
    }
  };
  const olderRefresh = host.send('page', { action: 'refresh' });
  const request = await refreshing.promise;
  await host.send('page', { action: 'refresh' });
  assert.equal(request.options.signal.aborted, true);
  refresh.resolve(Response.json([{ ...issues[0], title: 'Delayed obsolete refresh' }]));
  await olderRefresh;
  assert.ok(!current().includes('Delayed obsolete refresh'));

  const [row] = await host.rows();
  host.choice.group = 'other';
  await host.call('selectGroup');
  await until(() => host.view.issue.items.length === 1);
  assert.deepEqual(host.view.issue.items.map(item => item.projectId), [55]);
  await host.call('openWorkItem', row.ref);
  assert.equal(host.view.selection, undefined);
  await host.close();
});

test('drops delayed details and denies forged or stale workbench actions', async t => {
  const server = environment(t);
  const host = await openWorkspace();
  await connect(host);
  await host.openPanel();
  await until(() => host.view.issue.loaded === 3);
  const stalled = deferred(), started = deferred();
  server.intercept = request => {
    if (request.route === '/api/v4/projects/22/issues/42') {
      started.resolve(request);
      return stalled.promise;
    }
  };
  const opening = host.select('issue/22/42');
  const request = await started.promise;
  const oldSelection = host.view.selection.revision;
  await host.select('issue/23/42');
  stalled.resolve(Response.json(issues[0]));
  await opening;
  assert.equal(request.options.signal.aborted, true);
  assert.equal(host.view.selection.detail.projectId, 23);

  const count = server.requests.length;
  await host.send('external', { selection: oldSelection });
  await host.send('run', { selection: oldSelection });
  await host.send('select', { key: 'issue/99/42' });
  assert.equal(server.requests.length, count);
  assert.deepEqual(host.opened, []);
  assert.deepEqual(server.starts, []);

  server.intercept = undefined;
  await host.select('issue/22/42', true);
  assert.equal(host.view.selection.preview, true);
  assert.match(host.view.selection.detail.description, /<em>literal markup<\/em>/);
  await host.action('run');
  assert.deepEqual(server.starts, []);
  assert.match(host.panel.webview.html, /default-src 'none'/);
  assert.match(host.panel.webview.html, /script-src 'nonce-/);
  assert.match(host.panel.webview.html, /workbench\.js/);
  assert.doesNotMatch(host.panel.webview.html, /literal markup/);
  assert.equal(host.panelOptions.localResourceRoots[0].toString(), 'file:///fixture-extension/media');
  assert.ok(!JSON.stringify(host.messages).includes(token));
  await host.close();
});

test('refreshes a renamed Group path and preserves preferences by Group ID', async t => {
  const server = environment(t);
  const saved = legacyWorkspace({ id: 4, fullPath: 'team' });
  saved.state.set(prefKey(4), { issueSearch: 'rollout' });
  server.intercept = request => {
    if (request.route === '/api/v4/groups/4') return Response.json({ id: 4, name: 'Renamed', full_path: 'renamed' });
    if (request.route === '/api/v4/groups/4/issues') {
      return Response.json([{ ...issues[0], references: { full: 'renamed/first#42' } }, issues[1]]);
    }
  };
  const host = await openWorkspace(saved);
  await host.openPanel();
  await until(() => host.view.issue.loaded === 1);
  assert.equal(host.view.group, 'renamed');
  assert.equal(host.view.preferences.issueSearch, 'rollout');
  assert.equal(host.view.issue.items[0].projectPath, 'renamed/first');
  assert.equal(saved.state.get(workspaceKey).groups[JSON.stringify([site, 5])].fullPath, 'renamed');
  await host.close();
});

test('restores legacy Run bindings and migrates only matching project selections', async t => {
  const server = environment(t);
  const saved = legacyWorkspace();
  saved.state.set('gitlab-board-last-issue/' + JSON.stringify([site, 5, 22, legacy.board.id]), 42);
  saved.state.set('gitlab-board-last-mr/' + JSON.stringify([site, 5, 22]), 7);
  const host = await openWorkspace(saved);
  const { group, secretKey, ...settings } = saved.state.get('gitlab-board');
  const run = runRecord(settings, 'interrupted');
  server.storedRuns.set(run.id, run);
  assert.deepEqual(await host.rows(), []);
  await host.call('retry', run);
  assert.equal(server.actions[0].settings.projectId, 22);
  await host.call('selectGroup');
  await host.openPanel();
  await until(() => host.view.preferences.lastIssue === 'issue/22/42');
  assert.equal(host.view.preferences.lastMr, 'mr/22/7');
  const rows = await host.rows();
  assert.match(host.tree.getTreeItem(rows[0]).description, /上次選取/);
  assert.doesNotMatch(host.tree.getTreeItem(rows[1]).description, /上次選取/);
  await host.close();
});

test('a rejected Memento update preserves the committed login and its credential', async t => {
  for (const rollbackFails of [false, true]) {
    await t.test(rollbackFails ? 'keeps both PATs when rollback fails' : 'rolls back and removes only the new PAT', async t => {
      const server = environment(t);
      const host = await openWorkspace(legacyWorkspace({ id: 4, fullPath: 'team' }));
      await host.rows();
      const stored = deferred(), failing = deferred();
      let calls = 0;
      host.afterUpdate = async key => {
        if (key !== workspaceKey) return;
        if (++calls === 1) {
          stored.resolve();
          await failing.promise;
        } else if (rollbackFails) throw new Error('fixture rollback failed');
      };
      host.choice = { replacePat: true, pat: alternateToken };
      const updating = host.call('configure');
      await stored.promise;
      assert.equal(host.state.get(workspaceKey).login.userId, 6);
      const count = server.requests.length;
      await host.call('refresh');
      assert.ok(server.requests.slice(count).every(request => request.pat === token));
      failing.reject(new Error('fixture save failed'));
      await updating;
      assert.equal(host.secrets.get(legacy.secretKey), token);
      assert.equal(host.secrets.size, rollbackFails ? 2 : 1);
      assert.match(host.errors.at(-1), rollbackFails ? /無法儲存或回復/ : /fixture save failed/);
      if (!rollbackFails) assert.equal(host.state.get(workspaceKey).login.userId, 5);
      await host.close();
    });
  }
});

test('starts Issues against their own project boards and reuses the saved columns', async t => {
  const server = environment(t);
  const host = await openWorkspace();
  await connect(host);
  await host.openPanel();
  await until(() => host.view.issue.loaded === 3);
  await host.select('issue/22/42');
  await host.action('run');
  assert.equal(server.starts[0]?.settings.projectId, 22, host.errors.join('\n'));
  assert.equal(server.starts[0].settings.board.id, projectBoard(22).id);
  const boardPicks = () => host.picks.filter(pick => pick.title === titles.board).length;
  assert.equal(boardPicks(), 1);
  await host.action('run');
  assert.equal(boardPicks(), 1);
  await host.select('issue/23/42');
  await host.action('run');
  assert.equal(server.starts[2]?.settings.projectId, 23, host.errors.join('\n'));
  assert.equal(server.starts[2].settings.board.id, projectBoard(23).id);
  assert.equal(boardPicks(), 2);

  host.choice = { board: 'Alternate', cancelAt: titles.review };
  await host.action('configureBoard');
  assert.equal(host.state.get(workspaceKey).boards[boardKey(23)].board.id, projectBoard(23).id);
  host.choice.cancelAt = undefined;
  await host.action('configureBoard');
  assert.equal(host.state.get(workspaceKey).boards[boardKey(23)].board.id, projectBoard(23, 100).id);
  assert.equal(server.starts.length, 3);
  assert.ok(server.requests.every(request => request.options.method === 'GET' || request.route === '/api/graphql'));
  await host.close();
});

test('rejects closed, confidential and non-ready Issues before starting Symphony', async t => {
  const server = environment(t);
  const host = await openWorkspace();
  await connect(host);
  await host.openPanel();
  await until(() => host.view.issue.loaded === 3);
  await host.select('issue/22/43');
  await host.action('run');
  assert.equal(host.picks.filter(pick => pick.title === titles.board).length, 0);
  assert.match(host.errors.at(-1), /非機密/);
  await host.filter('issueState', 'closed');
  await host.select('issue/23/44');
  await host.action('run');
  assert.match(host.errors.at(-1), /開啟/);
  await host.filter('issueState', 'opened');
  await host.filter('issueScope', 'all');
  await host.send('page', { action: 'next' });
  await host.select('issue/23/45');
  await host.action('run');
  assert.match(host.errors.at(-1), /待辦欄位/);
  assert.deepEqual(server.starts, []);
  await host.close();
});

test('a Group or credential switch discards an in-flight project board picker', async t => {
  for (const reauthenticate of [false, true]) {
    await t.test(reauthenticate ? 'switches the authorized account' : 'switches Groups', async t => {
      const server = environment(t);
      const host = await openWorkspace();
      await connect(host);
      await host.openPanel();
      await until(() => host.view.issue.loaded === 3);
      await host.select('issue/22/42');
      const waiting = deferred(), selection = deferred();
      host.beforePick = (title, choices) => {
        if (title !== titles.review) return;
        waiting.resolve(choices[0]);
        return selection.promise;
      };
      const running = host.action('run');
      const chosen = await waiting.promise;
      if (reauthenticate) {
        host.choice = { replacePat: true, pat: alternateToken };
        await host.call('configure');
      } else {
        host.choice.group = 'other';
        await host.call('selectGroup');
      }
      selection.resolve(chosen);
      await running;
      assert.deepEqual(host.state.get(workspaceKey).boards, {});
      assert.deepEqual(server.starts, []);
      await host.close();
    });
  }
});

test('retry and approval retain the historical board when browsing another Group or changing current project settings', async t => {
  const server = environment(t);
  const { secretKey, ...settings } = legacy;
  const run = runRecord(settings);
  server.storedRuns.set(run.id, run);
  const host = await openWorkspace(legacyWorkspace({ id: 4, fullPath: 'team' }));
  await host.openPanel();
  await until(() => host.view.issue.loaded === 3);
  await host.select('issue/22/42');
  host.choice.board = 'Alternate';
  await host.action('configureBoard');
  assert.equal(host.state.get(workspaceKey).boards[boardKey(22)].board.id, projectBoard(22, 100).id);
  host.choice.group = 'other';
  await host.call('selectGroup');
  await host.call('retry', run);
  await host.call('advanceWorkflow', run);
  assert.deepEqual(server.actions.map(action => [action.method, action.settings.projectId, action.settings.board.id]), [
    ['retry', 22, projectBoard(22).id], ['act', 22, projectBoard(22).id],
  ]);
  assert.deepEqual(server.actions.at(-1).action, { kind: 'acceptPhase' });

  host.choice = { replacePat: true, pat: alternateToken };
  await host.call('configure');
  await host.call('retry', run);
  await host.call('advanceWorkflow', run);
  assert.equal(server.actions.length, 2);
  assert.match(host.errors.at(-1), /原本的 GitLab 站台與帳號/);
  await host.close();
});
