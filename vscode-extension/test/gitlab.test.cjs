const assert = require('node:assert/strict');
const test = require('node:test');
const { GitLabClient, cloneUrl, issueUrl, selectColumns, withVerification, workpadBody } = require('../out/gitlab');

const base = 'https://gitlab.example.test/gitlab';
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

test('uses a scoped PAT and canonical Git URL while refusing redirects', async () => {
  const requests = [];
  const clone = base + '/group/project.git';
  const gitlab = new GitLabClient(base, token, async (url, options) => {
    requests.push(url);
    assert.equal(options.headers['PRIVATE-TOKEN'], token);
    assert.equal(options.redirect, 'manual');
    if (url.endsWith('/personal_access_tokens/self')) return rest({ active: true, revoked: false, scopes: ['api'], user_id: 5 });
    if (url.endsWith('/projects/group%2Fproject')) return rest({
      id: 23, path_with_namespace: 'group/project', http_url_to_repo: clone, default_branch: 'main',
    });
    return new Response(null, { status: 302, headers: { location: 'https://elsewhere.test' } });
  });
  const connected = await gitlab.connect('group/project');
  assert.equal(connected.projectId, 23);
  assert.equal(issueUrl(connected, 42), base + '/group/project/-/issues/42');
  assert.throws(() => cloneUrl(connected, { id: 23, path: 'group/project', cloneUrl: 'https://elsewhere.test/project.git' }), /網址已變更/);
  await assert.rejects(gitlab.issue(23, 42), /HTTP 302/);
  assert.equal(requests.length, 3);
  const readOnly = new GitLabClient(base, token,
    async () => rest({ active: true, revoked: false, scopes: ['read_api'], user_id: 5 }));
  await assert.rejects(readOnly.userId(), /api 範圍/);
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
