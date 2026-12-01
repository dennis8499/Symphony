export interface Connection {
  baseUrl: string;
  projectId: number;
  projectPath: string;
  userId: number;
}

export interface Board {
  id: string;
  name: string;
}

export interface BoardList {
  id: string;
  title: string;
  kind: 'backlog' | 'label' | 'closed';
  position: number;
  label?: string;
}

export interface BoardSettings extends Connection {
  board: Board;
  ready: string;
  progress: string;
  review: string;
}

export interface IssueCard {
  iid: number;
  title: string;
  state: 'opened' | 'closed';
  confidential?: boolean;
}

export interface Issue extends IssueCard {
  description: string;
  labels: string[];
  assigneeId?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface Project {
  id: number;
  path: string;
  cloneUrl: string;
  defaultBranch?: string;
  archived: boolean;
}

export interface GitLabGroup {
  id: number;
  name: string;
  fullPath: string;
}

export type WorkGroup = Pick<GitLabGroup, 'id' | 'fullPath'>;
export type IssueQuery = { scope: 'assigned_to_me' | 'all'; state: 'opened' | 'closed' | 'all' };
export type MrQuery = {
  role: 'all' | 'reviewer' | 'assigned';
  state: IssueQuery['state'] | 'merged';
};

export interface WorkOption { id: number; title: string }

interface WorkIdentity {
  id: number;
  projectId: number;
  projectPath: string;
}

export interface WorkIssue extends WorkIdentity, IssueCard {
  kind: 'issue';
  labels: string[];
  assignees: string[];
  milestone?: WorkOption;
}

export interface WorkMr extends WorkIdentity, MergeRequestChoice {
  kind: 'mr';
  source?: string;
  target?: string;
  draft: boolean;
}

export type WorkItem = WorkIssue | WorkMr;
export type WorkKind = WorkItem['kind'];
export type WorkDetail = WorkItem & { description: string };

export type ProjectChoice = Pick<Project, 'id' | 'path'>;

export interface MergeRequestChoice {
  iid: number;
  title: string;
  state: string;
}

export interface MergeRequest {
  iid: number;
  sourceProject: number;
  targetProject: number;
  source: string;
  target: string;
  sha?: string;
  state: string;
  draft: boolean;
  description: string;
}

export interface Workpad {
  id: number;
  author: number;
  body: string;
}

export interface WriteStateFields {
  branch?: string;
  mr?: number;
  note?: number;
}

export interface WriteState {
  issue: Omit<Issue, 'labels'>;
  columns: ReturnType<typeof selectColumns>;
  ready: boolean;
  progress: boolean;
  review: boolean;
  head?: string;
  mr?: MergeRequest;
  note?: Workpad;
}

export interface Page<T> {
  items: T[];
  next?: string;
}

type Dict = Record<string, unknown>;
type Method = 'GET' | 'POST' | 'PUT';
const apiTimeout = 20_000;
const groupPageLimit = 100;
const workpadMarker = '<!-- symphony-gitlab-board:workpad -->';
const verificationStart = '<!-- symphony-gitlab-board:verification:start -->';
const verificationEnd = '<!-- symphony-gitlab-board:verification:end -->';
type GlobalIdKind = 'Board' | 'List' | 'Project' | 'Issue' | 'Note' | 'User';

export class GitLabHttpError extends Error {
  constructor(readonly status: number) {
    const reason = status === 401 || status === 403 ? '權杖無效或帳號權限不足'
      : status === 404 ? '資源不存在或帳號無法讀取'
      : status >= 300 && status < 400 ? '站台重新導向，請使用 GitLab 的正式站台網址'
      : status === 429 ? '請求過於頻繁，請稍後重試' : 'GitLab 未接受請求';
    super(reason + '（HTTP ' + status + '）。');
  }
}

/** A create rejected before a write can be repeated after the problem is fixed. */
export function isRejectedWrite(error: unknown): boolean {
  return error instanceof GitLabHttpError && [400, 401, 403, 404, 405, 413, 422, 429].includes(error.status);
}

export function normalizeBaseUrl(raw: string): string {
  const input = raw.trim();
  const authority = /^https?:\/\/([^/]+)/i.exec(input)?.[1];
  if (authority && !authority.includes('@') && !/[\\?#\r\n\t]/.test(input)) {
    try {
      const url = new URL(input);
      return url.origin + url.pathname.replace(/\/+$/, '');
    } catch {
      // Use the same setup guidance for invalid addresses.
    }
  }
  throw new Error('請輸入 GitLab 的完整 HTTP 或 HTTPS 站台網址。');
}

function object(value: unknown): Dict {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Dict;
  throw invalidData();
}

function array(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  throw invalidData();
}

function requiredString(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value;
  throw invalidData();
}

function namespacePath(value: unknown): string {
  const path = requiredString(value);
  if (path.split('/').some(part => !part.trim() || part === '.' || part === '..')) throw invalidData();
  return path;
}

function positiveId(value: unknown): number {
  const number = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  if (typeof number === 'number' && Number.isSafeInteger(number) && number > 0) return number;
  throw invalidData();
}

function globalId(value: unknown, kind: GlobalIdKind): string {
  const id = requiredString(value);
  const prefix = 'gid://gitlab/' + kind + '/';
  if (!id.startsWith(prefix) || String(positiveId(id.slice(prefix.length))) !== id.slice(prefix.length)) {
    throw invalidData();
  }
  return id;
}

function globalIdNumber(value: unknown, kind: GlobalIdKind): number {
  return positiveId(globalId(value, kind).split('/').at(-1));
}

function markdown(value: unknown): string {
  if (value === null) return '';
  if (typeof value !== 'string') throw invalidData();
  return value;
}

function commitSha(value: unknown): string {
  const sha = requiredString(value);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw invalidData();
  return sha;
}

function invalidData(): Error {
  return new Error('GitLab 回傳的資料格式不符合預期。');
}

function parsePage<T>(value: unknown, parse: (value: unknown) => T): Page<T> {
  const data = object(value);
  const info = object(data.pageInfo);
  if (typeof info.hasNextPage !== 'boolean') throw invalidData();
  return {
    items: array(data.nodes).map(parse),
    next: info.hasNextPage ? requiredString(info.endCursor) : undefined,
  };
}

function parseIssue(value: unknown): IssueCard {
  const data = object(value);
  const state = requiredString(data.state).toLowerCase();
  if (state !== 'opened' && state !== 'closed') throw invalidData();
  return { iid: positiveId(data.iid), title: requiredString(data.title), state,
    confidential: typeof data.confidential === 'boolean' ? data.confidential : undefined };
}

function parseGroup(value: unknown): GitLabGroup {
  const fields = object(value);
  return { id: positiveId(fields.id), name: requiredString(fields.name), fullPath: namespacePath(fields.full_path) };
}

function parseWorkOption(value: unknown): WorkOption {
  const fields = object(value);
  return { id: positiveId(fields.id), title: requiredString(fields.title) };
}

function parseWorkItem(value: unknown, kind: WorkKind): WorkItem {
  const fields = object(value);
  const iid = positiveId(fields.iid);
  const projectId = positiveId(fields.project_id);
  const suffix = (kind === 'issue' ? '#' : '!') + iid;
  const reference = requiredString(object(fields.references).full);
  if (!reference.endsWith(suffix)) throw invalidData();
  const identity = { id: positiveId(fields.id), projectId, projectPath: namespacePath(reference.slice(0, -suffix.length)) };
  if (kind === 'issue') {
    return {
      kind, ...identity, ...parseIssue(fields),
      labels: array(fields.labels ?? []).map(requiredString),
      assignees: array(fields.assignees ?? (fields.assignee ? [fields.assignee] : [])).map(value => {
        const user = object(value);
        return requiredString(user.name || user.username);
      }),
      milestone: fields.milestone == null ? undefined : parseWorkOption(fields.milestone),
    };
  }
  if (positiveId(fields.target_project_id) !== projectId) throw invalidData();
  return {
    kind, ...identity, iid, title: requiredString(fields.title), state: requiredString(fields.state),
    source: typeof fields.source_branch === 'string' ? fields.source_branch : undefined,
    target: typeof fields.target_branch === 'string' ? fields.target_branch : undefined,
    draft: fields.draft === true || fields.work_in_progress === true,
  };
}

function parseList(value: unknown): BoardList {
  const data = object(value);
  const kind = data.listType;
  if (kind !== 'backlog' && kind !== 'label' && kind !== 'closed') {
    throw new Error('此看板包含 GitLab CE 專案看板以外的欄位類型。');
  }
  const position = kind === 'backlog' ? -1 : kind === 'closed' ? Number.MAX_SAFE_INTEGER
    : data.position ?? Number.MAX_SAFE_INTEGER - 1;
  if (typeof position !== 'number' || !Number.isSafeInteger(position)) throw invalidData();
  return {
    id: globalId(data.id, 'List'),
    title: requiredString(data.title),
    kind,
    position,
    label: kind === 'label' ? requiredString(object(data.label).title) : undefined,
  };
}

function parseMembership(value: unknown, id: string, iid: number) {
  const page = parsePage(value, raw => {
    const list = parseList(raw);
    const issues = parsePage(object(raw).issues, item => {
      const issue = object(item);
      if (positiveId(issue.iid) !== iid) throw invalidData();
      const state = requiredString(issue.state).toLowerCase();
      if (state !== 'opened' && state !== 'closed') throw invalidData();
      return state === 'opened';
    });
    if (issues.next || issues.items.length > 1) throw invalidData();
    return { list, contains: issues.items[0] ?? false };
  });
  if (page.next || page.items.length !== 1 || page.items[0].list.id !== id) {
    throw new Error('看板欄位已變更，請重新設定看板。');
  }
  return page.items[0];
}

function parseMr(value: unknown): MergeRequest {
  const data = object(value);
  if (typeof data.draft !== 'boolean') throw invalidData();
  return {
    iid: positiveId(data.iid), sourceProject: positiveId(data.source_project_id),
    targetProject: positiveId(data.target_project_id), source: requiredString(data.source_branch),
    target: requiredString(data.target_branch), state: requiredString(data.state), draft: data.draft,
    sha: data.sha == null ? undefined : requiredString(data.sha),
    description: typeof data.description === 'string' ? data.description : '',
  };
}

function parseNote(value: unknown): Workpad {
  const data = object(value);
  return {
    id: positiveId(data.id),
    author: positiveId(object(data.author).id),
    body: typeof data.body === 'string' ? data.body : '',
  };
}

function projectUrl(connection: Connection): string {
  return connection.baseUrl + '/' + connection.projectPath.split('/').map(encodeURIComponent).join('/');
}

export function issueUrl(connection: Connection, iid: number): string {
  return projectUrl(connection) + '/-/issues/' + positiveId(iid);
}

export function mrUrl(connection: Connection, iid: number): string {
  return projectUrl(connection) + '/-/merge_requests/' + positiveId(iid);
}

export function cloneUrl(connection: Connection, project: Project): string {
  const expected = projectUrl(connection) + '.git';
  if (project.id !== connection.projectId || project.path !== connection.projectPath || project.cloneUrl !== expected) {
    throw new Error('GitLab 專案路徑或 Git 網址已變更，請使用 GitLab 的正式站台網址重新設定看板。');
  }
  return expected;
}

export function selectColumns(settings: BoardSettings, lists: BoardList[]) {
  const ready = lists.find(list => list.id === settings.ready);
  const progress = lists.find(list => list.id === settings.progress);
  const review = lists.find(list => list.id === settings.review);
  if (!ready || ready.kind === 'closed' || progress?.kind !== 'label' || review?.kind !== 'label'
      || new Set([ready.id, progress.id, review.id]).size !== 3) {
    throw new Error('看板欄位已變更，請重新選擇待辦、處理中及待審欄位。');
  }
  return { ready, progress, review };
}

export function workpadBody(text: string): string {
  return '## Codex Workpad\n\n' + workpadMarker + '\n\n' + text;
}

export function withVerification(body: string, text: string, issueReference: string): string {
  let start: number | undefined;
  let existing: { from: number; to: number } | undefined;
  for (const marker of body.matchAll(/^<!-- symphony-gitlab-board:verification:(start|end) -->(?=\r?$)/gm)) {
    if (marker[1] === 'start' && start === undefined && !existing) {
      start = marker.index;
    } else if (marker[1] === 'end' && start !== undefined) {
      existing = { from: start, to: marker.index! + marker[0].length };
      start = undefined;
    } else {
      throw new Error('GitLab 中的 Symphony 驗證區塊有歧義，請確認內容後重試。');
    }
  }
  if (start !== undefined) throw new Error('GitLab 中的 Symphony 驗證區塊不完整，請確認內容後重試。');
  if (!existing && body.split(/\r?\n/).includes(issueReference)) {
    const legacy = [
      ...body.matchAll(/^提交 \x60(?:[0-9a-f]{40}|[0-9a-f]{64})\x60\r?\n\r?\n本機驗證通過\r?\n\r?\n(?:- check-\d+ · 退出碼 0\r?\n)*- git-diff · 退出碼 0(?=\r?$)/gm),
      ...body.matchAll(/^本機驗證通過\r?\n\r?\n(?: {4}[^\r\n]*\r?\n)* {4}git diff --cached --check(?=\r?$)/gm),
    ];
    if (legacy.length > 1) throw new Error('GitLab 中有多段舊版驗證文字，請確認內容後重試。');
    if (legacy.length === 1) existing = { from: legacy[0].index!, to: legacy[0].index! + legacy[0][0].length };
  }
  const lineEnding = (existing ? body.slice(existing.from, existing.to) : body).match(/\r?\n/)?.[0] ?? '\n';
  const block = [verificationStart, text.replace(/\r?\n/g, lineEnding), verificationEnd].join(lineEnding);
  if (existing) return body.slice(0, existing.from) + block + body.slice(existing.to);
  return body ? body + lineEnding.repeat(2) + block : block;
}

export function hasLegacyVerificationTail(body: string, issueReference: string): boolean {
  return body.split(/\r?\n/).includes(issueReference)
    && /^<!-- symphony-gitlab-board:verification:end -->(?:\r?\n {4}[^\r\n]*)*\r?\n {4}git diff --cached --check(?=\r?$)/m.test(body);
}

export class GitLabClient {
  readonly baseUrl: string;

  constructor(baseUrl: string, private readonly token: string, private readonly fetcher: typeof fetch = fetch) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    if (!token.trim() || /[\r\n]/.test(token)) throw new Error('請輸入有效的 GitLab Personal Access Token。');
  }

  async userId(signal?: AbortSignal): Promise<number> {
    const { data } = await this.rest('GET', '/personal_access_tokens/self', signal);
    const token = object(data);
    if (token.active !== true || token.revoked === true || !array(token.scopes).includes('api')) {
      throw new Error('GitLab Personal Access Token 必須有效並具備 api 範圍。');
    }
    return positiveId(token.user_id);
  }

  async listGroups(signal?: AbortSignal): Promise<GitLabGroup[]> {
    const groups = new Map<number, GitLabGroup>();
    let cursor: string | undefined;
    for (let count = 0; count < groupPageLimit; count++) {
      const page: Page<GitLabGroup> = await this.directoryPage('/groups', { all_available: 'false' }, parseGroup, cursor, signal);
      for (const group of page.items) groups.set(group.id, group);
      if (!page.next) return [...groups.values()];
      cursor = page.next;
    }
    throw new Error('GitLab Group 清單超過 ' + groupPageLimit + ' 頁，無法載入完整清單。');
  }

  async group(groupId: number, signal?: AbortSignal): Promise<GitLabGroup> {
    const { data } = await this.rest('GET', '/groups/' + positiveId(groupId) + '?with_projects=false', signal);
    const group = parseGroup(data);
    if (group.id !== groupId) throw invalidData();
    return group;
  }

  groupIssuesPage(group: WorkGroup, query: IssueQuery, cursor?: string, signal?: AbortSignal): Promise<Page<WorkIssue>> {
    return this.groupWorkPage(group, 'issues', { scope: query.scope, state: query.state },
      item => parseWorkItem(item, 'issue') as WorkIssue, cursor, signal);
  }

  groupMergeRequestsPage(group: WorkGroup, userId: number, query: MrQuery, cursor?: string,
    signal?: AbortSignal): Promise<Page<WorkMr>> {
    const filters: Record<string, string> = { scope: 'all', state: query.state };
    if (query.role !== 'all') filters[query.role === 'reviewer' ? 'reviewer_id' : 'assignee_id'] = String(positiveId(userId));
    return this.groupWorkPage(group, 'merge_requests', filters,
      item => parseWorkItem(item, 'mr') as WorkMr, cursor, signal);
  }

  private async groupWorkPage<T extends WorkItem>(group: WorkGroup, route: 'issues' | 'merge_requests',
    filters: Record<string, string>, parse: (value: unknown) => T, cursor?: string, signal?: AbortSignal): Promise<Page<T>> {
    const path = namespacePath(group.fullPath);
    const page = await this.directoryPage('/groups/' + positiveId(group.id) + '/' + route,
      { ...filters, non_archived: 'true' }, parse, cursor, signal);
    return { ...page, items: page.items.filter(item => item.projectPath.startsWith(path + '/')) };
  }

  async groupWorkDetail(group: WorkGroup, item: WorkItem, signal?: AbortSignal): Promise<{ detail: WorkDetail; project: Project }> {
    signal?.throwIfAborted();
    const project = await this.project(item.projectId, signal);
    signal?.throwIfAborted();
    if (project.id !== item.projectId || project.path !== item.projectPath
      || !project.path.startsWith(namespacePath(group.fullPath) + '/')) {
      throw new Error('GitLab 專案已變更，請重新整理 Group 清單。');
    }
    const path = item.kind === 'issue' ? 'issues' : 'merge_requests';
    const { data } = await this.rest('GET', '/projects/' + project.id + '/' + path + '/' + positiveId(item.iid), signal);
    const current = parseWorkItem(data, item.kind);
    if (current.id !== item.id || current.iid !== item.iid || current.projectId !== project.id
      || current.projectPath !== project.path) throw invalidData();
    return { detail: { ...current, description: markdown(object(data).description ?? null) }, project };
  }

  groupMilestonesPage(groupId: number, cursor?: string, signal?: AbortSignal): Promise<Page<WorkOption>> {
    return this.directoryPage('/groups/' + positiveId(groupId) + '/milestones', { include_descendants: 'true' },
      parseWorkOption, cursor, signal);
  }

  groupBoardsPage(groupId: number, cursor?: string, signal?: AbortSignal): Promise<Page<WorkOption>> {
    return this.directoryPage('/groups/' + positiveId(groupId) + '/boards', {}, value => {
      const board = object(value);
      const id = positiveId(board.id);
      return { id, title: typeof board.name === 'string' && board.name.trim() ? board.name : '看板 #' + id };
    }, cursor, signal);
  }

  async groupBoardListsPage(group: WorkGroup, id: number, after?: string, signal?: AbortSignal): Promise<Page<string>> {
    const boardId = 'gid://gitlab/Board/' + positiveId(id);
    const query = 'query SymphonyGroupBoardLists($path: ID!, $board: BoardID!, $after: String) {' +
      ' group(fullPath: $path) { board(id: $board) { id hideBacklogList hideClosedList lists(first: 100, after: $after)' +
      ' { nodes { id listType } pageInfo { hasNextPage endCursor } } } } }';
    const data = await this.graphql(query, { path: namespacePath(group.fullPath), board: boardId, after }, signal);
    const board = object(object(data.group).board);
    if (globalId(board.id, 'Board') !== boardId) throw invalidData();
    const page = parsePage(board.lists, value => {
      const item = object(value);
      return { id: globalId(item.id, 'List'), type: requiredString(item.listType).toLowerCase() };
    });
    const visible = page.items.filter(item =>
      !(item.type === 'backlog' && board.hideBacklogList === true) && !(item.type === 'closed' && board.hideClosedList === true));
    return { items: visible.map(item => item.id), next: page.next };
  }

  async groupBoardIssuesPage(listId: string, after?: string, signal?: AbortSignal): Promise<Page<number>> {
    const query = 'query SymphonyGroupBoardIssues($list: ListID!, $after: String) {' +
      ' boardList(id: $list) { id issues(first: 100, after: $after) {' +
      ' nodes { id } pageInfo { hasNextPage endCursor } } } }';
    const data = await this.graphql(query, { list: globalId(listId, 'List'), after }, signal);
    const list = object(data.boardList);
    if (globalId(list.id, 'List') !== listId) throw invalidData();
    return parsePage(list.issues, item => globalIdNumber(object(item).id, 'Issue'));
  }

  listGroupProjectsPage(groupId: number, cursor?: string, signal?: AbortSignal): Promise<Page<ProjectChoice>> {
    return this.directoryPage('/groups/' + positiveId(groupId) + '/projects',
      { include_subgroups: 'true', with_shared: 'false' }, value => {
        const fields = object(value);
        return { id: positiveId(fields.id), path: namespacePath(fields.path_with_namespace) };
      }, cursor, signal);
  }

  listProjectMergeRequestsPage(projectId: number, cursor?: string, signal?: AbortSignal): Promise<Page<MergeRequestChoice>> {
    return this.directoryPage('/projects/' + positiveId(projectId) + '/merge_requests', { scope: 'all', state: 'all' }, value => {
      const fields = object(value);
      if (positiveId(fields.project_id) !== projectId
        || (fields.target_project_id !== undefined && positiveId(fields.target_project_id) !== projectId)) throw invalidData();
      return { iid: positiveId(fields.iid), title: requiredString(fields.title), state: requiredString(fields.state) };
    }, cursor, signal);
  }

  async project(project: number | string, signal?: AbortSignal): Promise<Project> {
    const { data } = await this.rest('GET', '/projects/' + encodeURIComponent(project), signal);
    const fields = object(data);
    return {
      id: positiveId(fields.id),
      path: requiredString(fields.path_with_namespace),
      cloneUrl: requiredString(fields.http_url_to_repo),
      defaultBranch: fields.default_branch == null ? undefined : requiredString(fields.default_branch),
      archived: fields.archived === true,
    };
  }

  async connect(project: string, signal?: AbortSignal): Promise<Connection> {
    const reference = project.trim();
    if (!reference || reference.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('請輸入 GitLab 專案 ID 或完整路徑，例如 group/project。');
    }
    const [userId, item] = await Promise.all([this.userId(signal), this.project(reference, signal)]);
    const connection = { baseUrl: this.baseUrl, projectId: item.id, projectPath: item.path, userId };
    cloneUrl(connection, item);
    return connection;
  }

  async boards(connection: Connection, signal?: AbortSignal): Promise<Board[]> {
    const query = 'query SymphonyBoards($path: ID!, $after: String) {' +
      ' project(fullPath: $path) { boards(first: 50, after: $after) { nodes { id name }' +
      ' pageInfo { hasNextPage endCursor } } } }';
    return allPages(async after => {
      const data = await this.graphql(query, { path: connection.projectPath, after }, signal);
      return parsePage(object(data.project).boards, value => {
        const board = object(value);
        const id = globalId(board.id, 'Board');
        return { id, name: typeof board.name === 'string' && board.name.trim() ? board.name : '看板 #' + id.split('/').at(-1) };
      });
    });
  }

  async lists(settings: Pick<BoardSettings, 'projectPath' | 'board'>, signal?: AbortSignal): Promise<BoardList[]> {
    const query = 'query SymphonyLists($path: ID!, $board: BoardID!, $after: String) {' +
      ' project(fullPath: $path) { board(id: $board) { lists(first: 50, after: $after) {' +
      ' nodes { id title listType position label { title } } pageInfo { hasNextPage endCursor } } } } }';
    const lists = await allPages(async after => {
      const data = await this.graphql(query, { path: settings.projectPath, board: settings.board.id, after }, signal);
      return parsePage(object(object(data.project).board).lists, parseList);
    });
    return lists.sort((left, right) => left.position - right.position);
  }

  async cards(settings: BoardSettings, list: string, after?: string, signal?: AbortSignal): Promise<Page<IssueCard>> {
    const query = 'query SymphonyCards($path: ID!, $board: BoardID!, $list: ListID!, $after: String) {' +
      ' project(fullPath: $path) { board(id: $board) { lists(id: $list) { nodes {' +
      ' issues(first: 50, after: $after) { nodes { iid title state confidential } pageInfo { hasNextPage endCursor } } } } } } }';
    const data = await this.graphql(query, { path: settings.projectPath, board: settings.board.id, list, after }, signal);
    const nodes = array(object(object(object(data.project).board).lists).nodes);
    if (nodes.length !== 1) throw new Error('此看板欄位已變更，請重新整理。');
    const page = parsePage(object(nodes[0]).issues, parseIssue);
    if (after && page.next === after) throw invalidData();
    return page;
  }

  async contains(settings: BoardSettings, list: string, iid: number, signal?: AbortSignal): Promise<boolean> {
    const query = 'query SymphonyMembership($path: ID!, $board: BoardID!, $list: ListID!, $iids: [String!]!) {' +
      ' project(fullPath: $path) { board(id: $board) { lists(id: $list) { nodes { id' +
      ' issues(first: 1, filters: { iids: $iids }) { nodes { iid state } } } } } } }';
    const data = await this.graphql(query, { path: settings.projectPath, board: settings.board.id,
      list, iids: [String(positiveId(iid))] }, signal);
    const nodes = array(object(object(object(data.project).board).lists).nodes);
    if (nodes.length !== 1 || object(nodes[0]).id !== list) throw new Error('看板欄位已變更，請重新設定看板。');
    const issues = array(object(object(nodes[0]).issues).nodes);
    if (!issues.length) return false;
    const item = object(issues[0]);
    if (issues.length !== 1 || positiveId(item.iid) !== iid) throw invalidData();
    return requiredString(item.state).toLowerCase() === 'opened';
  }

  async readWriteState(settings: BoardSettings, iid: number, fields: WriteStateFields, signal?: AbortSignal): Promise<WriteState> {
    const args = ['$path: ID!', '$board: BoardID!', '$ready: ListID!', '$progress: ListID!', '$review: ListID!',
      '$iid: String!', '$iids: [String!]!'];
    const issueIid = String(positiveId(iid));
    const variables: Dict = { path: settings.projectPath, board: settings.board.id, ready: settings.ready,
      progress: settings.progress, review: settings.review, iid: issueIid, iids: [issueIid] };
    let repository = '';
    let mergeRequest = '';
    let note = '';
    if (fields.branch !== undefined) {
      args.push('$branch: String!');
      variables.branch = requiredString(fields.branch);
      repository = ' repository { tree(ref: $branch, refType: HEADS) { lastCommit { sha } } }';
    }
    if (fields.mr !== undefined) {
      args.push('$mr: String!');
      variables.mr = String(positiveId(fields.mr));
      mergeRequest = ' mergeRequest(iid: $mr) { iid source_project_id: sourceProjectId target_project_id: targetProjectId' +
        ' source_branch: sourceBranch target_branch: targetBranch draft state sha: diffHeadSha description }';
    }
    if (fields.note !== undefined) {
      args.push('$note: NoteID!');
      variables.note = 'gid://gitlab/Note/' + positiveId(fields.note);
      note = ' note(id: $note) { id body author { id } discussion { noteable { ... on Issue { id } } } }';
    }
    const query = 'query SymphonyWriteState(' + args.join(', ') + ') {' +
      ' project(fullPath: $path) { id' + repository + mergeRequest +
      ' board(id: $board) { id ready: lists(id: $ready, first: 1) { ...WriteList }' +
      ' progress: lists(id: $progress, first: 1) { ...WriteList } review: lists(id: $review, first: 1) { ...WriteList } }' +
      ' issue(iid: $iid) { id iid title description state confidential } }' + note + ' }' +
      ' fragment WriteList on BoardListConnection { nodes { id title listType position label { title }' +
      ' issues(first: 1, filters: { iids: $iids }) { nodes { iid state } pageInfo { hasNextPage } } } pageInfo { hasNextPage } }';
    const data = await this.graphql(query, variables, signal);
    const project = object(data.project);
    const issueFields = object(project.issue);
    const issue = parseIssue(issueFields);
    const board = object(project.board);
    if (globalIdNumber(project.id, 'Project') !== settings.projectId || issue.iid !== iid
      || globalId(board.id, 'Board') !== settings.board.id) throw invalidData();
    const ready = parseMembership(board.ready, settings.ready, iid);
    const progress = parseMembership(board.progress, settings.progress, iid);
    const review = parseMembership(board.review, settings.review, iid);
    const result: WriteState = {
      issue: { ...issue, description: markdown(issueFields.description) },
      columns: selectColumns(settings, [ready.list, progress.list, review.list]),
      ready: ready.contains, progress: progress.contains, review: review.contains,
    };
    if (fields.branch !== undefined) {
      const tree = object(project.repository).tree;
      const latest = tree === null ? null : object(tree).lastCommit;
      if (latest !== null) result.head = commitSha(object(latest).sha);
    }
    if (fields.mr !== undefined) {
      const current = object(project.mergeRequest);
      result.mr = parseMr({ ...current, description: markdown(current.description) });
      if (result.mr.iid !== fields.mr) throw invalidData();
    }
    if (fields.note !== undefined) {
      const current = object(data.note);
      const noteable = object(object(current.discussion).noteable);
      if (globalId(noteable.id, 'Issue') !== globalId(issueFields.id, 'Issue')) throw invalidData();
      const owner = globalIdNumber(object(current.author).id, 'User');
      result.note = this.validateWorkpad({ id: globalIdNumber(current.id, 'Note'), body: markdown(current.body),
        author: { id: owner } }, settings);
      if (result.note.id !== fields.note) throw invalidData();
    }
    return result;
  }

  async issue(projectId: number, iid: number, signal?: AbortSignal): Promise<Issue> {
    const { data } = await this.rest('GET', this.issuePath(projectId, iid), signal);
    const fields = object(data);
    const issue = parseIssue(fields);
    if (positiveId(fields.project_id) !== projectId || issue.iid !== iid) throw invalidData();
    return {
      ...issue, description: typeof fields.description === 'string' ? fields.description : '',
      labels: array(fields.labels).map(requiredString),
      ...(fields.assignee && typeof fields.assignee === 'object' && Number.isSafeInteger((fields.assignee as { id?: unknown }).id)
        ? { assigneeId: String((fields.assignee as { id: number }).id) } : {}),
      ...(typeof fields.created_at === 'string' ? { createdAt: fields.created_at } : {}),
      ...(typeof fields.updated_at === 'string' ? { updatedAt: fields.updated_at } : {}),
    };
  }

  async move(settings: BoardSettings, iid: number, from: BoardList, to: BoardList, signal?: AbortSignal): Promise<void> {
    if (from.kind === 'closed' || to.kind !== 'label' || from.id === to.id) throw invalidData();
    const query = 'mutation SymphonyMove($input: IssueMoveListInput!) {' +
      ' issueMoveList(input: $input) { issue { iid state } errors } }';
    const data = await this.graphql(query, { input: {
      boardId: settings.board.id, projectPath: settings.projectPath, iid: String(positiveId(iid)),
      fromListId: String(globalIdNumber(from.id, 'List')), toListId: String(globalIdNumber(to.id, 'List')),
    } }, signal);
    const result = object(data.issueMoveList);
    if (array(result.errors).length) throw new Error('GitLab 無法移動此 Issue，請確認欄位與專案寫入權限。');
    const issue = object(result.issue);
    if (positiveId(issue.iid) !== iid || requiredString(issue.state).toLowerCase() !== 'opened') throw invalidData();
  }

  async workpad(connection: Connection, iid: number, signal?: AbortSignal): Promise<Workpad | undefined> {
    const path = this.issuePath(connection.projectId, iid) + '/notes';
    const notes = await this.restPages(path, new URLSearchParams(), parseNote, signal);
    const matches = notes.filter(note => note.body.split(/\r?\n/).includes(workpadMarker));
    if (matches.length > 1 || (matches.length === 1 && matches[0].author !== connection.userId)) {
      throw new Error('已有其他帳號的 Workpad 或重複留言，請先確認 GitLab 上的留言。');
    }
    return matches[0];
  }

  async createWorkpad(connection: Connection, iid: number, body: string, signal?: AbortSignal): Promise<Workpad> {
    const { data } = await this.rest('POST', this.issuePath(connection.projectId, iid) + '/notes', signal, { body });
    return this.validateWorkpad(data, connection);
  }

  async workpadById(connection: Connection, iid: number, id: number, signal?: AbortSignal): Promise<Workpad> {
    const { data } = await this.rest('GET', this.workpadPath(connection, iid, id), signal);
    const note = this.validateWorkpad(data, connection);
    if (note.id !== id) throw invalidData();
    return note;
  }

  async updateWorkpad(connection: Connection, iid: number, note: Workpad, body: string, signal?: AbortSignal): Promise<void> {
    this.requireOwnedWorkpad(note, connection);
    if (note.body === body) return;
    signal?.throwIfAborted();
    const updated = await this.rest('PUT', this.workpadPath(connection, iid, note.id), signal, { body });
    const confirmed = this.validateWorkpad(updated.data, connection);
    if (confirmed.id !== note.id || confirmed.body !== body) throw new Error('GitLab 未確認 Workpad 的更新內容。');
  }

  async branch(projectId: number, branch: string, signal?: AbortSignal): Promise<string | undefined> {
    try {
      const { data } = await this.rest('GET', '/projects/' + projectId + '/repository/branches/' + encodeURIComponent(branch), signal);
      const fields = object(data);
      if (fields.name !== branch) throw invalidData();
      return commitSha(object(fields.commit).id);
    } catch (error) {
      if (error instanceof GitLabHttpError && error.status === 404) return undefined;
      throw error;
    }
  }

  async findMr(connection: Connection, source: string, target: string, signal?: AbortSignal): Promise<MergeRequest | undefined> {
    const path = '/projects/' + connection.projectId + '/merge_requests';
    const query = new URLSearchParams({ scope: 'all', source_branch: source, target_branch: target });
    const items = await this.restPages(path, query, parseMr, signal);
    const matches = items.filter(item => item.sourceProject === connection.projectId
      && item.targetProject === connection.projectId && item.source === source && item.target === target);
    if (matches.length > 1) throw new Error('同一組來源與目標分支已有多筆 MR，請確認 GitLab 上的紀錄。');
    return matches[0];
  }

  async createMr(connection: Connection, source: string, target: string, title: string, description: string,
    signal?: AbortSignal): Promise<MergeRequest> {
    const path = '/projects/' + connection.projectId + '/merge_requests';
    const { data } = await this.rest('POST', path, signal, {
      source_branch: source, target_branch: target, title, description,
    });
    return parseMr(data);
  }

  async mergeRequest(connection: Connection, iid: number, signal?: AbortSignal): Promise<MergeRequest> {
    const { data } = await this.rest('GET', this.mergeRequestPath(connection, iid), signal);
    const mr = parseMr(data);
    if (mr.iid !== iid) throw invalidData();
    return mr;
  }

  async updateMrDescription(connection: Connection, iid: number, description: string, signal?: AbortSignal): Promise<MergeRequest> {
    const { data } = await this.rest('PUT', this.mergeRequestPath(connection, iid), signal, { description });
    const mr = parseMr(data);
    if (mr.iid !== iid || mr.description !== description) throw new Error('GitLab 未確認 Draft MR 的描述更新。');
    return mr;
  }

  private issuePath(projectId: number, iid: number): string {
    return '/projects/' + positiveId(projectId) + '/issues/' + positiveId(iid);
  }

  private workpadPath(connection: Connection, iid: number, id: number): string {
    return this.issuePath(connection.projectId, iid) + '/notes/' + positiveId(id);
  }

  private mergeRequestPath(connection: Connection, iid: number): string {
    return '/projects/' + positiveId(connection.projectId) + '/merge_requests/' + positiveId(iid);
  }

  private validateWorkpad(data: unknown, connection: Connection): Workpad {
    const note = parseNote(data);
    this.requireOwnedWorkpad(note, connection);
    return note;
  }

  private requireOwnedWorkpad(note: Workpad, connection: Connection): void {
    if (note.author !== connection.userId || !note.body.split(/\r?\n/).includes(workpadMarker)) {
      throw new Error('GitLab 留言已變更，無法確認這是本次使用帳號管理的 Workpad。');
    }
  }

  private async restPages<T>(path: string, params: URLSearchParams, parse: (value: unknown) => T,
    signal?: AbortSignal): Promise<T[]> {
    return allPages(async page => {
      params.set('per_page', '100');
      params.set('page', page ?? '1');
      const response = await this.rest('GET', path + '?' + params, signal);
      const next = response.headers.get('x-next-page') || undefined;
      if (next && !/^[1-9]\d*$/.test(next)) throw invalidData();
      return { items: array(response.data).map(parse), next };
    });
  }

  private async directoryPage<T>(path: string, filters: Record<string, string>, parse: (value: unknown) => T,
    cursor?: string, signal?: AbortSignal): Promise<Page<T>> {
    signal?.throwIfAborted();
    const page = positiveId(cursor ?? '1');
    const query = new URLSearchParams({ ...filters, per_page: '100', page: String(page) });
    const request = path + '?' + query;
    const { data, headers } = await this.rest('GET', request, signal);
    signal?.throwIfAborted();
    const next = directoryNextPage(headers, new URL(this.baseUrl + '/api/v4' + request), page);
    return { items: array(data).map(parse), next };
  }

  private async graphql(query: string, variables: Dict, signal?: AbortSignal): Promise<Dict> {
    const response = await this.request('POST', '/api/graphql', { Authorization: 'Bearer ' + this.token },
      signal, { query, variables });
    const payload = object(response.data);
    if (payload.errors != null && array(payload.errors).length) {
      throw new Error('GitLab GraphQL 請求失敗，請確認看板與專案存取權限。');
    }
    return object(payload.data);
  }

  private rest(method: Method, path: string, signal?: AbortSignal, body?: Dict) {
    return this.request(method, '/api/v4' + path, { 'PRIVATE-TOKEN': this.token }, signal, body);
  }

  private async request(method: Method, path: string, headers: Record<string, string>, signal?: AbortSignal, body?: Dict) {
    const timeout = AbortSignal.timeout(apiTimeout);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.fetcher(this.baseUrl + path, {
        method, headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...headers },
        redirect: 'manual', signal: requestSignal, body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new Error('GitLab 請求逾時。');
      const checks = this.baseUrl.startsWith('https://') ? '網路與 HTTPS 憑證' : '站台網址與網路';
      throw new Error('無法連線到 GitLab，請確認' + checks + '。');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GitLabHttpError(response.status);
    }
    try {
      return { data: await response.json() as unknown, headers: response.headers };
    } catch {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new Error('GitLab 回應逾時。');
      throw invalidData();
    }
  }
}

function directoryNextPage(headers: Headers, current: URL, page: number): string | undefined {
  const invalidPage = () => new Error('GitLab 回傳無效的清單分頁。');
  let next = headers.get('x-next-page') || undefined;
  for (const [, href, attributes] of headers.get('link')?.matchAll(/<([^<>]*)>([^<]*)/g) ?? []) {
    const relation = /;\s*rel\s*=\s*(?:"([^"]*)"|([^;,\s]+))/i.exec(attributes);
    if (!(relation?.[1] ?? relation?.[2])?.toLowerCase().split(/\s+/).includes('next')) continue;
    let link: URL;
    try { link = new URL(href, current); } catch { throw invalidPage(); }
    if (link.origin !== current.origin || link.pathname !== current.pathname
      || link.username || link.password || link.href.includes('#')) throw invalidPage();
    for (const [key, value] of current.searchParams) {
      if (key === 'page' || !link.searchParams.has(key)) continue;
      const values = link.searchParams.getAll(key);
      if (values.length !== 1 || values[0] !== value) throw invalidPage();
    }
    const pages = link.searchParams.getAll('page');
    if (pages.length !== 1) throw invalidPage();
    next = pages[0];
    break;
  }
  if (next === undefined) return;
  if (!/^[1-9]\d*$/.test(next) || !Number.isSafeInteger(Number(next)) || Number(next) !== page + 1) throw invalidPage();
  return next;
}

function checkCursor(cursor: string | undefined, seen: Set<string>): void {
  if (cursor === undefined) return;
  if (seen.has(cursor)) throw invalidData();
  seen.add(cursor);
}

async function allPages<T>(read: (cursor?: string) => Promise<Page<T>>): Promise<T[]> {
  const seen = new Set<string>();
  const all: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await read(cursor);
    all.push(...page.items);
    cursor = page.next;
    checkCursor(cursor, seen);
  } while (cursor);
  return all;
}
