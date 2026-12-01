const assert = require('node:assert/strict');
const test = require('node:test');
const { GitLabClient, cloneUrl, issueUrl, mrUrl, normalizeBaseUrl, selectColumns, withVerification, workpadBody } = require('../out/gitlab');
const fixture = require('./gitlab-fixture.cjs');

const base = 'https://gitlab.example.test/gitlab';
const httpBase = 'http://gitlab.example.test:8929/gitlab';
const token = 'synthetic-pat';
const board = { id: 'gid://gitlab/Board/12', name: 'Development' };
const id = number => 'gid://gitlab/List/' + number;
const config = {
  baseUrl: base, projectId: 23, projectPath: 'group/project', userId: 5, board,
  ready: id(13), progress: id(14), review: id(15),
};
const page = (nodes, next) => ({ nodes, pageInfo: { hasNextPage: Boolean(next), endCursor: next ?? null } });
const label = (number, title, position) => ({ id: id(number), title, listType: 'label', position, label: { title } });
const backlog = { id: id(13), title: 'Open', listType: 'backlog', position: null, label: null };
const closed = { id: id(16), title: 'Closed', listType: 'closed', position: null, label: null };
const issue = { iid: 42, title: 'Add fixture', state: 'opened', labels: ['Bug'], confidential: false };
const rest = data => Response.json(data);
const graph = data => Response.json({ data });

test('group pages keep same-numbered work in distinct projects and omit external projects', async () => {
  const group = { id: 4, fullPath: 'group' };
  const paths = ['group/first', 'group/subgroup/second', 'group-other/shared'];
  const client = new GitLabClient(base, token, async request => {
    const url = new URL(request);
    assert.equal(url.pathname, '/gitlab/api/v4/groups/4/issues');
    assert.equal(url.searchParams.get('scope'), 'assigned_to_me');
    assert.equal(url.searchParams.get('per_page'), '100');
    return rest(paths.map((path, index) => ({
      ...issue, id: 101 + index, project_id: 22 + index, references: { full: path + '#42' },
    })));
  });
  const result = await client.groupIssuesPage(group, { scope: 'assigned_to_me', state: 'opened' });
  assert.deepEqual(result.items.map(item => [item.projectId, item.projectPath, item.iid]), [
    [22, paths[0], 42],
    [23, paths[1], 42],
  ]);
});

test('Group MR roles use the authenticated user and keep deleted fork history under the target project', async () => {
  const requested = [];
  const client = new GitLabClient(base, fixture.token, async (request, options) => {
    requested.push(new URL(request));
    return fixture.fixtureResponse(request, options);
  });
  const group = { id: 4, fullPath: 'team' };
  const reviewer = await client.groupMergeRequestsPage(group, 5, { role: 'reviewer', state: 'opened' });
  assert.deepEqual(reviewer.items.map(item => [item.projectId, item.iid, item.draft]), [[22, 7, true]]);
  assert.equal(requested.at(-1).searchParams.get('reviewer_id'), '5');
  assert.equal(requested.at(-1).searchParams.get('assignee_id'), null);
  const assigned = await client.groupMergeRequestsPage(group, 5, { role: 'assigned', state: 'opened' });
  assert.deepEqual(assigned.items.map(item => [item.projectId, item.iid]), [[23, 7]]);
  assert.equal(requested.at(-1).searchParams.get('assignee_id'), '5');
  assert.equal(requested.at(-1).searchParams.get('reviewer_id'), null);
  const merged = await client.groupMergeRequestsPage(group, 5, { role: 'all', state: 'merged' });
  assert.deepEqual(merged.items.map(item => [item.projectId, item.iid]), [[23, 8]]);
  assert.equal(requested.at(-1).searchParams.get('scope'), 'all');
  assert.equal(requested.at(-1).searchParams.get('non_archived'), 'true');
  const { detail, project } = await client.groupWorkDetail(group, merged.items[0]);
  assert.equal(project.path, 'team/subgroup/second');
  assert.equal(detail.id, 203);
  assert.equal(detail.state, 'merged');
});

test('Group details stop on mismatched project paths or changed work item identity', async () => {
  const group = { id: 4, fullPath: 'team' };
  const route = [];
  let moved = false;
  const client = new GitLabClient(base, fixture.token, async (request, options) => {
    const path = new URL(request).pathname;
    route.push(path);
    if (moved && path.endsWith('/projects/22')) {
      return rest({ id: 22, path_with_namespace: 'unrelated/first', http_url_to_repo: base + '/unrelated/first.git' });
    }
    if (path.endsWith('/projects/22/issues/42')) return rest({ ...fixture.issues[0], id: 2000 });
    return fixture.fixtureResponse(request, options);
  });
  const { items: [item] } = await client.groupIssuesPage(group, { scope: 'all', state: 'opened' });
  await assert.rejects(client.groupWorkDetail(group, item), /資料格式/);
  moved = true;
  const count = route.length;
  await assert.rejects(client.groupWorkDetail(group, item), /專案已變更/);
  assert.deepEqual(route.slice(count), ['/gitlab/api/v4/projects/22']);
});

function writeStateFixture(body = workpadBody('current')) {
  const sha = 'a'.repeat(40);
  const issueId = 'gid://gitlab/Issue/101';
  const column = (list, contains) => page([{ ...list, issues: page(contains ? [{ iid: '42', state: 'opened' }] : []) }]);
  return {
    project: {
      id: 'gid://gitlab/Project/23',
      issue: { ...issue, id: issueId, description: 'Approved criteria' },
      board: { id: board.id, ready: column(backlog, false), progress: column(label(14, 'Doing', 1), true),
        review: column(label(15, 'Review', 2), false) },
      repository: { tree: { lastCommit: { sha } } },
      mergeRequest: { iid: '7', source_project_id: 23, target_project_id: 23, source_branch: 'symphony/issue-42',
        target_branch: 'main', state: 'opened', draft: true, sha, description: 'Current MR body' },
    },
    note: { id: 'gid://gitlab/Note/9', author: { id: 'gid://gitlab/User/5' }, body,
      discussion: { noteable: { id: issueId } } },
  };
}

test('reads CE columns in board order and finds an Open issue on the next page', async () => {
  const requests = [];
  const gitlab = new GitLabClient(base + '/', token, async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    assert.equal(url, base + '/api/graphql');
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    assert.equal(options.redirect, 'manual');
    if (body.query.includes('SymphonyLists')) {
      const lists = body.variables.after ? page([label(14, 'Doing', 1), closed])
        : page([label(15, 'Review', 2), backlog], 'next-list');
      return graph({ project: { board: { lists } } });
    }
    assert.equal(body.variables.list, id(13));
    const issues = body.variables.after
      ? page([{ ...issue, iid: '42' }]) : page([{ ...issue, iid: '41' }], 'next-issue');
    return graph({ project: { board: { lists: { nodes: [{ issues }] } } } });
  });
  const lists = await gitlab.lists(config);
  assert.deepEqual(lists.map(list => list.title), ['Open', 'Doing', 'Review', 'Closed']);
  const { ready, review } = selectColumns(config, lists);
  const first = await gitlab.cards(config, ready.id);
  const second = await gitlab.cards(config, ready.id, first.next);
  assert.equal(second.items[0].iid, 42);
  assert.equal(second.items[0].confidential, false);
  assert.equal(review.id, id(15));
  assert.deepEqual(requests.map(request => request.variables.after), [undefined, 'next-list', undefined, 'next-issue']);
});

test('checks membership by list GID and Issue IID despite identical label titles', async () => {
  const requests = [];
  const gitlab = new GitLabClient(base, token, async (_url, options) => {
    const body = JSON.parse(options.body);
    const { list } = body.variables;
    requests.push(list);
    assert.match(body.query, /issues\(first: 1, filters: \{ iids: \$iids \}\)/);
    assert.deepEqual(body.variables, { path: config.projectPath, board: board.id, list, iids: ['42'] });
    const nodes = list === id(99) ? [] : [{
      id: list, title: 'Same name', issues: { nodes: list === id(17) ? [{ iid: '42', state: 'opened' }] : [] },
    }];
    return graph({ project: { board: { lists: { nodes } } } });
  });
  assert.equal(await gitlab.contains(config, id(14), 42), false);
  assert.equal(await gitlab.contains(config, id(17), 42), true);
  await assert.rejects(gitlab.contains(config, id(99), 42), /欄位已變更/);
  assert.deepEqual(requests, [id(14), id(17), id(99)]);
});

test('preserves the authoritative REST confidentiality state', async () => {
  for (const value of [true, false, undefined]) {
    const gitlab = new GitLabClient(base, token,
      async () => rest({ ...issue, project_id: 23, confidential: value }));
    assert.equal((await gitlab.issue(23, 42)).confidential, value);
  }
});
test('uses raw list IDs and Board GID for CE moves after a column rename', async () => {
  const gitlab = new GitLabClient(base, token, async (url, options) => {
    const body = JSON.parse(options.body);
    assert.match(body.query, /IssueMoveListInput!/);
    assert.deepEqual(body.variables.input, {
      projectPath: 'group/project', boardId: board.id, iid: '42', fromListId: '13', toListId: '14',
    });
    return graph({ issueMoveList: { issue: { iid: '42', state: 'opened' }, errors: [] } });
  });
  await gitlab.move(config, 42, { id: id(13), kind: 'backlog', title: 'Open' },
    { id: id(14), kind: 'label', title: 'Renamed', label: 'Renamed' });
});

test('rejects errors inside successful GraphQL HTTP responses', async () => {
  const gitlab = new GitLabClient(base, token, async () => Response.json({ data: { project: null }, errors: [{ message: token }] }));
  await assert.rejects(gitlab.lists(config), error => /GraphQL/.test(error.message) && !error.message.includes(token));
});

test('normalizes complete GitLab site URLs for HTTP and HTTPS', () => {
  assert.equal(normalizeBaseUrl(' HTTP://GITLAB.example.test:8929/gitlab/// '), httpBase);
  assert.equal(normalizeBaseUrl(' https://GITLAB.example.test/gitlab/ '), base);
});

test('rejects malformed GitLab site addresses before connecting', async t => {
  const invalid = [
    ['missing scheme', 'gitlab.example.test'],
    ['missing slashes', 'https:gitlab.example.test'],
    ['missing authority', 'http:///gitlab.example.test'],
    ['unsupported protocol', 'ssh://gitlab.example.test'],
    ['invalid port', 'http://gitlab.example.test:65536/gitlab'],
    ['embedded credentials', 'http://user:secret@gitlab.example.test'],
    ['empty user info', 'https://@gitlab.example.test'],
    ['query string', 'http://gitlab.example.test/gitlab?example=value'],
    ['empty query string', 'https://gitlab.example.test/gitlab?'],
    ['fragment', 'http://gitlab.example.test/gitlab#fragment'],
    ['empty fragment', 'https://gitlab.example.test/gitlab#'],
  ];
  for (const [name, address] of invalid) {
    await t.test(name, () => assert.throws(() => normalizeBaseUrl(address), /站台網址/));
  }
});

for (const [protocol, site] of [['HTTPS', base], ['HTTP', httpBase]]) {
  test('uses a scoped PAT over ' + protocol + ' and refuses redirects', async () => {
    const requests = [];
    const projectUrl = site + '/group/project';
    const project = { id: 23, path: 'group/project', cloneUrl: projectUrl + '.git' };
    const tokenUrl = site + '/api/v4/personal_access_tokens/self';
    const projectApiUrl = site + '/api/v4/projects/group%2Fproject';
    const graphUrl = site + '/api/graphql';
    const issueApiUrl = site + '/api/v4/projects/23/issues/42';
    const gitlab = new GitLabClient(site + '/', token, async (url, options) => {
      requests.push([url, options.method, options.redirect, options.headers['PRIVATE-TOKEN'], options.headers.Authorization]);
      if (url === tokenUrl) return rest({ active: true, revoked: false, scopes: ['api'], user_id: 5 });
      if (url === projectApiUrl) return rest({
        id: project.id, path_with_namespace: project.path, http_url_to_repo: project.cloneUrl, default_branch: 'main',
      });
      if (url === graphUrl) return graph({ project: { boards: page([board]) } });
      return new Response(null, { status: 302, headers: { location: 'https://elsewhere.test' } });
    });
    const connected = await gitlab.connect(project.path);
    assert.deepEqual(connected, { baseUrl: site, projectId: project.id, projectPath: project.path, userId: 5 });
    assert.deepEqual(await gitlab.boards(connected), [board]);
    assert.equal(issueUrl(connected, 42), projectUrl + '/-/issues/42');
    assert.equal(mrUrl(connected, 7), projectUrl + '/-/merge_requests/7');
    assert.equal(cloneUrl(connected, project), project.cloneUrl);

    const differentPort = new URL(project.cloneUrl);
    differentPort.port = '8081';
    const differentProtocol = protocol === 'HTTPS' ? 'http:' : 'https:';
    const mismatches = [
      { id: 24 },
      { path: 'group/other' },
      { cloneUrl: project.cloneUrl.replace('gitlab.example.test', 'elsewhere.test') },
      { cloneUrl: project.cloneUrl.replace(/^https?:/, differentProtocol) },
      { cloneUrl: differentPort.href },
      { cloneUrl: project.cloneUrl.replace('/project.git', '/other.git') },
    ];
    for (const mismatch of mismatches) {
      assert.throws(() => cloneUrl(connected, { ...project, ...mismatch }), /正式站台網址/);
    }
    await assert.rejects(gitlab.issue(23, 42), { message: /正式站台網址.*HTTP 302/ });
    assert.deepEqual(requests, [
      [tokenUrl, 'GET', 'manual', token, undefined],
      [projectApiUrl, 'GET', 'manual', token, undefined],
      [graphUrl, 'POST', 'manual', undefined, 'Bearer ' + token],
      [issueApiUrl, 'GET', 'manual', token, undefined],
    ]);

    const readOnly = new GitLabClient(site, token,
      async () => rest({ active: true, revoked: false, scopes: ['read_api'], user_id: 5 }));
    await assert.rejects(readOnly.userId(), /api 範圍/);
  });
}

test('reports GitLab connection errors for the configured protocol', async () => {
  const fail = async () => { throw new Error(token); };
  await assert.rejects(new GitLabClient(httpBase, token, fail).userId(),
    { message: '無法連線到 GitLab，請確認站台網址與網路。' });
  await assert.rejects(new GitLabClient(base, token, fail).userId(),
    { message: '無法連線到 GitLab，請確認網路與 HTTPS 憑證。' });
});

test('lists member groups and subgroup projects using the configured API path', async () => {
  const requests = [];
  const gitlab = new GitLabClient(httpBase, token, async (url, options) => {
    const request = new URL(url);
    requests.push([request.pathname, Object.fromEntries(request.searchParams)]);
    assert.equal(options.method, 'GET');
    assert.equal(options.headers['PRIVATE-TOKEN'], token);
    assert.equal(options.redirect, 'manual');
    if (request.pathname.endsWith('/groups')) {
      if (request.searchParams.get('page') === '1') {
        const headers = { Link: '</gitlab/api/v4/groups?page=2>; rel="next"', 'X-Next-Page': '1' };
        return Response.json([{ id: 4, name: 'Team', full_path: 'team' }], { headers });
      }
      return rest([{ id: 6, name: 'Team', full_path: 'other/team' }]);
    }
    if (request.searchParams.get('page') === '1') {
      return Response.json([{ id: 23, path_with_namespace: 'team/subgroup/first' }],
        { headers: { 'X-Next-Page': '2' } });
    }
    return rest([{ id: 24, path_with_namespace: 'team/second' }]);
  });
  assert.deepEqual(await gitlab.listGroups(), [
    { id: 4, name: 'Team', fullPath: 'team' }, { id: 6, name: 'Team', fullPath: 'other/team' },
  ]);
  const first = await gitlab.listGroupProjectsPage(4);
  assert.deepEqual(first, { items: [{ id: 23, path: 'team/subgroup/first' }], next: '2' });
  assert.equal(requests.length, 3);
  assert.deepEqual((await gitlab.listGroupProjectsPage(4, first.next)).items, [{ id: 24, path: 'team/second' }]);
  const groupQuery = { all_available: 'false', per_page: '100' };
  const repoQuery = { include_subgroups: 'true', with_shared: 'false', per_page: '100' };
  assert.deepEqual(requests, [
    ['/gitlab/api/v4/groups', { ...groupQuery, page: '1' }],
    ['/gitlab/api/v4/groups', { ...groupQuery, page: '2' }],
    ['/gitlab/api/v4/groups/4/projects', { ...repoQuery, page: '1' }],
    ['/gitlab/api/v4/groups/4/projects', { ...repoQuery, page: '2' }],
  ]);
});

test('rejects unsafe listing cursors before requesting another page', async t => {
  const projectsPath = '/gitlab/api/v4/groups/4/projects';
  const cases = [
    ['outside site', '1', { Link: '<https://elsewhere.test' + projectsPath + '?page=2>; rel="next"' }],
    ['outside API prefix', '1', { Link: '</api/v4/groups/4/projects?page=2>; rel="next"' }],
    ['other group', '1', { Link: '</gitlab/api/v4/groups/5/projects?page=2>; rel="next"' }],
    ['link user info', '1', { Link: '<https://reader@gitlab.example.test' + projectsPath + '?page=2>; rel="next"' }],
    ['link fragment', '1', { Link: '<?page=2#section>; rel="next"' }],
    ['changed filter', '1', { Link: '<?with_shared=true&page=2>; rel="next"' }],
    ['repeated filter', '1', { Link: '<?with_shared=false&with_shared=true&page=2>; rel="next"' }],
    ['backward Link page', '2', { Link: '<?page=1>; rel="next"' }],
    ['backward header page', '2', { 'X-Next-Page': '1' }],
    ['skipped page', '1', { 'X-Next-Page': '3' }],
    ['unsafe integer', '1', { 'X-Next-Page': '9007199254740992' }],
  ];
  for (const [name, pageNumber, headers] of cases) {
    await t.test(name, async () => {
      let calls = 0;
      const gitlab = new GitLabClient(base, token, async () => {
        calls++;
        return Response.json([], { headers });
      });
      await assert.rejects(gitlab.listGroupProjectsPage(4, pageNumber), /分頁/);
      assert.equal(calls, 1);
    });
  }
});

test('stops group discovery at the page limit and reports cancellation and access errors', async () => {
  let calls = 0;
  const paged = new GitLabClient(base, token, async () => {
    calls++;
    return Response.json([], { headers: { 'X-Next-Page': String(calls + 1) } });
  });
  await assert.rejects(paged.listGroups(), /100 頁/);
  assert.equal(calls, 100);
  const controller = new AbortController();
  const cancelled = new GitLabClient(base, token, async (_url, options) => {
    controller.abort();
    assert.equal(options.signal.aborted, true);
    return rest([]);
  });
  await assert.rejects(cancelled.listGroups(controller.signal), { name: 'AbortError' });
  const denied = new GitLabClient(base, token, async () => new Response(null, { status: 403 }));
  await assert.rejects(denied.listGroups(), /HTTP 403/);
});

test('lists all project merge request states and accepts fork sources for the target project', async () => {
  const requests = [];
  const gitlab = new GitLabClient(base, token, async (url, options) => {
    const request = new URL(url);
    requests.push([options.method, request.pathname, Object.fromEntries(request.searchParams)]);
    if (request.searchParams.get('page') === '1') {
      return Response.json([{ iid: 7, title: 'Fork contribution', state: 'opened', project_id: 23,
        source_project_id: 25, target_project_id: 23 }], { headers: { 'X-Next-Page': '2' } });
    }
    return rest([{ iid: 6, title: 'Merged change', state: 'merged', project_id: 23 }]);
  });
  const first = await gitlab.listProjectMergeRequestsPage(23);
  assert.deepEqual(first, { items: [{ iid: 7, title: 'Fork contribution', state: 'opened' }], next: '2' });
  assert.deepEqual((await gitlab.listProjectMergeRequestsPage(23, first.next)).items,
    [{ iid: 6, title: 'Merged change', state: 'merged' }]);
  assert.deepEqual(requests, ['1', '2'].map(page => [
    'GET', '/gitlab/api/v4/projects/23/merge_requests', { scope: 'all', state: 'all', per_page: '100', page },
  ]));
  for (const project_id of [23, 24]) {
    const mismatch = new GitLabClient(base, token, async () => rest([
      { iid: 7, title: 'Another project', state: 'opened', project_id, target_project_id: 24 },
    ]));
    await assert.rejects(mismatch.listProjectMergeRequestsPage(23), /資料格式/);
  }
});

test('updates only the marked Workpad owned by the active account', async () => {
  const owned = workpadBody('initial');
  const operations = [];
  const gitlab = new GitLabClient(base, token, async (url, options) => {
    const request = new URL(url);
    operations.push([options.method, request.pathname]);
    if (request.searchParams.get('page') === '1') {
      return Response.json([{ id: 1, author: { id: 5 }, body: '## Codex Workpad\n\nPersonal notes' }],
        { headers: { 'x-next-page': '2' } });
    }
    if (request.searchParams.get('page') === '2') return rest([{ id: 9, author: { id: 5 }, body: owned }]);
    if (options.method === 'GET') return rest({ id: 9, author: { id: 5 }, body: owned });
    return rest({ id: 9, author: { id: 5 }, body: JSON.parse(options.body).body });
  });
  assert.equal((await gitlab.workpad(config, 42)).id, 9);
  const note = await gitlab.workpadById(config, 42, 9);
  await gitlab.updateWorkpad(config, 42, note, workpadBody('later'));
  assert.deepEqual(operations.map(([method]) => method), ['GET', 'GET', 'GET', 'PUT']);
  const other = new GitLabClient(base, token,
    async () => rest([{ id: 9, author: { id: 8 }, body: owned }]));
  await assert.rejects(other.workpad(config, 42), /其他帳號/);
});

test('rejects a Workpad with the wrong issue, author, note ID, or marker in the write query', async () => {
  const changes = [
    note => { note.discussion.noteable.id = 'gid://gitlab/Issue/102'; },
    note => { note.author.id = 'gid://gitlab/User/6'; },
    note => { note.id = 'gid://gitlab/Note/10'; },
    note => { note.body = 'Human-authored note'; },
  ];
  for (const modify of changes) {
    const snapshot = writeStateFixture();
    modify(snapshot.note);
    const gitlab = new GitLabClient(base, token, async () => graph(snapshot));
    await assert.rejects(gitlab.readWriteState(config, 42, { note: 9 }), /GitLab/);
  }
});

test('reads branch, Issue, MR and latest Workpad together before a direct PUT', async () => {
  const reference = 'Issue [#42](https://gitlab.example.test/gitlab/group/project/-/issues/42)';
  let current = workpadBody(withVerification(reference, 'old result', reference)) + '\n\nLatest human text';
  const methods = [];
  const gitlab = new GitLabClient(base, token, async (url, options) => {
    methods.push(options.method);
    const body = JSON.parse(options.body);
    if (options.method === 'POST') {
      assert.equal(url, base + '/api/graphql');
      assert.match(body.query, /tree\(ref: \$branch, refType: HEADS\)/);
      assert.match(body.query, /diffHeadSha/);
      assert.deepEqual(body.variables, { path: config.projectPath, board: board.id, ready: config.ready,
        progress: config.progress, review: config.review, iid: '42', iids: ['42'], branch: 'symphony/issue-42',
        mr: '7', note: 'gid://gitlab/Note/9' });
      return graph(writeStateFixture(current));
    }
    assert.equal(url, base + '/api/v4/projects/23/issues/42/notes/9');
    current = body.body;
    return rest({ id: 9, author: { id: 5 }, body: current });
  });
  const read = await gitlab.readWriteState(config, 42, { branch: 'symphony/issue-42', mr: 7, note: 9 });
  assert.deepEqual([read.ready, read.progress, read.review], [false, true, false]);
  assert.equal(read.issue.confidential, false);
  assert.equal(read.head, 'a'.repeat(40));
  assert.equal(read.mr.description, 'Current MR body');
  await gitlab.updateWorkpad(config, 42, read.note, read.note.body);
  await gitlab.updateWorkpad(config, 42, read.note, withVerification(read.note.body, 'latest result', reference));
  assert.deepEqual(methods, ['POST', 'PUT']);
  assert.equal(current, workpadBody(withVerification(reference, 'latest result', reference)) + '\n\nLatest human text');
});

test('rejects incomplete or mismatched resources in an otherwise successful write query', async () => {
  const changes = [
    result => { result.project.id = 'gid://gitlab/Project/99'; },
    result => { result.project.board.progress.nodes[0].id = id(99); },
    result => { result.project.board.review.nodes[0].issues.nodes = [{ iid: '99', state: 'opened' }]; },
    result => { delete result.project.mergeRequest.description; },
  ];
  for (const modify of changes) {
    const snapshot = writeStateFixture();
    modify(snapshot);
    const gitlab = new GitLabClient(base, token, async () => graph(snapshot));
    await assert.rejects(gitlab.readWriteState(config, 42, { mr: 7 }));
  }
});

test('replaces recognized legacy verification while preserving other text and handling retries', () => {
  const reference = 'Issue [#42](https://gitlab.example.test/gitlab/group/project/-/issues/42)';
  const introductory = 'Human introduction\r\n\r\n' + reference + '\r\n\r\n';
  const trailing = '\r\n\r\nHuman follow-up\r\n';
  const legacy = [
    '本機驗證通過\r\n\r\n    synthetic old command\r\n    git diff --cached --check',
    '提交 \x60' + 'a'.repeat(40) + '\x60\r\n\r\n本機驗證通過\r\n\r\n- check-1 · 退出碼 0\r\n- git-diff · 退出碼 0',
  ];
  for (const old of legacy) {
    const body = withVerification(introductory + old + trailing, 'latest result', reference);
    assert.equal((body.match(/verification:start/g) ?? []).length, 1);
    assert.ok(body.startsWith(introductory) && body.endsWith(trailing));
    assert.ok(!body.includes(old));
    assert.equal(withVerification(body, 'latest result', reference), body);
  }
  const edited = introductory + 'Human-authored validation plan' + trailing;
  const annotated = withVerification(edited, 'latest result', reference);
  assert.ok(annotated.startsWith(edited));
  assert.equal(withVerification(annotated, 'latest result', reference), annotated);
});

test('replaces the entire legacy proof through its last built-in diff check', () => {
  const reference = 'Issue [#42](https://gitlab.example.test/gitlab/group/project/-/issues/42)';
  const introduction = reference + '\r\n\r\nHuman introduction\r\n\r\n';
  const old = '本機驗證通過\r\n\r\n    git diff --cached --check\r\n    synthetic-old-check\r\n    git diff --cached --check';
  const followUp = '\r\n\r\n    Human indented follow-up\r\n';
  const updated = withVerification(introduction + old + followUp, 'current proof', reference);
  assert.ok(updated.startsWith(introduction) && updated.endsWith(followUp));
  assert.doesNotMatch(updated, /synthetic-old-check|git diff --cached --check/);
  assert.equal((updated.match(/verification:start/g) ?? []).length, 1);
  assert.equal(updated.replace(/\r\n/g, '').includes('\n'), false);
  assert.equal(withVerification(updated, 'current proof', reference), updated);
});

test('updates only the description of the exact recorded merge request', async () => {
  const route = '/api/v4/projects/23/merge_requests/7';
  const fields = { iid: 7, source_project_id: 23, target_project_id: 23, source_branch: 'symphony/issue-42',
    target_branch: 'main', state: 'opened', draft: true, sha: 'a'.repeat(40), description: 'existing description' };
  const methods = [];
  const gitlab = new GitLabClient(base, token, async (url, options) => {
    assert.equal(url, base + route);
    methods.push(options.method);
    if (options.method === 'GET') return rest(fields);
    const update = JSON.parse(options.body);
    assert.deepEqual(update, { description: 'latest result' });
    return rest({ ...fields, ...update });
  });
  assert.equal((await gitlab.mergeRequest(config, 7)).description, 'existing description');
  assert.equal((await gitlab.updateMrDescription(config, 7, 'latest result')).sha, fields.sha);
  assert.deepEqual(methods, ['GET', 'PUT']);
});

test('matches an MR by both project IDs and exact source and target refs', async () => {
  const fields = { iid: 7, source_project_id: 23, target_project_id: 23, source_branch: 'symphony/issue-42',
    target_branch: 'main', state: 'opened', draft: true, sha: 'a'.repeat(40) };
  const gitlab = new GitLabClient(base, token, async url => {
    const query = new URL(url).searchParams;
    assert.equal(query.get('source_branch'), fields.source_branch);
    assert.equal(query.get('target_branch'), fields.target_branch);
    return rest([{ ...fields, iid: 9, source_project_id: 8 }, fields]);
  });
  assert.equal((await gitlab.findMr(config, fields.source_branch, fields.target_branch)).iid, 7);
});
