const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const { RunManager } = require('../out/runner');
const { RunStore } = require('../out/runStore');

const site = 'http://gitlab.example.test:8929/gitlab';
const token = 'fixture-pat';
const alternateToken = 'fixture-new-pat';
const board = { id: 'gid://gitlab/Board/12', name: 'Development' };
const gid = id => 'gid://gitlab/List/' + id;
const lists = [
  { id: gid(13), title: 'Open', listType: 'backlog' },
  { id: gid(14), title: 'Doing', listType: 'label', label: { title: 'Doing' }, position: 1 },
  { id: gid(15), title: 'Review', listType: 'label', label: { title: 'Review' }, position: 2 },
];
const ordinary = { iid: 42, title: 'Ordinary task', state: 'opened', confidential: false };
const groups = [{ id: 4, name: 'Team', full_path: 'team' }];
const projects = [
  { id: 22, path_with_namespace: 'team/first' },
  { id: 23, path_with_namespace: 'team/subgroup/second' },
];
const legacy = {
  baseUrl: site, projectId: 22, projectPath: 'team/first', userId: 5, board,
  ready: gid(13), progress: gid(14), review: gid(15), secretKey: 'legacy-pat',
};
const titles = {
  address: 'GitLab 站台網址（HTTP 或 HTTPS）', password: '具 api 範圍的 GitLab Personal Access Token',
  auth: 'GitLab PAT', group: '選擇 GitLab Group', project: '選擇 GitLab Repo', board: '選擇 Issue Board',
  ready: '選擇待辦欄位', progress: '選擇處理中欄位', review: '選擇待人工審查欄位', mr: '選擇 Merge Request',
};
const connectionKey = 'gitlab-board';
const prefix = 'symphonyGitLabBoard.';
const disposable = { dispose() {} };
const page = nodes => ({ nodes, pageInfo: { hasNextPage: false } });
const graph = project => Response.json({ data: { project } });

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function environment(t) {
  if (process.platform !== 'win32') {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    t.after(() => Object.defineProperty(process, 'platform', platform));
  }
  const runs = [];
  t.mock.method(RunStore.prototype, 'lock', async () => async () => {});
  t.mock.method(RunManager.prototype, 'recover', async () => {});
  t.mock.method(RunManager.prototype, 'start', async (context, issue) => {
    runs.push({ settings: context.settings, issue });
    return { status: 'waiting' };
  });
  const server = { requests: [], runs, intercept: undefined };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    const apiIndex = url.pathname.lastIndexOf('/api/');
    const route = url.pathname.slice(apiIndex);
    const baseUrl = url.origin + url.pathname.slice(0, apiIndex);
    const pageNumber = url.searchParams.get('page');
    const pat = options.headers['PRIVATE-TOKEN'] ?? options.headers.Authorization?.slice(7);
    const request = { route, pageNumber, baseUrl, pat, options };
    server.requests.push(request);
    const interception = await server.intercept?.(request);
    if (interception) return interception;
    if (route === '/api/v4/personal_access_tokens/self') {
      return Response.json({ active: true, scopes: ['api'], user_id: pat === alternateToken ? 6 : 5 });
    }
    if (route === '/api/v4/groups') return Response.json(groups);
    if (route === '/api/v4/groups/4/projects') {
      return pageNumber === '1'
        ? Response.json([projects[0], { id: 99, path_with_namespace: 'shared/external' }],
          { headers: { 'X-Next-Page': '2' } })
        : Response.json([projects[1]]);
    }
    if (/^\/api\/v4\/projects\/\d+$/.test(route)) {
      const project = projects.find(item => item.id === Number(route.split('/').at(-1)));
      if (project) return Response.json({ ...project, http_url_to_repo: baseUrl + '/' + project.path_with_namespace + '.git' });
    }
    const projectMerges = /^\/api\/v4\/projects\/(\d+)\/merge_requests$/.exec(route);
    if (projectMerges) {
      const projectId = Number(projectMerges[1]);
      return pageNumber === '1'
        ? Response.json([{ project_id: projectId, iid: 7, title: 'Fork contribution', state: 'opened',
          target_project_id: projectId, source_project_id: 88 }], { headers: { 'X-Next-Page': '2' } })
        : Response.json([{ project_id: projectId, iid: 8, title: 'Merged change', state: 'merged' }]);
    }
    if (route === '/api/graphql') {
      const query = JSON.parse(options.body).query;
      if (query.includes('SymphonyBoards')) return graph({ boards: page([board]) });
      if (query.includes('SymphonyLists')) return graph({ board: { lists: page(lists) } });
      if (query.includes('SymphonyCards')) {
        return graph({ board: { lists: { nodes: [{ issues: page([
          ordinary, { ...ordinary, iid: 43, confidential: true }, { ...ordinary, iid: 44, state: 'closed' },
        ]) }] } } });
      }
    }
    throw new Error('Unexpected fixture request ' + route);
  });
  return server;
}

async function openWorkspace({ state = new Map(), secrets = new Map() } = {}) {
  const commands = new Map(), trees = new Map();
  const host = { state, secrets, errors: [], info: [], opened: [], inputs: [], picks: [], choice: {} };
  const vscode = {
    commands: {
      registerCommand(id, handler) { commands.set(id, handler); return disposable; },
      async executeCommand() {},
    },
    env: { async openExternal(uri) { host.opened.push(uri); return true; } },
    Uri: { parse: uri => uri },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { scheme: 'file' } }],
      registerTextDocumentContentProvider: () => disposable,
      onDidCloseTextDocument: () => disposable,
      getConfiguration: () => ({ get: (_key, fallback) => fallback }),
    },
    window: {
      createOutputChannel: () => ({ ...disposable, appendLine() {} }),
      createTreeView(id, { treeDataProvider }) { trees.set(id, treeDataProvider); return disposable; },
      async showErrorMessage(message) { host.errors.push(message); },
      async showWarningMessage(message) { host.info.push(message); },
      async showInformationMessage(message) { host.info.push(message); },
      async showInputBox(options) {
        const { title } = options;
        host.inputs.push(title);
        if (host.choice.cancelAt === title) return;
        if (title === titles.address) return host.choice.address ?? site;
        if (title === titles.password) return host.choice.pat ?? token;
        throw new Error('Unexpected input ' + title);
      },
      async showQuickPick(items, { title }) {
        const choices = await items;
        host.picks.push({ title, choices });
        if (host.choice.cancelAt === title) return;
        let label;
        switch (title) {
          case titles.auth: label = host.choice.replacePat ? '輸入新 PAT' : '沿用已儲存 PAT'; break;
          case titles.group: label = 'team'; break;
          case titles.project: label = host.choice.project ?? 'team/first'; break;
          case titles.board: label = board.name; break;
          case titles.ready: label = 'Open'; break;
          case titles.progress: label = 'Doing'; break;
          case titles.review: label = 'Review'; break;
          case titles.mr: label = host.choice.mr ?? '!7 Fork contribution'; break;
        }
        const choice = choices.find(item => (typeof item === 'string' ? item : item.label) === label);
        return choice ?? choices.find(item => item.label === '載入更多');
      },
      async withProgress(_options, task) {
        let cancel;
        const cancellation = { isCancellationRequested: false, onCancellationRequested(listener) { cancel = listener; return disposable; } };
        host.cancelRead = () => { cancellation.isCancellationRequested = true; cancel?.(); };
        return task({}, cancellation);
      },
    },
    EventEmitter: class { event = () => disposable; fire() {} dispose() {} },
    TreeItem: class { constructor(label) { this.label = label; } },
    TreeItemCollapsibleState: { Collapsed: 1, None: 0 },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    ProgressLocation: { Notification: 15 },
  };
  const implementation = require.resolve('../out/extension');
  const load = Module._load;
  Module._load = function(request, ...args) {
    return request === 'vscode' ? vscode : load.call(this, request, ...args);
  };
  let extension;
  try {
    delete require.cache[implementation];
    extension = require(implementation);
  } finally {
    Module._load = load;
  }
  await extension.activate({
    subscriptions: [], storageUri: { scheme: 'file', fsPath: 'fixture-workspace' },
    globalState: { get() {} },
    workspaceState: {
      get: key => state.get(key),
      async update(key, value) {
        if (value === undefined) state.delete(key);
        else state.set(key, structuredClone(value));
        await host.afterUpdate?.(key);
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
  host.issueTree = trees.get(prefix + 'issues');
  host.cards = async (column = 0) => host.issueTree.getChildren((await host.issueTree.getChildren())[column]);
  host.configure = async (choice = {}) => { host.choice = choice; await host.call('configure'); };
  host.selectMr = async (choice = {}) => { host.choice = choice; await host.call('selectMr'); };
  return host;
}

function legacyWorkspace(settings = legacy) {
  return { state: new Map([[connectionKey, settings]]), secrets: new Map([[settings.secretKey, token]]) };
}

function marked(host, title, label) {
  const choices = host.picks.filter(pick => pick.title === title).flatMap(pick => pick.choices);
  return choices.some(item => item.label === label && /上次選取/.test(item.detail ?? item.description ?? ''));
}

test('configures a subgroup repo and reuses the PAT only for the same instance', async t => {
  const server = environment(t);
  const host = await openWorkspace();
  await host.configure({ project: 'team/subgroup/second' });
  const setting = host.state.get(connectionKey);
  assert.equal(setting.projectId, 23);
  assert.deepEqual(setting.group, { id: 4, fullPath: 'team' });
  assert.deepEqual(host.inputs, [titles.address, titles.password]);
  assert.deepEqual(host.errors, []);
  assert.ok(host.picks.some(pick => pick.title === titles.project && pick.choices.some(item => item.label === '載入更多')));
  assert.ok(host.picks.every(pick => pick.choices.every(item => item.label !== 'shared/external')));
  assert.deepEqual(server.requests.filter(request => /\/projects\/\d+$/.test(request.route)).map(request => request.route),
    ['/api/v4/projects/23']);

  host.inputs.length = 0;
  host.picks.length = 0;
  await host.configure({ address: site + '/', project: 'team/subgroup/second' });
  assert.deepEqual(host.inputs, [titles.address]);
  assert.ok(marked(host, titles.group, 'team'));
  assert.ok(marked(host, titles.project, 'team/subgroup/second'));
  assert.equal(host.secrets.size, 1);

  host.picks.length = 0;
  await host.configure({ replacePat: true, pat: alternateToken, project: 'team/subgroup/second' });
  assert.equal(host.state.get(connectionKey).userId, 6);
  assert.equal(marked(host, titles.group, 'team'), false);
  assert.equal(marked(host, titles.project, 'team/subgroup/second'), false);

  host.inputs.length = 0;
  host.picks.length = 0;
  await host.configure({ address: site + '/another', project: 'team/subgroup/second' });
  assert.deepEqual(host.inputs, [titles.address, titles.password]);
  assert.equal(marked(host, titles.group, 'team'), false);
  assert.ok(server.requests.filter(request => request.baseUrl === site + '/another').length > 0);
  assert.ok(server.requests.filter(request => request.baseUrl === site + '/another').every(request => request.pat === token));
});

test('retains the current board through cancelled, empty, denied and inconsistent setup reads', async t => {
  const server = environment(t);
  const host = await openWorkspace(legacyWorkspace());
  async function preservesConfiguration(choice, intercept, message) {
    server.intercept = intercept;
    host.info.length = 0;
    host.errors.length = 0;
    await host.configure(choice);
    assert.deepEqual(host.state.get(connectionKey), legacy);
    assert.deepEqual([...host.secrets], [[legacy.secretKey, token]]);
    if (message) assert.match([...host.info, ...host.errors].join('\n'), message);
    else assert.deepEqual(host.errors, []);
  }
  await preservesConfiguration({ cancelAt: titles.review });
  await preservesConfiguration({}, ({ route }) => route.endsWith('/groups') ? Response.json([]) : undefined, /Group/);
  await preservesConfiguration({}, ({ route }) => route.endsWith('/groups/4/projects') ? Response.json([]) : undefined, /Repo/);
  await preservesConfiguration({}, ({ route }) => route.endsWith('/groups') ? new Response(null, { status: 403 }) : undefined, /403/);
  await preservesConfiguration({}, ({ route }) => route === '/api/v4/projects/22'
    ? Response.json({ id: 22, path_with_namespace: 'team/renamed', http_url_to_repo: site + '/team/renamed.git' }) : undefined, /專案/);
  await preservesConfiguration({}, ({ route, options }) => {
    if (!route.endsWith('/groups')) return;
    host.cancelRead();
    assert.equal(options.signal.aborted, true);
    return Response.json(groups);
  });
});

test('remembers Issue and merge request choices on reopen in the same workspace', async t => {
  const server = environment(t);
  const host = await openWorkspace();
  await host.configure();
  const [issue, confidential, closed] = await host.cards();
  const [otherColumn] = await host.cards(1);
  await host.call('openIssue', issue);
  await host.call('run', otherColumn);
  await host.call('run', confidential);
  await host.call('run', closed);
  assert.equal(server.runs.length, 0);
  await host.call('run', issue);
  assert.deepEqual(server.runs.map(run => run.issue.iid), [42]);
  assert.equal(server.runs[0].settings.group, undefined);
  assert.equal(server.runs[0].settings.secretKey, undefined);
  const beforeMr = server.requests.length;
  await host.selectMr({ mr: '!8 Merged change' });
  assert.deepEqual(host.opened, [site + '/team/first/-/issues/42']);
  assert.deepEqual(server.requests.slice(beforeMr).map(({ route, pageNumber, options }) =>
    [route, pageNumber, options.method]), [
    ['/api/v4/projects/22/merge_requests', '1', 'GET'], ['/api/v4/projects/22/merge_requests', '2', 'GET'],
  ]);
  assert.ok(host.info.some(message => message.includes('!8')));

  const reopened = await openWorkspace(host);
  const [reopenedIssue] = await reopened.cards();
  assert.match(reopened.issueTree.getTreeItem(reopenedIssue).description, /上次選取/);
  await reopened.selectMr({ mr: '!8 Merged change' });
  assert.ok(marked(reopened, titles.mr, '!8 Merged change'));

  const independent = await openWorkspace(legacyWorkspace(host.state.get(connectionKey)));
  const [independentIssue] = await independent.cards();
  assert.doesNotMatch(independent.issueTree.getTreeItem(independentIssue).description ?? '', /上次選取/);
  await independent.selectMr({ mr: '!8 Merged change' });
  assert.equal(marked(independent, titles.mr, '!8 Merged change'), false);
});

test('isolates identical issue and merge request numbers across sites accounts repos and boards', async t => {
  environment(t);
  const host = await openWorkspace(legacyWorkspace());
  const [legacyIssue] = await host.cards();
  await host.call('openIssue', legacyIssue);
  await host.selectMr();
  assert.equal(host.state.get(connectionKey).group, undefined);
  for (const change of [
    { baseUrl: site + '/another' }, { userId: 6 }, { projectId: 23, projectPath: 'team/subgroup/second' },
    { board: { ...board, id: 'gid://gitlab/Board/99' } },
  ]) {
    const state = new Map(host.state).set(connectionKey, { ...legacy, ...change });
    const other = await openWorkspace({ state, secrets: host.secrets });
    const [issue] = await other.cards();
    assert.doesNotMatch(other.issueTree.getTreeItem(issue).description ?? '', /上次選取/);
    await other.selectMr();
    assert.equal(marked(other, titles.mr, '!7 Fork contribution'), Boolean(change.board));
  }
});

test('retains committed connection when state update rejects after applying the new values', async t => {
  environment(t);
  for (const rollbackRejects of [false, true]) {
    const host = await openWorkspace(legacyWorkspace());
    const [oldCard] = await host.cards();
    const entered = deferred(), releasing = deferred();
    let updates = 0;
    host.afterUpdate = key => {
      if (key !== connectionKey) return;
      if (++updates === 1) { entered.resolve(); return releasing.promise; }
      if (rollbackRejects) throw new Error('fixture restoration failed');
    };
    const configuring = host.configure({ project: 'team/subgroup/second' });
    await Promise.race([entered.promise, configuring]);
    assert.equal(host.state.get(connectionKey).projectId, 23);
    await host.call('openIssue', oldCard);
    assert.deepEqual(host.opened, [site + '/team/first/-/issues/42']);
    releasing.reject(new Error('fixture save failed'));
    await configuring;
    assert.deepEqual(host.state.get(connectionKey), legacy);
    assert.equal(host.secrets.get(legacy.secretKey), token);
    assert.equal(host.secrets.size, rollbackRejects ? 2 : 1);
    assert.match(host.errors.at(-1), rollbackRejects ? /儲存或回復/ : /fixture save failed/);
    await host.call('openIssue', oldCard);
    assert.equal(host.opened.at(-1), site + '/team/first/-/issues/42');
  }
});

test('discards old Issue cards and MR reads after switching repos', async t => {
  const server = environment(t);
  const host = await openWorkspace(legacyWorkspace());
  const [oldCard] = await host.cards();
  const waiting = deferred(), mrResponse = deferred();
  const currentWaiting = deferred(), currentResponse = deferred();
  const currentRoute = '/api/v4/projects/23/merge_requests';
  server.intercept = ({ route }) => {
    if (route === currentRoute) {
      currentWaiting.resolve();
      return currentResponse.promise;
    }
    if (route !== '/api/v4/projects/22/merge_requests') return;
    waiting.resolve();
    return mrResponse.promise;
  };
  const pendingMr = host.selectMr();
  await Promise.race([waiting.promise, pendingMr]);
  const readingSecret = deferred(), secretRead = deferred();
  host.beforeSecretGet = key => {
    if (key !== legacy.secretKey) return;
    host.beforeSecretGet = undefined;
    readingSecret.resolve();
    return secretRead.promise;
  };
  const pendingIssue = host.call('run', oldCard);
  await Promise.race([readingSecret.promise, pendingIssue]);
  await host.configure({ project: 'team/subgroup/second' });
  assert.equal(host.state.get(connectionKey).projectId, 23);
  const pendingCurrentMr = host.selectMr();
  await Promise.race([currentWaiting.promise, pendingCurrentMr]);
  const startedBeforeOldReadFinished = server.requests.some(request => request.route === currentRoute);
  mrResponse.resolve(Response.json([{ project_id: 22, iid: 7, title: 'Old project MR', state: 'merged' }]));
  secretRead.resolve();
  await Promise.all([pendingIssue, pendingMr]);
  assert.ok(host.picks.every(pick => pick.title !== titles.mr));
  const duplicate = host.selectMr();
  await new Promise(resolve => setImmediate(resolve));
  const currentRequests = server.requests.filter(request => request.route === currentRoute).length;
  currentResponse.resolve(Response.json([{ project_id: 23, iid: 7, title: 'Fork contribution', state: 'opened' }]));
  await Promise.all([pendingCurrentMr, duplicate]);
  assert.equal(startedBeforeOldReadFinished, true);
  assert.equal(currentRequests, 1);
  assert.ok(host.info.some(message => message.includes('!7')));
  await host.call('openIssue', oldCard);
  await host.call('run', oldCard);
  assert.deepEqual(host.opened, []);
  assert.deepEqual(server.runs, []);
  assert.equal(marked(host, titles.mr, '!7 Fork contribution'), false);
});

test('keeps Issue navigation available when selection storage fails', async t => {
  environment(t);
  const host = await openWorkspace(legacyWorkspace());
  const [issue] = await host.cards();
  const [firstSelection] = await host.cards(1);
  await host.call('openIssue', firstSelection);
  const [, confidential] = await host.cards();
  let selectionUpdates = 0;
  host.afterUpdate = () => {
    if (selectionUpdates++ === 0) throw new Error('fixture selection save failed');
  };
  await host.call('openIssue', confidential);
  assert.deepEqual(host.opened, [site + '/team/first/-/issues/42', site + '/team/first/-/issues/43']);
  assert.match(host.info.at(-1), /無法記住/);
  assert.match(host.issueTree.getTreeItem(issue).description, /上次選取/);
  assert.doesNotMatch(host.issueTree.getTreeItem(confidential).description, /上次選取/);
});

test('suppresses the old MR confirmation when storage batches a repo switch', async t => {
  environment(t);
  const host = await openWorkspace(legacyWorkspace());
  const mrSaving = deferred(), boardSaving = deferred(), batch = deferred();
  let savedMrKey;
  host.afterUpdate = key => {
    if (key.startsWith('gitlab-board-last-mr/')) {
      savedMrKey = key;
      mrSaving.resolve();
      return batch.promise;
    }
    if (key === connectionKey) {
      boardSaving.resolve();
      return batch.promise;
    }
  };
  const selecting = host.selectMr();
  await Promise.race([mrSaving.promise, selecting]);
  const configuring = host.configure({ project: 'team/subgroup/second' });
  await Promise.race([boardSaving.promise, configuring]);
  batch.resolve();
  await Promise.all([selecting, configuring]);

  assert.equal(host.state.get(connectionKey).projectId, 23);
  assert.equal(host.state.get(savedMrKey), 7);
  assert.equal(host.info.some(message => message.includes('已選取 Merge Request !7')), false);
});
