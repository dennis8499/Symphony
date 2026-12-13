export interface Project {
  id: number;
  path: string;
  defaultBranch: string | null;
  remoteUrl: string;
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
  webUrl: string;
  ready: boolean;
}

export type Phase = "queued" | "running" | "waitingForInput" | "retryWaiting" | "blocked" | "review" | "publishing" | "published" | "noChanges";

export interface Job {
  phase: Phase;
  attempts: number;
  retryAt: number | null;
  message: string | null;
}

export type JobEvent =
  | { type: "start" | "awaitInput" | "answerInput" | "pause" | "retry" | "rebuild" | "requestRework" | "recover" | "readyForReview" | "noChanges" | "publish" | "published" }
  | { type: "runFailed"; message: string; transient: boolean; now: number }
  | { type: "publishFailed"; message: string };

interface Wasm {
  parse_projects(group: string, json: string): string;
  reconciliation_projects(group: string, json: string): string;
  parse_issues(user: string, project: string, json: string): string;
  transition(job: string, event: string): string;
  plan_tick(tick: string): string;
  build_prompt(issue: string, workflow: string): string;
}

const wasm = require("./wasm/symphony_core.js") as Wasm;

export function projects(group: string, payload: unknown[]): Project[] {
  return JSON.parse(wasm.parse_projects(group, JSON.stringify(payload))) as Project[];
}

export function reconciliationProjects(group: string, payload: unknown[]): ReadableProject[] {
  return JSON.parse(wasm.reconciliation_projects(group, JSON.stringify(payload))) as ReadableProject[];
}

export function issues(userId: number, projectId: number, payload: unknown[]): Issue[] {
  return JSON.parse(wasm.parse_issues(String(userId), String(projectId), JSON.stringify(payload))) as Issue[];
}

export function transition(job: Job | undefined, event: JobEvent): Job {
  return JSON.parse(wasm.transition(JSON.stringify(job ?? null), JSON.stringify(event))) as Job;
}

export function planTick(candidates: (Pick<Issue, "key" | "createdAt" | "ready"> & { job?: Job })[],
  enabled: boolean, running: string | undefined, now: number): { stop: boolean; next: string | null } {
  return JSON.parse(wasm.plan_tick(JSON.stringify({ candidates, enabled, running, now })));
}

export function buildPrompt(issue: Issue, workflow: string): string {
  return wasm.build_prompt(JSON.stringify(issue), workflow);
}
