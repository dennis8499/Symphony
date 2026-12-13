import type { Issue, Project } from "./core";
import { GitLabError } from "./gitlab";
import { readReview } from "./delivery";
import { checkoutIdentity, type ChangedFile, type Checkout, type Review } from "./git";
import { reviewDigest } from "./final-review";
import { ApprovalInvalidatedError, PublicationUncertainError, publishDraft, queryDraft, type Publication } from "./publish";
import type { RunStateStore } from "./run-state-store";
import type { Session } from "./session-manager";
import { specForApproval } from "./spec";
import type { ReviewEvidence, RunRecord } from "./storage";

export function verdict(record?: RunRecord): ReviewEvidence["reviewVerdict"] {
  const evidence = record?.evidence;
  if (!record?.review || !evidence || evidence.reviewSha !== record.review.sha) { return "UNKNOWN"; }
  if (evidence.reviewVerdict === "FAIL") { return "FAIL"; }
  if (evidence.reviewVerdict !== "PASS" || evidence.version !== 2 || evidence.originalVerdict !== "PASS" ||
    evidence.finalReview?.verdict !== "PASS" || !Array.isArray(evidence.finalReview.findings) || evidence.finalReview.findings.length ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(evidence.treeSha ?? "") || evidence.baseSha !== record.review.baseSha ||
    evidence.target !== record.review.target || evidence.finalDigest !== reviewDigest(evidence) ||
    !/^[0-9a-f-]{36}$/.test(evidence.runId) ||
    !/^[0-9a-f]{64}$/.test(evidence.reviewDigest) || !/^[0-9a-f]{64}$/.test(evidence.specDigest) ||
    evidence.specDigest !== record.sdlc?.approvedSpec?.digest) { return "UNKNOWN"; }
  return "PASS";
}

export function publicationSummary(project: string, issue: Issue, userId: number, review: Review, files: ChangedFile[],
  opened: ReadonlySet<string>): string {
  const count = files.filter((file) => opened.has(file.path)).length;
  return [
    `目標專案　${project}  #${issue.iid}`,
    `分支　symphony/${userId}/${issue.iid} → ${review.target}`,
    `Commit　${review.sha}`,
    `共 ${files.length} 個檔案，已開啟 ${count} 個，未開啟 ${files.length - count} 個`,
    "審核結論　PASS",
    "檢視完整清單後，請使用編輯器標題列或命令選擇區的「確認發布」。",
    "",
    ...files.map((file) => `${opened.has(file.path) ? "已開啟" : "未開啟"}  ${file.status}  ${JSON.stringify(file.path)}`),
  ].join("\n");
}

export interface PublicationPreview {
  readonly key: string;
  readonly sha: string;
  readonly projectPath: string;
  readonly identity: string;
  readonly summary: string;
}

export class DiffRequiredError extends Error {
  constructor() { super("發布前請先開啟此 commit 的差異檔。"); }
}

export function reviewIdentity(session: Session, key: string, record?: RunRecord): string {
  const review = record?.review;
  const { url, user, group, revision } = session.connection;
  return JSON.stringify([session.id, session.managing, url, user.id, group.id, revision, key, record?.revision,
    record?.job.phase, review?.sha, review?.baseSha, review?.target, record?.evidence?.runId, record?.evidence?.finalDigest]);
}

export function checkPublishDelay(record: RunRecord): void {
  if (record.publicationRetryAt && record.publicationRetryAt > Date.now()) {
    throw new Error(`GitLab 限流 (429)，請於 ${new Date(record.publicationRetryAt).toLocaleString()} 後再確認發布。`);
  }
}

export class ReviewService {
  private readonly viewed = new WeakMap<Session, Map<string, { identity: string; files: Set<string> }>>();
  constructor(private readonly state: RunStateStore) {}

  opened(session: Session, key: string, record: RunRecord, file?: string): ReadonlySet<string> {
    const identity = reviewIdentity(session, key, record);
    if (session.lifetime.signal.aborted || !record.review || identity !== reviewIdentity(session, key, session.records[key])) {
      throw new Error("請重新開啟目前的 Symphony 審查。");
    }
    if (!session.managing) { return new Set(); }
    const viewed = this.viewed.get(session) ?? new Map();
    const previous = viewed.get(key);
    const files: Set<string> = previous?.identity === identity ? previous.files : new Set();
    if (file) { files.add(file); viewed.set(key, { identity, files }); this.viewed.set(session, viewed); }
    return files;
  }

  async preview(session: Session, checkout: Checkout, issue: Issue, project: Project): Promise<PublicationPreview> {
    const key = issue.key, record = session.records[key];
    if (!record?.review || record.job.phase !== "review" || record.mr || record.publicationPending) {
      throw new Error("請先核對發布結果或重新開啟目前審查。");
    }
    checkPublishDelay(record);
    const review = record.review;
    const visible = session.snapshot?.projects.get(issue.projectId);
    if (!issue.ready || !session.snapshot?.issues.get(key)?.ready || verdict(record) !== "PASS" ||
        !session.managing || project.id !== issue.projectId || visible?.path !== project.path ||
        visible.defaultBranch !== review.target || project.defaultBranch !== review.target) {
      throw new Error("發布目標或資格已變更，僅允許本輪審核 PASS 的 Issue。");
    }
    const files = await session.git.changes(checkout, review, session.lifetime.signal);
    const opened = this.opened(session, key, record);
    if (!files.some(file => opened.has(file.path))) { throw new DiffRequiredError(); }
    const identity = JSON.stringify([reviewIdentity(session, key, record), checkoutIdentity(checkout), session.connection.enabled,
      project.id, project.path, review.target, record.evidence?.treeSha, issue.iid]);
    const summary = publicationSummary(project.path, issue, session.connection.user.id, review, files, opened);
    return Object.freeze({ key, sha: review.sha, projectPath: project.path, identity, summary });
  }

  async requestRework(session: Session, checkout: Checkout, issue: Issue, review: Review): Promise<void> {
    const record = session.records[issue.key];
    if (!record || record.job.phase !== "review" || record.review !== review || !issue.ready ||
      record.publicationPending || record.mr || verdict(record) === "PASS") {
      throw new Error("僅能重審未通過或缺少有效審核紀錄的待派送 Issue。");
    }
    const signal = session.lifetime.signal;
    const branch = `symphony/${session.connection.user.id}/${issue.iid}`;
    if (await session.client.branch(issue.projectId, branch, signal) ||
      (await session.client.mergeRequests(issue.projectId, branch, review.target, signal)).length) {
      throw new Error("已有遠端分支或合併請求，請先到 GitLab 核對。");
    }
    await session.git.archive(checkout, review, signal, record.evidence?.treeSha);
    signal.throwIfAborted();
    if (session.records[issue.key] !== record || !session.snapshot?.issues.get(issue.key)?.ready) {
      throw new Error("目前審查已變更，請重新整理。");
    }
    const history = [...(record.history ?? []), { review, evidence: record.evidence }];
    await this.state.move(session, issue.key, { type: "requestRework" },
      { review: undefined, evidence: undefined, deliveryWarnings: undefined, history,
        activeRework: { checkout: checkoutIdentity(checkout), sha: review.sha } });
  }

  async reconcile(session: Session, key: string, approvedSha: string): Promise<Publication> {
    const record = session.records[key];
    const { user, group } = session.connection;
    const [projectId, iid] = key.split(":").map(Number);
    if (!projectId || !iid || ![projectId, iid].every(id => Number.isSafeInteger(id) && id > 0) ||
      key !== `${projectId}:${iid}` || session.snapshot?.group.id !== group.id || !session.snapshot.reconciliationProjects.has(projectId) ||
      !record?.publicationPending || record.job.phase !== "review" || !record.review || record.review.sha !== approvedSha) {
      throw new Error("請核對目前帳號、群組及待核對的發布紀錄。");
    }
    const signal = session.lifetime.signal;
    const result = await queryDraft(session.client, group.id, user.id, projectId, iid, record.review, signal);
    signal.throwIfAborted();
    if (session.records[key] !== record) { throw new Error("發布紀錄已變更。"); }
    await this.state.move(session, key, [{type:"publish"}, {type:"published"}], { mr: result, publicationPending: undefined });
    return result;
  }

  async publish(session: Session, checkout: Checkout, issue: Issue, review: Review, preview: PublicationPreview): Promise<Publication> {
    const key = issue.key;
    const record = session.records[key];
    if (!record || record.publicationPending || record.review !== review) { throw new Error("請核對目前的發布狀態。"); }
    checkPublishDelay(record);
    const signal = session.lifetime.signal;
    const evidence = record.evidence;
    const approval = record.sdlc?.approvedSpec;
    const checkApproval = async () => {
      if (this.state.failed) { throw new Error("請先完成復原。"); }
      try {
        if (!approval || !evidence || verdict(record) !== "PASS" ||
          await session.git.commitTree(checkout, review, signal) !== evidence.treeSha) { throw new ApprovalInvalidatedError(); }
        const spec = await specForApproval(checkout.path, approval.featureId, approval);
        const report = await readReview(checkout.path, approval.featureId);
        if (spec.approval.digest !== evidence.specDigest || report.digest !== evidence.reviewDigest) {
          throw new ApprovalInvalidatedError();
        }
      } catch {
        signal.throwIfAborted();
        throw new ApprovalInvalidatedError();
      }
      if (this.state.failed) { throw new Error("請先完成復原。"); }
    };
    if (!issue.ready || verdict(record) !== "PASS") { throw new Error("僅本輪審核 PASS 的待派送 Issue 才能發布。"); }
    const opened = this.opened(session, key, record);
    if (!opened.size || !(await session.git.changes(checkout, review, signal)).some((file) => opened.has(file.path))) {
      throw new DiffRequiredError();
    }
    signal.throwIfAborted();
    await this.state.move(session, key, { type: "publish" }, { publicationPending: false, publicationRetryAt: undefined });
    let result: Publication;
    try {
      await checkApproval();
      result = await publishDraft(session.client, session.git, session.connection.group.id, session.connection.user.id,
        issue, checkout, review, signal, { checkApproval, expectedProjectPath: preview.projectPath,
          beforePost: () => this.state.move(session, key, [], { publicationPending: true }) });
    } catch (error) {
      const retryAt = error instanceof GitLabError && error.status === 429 ? Date.now() + (error.retryAfter ?? 30_000) : undefined;
      const detail = retryAt ? `GitLab 限流 (429)，請於 ${new Date(retryAt).toLocaleString()} 後重新檢視差異並確認發布。`
        : error instanceof Error ? error.message : "發布未完成。";
      const invalid = error instanceof ApprovalInvalidatedError ||
        (error instanceof PublicationUncertainError && error.cause instanceof ApprovalInvalidatedError);
      await this.state.move(session, key, { type: "publishFailed", message: detail }, {
        publicationPending: error instanceof PublicationUncertainError, publicationRetryAt: retryAt,
        ...(invalid && evidence ? { evidence: { ...evidence, reviewVerdict: "UNKNOWN" as const } } : {}),
      });
      if (retryAt) { throw new Error(detail); }
      throw error;
    }
    await this.state.move(session, key, { type: "published" }, { mr: result, publicationPending: undefined });
    return result;
  }
}
