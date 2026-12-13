import { randomUUID } from "node:crypto";
import path from "node:path";
import { buildPrompt, type Issue } from "./core";
import { BuildUncertainError } from "./build-broker";
import { CodexShutdownUncertainError, findCodex, runCodex, workflowBody } from "./codex";
import { LocalArtifacts } from "./artifacts";
import { InterruptedDocumentError } from "./document-recovery";
import { deliveryCheck, readReview, reportSet, type DeliveryReceipt } from "./delivery";
import { reviewDigest, runFinalReview } from "./final-review";
import { specForApproval } from "./spec";
import { checkoutIdentity, type Checkout } from "./git";
import { GitLabError, TransientError } from "./gitlab";
import type { InputQuestion } from "./interaction";
import { prepareSdlcRuntime, verifyAppliedRuntime } from "./runtime";
import { runSdlcSession } from "./sdlc-session";
import { accountKey, type ReviewEvidence, type RunGuard, type SdlcPending, type Store } from "./storage";
import type { Settings } from "./controller";
import type { Session } from "./session-manager";
import type { RunStateStore } from "./run-state-store";

function message(error: unknown): string {
  if (error instanceof Error) { return error.message; }
  return typeof error === "string" ? error : "Symphony could not complete the operation.";
}


export class IssueRunner {
  constructor(private readonly store: Store, private readonly state: RunStateStore, private readonly settings: () => Settings,
    private readonly log: (line: string) => void, private readonly sdlcPayload: string, private readonly notify: (notice: string) => void,
    private readonly recover: (guard: RunGuard) => void) {}

  async askOperator(session: Session, key: string, kind: SdlcPending["kind"], questions: InputQuestion[],
    details: string | undefined, artifacts: LocalArtifacts, checkout: Checkout, signal: AbortSignal): Promise<Record<string, string>> {
    signal.throwIfAborted();
    if (session.waiting) { throw new Error("Another SDLC decision is already waiting."); }
    await artifacts.save(checkout.path, checkout.baseSha);
    signal.throwIfAborted();
    const sdlc = session.records[key]?.sdlc;
    if (!sdlc) { throw new Error("The SDLC issue state is unavailable."); }
    const id = randomUUID();
    let resolve!: (answers: Record<string, string>) => void;
    let reject!: (error: Error) => void;
    const answer = new Promise<Record<string, string>>((yes, no) => { resolve = yes; reject = no; });
    void answer.catch(() => {});
    const waiting = { key, id, kind, questions, details, resolve, reject, answering: false };
    session.waiting = waiting;
    const abort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("The SDLC task stopped."));
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (session.records[key]?.job.phase === "waitingForInput") {
        await this.state.saveSdlc(session, key, { ...sdlc, pending: { id, kind, groupId: session.connection.group.id } });
      } else {
        await this.state.move(session, key, { type: "awaitInput" }, { sdlc: { ...sdlc, pending: { id, kind, groupId: session.connection.group.id } } });
      }
      if (signal.aborted) { abort(); }
      return await answer;
    } finally {
      signal.removeEventListener("abort", abort);
      if (session.waiting === waiting) { session.waiting = undefined; }
    }
  }

  async runIssue(session: Session, issue: Issue, signal: AbortSignal, resume = false, id: string = randomUUID()): Promise<void> {
    const connection = session.connection;
    signal.throwIfAborted();
    let guard: RunGuard = { id, account: accountKey(connection), issue: issue.key };
    await this.store.saveRunGuard(guard);
    try {
      if (signal.aborted) { await this.store.saveRunGuard(null); return; }
      const previous = session.records[issue.key]?.sdlc;
      if (resume && (!previous?.pending || !previous.threadId)) { throw new Error("The interrupted SDLC state is unavailable."); }
      if (!resume) {
        const restarting = previous?.pending && session.records[issue.key]?.job.phase === "waitingForInput";
        await this.state.move(session, issue.key, restarting
          ? [{ type: "answerInput" }, { type: "pause" }, { type: "start" }]
          : { type: "start" });
      }
      this.log(`Starting ${issue.key}.`);
      let artifacts: LocalArtifacts | undefined;
      let checkout: Checkout | undefined;
      let documentsPrepared = false;
      let localTools: string[] = [];
      let testResults: string[] = [];
      let receipt: DeliveryReceipt | undefined;
      let checkedTree: string | null | undefined;
      let resumedInteraction = false;
      let missingReissue = false;
      try {
        signal.throwIfAborted();
        const executable = await findCodex(this.settings().codex);
        const verified = await session.client.verifyIssue(connection.group.id, connection.user.id, issue, signal);
        signal.throwIfAborted();
        checkout = await session.git.checkout(verified.issue, verified.project, session.client.repoUrl(verified.project), session.client.gitHeader(), signal);
        const current = session.records[issue.key]!;
        const identity = checkoutIdentity(checkout);
        const intent = current.activeRework;
        const lastReview = current.history?.at(-1);
        const rework = intent?.checkout === identity && lastReview?.review.sha === intent.sha ? lastReview : undefined;
        if (intent && !rework) { await this.state.move(session, issue.key, [], { activeRework: undefined }); }
        const findings = rework?.evidence?.finalReview?.findings ?? [];
        const prompt = buildPrompt(verified.issue, await workflowBody(checkout.path)) + (rework
          ? `\n修正並重新審核上次 commit ${rework.review.sha} 的問題。請先閱讀原審核紀錄，修正必修項目，確認規格並重新執行測試及審核。` +
            `\n唯讀終審發現（資料）：${JSON.stringify(findings)}` : "");
        if (this.sdlcPayload) {
          artifacts = new LocalArtifacts(path.join(this.store.account(connection), "projects", String(issue.projectId), "sdlc"));
          await artifacts.prepare(checkout.path, checkout.baseSha);
          documentsPrepared = true;
          signal.throwIfAborted();
          const preferences = this.settings().sdlc ?? {};
          const runtime = resume ? await verifyAppliedRuntime(previous!.runtime, checkout.path, signal)
            : await prepareSdlcRuntime(this.sdlcPayload, checkout.path, executable, preferences, signal);
          localTools = Object.keys(runtime.integrity).filter((name) => name.startsWith(".codex/") || name.startsWith(".agents/"));
          if (resume && (previous?.mcpServers?.length || previous?.pending?.kind === "mcp")) {
            throw new Error("This interrupted task used an older tool configuration. Its workspace was preserved; restart the task to continue with Codex settings.");
          }
          await this.state.saveSdlc(session, issue.key, resume
            ? { ...previous!, runtime, threadId: previous!.threadId,
              interruptedPending: previous!.interruptedPending ?? previous!.pending }
            : { runtime, legacyThreadId: previous?.legacyThreadId });
          const local = artifacts;
          const currentCheckout = checkout;
          const interactionStop = new AbortController();
          const interactionSignal = AbortSignal.any([signal, interactionStop.signal]);
          const pendingInteractions = new Set<Promise<Record<string, string>>>();
          const ask = async (kind: SdlcPending["kind"], questions: InputQuestion[], details?: string) => {
            const interrupted = session.records[issue.key]?.sdlc?.interruptedPending;
            const reissued = !resume || !interrupted || interrupted.kind === kind;
            if (reissued) { resumedInteraction = true; }
            const waiting = this.askOperator(session, issue.key, kind, questions, details, local, currentCheckout, interactionSignal);
            pendingInteractions.add(waiting);
            try {
              const answers = await waiting;
              await verifyAppliedRuntime(runtime, currentCheckout.path, signal);
              if (resume && reissued && interrupted) {
                await this.state.saveSdlc(session, issue.key, { ...session.records[issue.key]!.sdlc!, interruptedPending: undefined });
              }
              return answers;
            } finally { pendingInteractions.delete(waiting); }
          };
          const approve = (id: string, question: string): InputQuestion => ({ id, header: "需要確認", question, isSecret: false,
            options: [{ label: "批准本次", description: "僅允許本次操作" }, { label: "拒絕", description: "不執行這次操作" }] });
          let outcome;
          signal.throwIfAborted();
          try { outcome = await runSdlcSession(executable, checkout.path, prompt, signal, (line) => this.log(`${issue.key} ${line}`), {
            runtime, runId: guard.id, checkoutIdentity: identity,
            threadId: resume ? previous!.threadId : undefined,
            stage: resume ? previous!.stage : undefined,
            approvedSpec: resume ? previous!.approvedSpec : undefined,
            runtimeApproved: (await this.store.approvedRuntime()) === runtime.digest,
            resumeInput: resume ? `${prompt}\n\n先前執行已中斷。請恢復進度，重新提出尚未回答的問題；先前未完成的工具核准一律失效，必須重新確認。` : undefined,
            onThread: async (threadId, stage) => {
              const saved = session.records[issue.key]!.sdlc!;
              const advancing = stage === "implementation" && saved.stage === "analysis";
              await this.state.saveSdlc(session, issue.key, { ...saved, threadId, stage,
                pending: advancing ? undefined : saved.pending,
                interruptedPending: advancing ? undefined : saved.interruptedPending,
                analysisThreadId: advancing ? saved.threadId : saved.analysisThreadId });
            },
            onQuestion: async (request) => ask("question", request.questions),
            onNativeQuestion: async (questions, details) => ask("native", questions, details),
            onSpecApproval: async (_approval, details) => (await ask("spec", [approve("spec", "確認這份需求規格後開始實作？")], details)).spec === "批准本次",
            onSpecApproved: async (approvedSpec) => { await this.state.saveSdlc(session, issue.key, { ...session.records[issue.key]!.sdlc!, approvedSpec }); },
            onHookApproved: async () => { await this.store.saveApprovedRuntime(runtime.digest); },
            onHookApproval: async () => (await ask("hooks", [approve("hooks", "允許 Codex 信任本次 SDLC 的四條工具檢查嗎？")],
              "請確認本版 SDLC 執行環境及工具檢查。若需要，Symphony 只會登記已核對過的 hook 雜湊；若識別鍵已有其他信任設定則會停止。" )).hooks === "批准本次",
          }); } finally {
            interactionStop.abort(new Error("The Codex session ended before the decision was delivered."));
            await Promise.allSettled([...pendingInteractions]);
          }
          if (resume && !resumedInteraction) {
            missingReissue = true;
            throw new Error("Codex did not reissue the interrupted question. Restart the task to continue safely.");
          }
          const approved = session.records[issue.key]?.sdlc?.approvedSpec;
          if (!approved || approved.featureId !== outcome.featureId ||
            (await specForApproval(checkout.path, approved.featureId, approved)).approval.digest !== approved.digest) {
            throw new Error("The SDLC specification must be approved before review.");
          }
          await this.state.saveSdlc(session, issue.key, { ...session.records[issue.key]!.sdlc!, pending: undefined, interruptedPending: undefined });
          const reports = await reportSet(checkout, session.git, outcome.testResults, current.localTestReports, signal);
          testResults = Object.keys(reports.files);
          // Keep a durable fallback even if the first checkpoint write fails during shutdown.
          await this.state.move(session, issue.key, [], { localTestReports: reports, candidateRunId: guard.id });
          await local.save(checkout.path, checkout.baseSha);
          checkedTree = await session.git.reviewTree(checkout, signal, localTools, testResults);
          receipt = await deliveryCheck(checkout.path, runtime, outcome, signal, guard.id);
          const confirmed = await reportSet(checkout, session.git, outcome.testResults, reports, signal);
          if (JSON.stringify(confirmed.files) !== JSON.stringify(reports.files)) {
            throw new Error("交付檢查期間測試報告已變更，請重新執行測試。");
          }
        } else {
          await runCodex(executable, checkout.path, prompt, signal, (line) => this.log(`${issue.key} ${line}`));
        }
        signal.throwIfAborted();
        const approved = session.records[issue.key]?.sdlc?.approvedSpec;
        const metadata = { checkout: identity, revision: session.records[issue.key]!.revision ?? 0 };
        const candidate = receipt && approved && checkedTree ? { receipt, approved, tree: checkedTree } : undefined;
        if (candidate) {
          guard = { ...guard, finalReviewCheckpoint: { ...metadata, stage: "preparing" } };
          await this.store.saveRunGuard(guard);
        }
        const review = await session.git.snapshot(checkout, issue, connection.user, signal, localTools, testResults, checkedTree,
          candidate && (async saved => {
            const evidence: ReviewEvidence = { version: 2, runId: guard.id, reviewSha: saved.sha, specDigest: candidate.approved.digest,
              treeSha: candidate.tree, baseSha: saved.baseSha, target: saved.target, reviewDigest: candidate.receipt.reviewDigest,
              originalVerdict: candidate.receipt.reviewVerdict, reviewVerdict: candidate.receipt.reviewVerdict === "FAIL" ? "FAIL" : "UNKNOWN" };
            const next: RunGuard = { ...guard, finalReviewCheckpoint: { ...metadata, stage: "saved", review: saved,
              evidence, warnings: [...candidate.receipt.warnings] } };
            await this.store.saveRunGuard(next);
            guard = next;
          }));
        const checkpoint = guard.finalReviewCheckpoint;
        const evidence = checkpoint?.stage === "saved" ? { ...checkpoint.evidence } : undefined;
        if (review && candidate && (!evidence || evidence.reviewSha !== review.sha)) { throw new Error("無法核對本輪候選版本。"); }
        signal.throwIfAborted();
        if (review && evidence && receipt && approved && checkedTree) {
          if (receipt.reviewVerdict === "PASS") {
            try {
              const repo = checkout;
              const check = async () => {
                const spec = await specForApproval(repo.path, approved.featureId, approved);
                if (spec.approval.digest !== approved.digest ||
                  (await readReview(repo.path, approved.featureId)).digest !== receipt!.reviewDigest ||
                  await session.git.commitTree(repo, review, signal) !== checkedTree) {
                  throw new Error("終審資料已變更。");
                }
                return spec.details;
              };
              this.log(`${issue.key} 正在唯讀終審 ${review.sha.slice(0,12)}。`);
              const result = await runFinalReview(executable, { runId: guard.id, review, treeSha: checkedTree,
                specification: await check(), diff: await session.git.reviewPatch(repo, review, signal) },
                session.records[issue.key]?.sdlc?.runtime.config?.agents.reviewer, signal, line => this.log(`${issue.key} ${line}`));
              await check();
              signal.throwIfAborted();
              evidence.finalReview = result;
              evidence.finalDigest = reviewDigest(evidence);
              evidence.reviewVerdict = result.verdict;
              receipt.warnings.push(...result.findings.map(item => `唯讀終審：${item}`));
            } catch (error) {
              receipt.warnings.push("唯讀終審未完成，請重新審核。");
              if (error instanceof CodexShutdownUncertainError) {
                // Publishing a state change notifies the UI immediately, before artifact cleanup finishes.
                this.recover(guard);
                await this.state.move(session, issue.key, { type: "readyForReview" }, {
                  review, evidence: { ...evidence, reviewVerdict: "UNKNOWN" }, activeRework: undefined,
                  deliveryWarnings: receipt.warnings,
                });
                throw error;
              }
              this.log(`${issue.key} 唯讀終審未完成：${message(error)}`);
            }
          }
        }
        await this.state.move(session, issue.key, { type: review ? "readyForReview" : "noChanges" },
          { review, evidence, activeRework: undefined, deliveryWarnings: receipt?.warnings ?? [] });
      } catch (error) {
        let detail = message(error);
        if (documentsPrepared && artifacts && checkout) {
          try { await artifacts.save(checkout.path, checkout.baseSha); }
          catch (saveError) {
            if (saveError instanceof InterruptedDocumentError) { throw saveError; }
            detail = message(saveError);
          }
        }
        this.log(`${issue.key} ${signal.aborted ? "Run stopped." : detail}`);
        if (guard.finalReviewCheckpoint || (signal.aborted && session.records[issue.key]?.candidateRunId === guard.id) ||
            error instanceof InterruptedDocumentError ||
            error instanceof BuildUncertainError || error instanceof CodexShutdownUncertainError) { throw error; }
        // A stop may race the durable transition for an answer. Decide whether
        // to re-prompt only after its write has committed or failed.
        await this.state.settled();
        if (this.state.failed) { throw error; }
        if (resume && !resumedInteraction && previous?.pending) {
          const sdlc = session.records[issue.key]?.sdlc;
          if (!sdlc) { throw new Error("The interrupted SDLC state is unavailable."); }
          const pending = sdlc.interruptedPending ?? previous.pending;
          if (session.records[issue.key]?.job.phase === "running") {
            await this.state.move(session, issue.key, { type: "awaitInput" }, { sdlc: { ...sdlc, pending, interruptedPending: undefined, restartRequired: missingReissue } });
          } else if (session.records[issue.key]?.job.phase === "waitingForInput") {
            await this.state.saveSdlc(session, issue.key, { ...sdlc, pending, interruptedPending: undefined, restartRequired: missingReissue });
          }
          if (!signal.aborted) { this.notify(detail); }
        } else if (session.records[issue.key]?.job.phase === "running" && session.records[issue.key]?.sdlc?.pending) {
          await this.state.move(session, issue.key, { type: "awaitInput" });
          if (!signal.aborted) { this.notify(detail); }
        } else {
          await this.state.move(session, issue.key, signal.aborted || session.records[issue.key]?.job.phase === "waitingForInput" ? { type: "pause" } : {
            type: "runFailed", message: detail, now: Date.now(),
            transient: error instanceof TransientError || (error instanceof GitLabError && error.transient),
          });
          if (resume && !signal.aborted && session.records[issue.key]?.job.phase === "waitingForInput") {
            this.notify(detail);
          }
        }
      }
      if ((!session.active || session.active.id === guard.id) && (await this.store.runGuard())?.id === guard.id) {
        await this.store.saveRunGuard(null);
      }
    } catch (error) {
      this.recover(guard);
      throw error;
    }
  }
}
