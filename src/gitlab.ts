import { request as httpsRequest } from "node:https";
import { Agent as HttpAgent, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { classifyProjects, issueSummaries, issues, projects, readyLabel, reconciliationProjects,
  type Issue, type IssueSummary, type Project, type ReadableProject } from "./core";

export interface GitLabUser {
  id: number;
  username: string;
  name: string;
  email?: string;
  bot?: boolean;
}

export interface Group { id: number; full_path: string; }
export interface MergeRequest {
  iid: number;
  web_url: string;
  source_project_id: number;
  target_project_id: number;
  source_branch: string;
  target_branch: string;
  sha: string | null;
  draft: boolean;
  merged_at?: string | null;
  state: string;
}

export interface Snapshot {
  group: Group;
  projects: Map<number, Project>;
  available?: Map<number,Project>;
  reconciliationProjects: Map<number, ReadableProject>;
  issues: Map<string, IssueSummary>;
}

type Query = Record<string, string | number | boolean>;
export type Transport = (url: URL, method: string, token: string, body: string | undefined,
  signal: AbortSignal, ca?: string, verifyTls?: boolean) => Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>;

export interface TlsSettings { readonly verify: boolean; readonly caFile?: string; }

export class GitLabError extends Error {
  constructor(readonly status: number, readonly resource: string, readonly retryAfter?: number) {
    super(`GitLab returned HTTP ${status} for ${resource}.`);
  }
  get unavailable(): boolean { return this.status === 403 || this.status === 404; }
  get transient(): boolean { return this.status === 429 || this.status >= 500; }
}

export class TransientError extends Error {}

export function isLoopbackHttp(url: URL): boolean {
  return url.protocol === "http:" && url.hostname === "127.0.0.1";
}

export function instanceUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error("Enter a GitLab HTTP or HTTPS URL."); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username || url.password || url.search || url.hash) {
    throw new Error("Enter a GitLab HTTP or HTTPS URL without credentials, query parameters or a fragment.");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/";
  return url;
}

function retryDelay(header: string | undefined): number | undefined {
  if (!header) { return undefined; }
  if (/^\d+$/.test(header)) {
    const delay = Number(header) * 1000;
    return Number.isSafeInteger(delay) && delay + Date.now() <= 8.64e15 ? delay : undefined;
  }
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function readGroup(data: Group): Group {
  if (!data || !Number.isSafeInteger(data.id) || data.id <= 0 || typeof data.full_path !== "string" || !data.full_path.trim()) {
    throw new Error("Invalid GitLab Group response.");
  }
  return { id: data.id, full_path: data.full_path };
}

const sendRequest: Transport = (url, method, token, body, signal, ca, verifyTls = false) => new Promise((resolve, reject) => {
  const headers: Record<string, string | number> = { "Private-Token": token, Accept: "application/json" };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = Buffer.byteLength(body);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") { reject(new Error("Invalid GitLab transport.")); return; }
  const http = url.protocol === "http:";
  const local = isLoopbackHttp(url);
  const request = http ? httpRequest : httpsRequest;
  // An explicit agent avoids routing the token through a configured global proxy.
  const agent = local ? new HttpAgent({ keepAlive: false }) : undefined;
  const req = request(url, { method, headers, signal, ...(http ? { agent } : { ca, rejectUnauthorized: verifyTls }) }, (res) => {
    let size = 0;
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) {
        res.destroy(new Error("GitLab response exceeds 32 MiB."));
      } else {
        chunks.push(chunk);
      }
    });
    res.on("error", reject);
    res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
  });
  req.on("error", reject);
  if (agent) { req.once("close", () => agent.destroy()); }
  req.end(body);
});

export class GitLab {
  readonly base: URL;

  constructor(url: string, private readonly token: string, private readonly ca?: string,
    private readonly transport: Transport = sendRequest, readonly tls: TlsSettings = { verify: false }) {
    this.base = instanceUrl(url);
    if (!/^[\x21-\x7e]+$/.test(token)) { throw new Error("Enter a valid GitLab Personal Access Token."); }
  }

  safeLink(value: string): string | undefined {
    try {
      const url = new URL(value);
      if (url.origin === this.base.origin && url.pathname.startsWith(this.base.pathname) && !url.username && !url.password) {
        return url.href;
      }
    } catch { /* Invalid URLs cannot be opened. */ }
    return undefined;
  }

  repoUrl(project: Project): string {
    const expected = new URL(project.path.split("/").map(encodeURIComponent).join("/") + ".git", this.base);
    const actual = new URL(project.remoteUrl);
    if (!this.safeLink(actual.href) || actual.search || actual.hash || actual.pathname !== expected.pathname) {
      throw new Error("The project clone URL does not match the configured GitLab instance and project path.");
    }
    return actual.href;
  }

  gitHeader(): string {
    return `Authorization: Basic ${Buffer.from(`oauth2:${this.token}`).toString("base64")}`;
  }

  private async request<T>(resource: string, signal: AbortSignal, query: Query = {}, body?: object,
    method: "GET" | "POST" | "PUT" = body === undefined ? "GET" : "POST"): Promise<{
    data: T; headers: IncomingHttpHeaders;
  }> {
    const url = new URL(`api/v4/${resource}`, this.base);
    for (const [key, value] of Object.entries(query)) { url.searchParams.set(key, String(value)); }
    let response;
    try {
      response = await this.transport(url, method, this.token,
        body === undefined ? undefined : JSON.stringify(body), AbortSignal.any([signal, AbortSignal.timeout(15_000)]), this.ca, this.tls.verify);
    } catch (error) {
      signal.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      if (code && /CERT|SELF_SIGNED|VERIFY|TLS/.test(code)) {
        throw new Error("GitLab TLS validation failed. Check the server certificate and the configured CA bundle.");
      }
      throw new TransientError("Could not complete the GitLab request. Check the instance URL and connection.");
    }
    if (response.status >= 300 && response.status < 400) {
      throw new Error("GitLab redirected the request. Use its canonical base URL.");
    }
    if (response.status < 200 || response.status >= 300) {
      // Use the resource category rather than a server response that may contain private data.
      throw new GitLabError(response.status, resource.split("/")[0] ?? "API", retryDelay(headerValue(response.headers["retry-after"])));
    }
    try { return { data: JSON.parse(response.body) as T, headers: response.headers }; }
    catch { throw new Error("GitLab returned an invalid JSON response."); }
  }

  private async *pages<T>(resource: string, signal: AbortSignal, query: Query): AsyncGenerator<T[]> {
    let page = 1;
    while (page <= 5000) {
      signal.throwIfAborted();
      const { data, headers } = await this.request<T[]>(resource, signal, { ...query, page, per_page: 100 });
      if (!Array.isArray(data)) { throw new Error("GitLab returned an invalid page."); }
      signal.throwIfAborted();
      yield data;
      const next = headerValue(headers["x-next-page"]);
      const link = headerValue(headers.link);
      if (next === "" || (next === undefined && !/rel="next"/.test(link ?? "") && (link !== undefined || data.length < 100))) {
        return;
      }
      if (next !== undefined && (!/^\d+$/.test(next) || Number(next) <= page)) {
        throw new Error("GitLab returned a non-advancing pagination cursor.");
      }
      // Rebuild the URL from the original endpoint even when GitLab supplies a Link header.
      page = next === undefined ? page + 1 : Number(next);
    }
    throw new Error("The GitLab result exceeds the supported pagination limit.");
  }

  async user(signal: AbortSignal): Promise<GitLabUser> {
    const { data } = await this.request<GitLabUser & { commit_email?: string; public_email?: string }>("user", signal);
    if (!data || !Number.isSafeInteger(data.id) || data.id <= 0 || !data.username || data.bot === true) {
      throw new Error("Use a Personal Access Token for your GitLab user account.");
    }
    return { id: data.id, username: data.username, name: data.name || data.username,
      email: data.commit_email || data.email || data.public_email };
  }

  async listGroups(signal: AbortSignal): Promise<Group[]> {
    const groups = new Map<number, Group>();
    for await (const page of this.pages<Group>("groups", signal,
      { all_available: false, top_level_only: false, order_by: "id", sort: "asc" })) {
      for (const data of page) {
        const group = readGroup(data);
        groups.set(group.id, group);
      }
    }
    return [...groups.values()].sort((a, b) => a.full_path.localeCompare(b.full_path));
  }

  async group(id: string | number, signal: AbortSignal): Promise<Group> {
    const { data } = await this.request<Group>(`groups/${encodeURIComponent(String(id))}`, signal);
    const group = readGroup(data);
    if (typeof id === "number" && group.id !== id) { throw new Error("Invalid GitLab Group response."); }
    return group;
  }

  async snapshot(groupId: number, userId: number, signal: AbortSignal, selected?: number[]): Promise<Snapshot> {
    const group = await this.group(groupId, signal);
    const readable = new Map<number, ReadableProject>();
    const visible = new Map<number, Project>();
    // A burst of already buffered pages can otherwise monopolize the extension host.
    let sliceStart = performance.now();
    const yieldTurn = async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      sliceStart = performance.now();
    };
    for await (const page of this.pages<unknown>(`groups/${groupId}/projects`, signal,
      { with_shared: false, include_subgroups: true, order_by: "id", sort: "asc" })) {
      const batch = classifyProjects(group.full_path, page);
      for (const project of batch.readable) { readable.set(project.id, project); }
      for (const project of batch.eligible) { visible.set(project.id, project); }
      if (performance.now() - sliceStart >= 8) { await yieldTurn(); }
    }
    const available = new Map(visible);
    if (selected) {
      const ids = new Set(selected);
      for(const id of visible.keys()) if(!ids.has(id)) visible.delete(id);
    }
    const assigned = new Map<string, IssueSummary>();
    const queue = [...visible.values()];
    const results = new Map<number, IssueSummary[]>();
    const stop = new AbortController();
    const active = AbortSignal.any([signal, stop.signal]);
    let cursor = 0;
    const worker = async () => {
      while (!active.aborted) {
        const project = queue[cursor++];
        if (!project) { return; }
        try {
          // Keep results local until the last page: access can be lost mid-project.
          const batch: IssueSummary[] = [];
          for await (const page of this.pages<unknown>(`projects/${project.id}/issues`, active,
            { state: "opened", assignee_id: userId, scope: "all", order_by: "created_at", sort: "asc" })) {
            for (const issue of issueSummaries(userId, project.id, page)) { batch.push(issue); }
            if (performance.now() - sliceStart >= 8) { await yieldTurn(); }
          }
          results.set(project.id, batch);
        } catch (error) {
          if (error instanceof GitLabError && error.unavailable) { visible.delete(project.id); continue; }
          stop.abort(error);
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    active.throwIfAborted();
    for (const project of visible.values()) {
      for (const issue of results.get(project.id) ?? []) { assigned.set(issue.key, issue); }
    }
    return { group, available, projects: visible, reconciliationProjects: readable, issues: assigned };
  }

  async verifyReconciliationProject(groupId: number, projectId: number, signal: AbortSignal): Promise<ReadableProject> {
    const group = await this.group(groupId, signal);
    const { data } = await this.request<unknown>(`projects/${projectId}`, signal);
    const project = reconciliationProjects(group.full_path, [data]).find(entry => entry.id === projectId);
    if (!project) { throw new Error("無法在目前群組核對這個專案。"); }
    return project;
  }

  async verifyProject(groupId: number, projectId: number, signal: AbortSignal): Promise<Project> {
    const group = await this.group(groupId, signal);
    const { data: rawProject } = await this.request<unknown>(`projects/${projectId}`, signal);
    const project = projects(group.full_path, [rawProject]).find((entry) => entry.id === projectId);
    if (!project) { throw new Error("The project is outside the active Group or issues are disabled."); }
    const raw=rawProject as {repository_access_level?:string;permissions?:{project_access?:{access_level:number};group_access?:{access_level:number}}};
    if(raw.permissions||raw.repository_access_level==="disabled") {
      project.canDispatch=raw.repository_access_level!=="disabled"&&Math.max(raw.permissions?.project_access?.access_level??0,raw.permissions?.group_access?.access_level??0)>=30;
    }
    return project;
  }

  async verifyIssue(groupId: number, userId: number, issue: Pick<Issue, "projectId" | "iid">,
    signal: AbortSignal, requireReady = true): Promise<{ project: Project; issue: Issue }> {
    const project = await this.verifyProject(groupId, issue.projectId, signal);
    const { data: rawIssue } = await this.request<unknown>(`projects/${issue.projectId}/issues/${issue.iid}`, signal);
    const verified = issues(userId, project.id, [rawIssue]).find((entry) => entry.iid === issue.iid);
    if (!verified || (requireReady && !verified.ready)) { throw new Error("The issue no longer meets the dispatch conditions."); }
    return { project, issue: verified };
  }

  async setReady(userId: number, issue: Pick<Issue, "projectId" | "iid">, ready: boolean,
    signal: AbortSignal): Promise<Issue | undefined> {
    const { data } = await this.request<unknown>(`projects/${issue.projectId}/issues/${issue.iid}`, signal, {},
      ready ? { add_labels: readyLabel } : { remove_labels: readyLabel }, "PUT");
    return issues(userId, issue.projectId, [data]).find((entry) => entry.iid === issue.iid);
  }

  async branches(projectId:number, signal:AbortSignal) {
    const result:string[]=[];
    for await(const page of this.pages<{name:string}>(`projects/${projectId}/repository/branches`,signal,{})) {
      for(const branch of page) if(typeof branch.name==="string" && branch.name) result.push(branch.name);
    }
    return result;
  }
  async mergeRequest(projectId:number,iid:number,signal:AbortSignal) {
    const item = (await this.request<MergeRequest>(`projects/${projectId}/merge_requests/${iid}`,signal)).data;
    if(item.iid!==iid || item.source_project_id!==projectId || item.target_project_id!==projectId) throw new Error("MR 專案不符。");
    return item;
  }

  async branch(projectId: number, branch: string, signal: AbortSignal): Promise<string | undefined> {
    try {
      const { data } = await this.request<{ commit: { id: string } }>(
        `projects/${projectId}/repository/branches/${encodeURIComponent(branch)}`, signal);
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.commit?.id ?? "")) { throw new Error("GitLab returned an invalid branch head."); }
      return data.commit.id;
    } catch (error) {
      if (error instanceof GitLabError && error.status === 404) { return undefined; }
      throw error;
    }
  }

  async verifyDispatchBranch(project: Project, source: string, signal: AbortSignal): Promise<void> {
    if (!project.defaultBranch) { throw new Error("The project needs a default branch before it can be dispatched."); }
    if (await this.branch(project.id, source, signal)) {
      throw new Error(`GitLab 已有 ${source} 遠端分支，請先核對後再重試。`);
    }
    const requests = await this.mergeRequests(project.id, source, project.defaultBranch, signal);
    if (requests.some(mr => mr.state === "opened")) {
      throw new Error(`GitLab 已有來源為 ${source} 的開啟中合併請求，請先核對後再重試。`);
    }
    if (requests.length) {
      throw new Error(`${source} 至 ${project.defaultBranch} 已有關閉或合併的歷史紀錄。請在 GitLab 核對，如需新工作請建立另一張 Issue。`);
    }
  }

  async mergeRequests(projectId: number, source: string, target: string, signal: AbortSignal): Promise<MergeRequest[]> {
    const items: MergeRequest[] = [];
    // An open MR to any target occupies the source branch. Retain closed history only for this target.
    for await (const page of this.pages<MergeRequest>(`projects/${projectId}/merge_requests`, signal,
      { state: "all", scope: "all", source_branch: source })) {
      for (const mr of page) {
        if (mr.source_project_id === projectId && mr.source_branch === source &&
          (mr.state === "opened" || (mr.target_project_id === projectId && mr.target_branch === target))) { items.push(mr); }
      }
    }
    return items;
  }

  async createDraft(projectId: number, source: string, target: string, issue: Issue,
    signal: AbortSignal, fields?:{title:string; description:string}): Promise<MergeRequest> {
    const title = Array.from(`Draft: ${(fields?.title ?? issue.title).replace(/[\r\n]+/g, " ").trim()}`).slice(0, 255).join("");
    const { data } = await this.request<MergeRequest>(`projects/${projectId}/merge_requests`, signal, {},
      { source_branch: source, target_branch: target, title, description: fields?.description ?? `Related issue #${issue.iid}` });
    return data;
  }
}
