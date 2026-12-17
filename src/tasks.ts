import { type AgentIdentity, type Usage, type Transcript, CodexSession, diagnose, scrub, runHook } from "./agent";
import { findCodex, readWorkflow, runCodex, workflowBody } from "./codex";
import type { Settings, Secrets } from "./controller";
import { buildPrompt, type Issue, type Project } from "./core";
import type { Checkout, Inspection } from "./git";
import type { RunStateStore } from "./run-state-store";
import type { Session, SessionManager } from "./session-manager";
import type { Store } from "./storage";
import { effective, resolveWorkflow, type Preferences } from "./workflow";

const name = (key: string) => "task-" + key.replace(":", "-");
export class Tasks {
  inUse: (cwd: string) => boolean = () => false;
  signalUI: (key: string) => void = () => {};
  private saving = Promise.resolve();
  private identifying = Promise.resolve();
  constructor(
    private readonly store: Store,
    private readonly secrets: Secrets,
    private readonly state: RunStateStore,
    private readonly sessions: SessionManager,
    private readonly settings: () => Settings,
    private readonly redact: (s: string) => string,
    private readonly changed: () => void,
  ) {}
  async data(s: Session, key: string) {
    if (!s.conversations.has(key)) {
      const value = await this.store.loadPrivate<Transcript>(this.secrets, s.connection, name(key), { messages: [] });
      if (!s.conversations.has(key)) s.conversations.set(key, value);
    }
    return s.conversations.get(key)!;
  }
  save(s: Session, key: string) {
    return this.store.savePrivate(this.secrets, s.connection, name(key), s.conversations.get(key)!);
  }
  configure(s: Session, p: Preferences, expected: number, identity?: AgentIdentity) {
    const promise = this.saving.then(async () => {
      s.lifetime.signal.throwIfAborted();
      if (s.settingsRevision !== expected) throw new Error("設定已變更，請重新載入設定頁。");
      await this.sessions.save(s, p, identity);
      this.changed();
    });
    this.saving = promise.catch(() => {});
    return promise;
  }
  identify(s: Session, who: AgentIdentity, accept = false) {
    const next = this.identifying.then(() => this.confirmIdentity(s, who, accept));
    this.identifying = next.catch(() => {});
    return next;
  }
  private async confirmIdentity(s: Session, who: AgentIdentity, accept = false) {
    if (accept || !s.identity) {
      if (!s.identity) await this.saving;
      if (accept || !s.identity) {
        await this.configure(s, s.prefs, s.settingsRevision, who);
        s.proposed = undefined;
        this.changed();
        return;
      }
    }
    if (who.fingerprint !== s.identity!.fingerprint) {
      s.proposed = who;
      this.changed();
      throw new Error("Codex 帳號或工作區已變更，請在環境檢查確認。");
    }
    s.proposed = undefined;
  }
  usage(s: Session, u: Usage) {
    s.usage = u;
    s.pausedQuota = u.exhausted ? (u.reset && u.reset > Date.now() ? u.reset : Date.now() + 300000) : undefined;
    this.changed();
  }
  async check(s: Session, confirm = false, p = s.prefs, project = 0) {
    const report = await diagnose(
      await findCodex(this.settings().codex),
      this.store.account(s.connection),
      s.lifetime.signal,
      effective(p, project),
    );
    if (report.usage) this.usage(s, report.usage);
    if (confirm && s.proposed?.fingerprint !== report.identity.fingerprint) throw new Error("帳號已變更，請重新檢查。");
    try {
      await this.identify(s, report.identity, confirm);
    } catch (e) {
      if (!s.proposed) throw e;
    }
    s.lastCheck = Date.now();
    return report;
  }
  async execute(
    s: Session,
    issue: Issue,
    project: Project,
    work: Checkout,
    exe: string,
    signal: AbortSignal,
    log: (line: string) => void,
    prefs: Preferences,
  ) {
    const key = issue.key;
    const previous = s.records[key]!;
    const automatic = !previous.manual;
    const policy = effective(prefs, issue.projectId, automatic);
    const data = await this.data(s, key);
    const repo = await readWorkflow(work.path, true);
    const flow = resolveWorkflow(
      prefs,
      issue,
      project.path,
      repo,
      repo === undefined ? await workflowBody(work.path) : "",
      previous.job.attempts - 1,
      automatic,
    );
    data.selection = flow;
    const event = (kind: string, line: string) => {
      if (typeof line !== "string" || !line) return;
      const text = this.redact(scrub(line)).slice(0, 32000);
      const tail = data.messages.at(-1);
      if (kind === "assistant" && tail?.kind === "delta") data.messages.pop();
      if ((kind === "delta" || kind === "output") && tail?.kind === kind)
        tail.text = this.redact(scrub(tail.text + text)).slice(-32000);
      else data.messages.push({ kind, text, at: Date.now() });
      if (data.messages.length > 500) data.messages.splice(0, data.messages.length - 500);
      while (data.messages.length > 1 && data.messages.reduce((n, m) => n + m.text.length, 0) > 1200000)
        data.messages.shift();
      this.signalUI(key);
    };
    event(
      "status",
      [
        flow.reason,
        ...flow.skills.map((v) => "$" + v.name + " · " + v.source + (v.version ? " v" + v.version : "")),
      ].join(" · "),
    );
    const agent = new CodexSession(policy, flow, data, {
      event,
      save: () => this.save(s, key),
      identify: (who) => this.identify(s, who),
      verify: async () => {
        await s.client.verifyIssue(s.connection.group.id, s.connection.user.id, issue, signal);
        await s.git.existing(issue, work);
      },
      usage: (u) => this.usage(s, u),
      waiting: (b) => this.state.move(s, key, { type: b ? "wait" : "resume" }),
      changed: this.changed,
    });
    const run = s.runs.get(key);
    if (run) run.agent = agent;
    const hook = async (stage: keyof typeof flow.scripts) => {
      if (flow.scripts[stage]) {
        event("status", "工作流程 · " + stage);
        await s.git.existing(issue, work);
        await runHook(exe, work.path, flow, stage, signal);
      }
    };
    try {
      if (previous.hookPending) {
        await hook("after_create");
        await this.state.move(s, key, [], { hookPending: false });
      }
      await hook("before_run");
      const prompt =
        buildPrompt(issue, flow.text) +
        "\n請逐檔保留原有編碼、BOM 和換行。無 BOM 優先使用 " +
        (prefs.projects[project.id]?.big5 ? "Big5" : "UTF-8") +
        "。需要補充資訊時請提問或讓末則訊息以 [QUESTION] 開頭。需要下一回合請用 [CONTINUE] 開頭。完成後請列出變更及測試。" +
        (policy.agents ? "僅在使用者、AGENTS.md 或適用技能明確要求時啟動子代理。" : "") +
        (data.prompt ? "\n使用者指示\n" + data.prompt : "");
      let completed = false;
      try {
        if (work.worktree) await s.git.existing(issue, work);
        await runCodex(exe, work.path, prompt, signal, log, agent);
        completed = true;
      } finally {
        try {
          if (!signal.aborted) await hook("after_run");
        } catch (e) {
          if (completed) throw new Error("回合已完成，執行後腳本失敗。請手動檢查。", { cause: e });
        }
      }
      data.prompt = undefined;
    } finally {
      if (run) {
        run.agent = undefined;
        await this.save(s, key);
      }
    }
  }
  ensureFree(s: Session, key: string) {
    const r = s.records[key];
    if (r?.checkout && this.inUse(r.checkout.path)) throw new Error("請先儲存檔案並關閉任務終端機。");
    if (r?.mr || r?.pushed || r?.publicationPending || r?.cleaned || r?.deleting || r?.job.phase === "publishing")
      throw new Error("任務已發布、待核對或不可編輯。");
  }
  async enqueue(s: Session, key: string, target?: string, prompt = "") {
    const issue = s.snapshot?.issues.get(key);
    if (!issue?.ready) throw new Error("請確認待派送標籤及指派。");
    this.ensureFree(s, key);
    const old = s.records[key];
    const selected =
      old?.checkout?.target ||
      target ||
      s.prefs.projects[issue.projectId]?.target ||
      s.snapshot?.projects.get(issue.projectId)?.defaultBranch;
    if (!selected || (target && target !== selected)) throw new Error("無法更換已綁定的目標分支。");
    const data = await this.data(s, key);
    data.prompt = this.redact(prompt);
    if (prompt) data.messages.push({ kind: "user", at: Date.now(), text: scrub(this.redact(prompt)) });
    await this.save(s, key);
    await this.archive(s, key);
    await this.state.move(
      s,
      key,
      { type: "enqueue" },
      { target: selected, manual: true, manualOnly: false, groupId: s.connection.group.id },
    );
  }
  async archive(s: Session, key: string) {
    const r = s.records[key];
    if (!r?.review || !r.checkout) return;
    await s.git.existing(r.checkout.worktree ?? ids(key), r.checkout);
    await s.git.archive(r.checkout, r.review, s.lifetime.signal);
    await this.state.move(s, key, [], {
      review: undefined,
      history: [...(r.history ?? []), r.review],
      publicationRetryAt: undefined,
    });
  }
  async edit(s: Session, key: string) {
    this.ensureFree(s, key);
    const r = s.records[key];
    if (!s.snapshot?.issues.get(key)?.ready || !r?.checkout) throw new Error("沒有可接手的工作目錄。");
    await s.git.existing(ids(key), r.checkout);
    await this.archive(s, key);
    await this.state.move(s, key, { type: "edit" }, { manual: true });
  }
  async capture(s: Session, key: string) {
    this.ensureFree(s, key);
    const r = s.records[key],
      signal = s.lifetime.signal;
    if (!r?.checkout || r.job.phase !== "editing" || !s.snapshot?.issues.get(key)?.ready)
      throw new Error("請先接手此任務。");
    const { issue } = await s.client.verifyIssue(s.connection.group.id, s.connection.user.id, ids(key), signal);
    const review = await s.git.snapshot(r.checkout, issue, s.connection.user, signal);
    this.ensureFree(s, key);
    await this.state.move(s, key, [{ type: "capture" }, { type: review ? "readyForReview" : "noChanges" }], { review });
  }
  async inspect(s: Session, key: string) {
    const r = s.records[key];
    if (!r?.checkout?.worktree || r.cleaned) throw new Error("此操作僅適用新版 worktree。");
    await s.git.existing(ids(key), r.checkout);
    return s.git.worktrees.inspect(r.checkout, s.lifetime.signal);
  }
  async remove(s: Session, key: string, mode: "clean" | "discard" | "auto", inspection?: Inspection) {
    const r = s.records[key],
      work = r?.checkout,
      signal = s.lifetime.signal;
    const discard = mode === "discard";
    if (
      !r ||
      (r.groupId && r.groupId !== s.connection.group.id) ||
      r.cleaned ||
      s.runs.has(key) ||
      r.publicationPending ||
      r.job.phase === "publishing" ||
      (discard && (r.pushed || r.mr)) ||
      (!discard && (!work || !r.mr || !r.review || !["published", "merged"].includes(r.job.phase)))
    )
      throw new Error("已發布或仍有待處理成果，不能執行此操作。");
    const safe = () => !s.runs.has(key) && (!work || !this.inUse(work.path)) && !signal.aborted;
    if (!safe()) throw new Error("工作目錄使用中。");
    if (
      mode === "auto" &&
      (!s.prefs.autoClean || r.restored || !r.mergedAt || Date.now() - r.mergedAt < s.prefs.days * 86400000)
    )
      throw new Error("尚未到期。");
    if (work) {
      if (!work.worktree || !inspection) throw new Error("請先檢查工作目錄。");
      const { projectId, iid } = ids(key);
      if (discard && (await s.client.branch(projectId, work.worktree.branch, signal)))
        throw new Error("遠端已有來源分支，無法刪除。");
      if (!discard) await this.match(s, key);
      await s.git.existing({ projectId, iid }, work);
      const config = s.prefs;
      const source = await readWorkflow(work.path, true);
      const issue = s.snapshot?.issues.get(key);
      const flow = resolveWorkflow(
        config,
        {
          key,
          projectId,
          iid,
          title: "",
          labels: [],
          createdAt: "",
          ready: false,
          webUrl: "",
          ...issue,
          description: null,
        },
        r.projectPath ?? "",
        source,
        "",
      );
      if (flow.scripts.before_remove) {
        if (mode === "auto" && !config.projects[projectId]?.advancedAuto) throw new Error("自動清理腳本尚未授權。");
        await runHook(await findCodex(this.settings().codex), work.path, flow, "before_remove", signal);
      }
      if (discard) {
        await s.client.verifyReconciliationProject(s.connection.group.id, projectId, signal);
        if (await s.client.branch(projectId, work.worktree.branch, signal))
          throw new Error("遠端已有來源分支，無法刪除。");
        await this.state.move(s, key, [], { deleting: true });
      }
      await s.git.worktrees.remove(
        work,
        inspection.fingerprint,
        discard ? work.baseSha : r.review!.sha,
        discard,
        signal,
        () => safe() && config === s.prefs,
      );
    }
    if (discard) {
      await this.store.deletePrivate(s.connection, name(key));
      await this.state.forget(s, key);
    } else await this.state.move(s, key, [], { cleaned: true });
  }
  async restore(s: Session, key: string) {
    const r = s.records[key];
    if (!r?.cleaned || !r.checkout?.worktree || !r.review) throw new Error("此任務無法重建。");
    await s.git.worktrees.restore(r.checkout, r.review.sha, s.lifetime.signal);
    await this.state.move(s, key, [], { cleaned: false, restored: true });
  }
  async match(s: Session, key: string) {
    const r = s.records[key]!,
      work = r.checkout!,
      meta = work.worktree!;
    const mr = await s.client.mergeRequest(meta.projectId, r.mr!.iid, s.lifetime.signal);
    if (
      !r.review ||
      mr.sha !== r.review.sha ||
      mr.source_branch !== meta.branch ||
      mr.target_branch !== work.target ||
      (r.mergedAt && (mr.state !== "merged" || Date.parse(mr.merged_at ?? "") !== r.mergedAt))
    )
      throw new Error("MR 或版本不符，已保留工作目錄。");
    return mr;
  }
}
export function ids(key: string) {
  const [projectId, iid] = key.split(":").map(Number);
  if (
    !projectId ||
    !iid ||
    !Number.isSafeInteger(projectId) ||
    !Number.isSafeInteger(iid) ||
    key !== projectId + ":" + iid
  )
    throw new Error("無效的任務識別碼。");
  return { projectId, iid };
}
