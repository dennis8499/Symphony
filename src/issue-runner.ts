import { randomUUID } from "node:crypto";
import type { Tasks } from "./tasks";
import type { IssueSummary } from "./core";
import { CodexShutdownUncertainError, findCodex } from "./codex";
import { checkoutIdentity } from "./git";
import { GitLabError, TransientError } from "./gitlab";
import { accountKey, type RunGuard, type Store } from "./storage";
import type { Settings } from "./controller";
import type { Session } from "./session-manager";
import type { RunStateStore } from "./run-state-store";

export class IssueRunner {
  constructor(private readonly store: Store, private readonly state: RunStateStore, private readonly settings: () => Settings,
    private readonly log: (line: string) => void, private readonly recover: (guard: RunGuard) => void,private readonly tasks:Tasks) {}

  async runIssue(session: Session, issue: IssueSummary, signal: AbortSignal, id: string = randomUUID(), root?: string): Promise<void> {
    const { connection, client, git, prefs } = session;
    const { key } = issue;
    const log = (line: string) => this.log(`${key} ${line}`);
    signal.throwIfAborted();
    let guard: RunGuard = { id, account: accountKey(connection), issue: key };
    try {
      await this.store.saveRunGuard(guard);
      if (signal.aborted) { await this.store.saveRunGuard(null,id); return; }
      const prior=session.records[key];
      await this.state.move(session, key, { type: "start" },{started:Date.now(),groupId:connection.group.id});
      this.log(`Starting ${key}.`);
      let checkpointPending = false;
      try {
        signal.throwIfAborted();
        const verified = await client.verifyIssue(connection.group.id, connection.user.id, issue, signal);
        if(verified.project.canDispatch===false)throw new Error("GitLab 專案需要 Developer 以上權限。");
        // A fresh profile has no local record of earlier work. Check every retry as well.
        const branch = `symphony/${connection.user.id}/${issue.iid}`;
        const target=prior?.target||prior?.checkout?.target||prefs.projects[issue.projectId]?.target||verified.project.defaultBranch;
        const destination={...verified.project,defaultBranch:target};
        if(!target||target===branch) throw new Error("請選擇有效的目標分支。");
        await client.verifyDispatchBranch(destination, branch, signal);
        const executable = await findCodex(this.settings().codex);
        signal.throwIfAborted();
        const previous = session.records[key]?.checkout;
        const checkout = await git.checkout(verified.issue, destination, client.repoUrl(verified.project), client.gitHeader(), signal,
          { root, previous, branch,legacy:prior?.legacy });
        // Persist the exact copy before allowing Codex to write, including when an older internal checkout is reused.
        if (!previous || previous.id !== checkout.id) {
          await this.state.move(session, key, [], { checkout, target,projectPath:verified.project.path,hookPending:!!checkout.worktree });
        }
        signal.throwIfAborted();
        await this.tasks.execute(session,verified.issue,verified.project,checkout,executable,signal,log,prefs);
        if(this.tasks.inUse(checkout.path)) throw new Error("尚有未儲存檔案或執行中的終端，請接手後建立審查。");

        // From this point on, interruption must not silently replay a completed turn.
        const snapshot = { checkout: checkoutIdentity(checkout), revision: session.records[key]!.revision! };
        checkpointPending = true;
        await this.store.saveRunGuard({ ...guard, snapshot });
        guard = { ...guard, snapshot };
        checkpointPending = false;
        signal.throwIfAborted();
        const review = await git.snapshot(checkout, verified.issue, connection.user, signal, async candidate => {
          const next = { ...guard, snapshot: { ...snapshot, review: candidate } };
          checkpointPending = true;
          await this.store.saveRunGuard(next);
          guard = next;
          checkpointPending = false;
        });
        signal.throwIfAborted();
        await this.state.move(session, key, { type: review ? "readyForReview" : "noChanges" }, { review,tokens:session.conversations.get(key)?.tokens });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Symphony could not complete the operation.";
        log(signal.aborted ? "Run stopped." : message);
        if (checkpointPending || guard.snapshot?.review || this.state.failed || error instanceof CodexShutdownUncertainError) {
          throw error;
        }
        await this.state.move(session, key, signal.aborted && !guard.snapshot ? { type: "interrupt" } : {
          type: "runFailed", now: Date.now(), message: signal.aborted ? "建立審查時已停止，請檢查工作目錄後手動重試。" : message,
          transient: !guard.snapshot && (error instanceof TransientError || (error instanceof GitLabError && error.transient)),
        });
      }
      await this.store.saveRunGuard(null,guard.id);
    } catch (error) {
      this.recover(guard);
      throw error;
    }
  }
}
