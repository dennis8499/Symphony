export interface Project {
  id: number;
  path: string;
  defaultBranch: string | null;
  remoteUrl: string;
  canDispatch?:boolean;
}

export type ReadableProject = Pick<Project, "id" | "path">;

export interface Issue {
  key: string;
  projectId: number;
  iid: number;
  title: string;
  description: string | null;
  labels: string[];
  createdAt: string;
  updatedAt?: string;
  assignees?: number[];
  webUrl: string;
  ready: boolean;
}

export type Phase = "queued" | "running" | "retryWaiting" | "blocked" | "review" | "publishing" | "published" | "noChanges" | "waiting" | "editing" | "paused" | "merged";

export interface Job {
  phase: Phase;
  attempts: number;
  retryAt: number | null;
  message: string | null;
}

export type JobEvent =
  | { type: "wait" | "resume" | "interrupt" | "edit" | "capture" | "enqueue" | "merged" | "start" | "pause" | "retry" | "rebuild" | "recover" | "readyForReview" | "noChanges" | "publish" | "published" }
  | { type: "runFailed"; message: string; transient: boolean; now: number }
  | { type: "publishFailed"; message: string };

export type IssueSummary = Omit<Issue, "description">;

/** GitLab responses and local job data may be private. */
function invalid(): never { throw new Error("Invalid input"); }

function asObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) { invalid(); }
  return value as Record<string, unknown>;
}

// The previous decoder also accepted exact-length, positional struct fields.
function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!Array.isArray(value)) { return asObject(value); }
  if (value.length !== names.length) { invalid(); }
  return Object.fromEntries(names.map((name, i) => [name, value[i]]));
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : invalid();
}

function asString(value: unknown): string {
  // JSON may contain isolated UTF-16 surrogates, which are not valid Unicode scalars.
  return typeof value === "string" && !/[\uD800-\uDFFF]/u.test(value) ? value : invalid();
}

function optionalString(value: unknown): string | null {
  return value == null ? null : asString(value);
}

function asBoolean(value: unknown): boolean {
  return typeof value === "boolean" ? value : invalid();
}

function asUnsigned(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 2 ** 64 ? value : invalid();
}

// GitLab payloads and prompt construction

export const readyLabel = "symphony:ready";
const projectFields = ["id", "path_with_namespace", "namespace", "default_branch", "http_url_to_repo", "archived",
  "issues_enabled", "issues_access_level"];
const issueFields = ["project_id", "iid", "title", "description", "state", "labels", "assignees", "assignee", "created_at", "web_url"];
const assigneeFields = ["id"];

function validId(id: number): boolean { return id > 0 && Number.isSafeInteger(id); }

/** Validate every row, even if it will later be excluded from the current group. */
export function classifyProjects(group: string, payload: unknown[]): { readable: ReadableProject[]; eligible: Project[] } {
  const readable: ReadableProject[] = [];
  const eligible: Project[] = [];
  const prefix = asString(group) + "/";
  for (const item of asArray(payload)) {
    const row = fields(item, projectFields);
    const id = asUnsigned(row.id);
    const path = asString(row.path_with_namespace);
    const namespace = row.namespace == null ? null : optionalString(fields(row.namespace, ["full_path"]).full_path);
    const defaultBranch = optionalString(row.default_branch);
    const remoteUrl = optionalString(row.http_url_to_repo);
    const archived = row.archived === undefined ? false : asBoolean(row.archived);
    const enabled = row.issues_enabled == null || asBoolean(row.issues_enabled);
    const level = optionalString(row.issues_access_level);
    const split = path.lastIndexOf("/");
    if (!group || !validId(id) || split < 0 || split === path.length - 1) { continue; }
    const parent = path.slice(0, split);
    if ((parent !== group && !parent.startsWith(prefix)) || (namespace !== null && namespace !== parent)) { continue; }
    readable.push({ id, path });
    if (!archived && enabled && level !== "disabled" && remoteUrl) { eligible.push({ id, path, defaultBranch, remoteUrl }); }
  }
  return { readable, eligible };
}

export function projects(group: string, payload: unknown[]): Project[] {
  return classifyProjects(group, payload).eligible;
}

export function reconciliationProjects(group: string, payload: unknown[]): ReadableProject[] {
  return classifyProjects(group, payload).readable;
}

function labelsOf(value: unknown): string[] {
  return asArray(value).map(asString);
}

function assignedTo(row: Record<string, unknown>, userId: number): boolean {
  const single = row.assignee == null ? undefined : asUnsigned(fields(row.assignee, assigneeFields).id);
  if (row.assignees === undefined) { return single === userId; }
  const many = asArray(row.assignees);
  if (!many.length) { return single === userId; }
  let matched = false;
  for (const assignee of many) {
    if (asUnsigned(fields(assignee, assigneeFields).id) === userId) { matched = true; }
  }
  return matched;
}

function parseIssues(userId: number, projectId: number, payload: unknown[], full: true): Issue[];
function parseIssues(userId: number, projectId: number, payload: unknown[], full: false): IssueSummary[];
function parseIssues(userId: number, projectId: number, payload: unknown[], full: boolean): IssueSummary[] {
  if (!validId(userId) || !validId(projectId)) { throw new Error("Invalid GitLab user or project ID"); }
  const result: IssueSummary[] = [];
  for (const item of asArray(payload)) {
    const row = fields(item, issueFields);
    const project = asUnsigned(row.project_id);
    const iid = asUnsigned(row.iid);
    const title = asString(row.title);
    const description = optionalString(row.description);
    const state = asString(row.state);
    const labels = row.labels === undefined ? [] : labelsOf(row.labels);
    const assigned = assignedTo(row, userId);
    const createdAt = asString(row.created_at);
    const webUrl = asString(row.web_url);
    if (project !== projectId || !validId(iid) || state !== "opened" || !assigned) { continue; }
    const key = `${projectId}:${iid}`;
    const ready = labels.includes(readyLabel);
    const issue: Issue | IssueSummary = full ? { key, projectId, iid, title, description, labels, createdAt, webUrl, ready }
      : { key, projectId, iid, title, labels, createdAt, webUrl, ready };
    if(full && typeof row.updated_at==="string") issue.updatedAt=row.updated_at;
    if(full && typeof row.updated_at==="string" && Array.isArray(row.assignees)) issue.assignees=row.assignees.map(a=>asUnsigned(fields(a,assigneeFields).id));
    result.push(issue);
  }
  return result;
}

export function issues(userId: number, projectId: number, payload: unknown[]): Issue[] {
  return parseIssues(userId, projectId, payload, true);
}

export function issueSummaries(userId: number, projectId: number, payload: unknown[]): IssueSummary[] {
  return parseIssues(userId, projectId, payload, false);
}

export function buildPrompt(issue: Issue, workflow: string): string {
  const row = fields(issue, ["key", "projectId", "iid", "title", "description", "labels", "createdAt", "webUrl", "ready"]);
  const context: Issue = { key: asString(row.key), projectId: asUnsigned(row.projectId), iid: asUnsigned(row.iid),
    title: asString(row.title), description: optionalString(row.description), labels: labelsOf(row.labels),
    createdAt: asString(row.createdAt), webUrl: asString(row.webUrl), ready: asBoolean(row.ready) };
  const prompt = "Implement the GitLab issue described in the JSON below in this repository. " +
    "Review the repository instructions, make the smallest complete change, run available local " +
    "checks, and summarize the result and any blockers. Leave the result in the local checkout for " +
    "the user to review. The extension handles publishing.\n\nIssue context (JSON):\n" + JSON.stringify(context) + "\n";
  // Rust str::trim follows Unicode White_Space, unlike ECMAScript trim (U+0085 and U+FEFF).
  return /\P{White_Space}/u.test(workflow) ? prompt + "\nRepository WORKFLOW.md instructions:\n" + workflow : prompt;
}

// Job state machine

const phases: ReadonlySet<Phase> = new Set(["waiting", "editing", "paused", "merged", "queued", "running", "retryWaiting", "blocked", "review", "publishing", "published", "noChanges"]);

function validateJob(input: Job): Job {
  const job = Array.isArray(input) ? fields(input, ["phase", "attempts", "retryAt", "message"]) : input;
  if (!phases.has(job.phase as Phase) || asUnsigned(job.attempts) > 255) { invalid(); }
  if (job.retryAt != null) { asUnsigned(job.retryAt); }
  optionalString(job.message);
  return job as Job;
}

function queued(): Job { return { phase: "queued", attempts: 0, retryAt: null, message: null }; }

export function transition(job: Job | undefined, event: JobEvent): Job {
  const prior = job == null ? queued() : validateJob(job);
  asObject(event);
  const { phase, attempts } = prior;
  const move = (phase: Phase, message: string | null = null, retryAt: number | null = null): Job =>
    ({ phase, attempts, retryAt, message });

  switch (event.type) {
    case "wait": if (phase === "running") return move("waiting"); break;
    case "resume": if (phase === "waiting") return move("running"); break;
    case "interrupt":
      if (["queued","running","waiting","editing","retryWaiting"].includes(phase)) return move("paused");
      break;
    case "edit":
      if (["review","blocked","paused","noChanges","retryWaiting","queued"].includes(phase)) return move("editing");
      break;
    case "capture": if (phase === "editing") return move("running"); break;
    case "enqueue":
      if (["review","blocked","paused","editing","noChanges","retryWaiting","queued"].includes(phase)) return queued();
      break;
    case "merged": if (phase === "published") return move("merged"); break;
    case "start":
      if (phase === "queued" || phase === "retryWaiting") {
        return { phase: "running", attempts: Math.min(attempts + 1, 255), retryAt: null, message: null };
      }
      break;
    case "pause":
      if (phase === "running" || phase === "retryWaiting") { return queued(); }
      break;
    case "recover":
      if (phase === "running") { return queued(); }
      if (phase === "publishing") { return move("review", "Publishing was interrupted. Review and retry to check the remote result."); }
      return move(phase, prior.message, prior.retryAt);
    case "retry":
      if (phase === "blocked" || phase === "retryWaiting") { return queued(); }
      break;
    case "rebuild":
      if (phase === "review") { return queued(); }
      break;
    case "runFailed": {
      const message = asString(event.message);
      const transient = asBoolean(event.transient);
      const now = asUnsigned(event.now);
      if (phase !== "running" && phase !== "waiting") { break; }
      if (transient && (attempts === 1 || attempts === 2)) {
        return move("retryWaiting", message, Math.min(2 ** 64 - 1, now + attempts * 30_000));
      }
      return move("blocked", message);
    }
    case "readyForReview":
      if (phase === "running") { return move("review"); }
      break;
    case "noChanges":
      if (phase === "running") { return move("noChanges"); }
      break;
    case "publish":
      if (phase === "review") { return move("publishing"); }
      break;
    case "publishFailed":
      asString(event.message);
      if (phase === "publishing") { return move("review", event.message); }
      break;
    case "published":
      if (phase === "publishing") { return move("published"); }
      break;
    default: invalid();
  }
  throw new Error("Invalid operation in phase " + phase.charAt(0).toUpperCase() + phase.slice(1));
}

// Dispatch decisions

type Candidate = Pick<IssueSummary, "key" | "ready" | "createdAt"> & { job?: Job };
type Decision = { stop: boolean; next: string | null };

function eligible(job: Job | undefined, now: number): boolean {
  return job == null || job.phase === "queued" ||
    (job.phase === "retryWaiting" && job.retryAt != null && job.retryAt <= now);
}

// GitLab timestamps and keys are ASCII. Preserve UTF-8 ordering for other valid strings too.
function less(a: string, b: string): boolean {
  return /[\uD800-\uDBFF]/.test(a) || /[\uD800-\uDBFF]/.test(b)
    ? Buffer.compare(Buffer.from(a), Buffer.from(b)) < 0 : a < b;
}

function earlier(a: Candidate, b: Candidate | undefined): boolean {
  return !b || (a.createdAt === b.createdAt ? less(a.key, b.key) : less(a.createdAt, b.createdAt));
}

/** Compatibility entry point. Validate even ignored candidates just like a decoded tick. */
export function planTick(candidates: Candidate[], enabled: boolean, running: string | undefined, now: number): Decision {
  asArray(candidates);
  asBoolean(enabled);
  optionalString(running);
  asUnsigned(now);
  let best: Candidate | undefined;
  let activeReady = false;
  for (const candidate of candidates) {
    const item = Array.isArray(candidate) ? fields(candidate, ["key", "ready", "createdAt", "job"]) as Candidate : candidate;
    asObject(item);
    asString(item.key);
    asString(item.createdAt);
    asBoolean(item.ready);
    const job = item.job == null ? undefined : validateJob(item.job);
    if (!enabled || !item.ready) { continue; }
    if (running != null) { activeReady ||= item.key === running; }
    else if (eligible(job, now) && earlier(item, best)) { best = item; }
  }
  return { stop: running != null && !activeReady, next: best?.key ?? null };
}

/** The host already has validated issues indexed by key. Do not materialize a second candidate array. */
export function planSnapshot(issues: ReadonlyMap<string, IssueSummary>, records: Record<string, { job: Job }>,
  enabled: boolean, running: string | undefined, now: number): Decision {
  if (running !== undefined) { return { stop: !enabled || !issues.get(running)?.ready, next: null }; }
  if (!enabled) { return { stop: false, next: null }; }
  let best: IssueSummary | undefined;
  for (const item of issues.values()) {
    const stored = Object.hasOwn(records, item.key) ? records[item.key]?.job : undefined;
    const job = stored == null ? undefined : validateJob(stored);
    if (item.ready && eligible(job, now) && earlier(item, best)) { best = item; }
  }
  return { stop: false, next: best?.key ?? null };
}
