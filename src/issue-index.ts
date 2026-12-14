import type { Issue, IssueSummary, Project } from "./core";
import type { Snapshot } from "./gitlab";

interface IssueIndex {
  projects: Project[];
  byProject: Map<number, IssueSummary[]>;
  ordered: IssueSummary[];
  search?: string[];
}

// Build lazily so a background sync with no visible UI pays no sorting cost.
const indexes = new WeakMap<Snapshot, IssueIndex>();

export function issueIndex(snapshot: Snapshot): IssueIndex {
  const cached = indexes.get(snapshot);
  if (cached) { return cached; }
  const byProject = new Map<number, IssueSummary[]>();
  for (const issue of snapshot.issues.values()) {
    const group = byProject.get(issue.projectId);
    if (group) { group.push(issue); }
    else { byProject.set(issue.projectId, [issue]); }
  }
  const projects = [...snapshot.projects.values()].filter(p => byProject.has(p.id)).sort((a, b) => a.path.localeCompare(b.path));
  const ordered: IssueSummary[] = [];
  for (const project of projects) {
    const rows = byProject.get(project.id)!;
    rows.sort((a, b) => a.iid - b.iid);
    for (const issue of rows) { ordered.push(issue); }
  }
  const index = { projects, byProject, ordered };
  indexes.set(snapshot, index);
  return index;
}

export function matchingIssues(snapshot: Snapshot, query: string, redact: (text: string) => string): IssueSummary[] {
  const index = issueIndex(snapshot);
  const term = query.trim().toLowerCase();
  if (!term) { return index.ordered; }
  index.search ??= index.ordered.map(issue =>
    [redact(snapshot.projects.get(issue.projectId)!.path), redact(issue.title), "#" + issue.iid, issue.key].join("\n").toLowerCase());
  const search = index.search;
  return index.ordered.filter((_, i) => search[i]!.includes(term));
}

/** The label response can change the title or remove the issue before the next successful poll. */
export function updateSnapshotIssue(snapshot: Snapshot, key: string, updated: Issue | undefined): void {
  if (updated) {
    const { description: _description, ...summary } = updated;
    snapshot.issues.set(key, summary);
  } else {
    snapshot.issues.delete(key);
  }
  indexes.delete(snapshot);
}
