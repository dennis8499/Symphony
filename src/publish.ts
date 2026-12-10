import type { Issue } from "./core";
import type { Checkout, Git, Review } from "./git";
import { GitLab, type MergeRequest } from "./gitlab";

export interface Publication { iid: number; url: string; state: string; }

export async function publishDraft(client: GitLab, git: Pick<Git, "push">, groupId: number, userId: number,
  issue: Issue, checkout: Checkout, review: Review, signal: AbortSignal): Promise<Publication> {
  if ((await client.user(signal)).id !== userId) { throw new Error("The GitLab account changed. Reconnect before publishing."); }
  const verified = await client.verifyIssue(groupId, userId, issue, signal);
  if (verified.project.defaultBranch !== review.target) { throw new Error("The project's default branch changed. Use Rebuild Review for New Default Branch before publishing."); }
  const projectId = verified.project.id;
  const branch = `symphony/${userId}/${issue.iid}`;

  function publication(mr: MergeRequest): Publication {
    const url = client.safeLink(mr.web_url);
    if (!url || !Number.isSafeInteger(mr.iid) || mr.iid <= 0 || (mr.sha && mr.sha !== review.sha)) {
      throw new Error("GitLab returned a merge request that does not match the review.");
    }
    return { iid: mr.iid, url, state: mr.state };
  }

  async function findDraft(items: MergeRequest[]): Promise<Publication | undefined> {
    if (items.length === 0) { return undefined; }
    const head = await branchHead();
    const match = items.find((mr) => mr.draft && (mr.sha === review.sha || (!mr.sha && head === review.sha)));
    if (!match) { throw new Error("The branch already has a merge request that does not match this draft review."); }
    return publication(match);
  }

  async function branchHead(): Promise<string | undefined> {
    const head = await client.branch(projectId, branch, signal);
    if (head && head !== review.sha) { throw new Error("The remote Symphony branch contains a different commit."); }
    return head;
  }

  const existing = await findDraft(await client.mergeRequests(projectId, branch, review.target, signal));
  if (existing) { return existing; }
  if (!(await branchHead())) {
    try { await git.push(checkout, review, client.repoUrl(verified.project), branch, client.gitHeader(), signal); }
    catch (error) {
      signal.throwIfAborted();
      if (!(await branchHead())) { throw error; }
    }
  }
  if (!(await branchHead())) { throw new Error("GitLab cannot confirm the approved commit on the remote branch."); }
  try {
    const draft = await client.createDraft(projectId, branch, review.target, verified.issue, signal);
    if (!draft.draft || draft.source_project_id !== projectId || draft.target_project_id !== projectId ||
      draft.source_branch !== branch || draft.target_branch !== review.target) {
      throw new Error("GitLab did not confirm the expected draft merge request.");
    }
    if (!draft.sha && !(await branchHead())) { throw new Error("GitLab cannot confirm the draft's source commit."); }
    return publication(draft);
  } catch (error) {
    signal.throwIfAborted();
    const recovered = await findDraft(await client.mergeRequests(projectId, branch, review.target, signal));
    if (recovered) { return recovered; }
    throw error;
  }
}
