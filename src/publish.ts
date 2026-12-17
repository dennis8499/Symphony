import type { Issue } from "./core";
import type { Checkout, Git, Review } from "./git";
import { GitLab, GitLabError, type MergeRequest } from "./gitlab";

export interface Publication { iid: number; url: string; state: string; }

export class ApprovalInvalidatedError extends Error {
  constructor() { super("審查 commit、基底或工作目錄已變更，請核對後重新檢視差異。若已推送分支，請先在 GitLab 核對並處理。"); }
}

export class PublicationUncertainError extends Error {
  constructor(cause?: unknown) { super("GitLab 尚未確認草稿 MR。請使用「核對發布結果」，系統不會重送建立請求。", { cause }); }
}

function remoteDraft(client: GitLab, projectId: number, branch: string, review: Review, signal: AbortSignal) {

  async function branchHead(): Promise<string | undefined> {
    const head = await client.branch(projectId, branch, signal);
    if (head && head !== review.sha) { throw new Error("The remote Symphony branch contains a different commit."); }
    return head;
  }

  async function confirm(items: MergeRequest[]): Promise<Publication | undefined> {
    if (!items.length) { return undefined; }
    const open = items.filter((mr) => mr.state === "opened");
    const mr = open[0];
    const url = mr && client.safeLink(mr.web_url);
    if (open.length !== 1 || !mr || mr.draft !== true || mr.source_project_id !== projectId || mr.target_project_id !== projectId ||
      mr.source_branch !== branch || mr.target_branch !== review.target || !url || !Number.isSafeInteger(mr.iid) || mr.iid <= 0 ||
      mr.sha !== review.sha || (await branchHead()) !== review.sha) {
      throw new Error("GitLab returned a merge request that does not match the review.");
    }
    return { iid: mr.iid, url, state: mr.state };
  }

  const lookup = async () => confirm(await client.mergeRequests(projectId, branch, review.target, signal));
  return { lookup, branchHead, confirm };
}

export async function queryDraft(client: GitLab, groupId: number, userId: number, projectId: number, iid: number,
  review: Review, signal: AbortSignal): Promise<Publication> {
  if ((await client.user(signal)).id !== userId ||
    (await client.verifyReconciliationProject(groupId, projectId, signal)).id !== projectId) {
    throw new Error("請核對目前帳號及專案權限。");
  }
  const result = await remoteDraft(client, projectId, `symphony/${userId}/${iid}`, review, signal).lookup();
  if (!result) { throw new PublicationUncertainError(); }
  return result;
}

export async function publishDraft(client: GitLab, git: Pick<Git, "push">, groupId: number, userId: number,
  issue: Issue, checkout: Checkout, review: Review, signal: AbortSignal,
  options: { reconcileOnly?: boolean; beforePost?: () => Promise<void>; checkApproval?: () => Promise<void>;
    expectedProjectPath?: string; targetHead?:string; fields?:{title:string;description:string}; markPushed?:()=>Promise<void> } = {}): Promise<Publication> {
  const projectId = issue.projectId;
  if (options.reconcileOnly) { return queryDraft(client, groupId, userId, projectId, issue.iid, review, signal); }
  const branch = `symphony/${userId}/${issue.iid}`;
  const { lookup, branchHead, confirm } = remoteDraft(client, projectId, branch, review, signal);
  async function verify() {
    signal.throwIfAborted();
    if ((await client.user(signal)).id !== userId) { throw new Error("The GitLab account changed. Reconnect before publishing."); }
    const verified = await client.verifyIssue(groupId, userId, issue, signal);
    if(verified.project.canDispatch===false)throw new Error("GitLab 專案需要 Developer 以上權限。");
    if (options.expectedProjectPath !== undefined && verified.project.path !== options.expectedProjectPath) {
      throw new Error("目標專案路徑已變更，請重新開啟發布摘要。");
    }
    if (verified.project.id !== projectId || verified.issue.key !== issue.key || !verified.issue.ready) {
      throw new Error("The issue no longer meets the dispatch conditions.");
    }
    if(options.targetHead){
      if(await client.branch(projectId,review.target,signal)!==options.targetHead) throw new ApprovalInvalidatedError();
    } else if (verified.project.defaultBranch !== review.target) {
      throw new Error("The project's default branch changed. Use Rebuild Review for New Default Branch before publishing.");
    }
    return verified;
  }
  async function verifyRemote() {
    const verified = await verify();
    if ((await branchHead()) !== review.sha) { throw new Error("GitLab cannot confirm the approved commit on the remote branch."); }
    await options.checkApproval?.();
    signal.throwIfAborted();
    return verified;
  }
  await verify();
  const existing = await lookup();
  if (existing) { await verifyRemote(); return existing; }
  if (!(await branchHead())) {
    const { project } = await verify();
    await options.checkApproval?.();
    signal.throwIfAborted();
    const remote = client.repoUrl(project);
    let checking = false;
    try {
      await git.push(checkout, review, remote, branch, client.gitHeader(), signal, async () => {
        // Preparing a private repository can outlast the original approval or assignment.
        checking = true;
        const latest = await verify();
        if (client.repoUrl(latest.project) !== remote) { throw new Error("The GitLab project URL changed before pushing."); }
        if (await lookup()) { return false; }
        await options.checkApproval?.();
        checking = false;
        return true;
      });
    } catch (error) {
      signal.throwIfAborted();
      if (checking || error instanceof ApprovalInvalidatedError) { throw error; }
      // A fetch can fail before the pre-push callback if the local review ref moved.
      await options.checkApproval?.();
      if (!(await branchHead())) { throw error; }
    }
  }
  if(options.markPushed) await options.markPushed();
  const concurrent = await lookup();
  await verifyRemote();
  if (concurrent) { return concurrent; }
  await options.beforePost?.();
  // Persistence can take time. Failures up to this point and through this last check are pre-POST.
  const late = await lookup();
  const verified = await verifyRemote();
  if (late) { return late; }
  let accepted = false;
  let result: Publication | undefined;
  try {
    const draft = await client.createDraft(projectId, branch, review.target, verified.issue, signal,options.fields);
    accepted = true;
    result = await confirm([draft]);
  } catch (error) {
    // Only a direct rejection of the create request is safe to retry. Respect Retry-After
    // without making a second call on the throttled endpoint.
    if (error instanceof GitLabError && error.status === 429) {
      if (!accepted) { throw error; }
      throw new PublicationUncertainError(error);
    }
    result = await lookup().catch(() => undefined);
    // Only an explicit rejection of the POST permits another attempt.
    if (!result && !accepted && error instanceof GitLabError && !error.transient && [400, 401, 403, 404, 422].includes(error.status)) { throw error; }
  }
  if (!result) { throw new PublicationUncertainError(); }
  try { await verifyRemote(); } catch (error) { throw new PublicationUncertainError(error); }
  return result;
}
