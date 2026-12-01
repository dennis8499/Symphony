import * as vscode from 'vscode';
import { type GitLabClient, type IssueQuery, type MrQuery, type Page, type Project, type WorkDetail,
  type WorkGroup, type WorkItem, type WorkKind, type WorkOption } from './gitlab';
import { safeError } from './runner';

const cacheMs = 60_000;

export interface WorkPreferences {
  issueScope: IssueQuery['scope'];
  issueState: IssueQuery['state'];
  mrRole: MrQuery['role'];
  mrState: MrQuery['state'];
  issueSearch: string;
  mrSearch: string;
  project?: number;
  label?: string;
  milestone?: number;
  board?: number;
  lastIssue?: string;
  lastMr?: string;
}

export interface WorkReference { key: string; revision: number }
export type WorkSelection = {
  item: WorkItem;
  revision: number;
  preview: boolean;
  controller: AbortController;
  resolved?: { detail: WorkDetail; project: Project };
  error?: string;
};

interface GroupScope {
  group: WorkGroup;
  userId: number;
  client: () => Promise<GitLabClient>;
  checked: boolean;
  verifying?: Promise<void>;
  controller: AbortController;
}

type LoadMode = 'first' | 'next';
type Reader<T> = (cursor: string | undefined, signal: AbortSignal) => Promise<Page<T>>;

class Pages<T> {
  items: T[] = [];
  next?: string;
  loadedAt?: number;
  error?: string;
  failedMode?: LoadMode;
  private seen = new Set<string>();
  private request?: { mode: LoadMode; controller: AbortController; promise: Promise<boolean> };

  get pending(): boolean { return Boolean(this.request); }
  get replacing(): boolean { return this.loadedAt !== undefined && this.request?.mode === 'first'; }

  cancel(): void {
    this.request?.controller.abort();
    this.request = undefined;
  }

  async read(mode: LoadMode, loader: Reader<T>, key: (value: T) => number | string,
    changed: () => void): Promise<boolean> {
    if (this.request) return this.request.promise;
    const cursor = mode === 'next' ? this.next : undefined;
    if (mode === 'next' && !cursor) return false;
    const controller = new AbortController();
    const seen = cursor ? new Set(this.seen).add(cursor) : new Set<string>();
    this.error = undefined;
    this.failedMode = undefined;
    const promise = Promise.resolve().then(async () => {
      try {
        const page = await loader(cursor, controller.signal);
        if (controller.signal.aborted) return false;
        if (page.next && seen.has(page.next)) throw new Error('GitLab 回傳重複的分頁游標。');
        const byId = new Map((cursor ? this.items : []).map(value => [key(value), value]));
        for (const value of page.items) byId.set(key(value), value);
        this.items = [...byId.values()];
        this.next = page.next;
        this.seen = seen;
        this.loadedAt = Date.now();
        return true;
      } catch (error) {
        if (!controller.signal.aborted) {
          this.error = safeError(error);
          this.failedMode = mode;
        }
        return false;
      } finally {
        if (this.request?.controller === controller) {
          this.request = undefined;
          changed();
        }
      }
    });
    this.request = { mode, controller, promise };
    changed();
    return promise;
  }
}

class BoardMembership {
  readonly lists = new Pages<string>();
  members: Set<number>;
  private readonly loadedMembers = new Set<number>();
  private issuePage = new Pages<number>();
  private index = 0;
  private cancelled = false;
  pending = false;

  constructor(previous?: ReadonlySet<number>) {
    this.members = previous?.size ? new Set(previous) : this.loadedMembers;
  }

  get complete(): boolean {
    return this.lists.loadedAt !== undefined && !this.lists.next && this.index >= this.lists.items.length;
  }

  get error(): string | undefined { return this.lists.error ?? this.issuePage.error; }

  cancel(): void {
    this.cancelled = true;
    this.lists.cancel();
    this.issuePage.cancel();
  }

  async more(readLists: Reader<string>, readIssues: (list: string) => Reader<number>, changed: () => void): Promise<void> {
    if (this.pending || this.complete || this.cancelled) return;
    this.pending = true;
    try {
      if (this.index >= this.lists.items.length
        && !await this.lists.read(this.lists.loadedAt === undefined ? 'first' : 'next', readLists, value => value, changed)) return;
      const list = this.lists.items[this.index];
      if (!list || this.cancelled) return;
      const page = this.issuePage;
      if (!await page.read(page.loadedAt === undefined ? 'first' : 'next', readIssues(list), value => value, changed)) return;
      for (const id of page.items) {
        this.loadedMembers.add(id);
        this.members.add(id);
      }
      if (!page.next) {
        this.index++;
        this.issuePage = new Pages<number>();
      }
    } finally {
      // Keep confirmed rows visible while replacement pages are still being read.
      if (this.complete) this.members = this.loadedMembers;
      this.pending = false;
      changed();
    }
  }
}

export function workKey(item: Pick<WorkItem, 'kind' | 'projectId' | 'iid'>): string {
  return item.kind + '/' + item.projectId + '/' + item.iid;
}

export function workNumber(item: WorkItem): string { return (item.kind === 'issue' ? '#' : '!') + item.iid; }

export function defaults(): WorkPreferences {
  return { issueScope: 'assigned_to_me', issueState: 'opened', issueSearch: '', mrRole: 'all', mrState: 'opened', mrSearch: '' };
}

function filterPatch(name: unknown, value: unknown): Partial<WorkPreferences> | undefined {
  switch (name) {
    case 'issueScope':
      if (value === 'all' || value === 'assigned_to_me') return { issueScope: value };
      break;
    case 'issueState':
      if (value === 'all' || value === 'opened' || value === 'closed') return { issueState: value };
      break;
    case 'mrRole':
      if (value === 'all' || value === 'reviewer' || value === 'assigned') return { mrRole: value };
      break;
    case 'mrState':
      if (value === 'all' || value === 'opened' || value === 'closed' || value === 'merged') return { mrState: value };
      break;
    case 'issueSearch':
    case 'mrSearch':
      if (typeof value === 'string') return { [name]: value.slice(0, 200) };
      break;
    case 'project':
    case 'milestone':
    case 'board':
      if (value === null) return { [name]: undefined };
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return { [name]: value };
      break;
    case 'label':
      if (value === null || (typeof value === 'string' && value.length && value.length <= 255)) return { label: value ?? undefined };
      break;
  }
}

export class WorkItems implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private scope?: GroupScope;
  private lists = { issue: new Pages<WorkItem>(), mr: new Pages<WorkItem>() };
  private facets = { boards: new Pages<WorkOption>(), milestones: new Pages<WorkOption>() };
  private membership = new BoardMembership();
  private preferences = defaults();
  private selected?: WorkSelection;
  private selectedRevision = 0;
  revision = 0;
  groupRevision = 0;

  constructor(private readonly save: (preferences: WorkPreferences) => void,
    private readonly groupChecked: (group: WorkGroup) => void) {}

  get group(): WorkGroup | undefined { return this.scope?.group; }

  setGroup(source?: Omit<GroupScope, 'controller' | 'verifying'>, preferences = defaults()): void {
    this.scope?.controller.abort();
    this.clearSelection();
    this.lists.issue.cancel();
    this.lists.mr.cancel();
    this.facets.boards.cancel();
    this.facets.milestones.cancel();
    this.replaceMembership();
    this.lists = { issue: new Pages(), mr: new Pages() };
    this.facets = { boards: new Pages(), milestones: new Pages() };
    this.scope = source && { ...source, controller: new AbortController() };
    this.preferences = preferences;
    this.revision++;
    this.groupRevision++;
    this.changed.fire();
  }

  dispose(): void {
    this.setGroup();
    this.changed.dispose();
  }

  private async client(scope: GroupScope, signal: AbortSignal): Promise<GitLabClient> {
    const client = await scope.client();
    signal.throwIfAborted();
    if (!scope.checked) {
      scope.verifying ??= client.group(scope.group.id, scope.controller.signal).then(group => {
        if (this.scope !== scope) return;
        scope.group = { id: group.id, fullPath: group.fullPath };
        scope.checked = true;
        this.groupChecked(scope.group);
      }).finally(() => { scope.verifying = undefined; });
      await scope.verifying;
    }
    signal.throwIfAborted();
    scope.controller.signal.throwIfAborted();
    return client;
  }

  async load(kind: WorkKind, action: 'ensure' | 'reenter' | 'next' | 'retry' | 'refresh' = 'ensure'): Promise<void> {
    const scope = this.scope;
    if (!scope) return;
    const result = this.lists[kind];
    if (action === 'ensure' && (result.loadedAt !== undefined || result.error)) return;
    if (action === 'reenter' && (result.error || (result.loadedAt !== undefined && Date.now() - result.loadedAt < cacheMs))) return;
    if (action === 'refresh' || (action === 'reenter' && result.loadedAt !== undefined && !result.pending)) {
      result.cancel();
      if (action === 'refresh' && this.selected?.item.kind === kind) this.clearSelection();
      if (kind === 'issue') this.replaceMembership(true);
      this.revision++;
    }
    const { issueScope, issueState, mrRole, mrState } = this.preferences;
    const mode = action === 'next' ? 'next' : action === 'retry' ? result.failedMode ?? 'first' : 'first';
    const loaded = await result.read(mode, async (cursor, signal) => {
      const client = await this.client(scope, signal);
      return kind === 'issue'
        ? client.groupIssuesPage(scope.group, { scope: issueScope, state: issueState }, cursor, signal)
        : client.groupMergeRequestsPage(scope.group, scope.userId, { role: mrRole, state: mrState }, cursor, signal);
    }, workKey, () => this.changed.fire());
    const selected = this.selected?.item;
    if (loaded && this.lists[kind] === result && selected?.kind === kind
      && !result.items.some(item => item.id === selected.id && workKey(item) === workKey(selected)
        && item.projectPath === selected.projectPath)) {
      this.clearSelection();
      this.changed.fire();
    }
  }

  invalidate(): void {
    if (!this.scope) return;
    for (const list of Object.values(this.lists)) {
      list.cancel();
      if (list.loadedAt !== undefined) list.loadedAt = 0;
    }
    const selected = this.selected;
    this.clearSelection();
    if (selected?.resolved) {
      this.selected = { ...selected, revision: ++this.selectedRevision, controller: new AbortController() };
    }
    this.revision++;
    this.changed.fire();
  }

  private replaceMembership(keepMembers = false): void {
    this.membership.cancel();
    this.membership = new BoardMembership(keepMembers ? this.membership.members : undefined);
  }

  async filter(name: unknown, value: unknown): Promise<void> {
    if (!this.scope) return;
    const patch = filterPatch(name, value);
    if (!patch) return;
    const field = Object.keys(patch)[0] as keyof WorkPreferences;
    if (patch[field] === this.preferences[field]) return;
    this.preferences = { ...this.preferences, ...patch };
    this.clearSelection();
    this.revision++;
    this.save(this.preferences);
    if (field === 'board') this.replaceMembership();
    const kind = field === 'issueState' || field === 'issueScope' ? 'issue'
      : field === 'mrState' || field === 'mrRole' ? 'mr' : undefined;
    if (kind) {
      this.lists[kind].cancel();
      this.lists[kind] = new Pages();
    }
    this.changed.fire();
    if (kind) await this.load(kind);
    if (field === 'board') await this.moreMembership();
  }

  async loadFacet(kind: 'boards' | 'milestones', mode: 'first' | 'next' | 'retry' = 'first'): Promise<void> {
    const scope = this.scope;
    if (!scope) return;
    const facet = this.facets[kind];
    if (mode === 'first' && (facet.error || (facet.loadedAt !== undefined && Date.now() - facet.loadedAt < cacheMs))) return;
    await facet.read(mode === 'retry' ? facet.failedMode ?? 'first' : mode, async (cursor, signal) => {
      const client = await this.client(scope, signal);
      return kind === 'boards' ? client.groupBoardsPage(scope.group.id, cursor, signal)
        : client.groupMilestonesPage(scope.group.id, cursor, signal);
    }, item => item.id, () => this.changed.fire());
  }

  async restoreFilters(): Promise<void> {
    const scope = this.scope;
    const membership = this.membership;
    const { board, milestone } = this.preferences;
    await Promise.all([
      board ? this.loadFacet('boards') : undefined,
      milestone ? this.loadFacet('milestones') : undefined,
    ]);
    if (scope === this.scope && membership === this.membership && board
      && membership.lists.loadedAt === undefined && !membership.error) await this.moreMembership();
  }

  async moreMembership(): Promise<void> {
    const scope = this.scope;
    const id = this.preferences.board;
    if (!scope || !id) return;
    const membership = this.membership;
    await membership.more(async (cursor, signal) => (await this.client(scope, signal)).groupBoardListsPage(scope.group, id, cursor, signal),
      list => async (cursor, signal) => (await this.client(scope, signal)).groupBoardIssuesPage(list, cursor, signal),
      () => {
        if (membership !== this.membership) return;
        const selected = this.selected?.item;
        if (membership.complete && selected?.kind === 'issue' && !membership.members.has(selected.id)) this.clearSelection();
        this.changed.fire();
      });
  }

  items(kind: WorkKind): WorkItem[] {
    const { issueSearch, mrSearch, project, label, milestone, board } = this.preferences;
    const search = (kind === 'issue' ? issueSearch : mrSearch).trim().toLowerCase();
    return this.lists[kind].items.filter(item => {
      if (item.kind === 'issue' && ((project && item.projectId !== project) || (label && !item.labels.includes(label))
        || (milestone && item.milestone?.id !== milestone) || (board && !this.membership.members.has(item.id)))) return false;
      return !search || (item.title + ' ' + item.projectPath + ' ' + workNumber(item)).toLowerCase().includes(search);
    });
  }

  last(item: WorkItem): boolean {
    return this.preferences[item.kind === 'issue' ? 'lastIssue' : 'lastMr'] === workKey(item);
  }

  restoreLast(projectId: number, issue?: number, mr?: number): void {
    const lastIssue = this.preferences.lastIssue ?? (issue && Number.isSafeInteger(issue) && issue > 0
      ? workKey({ kind: 'issue', projectId, iid: issue }) : undefined);
    const lastMr = this.preferences.lastMr ?? (mr && Number.isSafeInteger(mr) && mr > 0
      ? workKey({ kind: 'mr', projectId, iid: mr }) : undefined);
    if (lastIssue === this.preferences.lastIssue && lastMr === this.preferences.lastMr) return;
    this.preferences = { ...this.preferences, lastIssue, lastMr };
    this.save(this.preferences);
    this.changed.fire();
  }

  get moreBoard(): boolean { return Boolean(this.preferences.board) && !this.membership.complete; }

  get boardError(): string | undefined { return this.membership.error; }

  section(kind: WorkKind) {
    const result = this.lists[kind];
    return { items: this.items(kind), loaded: result.items.length, pending: result.pending, next: Boolean(result.next), error: result.error };
  }

  view() {
    const assets = (kind: 'boards' | 'milestones') => {
      const facet = this.facets[kind];
      return { items: facet.items, loaded: facet.loadedAt !== undefined, next: Boolean(facet.next),
        pending: facet.pending, error: facet.error };
    };
    const projects = new Map<number, string>();
    const labels = new Set<string>();
    for (const item of this.lists.issue.items) {
      if (item.kind !== 'issue') continue;
      projects.set(item.projectId, item.projectPath);
      for (const label of item.labels) labels.add(label);
    }
    const selected = this.selected;
    return {
      revision: this.revision, groupRevision: this.groupRevision, group: this.group?.fullPath, preferences: this.preferences,
      issue: this.section('issue'), mr: this.section('mr'),
      projects: [...projects].map(([id, title]) => ({ id, title })), labels: [...labels].sort(),
      boards: assets('boards'), milestones: assets('milestones'),
      membership: { pending: this.membership.pending, complete: this.membership.complete, count: this.membership.members.size,
        error: this.membership.error },
      selection: selected && {
        key: workKey(selected.item), revision: selected.revision, kind: selected.item.kind, preview: selected.preview,
        detail: selected.resolved?.detail, error: selected.error,
      },
    };
  }

  resolve(ref: WorkReference): WorkItem | undefined {
    if (!this.scope || ref?.revision !== this.revision || typeof ref.key !== 'string') return;
    const kind = ref.key.startsWith('issue/') ? 'issue' : 'mr';
    return this.items(kind).find(item => workKey(item) === ref.key);
  }

  currentSelection(revision: number): WorkSelection | undefined {
    const selected = this.selected;
    if (selected?.revision === revision && this.scope && this.items(selected.item.kind).some(item =>
      item.id === selected.item.id && workKey(item) === workKey(selected.item) && item.projectPath === selected.item.projectPath)) {
      return selected;
    }
  }

  private clearSelection(): void {
    this.selected?.controller.abort();
    this.selected = undefined;
  }

  async select(ref: WorkReference, preview = false): Promise<void> {
    const scope = this.scope;
    const item = this.resolve(ref);
    if (!scope || !item || (preview && item.kind !== 'issue')) return;
    const list = this.lists[item.kind];
    if (list.replacing) list.cancel();
    this.clearSelection();
    const selected: WorkSelection = { item, revision: ++this.selectedRevision, preview, controller: new AbortController() };
    this.selected = selected;
    this.preferences = { ...this.preferences, [item.kind === 'issue' ? 'lastIssue' : 'lastMr']: workKey(item) };
    this.save(this.preferences);
    this.changed.fire();
    const stillSelected = () => this.scope === scope && this.selected === selected;
    try {
      const signal = selected.controller.signal;
      const client = await this.client(scope, signal);
      const result = await client.groupWorkDetail(scope.group, item, signal);
      if (stillSelected()) selected.resolved = result;
    } catch (error) {
      if (stillSelected()) selected.error = safeError(error);
    } finally {
      if (stillSelected()) this.changed.fire();
    }
  }
}

type SectionNode = { kind: 'section'; section: WorkKind };
type ItemNode = { kind: 'item'; item: WorkItem; ref: WorkReference };
type ActionNode = { kind: 'action'; section: WorkKind; action: 'next' | 'retry' | 'board'; revision: number };
type WorkNode = SectionNode | ItemNode | ActionNode | { kind: 'empty'; label: string };

export class WorkTree implements vscode.TreeDataProvider<WorkNode> {
  readonly onDidChangeTreeData;

  constructor(private readonly work: WorkItems, private readonly prefix: string) {
    this.onDidChangeTreeData = work.onDidChange;
  }

  async getChildren(node?: WorkNode): Promise<WorkNode[]> {
    if (!this.work.group) return [];
    if (!node) return [{ kind: 'section', section: 'issue' }, { kind: 'section', section: 'mr' }];
    if (node.kind !== 'section') return [];
    const revision = this.work.revision;
    await Promise.all([this.work.load(node.section), node.section === 'issue' ? this.work.restoreFilters() : undefined]);
    if (revision !== this.work.revision) return [];
    const section = this.work.section(node.section);
    const children: WorkNode[] = section.items.map(item => ({ kind: 'item', item, ref: { revision, key: workKey(item) } }));
    if (section.error || section.next) children.push({ kind: 'action', section: node.section,
      action: section.error ? 'retry' : 'next', revision });
    if (node.section === 'issue' && this.work.moreBoard) children.push({ kind: 'action', section: 'issue', action: 'board', revision });
    if (!children.length) children.push({ kind: 'empty', label: section.pending ? '載入中…' : '沒有符合條件的項目。' });
    return children;
  }

  getTreeItem(node: WorkNode): vscode.TreeItem {
    if (node.kind === 'empty') return new vscode.TreeItem(node.label);
    if (node.kind === 'section') {
      const list = this.work.section(node.section);
      const item = new vscode.TreeItem(node.section === 'issue' ? 'Issue' : 'Merge Request', vscode.TreeItemCollapsibleState.Expanded);
      item.id = node.section;
      item.description = list.error ? '載入失敗' : list.pending ? '載入中…'
        : list.next || (node.section === 'issue' && this.work.moreBoard) ? '部分結果' : String(list.loaded);
      return item;
    }
    if (node.kind === 'action') {
      const title = node.action === 'board' ? (this.work.boardError ? '重試載入看板' : '繼續載入看板')
        : node.action === 'retry' ? '重試載入' : '載入更多';
      const item = new vscode.TreeItem(title);
      item.tooltip = node.action === 'board' ? this.work.boardError : this.work.section(node.section).error;
      item.command = { command: this.prefix + 'more', title, arguments: [node] };
      return item;
    }
    const record = node.item;
    const label = workNumber(record) + ' ' + record.title;
    const item = new vscode.TreeItem({ label });
    item.id = node.ref.key;
    item.description = [record.projectPath, this.work.last(record) ? '上次選取' : ''].filter(Boolean).join(' · ');
    item.tooltip = [label, record.projectPath].join('\n');
    item.iconPath = new vscode.ThemeIcon(record.kind === 'mr' ? 'git-pull-request'
      : record.confidential === true ? 'lock' : record.state === 'closed' ? 'issue-closed' : 'issues');
    item.command = { command: this.prefix + 'openWorkItem', title: '開啟詳情', arguments: [node.ref] };
    return item;
  }
}
