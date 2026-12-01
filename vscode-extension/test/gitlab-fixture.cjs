const http = require('node:http');

const token = 'fixture-pat';
const alternateToken = 'fixture-new-pat';
const groups = [
  { id: 4, name: 'Team', full_path: 'team' },
  { id: 5, name: 'Other team', full_path: 'other' },
];
const projects = [
  { id: 22, path_with_namespace: 'team/first' },
  { id: 23, path_with_namespace: 'team/subgroup/second' },
  { id: 55, path_with_namespace: 'other/toolbox' },
  { id: 99, path_with_namespace: 'shared/external' },
];
const alex = { id: 5, name: 'Alex' };
const kai = { id: 6, name: 'Kai' };
const milestone = { id: 91, title: 'December release' };
const gid = (type, id) => 'gid://gitlab/' + type + '/' + id;
const page = (nodes, next) => ({ nodes, pageInfo: { hasNextPage: Boolean(next), endCursor: next ?? null } });
const gql = data => Response.json({ data });

function issue(id, project, iid, title, fields = {}) {
  return {
    id, iid, title, project_id: project.id, references: { full: project.path_with_namespace + '#' + iid },
    state: 'opened', confidential: false, labels: [], assignees: [alex], milestone: null,
    description: 'Review the acceptance criteria.\n\n- Confirm the workspace behaves as expected.',
    ...fields,
  };
}

function mr(id, project, iid, title, fields = {}) {
  return {
    id, iid, title, project_id: project.id, target_project_id: project.id, source_project_id: project.id,
    references: { full: project.path_with_namespace + '!' + iid }, state: 'opened',
    source_branch: 'feature/fixture', target_branch: 'main', draft: false, assignees: [alex], reviewers: [kai],
    description: 'This MR has a distinct project identity.',
    ...fields,
  };
}

const issues = [
  issue(101, projects[0], 42, 'Track the Windows rollout', {
    labels: ['Ops'], milestone, description: 'Checklist\n\n<em>literal markup</em>\n\nKeep the release notes current.',
  }),
  issue(102, projects[1], 42, 'Align the deployment notes', { labels: ['Docs'] }),
  issue(103, projects[0], 43, 'Confidential task', { confidential: true }),
  issue(104, projects[1], 44, 'Closed regression', { state: 'closed' }),
  issue(105, projects[1], 45, 'Assigned to another user', { assignees: [kai], milestone }),
  issue(106, projects[3], 42, 'Outside the Group'),
  issue(107, projects[2], 42, 'Work in the other Group', { assignees: [alex, kai] }),
];
const requests = [
  mr(201, projects[0], 7, 'Fork contribution', { source_project_id: 88, draft: true, assignees: [kai], reviewers: [alex] }),
  mr(202, projects[1], 7, 'Update subgroup tooling'),
  mr(203, projects[1], 8, 'Merged change from removed fork', { source_project_id: null, state: 'merged' }),
  mr(204, projects[3], 7, 'Shared external request'),
  mr(205, projects[2], 7, 'Request in the other Group', { reviewers: [alex] }),
];

function projectBoard(projectId, offset = 0) {
  const boardId = (projectId === 22 ? 12 : projectId === 23 ? 22 : 32) + offset;
  return { id: gid('Board', boardId), name: offset ? 'Alternate' : 'Development' };
}

function projectColumns(board) {
  const id = Number(board.split('/').at(-1));
  const open = { id: gid('List', id + 1), title: 'Open', listType: 'backlog', position: null, label: null };
  const doing = { id: gid('List', id + 2), title: 'Doing', listType: 'label', position: 1, label: { title: 'Doing' } };
  const review = { id: gid('List', id + 3), title: 'Review', listType: 'label', position: 2, label: { title: 'Review' } };
  return [open, doing, review];
}

function paged(url, items) {
  const size = 3;
  const number = Number(url.searchParams.get('page') ?? 1);
  const end = number * size;
  return Response.json(items.slice(end - size, end), { headers: end < items.length ? { 'X-Next-Page': String(number + 1) } : {} });
}

function fixtureResponse(input, { method = 'GET', headers = {}, body } = {}) {
  const url = new URL(input);
  const apiStart = url.pathname.lastIndexOf('/api/');
  const route = url.pathname.slice(apiStart);
  const base = url.origin + url.pathname.slice(0, apiStart);
  const pat = headers['PRIVATE-TOKEN'] ?? headers.Authorization?.slice(7);
  if (pat !== token && pat !== alternateToken) return Response.json({}, { status: 401 });
  const userId = pat === token ? alex.id : kai.id;
  if (route === '/api/graphql' && method === 'POST') {
    return graphResponse(JSON.parse(body));
  }
  if (method !== 'GET') return Response.json({}, { status: 405 });
  if (route === '/api/v4/personal_access_tokens/self') return Response.json({ active: true, scopes: ['api'], user_id: userId });
  if (route === '/api/v4/groups') return paged(url, groups);
  const groupRoute = /^\/api\/v4\/groups\/(\d+)(?:\/(issues|merge_requests|boards|milestones))?$/.exec(route);
  if (groupRoute) {
    const group = groups.find(item => item.id === Number(groupRoute[1]));
    if (!group) return Response.json({}, { status: 404 });
    if (!groupRoute[2]) return Response.json(group);
    if (groupRoute[2] === 'boards') return Response.json(group.id === 4 ? [{ id: 77, name: 'Release Board' }] : []);
    if (groupRoute[2] === 'milestones') return Response.json(group.id === 4 ? [milestone] : []);
    const isIssue = groupRoute[2] === 'issues';
    const data = isIssue ? issues : requests;
    const state = url.searchParams.get('state');
    const assignee = url.searchParams.get('scope') === 'assigned_to_me' ? userId : Number(url.searchParams.get('assignee_id'));
    const reviewer = Number(url.searchParams.get('reviewer_id'));
    const visibleProjects = group.id === 4 ? [22, 23, 99] : [55];
    return paged(url, data.filter(item => visibleProjects.includes(item.project_id) && (state === 'all' || item.state === state)
      && (!assignee || item.assignees.some(user => user.id === assignee))
      && (!reviewer || item.reviewers.some(user => user.id === reviewer))));
  }
  const projectRoute = /^\/api\/v4\/projects\/(\d+)(?:\/(issues|merge_requests)\/(\d+))?$/.exec(route);
  if (projectRoute) {
    const project = projects.find(item => item.id === Number(projectRoute[1]));
    if (project && !projectRoute[2]) return Response.json({
      ...project, http_url_to_repo: base + '/' + project.path_with_namespace + '.git', default_branch: 'main', archived: false,
    });
    const data = projectRoute[2] === 'issues' ? issues : requests;
    const item = data.find(value => value.project_id === project?.id && value.iid === Number(projectRoute[3]));
    if (item) return Response.json(item);
  }
  return Response.json({}, { status: 404 });
}

function graphResponse({ query, variables }) {
  if (query.includes('SymphonyGroupBoardLists')) {
    if (variables.path !== 'team' || variables.board !== gid('Board', 77)) return gql({ group: { board: null } });
    return gql({ group: { board: {
      id: gid('Board', 77), hideBacklogList: true, hideClosedList: true,
      lists: variables.after ? page([{ id: gid('List', 75), listType: 'label' }])
        : page([{ id: gid('List', 72), listType: 'backlog' }, { id: gid('List', 73), listType: 'label' }], 'more-lists'),
    } } });
  }
  if (query.includes('SymphonyGroupBoardIssues')) {
    const ids = variables.list === gid('List', 73) ? variables.after ? [105] : [101]
      : variables.list === gid('List', 75) ? [102] : [103];
    const next = variables.list === gid('List', 73) && !variables.after ? 'more-issues' : undefined;
    return gql({ boardList: { id: variables.list, issues: page(ids.map(id => ({ id: gid('Issue', id) })), next) } });
  }
  const project = projects.find(item => item.path_with_namespace === variables.path);
  if (!project) return gql({ project: null });
  if (query.includes('SymphonyBoards')) {
    return gql({ project: { boards: page([projectBoard(project.id), projectBoard(project.id, 100)]) } });
  }
  if (query.includes('SymphonyLists')) return gql({ project: { board: { lists: page(projectColumns(variables.board)) } } });
  if (query.includes('SymphonyWriteState')) {
    const item = issues.find(issue => issue.project_id === project.id && String(issue.iid) === variables.iid);
    if (!item) return gql({ project: { issue: null } });
    const [ready, progress, review] = projectColumns(variables.board).map((list, index) => page([{
      ...list, id: variables[['ready', 'progress', 'review'][index]],
      issues: page((item.iid === 45 ? index === 1 : index === 0) ? [{ iid: item.iid, state: item.state }] : []),
    }]));
    return gql({ project: { id: gid('Project', project.id),
      issue: { ...item, id: gid('Issue', item.id) }, board: { id: variables.board, ready, progress, review },
    } });
  }
  return Response.json({}, { status: 405 });
}

async function startFixture() {
  const server = http.createServer(async (request, response) => {
    try {
      const body = [];
      for await (const chunk of request) body.push(chunk);
      const result = fixtureResponse('http://127.0.0.1:' + server.address().port + request.url, {
        method: request.method, headers: { 'PRIVATE-TOKEN': request.headers['private-token'], Authorization: request.headers.authorization },
        body: Buffer.concat(body).toString('utf8'),
      });
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(await result.text());
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, url: 'http://127.0.0.1:' + server.address().port + '/gitlab' };
}

module.exports = { alternateToken, fixtureResponse, gid, groups, issues, projectBoard, projects, requests, startFixture, token };

if (require.main === module) {
  startFixture().then(({ url }) => {
    process.stdout.write('GitLab URL ' + url + '\nFixture PAT ' + token + '\n');
  }).catch(error => {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  });
}
