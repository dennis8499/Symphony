import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { Rpc, type RpcOptions } from "./codex";
import { advanced, preset, type Policy, type Workflow } from "./workflow";
import { within } from "./git";
import { TransientError } from "./gitlab";

type Json = Record<string, any>;
export interface AgentIdentity {
  fingerprint: string;
  label: string;
  canResume: boolean;
  provider: string;
}
export interface Usage {
  percent: number;
  reset?: number;
  exhausted: boolean;
}
export interface Model {
  id: string;
  efforts: string[];
}
export interface Diagnostics {
  identity: AgentIdentity;
  usage?: Usage;
  models: Model[];
  tools: string[];
  sandbox: string;
  version: string;
}
export interface Question {
  name: string;
  text: string;
  secret?: boolean;
  choices?: string[];
  type?: string;
  required?: boolean;
}
export interface Prompt {
  id: string;
  title: string;
  text: string;
  fields: Question[];
  url?: string;
}
export interface Reply {
  ok: boolean;
  values: Record<string, string>;
}
export interface Activity {
  at: number;
  kind: string;
  text: string;
}
export interface Transcript {
  thread?: string;
  identity?: string;
  provider?: string;
  cwd?: string;
  messages: Activity[];
  prompt?: string;
  summary?: string;
  tokens?: number;
  title?: string;
  description?: string;
  selection?: Workflow;
}
export function scrub(text: string) {
  return text
    .replace(/\b(?:glpat-[\w-]+|sk-[\w-]{12,})/gi, "[已遮蔽]")
    .replace(
      /((?:password|api[_-]?key|token|authorization|secret)["']?\s*[:=]\s*["']?)(?:Bearer\s+|Basic\s+)?[^\s"']+/gi,
      "$1[已遮蔽]",
    );
}
export function usageOf(data: Json): Usage {
  const limit = data.rateLimits ?? data;
  const windows = [limit.primary, limit.secondary].filter(Boolean);
  const urgent = windows.sort((a, b) => b.usedPercent - a.usedPercent)[0];
  return {
    percent: Number(urgent?.usedPercent) || 0,
    reset: urgent?.resetsAt ? Number(urgent.resetsAt) * 1000 : undefined,
    exhausted:
      data.ordinaryUsageAllowed === false || limit.ordinaryUsageAllowed === false || !!limit.rateLimitReachedType,
  };
}
function identity(info: Json, provider: string): AgentIdentity {
  const a = info.account;
  if (!a && info.requiresOpenaiAuth) throw new Error("請先登入 Codex CLI。");
  const id = info.userId || a?.email,
    workspace = info.workspaceRouting?.chatgptAccountId || a?.workspaceName;
  return {
    fingerprint: createHash("sha256")
      .update(JSON.stringify([a?.type, id, workspace, a ? undefined : provider]))
      .digest("hex"),
    label: [a?.planType || a?.type || provider, a?.email?.replace(/^(.).+@/, "$1***@"), a?.workspaceName]
      .filter(Boolean)
      .join(" · "),
    canResume: Boolean(id && a?.type === "chatgpt"),
    provider,
  };
}
function features(p: Policy) {
  return {
    hooks: p.hooks,
    apps: p.apps,
    plugins: p.plugins,
    multi_agent: p.agents,
    multi_agent_v2: p.agents,
    request_permissions_tool: p.permissions,
    default_mode_request_user_input: true,
  };
}
function args(p: Policy) {
  const config: Record<string, string | boolean> = {
    sandbox_mode: p.write ? "workspace-write" : "read-only",
    "sandbox_workspace_write.network_access": p.network,
    "sandbox_workspace_write.exclude_tmpdir_env_var": true,
    "sandbox_workspace_write.exclude_slash_tmp": true,
    approval_policy: p.approval,
    web_search: p.search ? "live" : "disabled",
  };
  for (const [k, v] of Object.entries(features(p))) config["features." + k] = v;
  if (process.platform === "win32") config["windows.sandbox"] = "elevated";
  return [
    ...Object.entries(config).flatMap(([k, v]) => ["-c", k + "=" + JSON.stringify(v)]),
    "-c",
    "sandbox_workspace_write.writable_roots=[]",
    "app-server",
    "--listen",
    "stdio://",
  ];
}
export async function initialize(rpc: Rpc, signal: AbortSignal) {
  const hello = await rpc.call<Json>("initialize", signal, {
    clientInfo: { name: "symphony_gitlab", title: "Symphony", version: "0.3.0" },
    capabilities: { experimentalApi: true },
  });
  rpc.notify("initialized");
  return String(hello.userAgent ?? "Codex CLI").split(" ")[0]!;
}
async function account(rpc: Rpc, signal: AbortSignal, provider: string) {
  return identity(await rpc.call<Json>("account/read", signal, { refreshToken: false }), provider);
}
export async function diagnose(
  exe: string,
  cwd: string,
  signal: AbortSignal,
  policy = preset("restricted"),
): Promise<Diagnostics> {
  const rpc = new Rpc(exe, cwd, () => {}, { args: args(policy) });
  try {
    const version = await initialize(rpc, signal);
    const { config, layers } = await rpc.call<Json>("config/read", signal, { cwd, includeLayers: true });
    const requirements = await rpc.call<Json>("configRequirements/read", signal).then(
      (r) => Object.keys(r.requirements ?? {}).filter((k) => r.requirements[k] != null),
      () => ["未取得"],
    );
    const env = [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
      "SSL_CERT_FILE",
      "NODE_EXTRA_CA_CERTS",
      "CODEX_CA_CERTIFICATE",
    ].filter((k) => process.env[k]);
    const who = await account(
      rpc,
      signal,
      String(advanced(policy).model_provider ?? config.model_provider ?? "openai"),
    );
    const sandbox =
      process.platform === "win32" ? (await rpc.call<Json>("windowsSandbox/readiness", signal)).status : "系統沙箱";
    const usage = await rpc.call<Json>("account/rateLimits/read", signal).then(usageOf, () => undefined);
    const models: Model[] = [];
    let cursor: string | undefined;
    do {
      const r: Json = await rpc.call("model/list", signal, { limit: 100, cursor });
      for (const m of r.data)
        models.push({
          id: m.model || m.id,
          efforts: (m.supportedReasoningEfforts ?? []).map((v: Json) => v.reasoningEffort),
        });
      cursor = r.nextCursor;
    } while (cursor && models.length < 1000);
    const skills = await rpc.call<Json>("skills/list", signal, { cwds: [cwd] }).catch(() => ({ data: [] }));
    return {
      identity: who,
      usage,
      models,
      sandbox,
      version,
      tools: [
        "提供者 · " + who.provider,
        "設定來源 · " +
          ((layers ?? [])
            .map((l: Json) => l.name?.type)
            .filter(Boolean)
            .join("、") || "未取得"),
        "管理限制 · " + (requirements.join("、") || "未回報"),
        "Proxy／憑證環境變數 · " + (env.join("、") || "未設定"),
        "工作目錄寫入 " +
          (policy.write ? "開" : "關") +
          " · 命令網路 " +
          (policy.network ? "開" : "關") +
          " · 核准 " +
          policy.approval,
        ...Object.keys(config.mcp_servers ?? {}).map((n) => "MCP · " + n),
        ...Object.keys(config.plugins ?? {}).map((n) => "Plugin · " + n),
        ...(skills.data[0]?.skills ?? []).filter((s: Json) => s.enabled).map((s: Json) => "$" + s.name),
      ],
    };
  } finally {
    await rpc.close();
  }
}

export function powershell() {
  const files =
    process.platform === "win32"
      ? [
          path.join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
          path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ]
      : ["/usr/bin/pwsh", "/usr/local/bin/pwsh"];
  return files;
}
export async function shellPath() {
  for (const file of powershell())
    if (
      await lstat(file).then(
        (s) => s.isFile(),
        () => false,
      )
    )
      return file;
  throw new Error("找不到 PowerShell，請安裝 PowerShell 7。");
}
export const utf8Setup =
  "[Console]::OutputEncoding=[Console]::InputEncoding=$OutputEncoding=[Text.UTF8Encoding]::new($false); if($PSVersionTable.PSVersion.Major -lt 6){foreach($verb in 'Get-Content','Set-Content','Out-File'){$PSDefaultParameterValues[$verb+':Encoding']='utf8'}};";
function sandbox(p: Policy, cwd: string) {
  return p.write
    ? {
        type: "workspaceWrite",
        writableRoots: [cwd],
        networkAccess: p.network,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
      }
    : { type: "readOnly", networkAccess: p.network };
}
export async function runHook(
  exe: string,
  cwd: string,
  flow: Workflow,
  stage: keyof Workflow["scripts"],
  signal: AbortSignal,
) {
  const script = flow.scripts[stage];
  if (!script) return;
  const shell = await shellPath();
  const restricted = preset("restricted");
  restricted.approval = "never";
  const rpc = new Rpc(exe, cwd, () => {}, { args: args(restricted) });
  try {
    await initialize(rpc, signal);
    if (process.platform === "win32" && (await rpc.call<Json>("windowsSandbox/readiness", signal)).status !== "ready")
      throw new Error("Windows 沙箱尚未就緒。");
    const result = await rpc.call<Json>(
      "command/exec",
      signal,
      {
        cwd,
        command: [
          shell,
          "-NoLogo",
          "-NonInteractive",
          "-NoProfile",
          "-Command",
          utf8Setup + "$ErrorActionPreference='Stop';\n" + script,
        ],
        sandboxPolicy: sandbox(restricted, cwd),
        timeoutMs: flow.timeout,
        outputBytesCap: 65536,
      },
      flow.timeout + 10000,
    );
    if (result.exitCode !== 0) throw new Error(stage + " 失敗，請檢查腳本。");
  } finally {
    await rpc.close();
  }
}
export interface AgentEvents {
  event: (kind: string, text: string) => void;
  save: () => Promise<void>;
  verify: () => Promise<void>;
  identify: (owner: AgentIdentity) => Promise<void>;
  usage: (usage: Usage) => void;
  waiting: (waiting: boolean) => Promise<void>;
  changed: () => void;
}
export class CodexSession {
  private rpc?: Rpc;
  private turn?: string;
  private last = "";
  private sequence = Promise.resolve();
  private scratch?: string;
  private readonly changes = new Map<string, string[]>();
  private question?: { item: Prompt; answer: (value: Reply) => void; requestId?: string | number };
  get pending() {
    return this.question?.item;
  }
  constructor(
    private readonly policy: Policy,
    private readonly flow: Workflow,
    private readonly record: Transcript,
    private readonly events: AgentEvents,
  ) {}
  async steer(text: string, signal: AbortSignal) {
    if (!this.turn || !this.rpc || this.pending || !text.trim()) throw new Error("目前無法補充指示。");
    await this.rpc.call("turn/steer", signal, {
      threadId: this.record.thread,
      expectedTurnId: this.turn,
      input: [{ type: "text", text, text_elements: [] }],
    });
    this.events.event("user", text);
  }
  answer(id: string, reply: Reply) {
    if (this.pending?.id !== id) throw new Error("請求已失效。");
    this.question!.answer(reply);
  }
  private async ask(item: Omit<Prompt, "id">, signal: AbortSignal, requestId?: string | number) {
    signal.throwIfAborted();
    await this.events.waiting(true);
    const answer = await new Promise<Reply>((resolve, reject) => {
      const cancel = () => reject(signal.reason);
      this.question = {
        item: { ...item, id: randomUUID() },
        requestId,
        answer: (value) => {
          signal.removeEventListener("abort", cancel);
          resolve(value);
        },
      };
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      this.events.changed();
    }).finally(() => {
      this.question = undefined;
    });
    await this.events.waiting(false);
    this.events.event("status", item.title + (answer.ok ? " · 已回覆" : " · 已拒絕"));
    return answer;
  }
  private async decision(method: string, data: Json, id: string | number, signal: AbortSignal) {
    if (
      (data.threadId && data.threadId !== this.record.thread) ||
      (data.turnId && this.turn && data.turnId !== this.turn)
    )
      throw new Error("請求不屬於目前回合。");
    const ask = (title: string, text: string, fields: Question[] = [], url?: string) =>
      this.ask({ title, text: scrub(text).slice(0, 16000), fields, url }, signal, id);
    if (method === "item/tool/requestUserInput") {
      const fields: Question[] = data.questions.map((q: Json) => ({
        name: q.id,
        text: q.question,
        secret: q.isSecret,
        choices: q.options?.map((o: Json) => o.label),
      }));
      const result = await ask("Codex 正在提問", "", fields);
      return {
        answers: result.ok ? Object.fromEntries(fields.map((q) => [q.name, { answers: [result.values[q.name]] }])) : {},
      };
    }
    if (method === "mcpServer/elicitation/request" && this.policy.mcp) {
      let url: string | undefined;
      if (data.mode === "url") {
        const target = new URL(data.url);
        if (target.protocol !== "https:" || target.username || target.password) return { action: "decline" };
        url = target.href;
      }
      const schema = data.requestedSchema ?? {};
      const fields = Object.entries(schema.properties ?? {}).map(([name, value]) => {
        const def = value as Json;
        if (!["string", "number", "boolean", "integer", "array"].includes(def.type)) throw new Error("不支援的欄位。");
        return {
          name,
          text: def.title || name,
          type: def.type,
          required: schema.required?.includes(name) ?? false,
          choices:
            def.type === "boolean" ? ["true", "false"] : def.type === "array" ? undefined : def.enum?.map(String),
          secret: /token|secret|password/i.test(name),
        };
      });
      const result = await ask("MCP · " + data.serverName, data.message, fields, url);
      if (!result.ok) return { action: "decline" };
      const content: Json = Object.create(null);
      for (const f of fields) {
        const v = result.values[f.name] ?? "";
        if (!v && !f.required) continue;
        if (f.choices && !f.choices.includes(v)) throw new Error("選項無效。");
        const parsed = f.type === "string" ? v : JSON.parse(v);
        if (
          f.type === "array"
            ? !Array.isArray(parsed)
            : f.type === "integer"
              ? !Number.isSafeInteger(parsed)
              : typeof parsed !== f.type
        )
          throw new Error("欄位型別無效。");
        content[f.name] = parsed;
      }
      return { action: "accept", content: url ? null : content };
    }
    if (method === "item/permissions/requestApproval") {
      const ok = this.policy.permissions && (await ask("額外權限 · 僅本回合", JSON.stringify(data.permissions))).ok;
      return { permissions: ok ? data.permissions : {}, scope: "turn" };
    }
    if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(method)) {
      if (!this.policy.permissions && (data.additionalPermissions || data.networkApprovalContext || data.grantRoot))
        return { decision: "decline" };
      const files = this.changes.get(data.itemId);
      const text = JSON.stringify(
        {
          command: data.command,
          files,
          reason: data.reason,
          cwd: data.cwd,
          grantRoot: data.grantRoot,
          permissions: data.additionalPermissions,
          network: data.networkApprovalContext,
          itemId: data.itemId,
        },
        null,
        2,
      );
      if (text.length > 16000 || text === "{}") return { decision: "decline" };
      return { decision: (await ask(data.command ? "執行命令" : "變更檔案", text)).ok ? "accept" : "decline" };
    }
    throw new Error("不支援的 Codex 請求。");
  }
  private notify(method: string, d: Json) {
    if (method === "serverRequest/resolved" && this.question && this.question.requestId === d.requestId)
      this.question.answer({ ok: false, values: {} });
    if (method === "account/rateLimits/updated") this.events.usage(usageOf(d));
    if (method === "account/updated" && this.turn) throw new Error("Codex 帳號已更新，請重新核對。");
    if (d.threadId && this.record.thread && d.threadId !== this.record.thread) return;
    if (method === "thread/tokenUsage/updated") this.record.tokens = Number(d.tokenUsage?.total?.totalTokens) || 0;
    if (method === "item/agentMessage/delta") this.events.event("delta", d.delta);
    if (method === "item/commandExecution/outputDelta") this.events.event("output", d.delta);
    if (method === "item/started" || method === "item/completed") {
      const item = d.item,
        start = method === "item/started";
      if (item?.type === "fileChange") {
        if (start)
          this.changes.set(
            item.id,
            (item.changes ?? []).map((c: Json) => c.path),
          );
        else this.changes.delete(item.id);
      }
      if (item?.type === "agentMessage" && !start) {
        this.last = item.text ?? "";
        this.events.event("assistant", this.last);
      } else if (item?.type === "commandExecution")
        this.events.event("command", start ? item.command : "結束 · " + item.exitCode);
      else if (item?.type === "fileChange" && !start)
        this.events.event("files", (item.changes ?? []).map((c: Json) => c.path).join("\n"));
      else if (["webSearch", "mcpToolCall", "collabAgentToolCall", "subAgentActivity"].includes(item?.type))
        this.events.event(
          "tool",
          [item.type, item.tool, item.server, start ? "開始" : "完成"].filter(Boolean).join(" · "),
        );
    }
  }
  private async skills(rpc: Rpc, cwd: string, signal: AbortSignal) {
    if (this.flow.skills.length === 0) return [];
    const local = this.flow.skills.filter((s) => s.source === "library");
    if (local.length) {
      this.scratch = await mkdtemp(path.join(await realpath(os.tmpdir()), "symphony-skills-"));
      for (const item of local) {
        const dir = path.join(this.scratch, item.name);
        if (!within(this.scratch, dir)) throw new Error("技能目錄無效。");
        await mkdir(dir);
        await writeFile(path.join(dir, "SKILL.md"), item.text!, { flag: "wx", mode: 0o600 });
      }
      await rpc.call("skills/extraRoots/set", signal, { extraRoots: [this.scratch] });
    }
    const list = await rpc.call<Json>("skills/list", signal, { cwds: [cwd], forceReload: true });
    const input = [];
    for (const s of this.flow.skills) {
      const matches = (list.data[0]?.skills as Json[]).filter((a) => a.name === s.name);
      const item = matches[0];
      if (matches.length !== 1 || !item?.enabled) throw new Error("技能已停用、名稱重複或無法載入 " + s.name);
      const file = await realpath(item.path);
      const root = s.source === "library" ? this.scratch : path.join(cwd, ".agents", "skills");
      if (
        s.source === "installed"
          ? within(cwd, file) || item.scope === "repo"
          : !!path.relative(path.join(root!, s.name, "SKILL.md"), file)
      )
        throw new Error("技能來源不符 " + s.name);
      input.push({ type: "skill", name: s.name, path: file });
    }
    return input;
  }

  async execute(exe: string, cwd: string, prompt: string, signal: AbortSignal) {
    const p = this.policy;
    const scoped = new AbortController();
    const live = AbortSignal.any([signal, scoped.signal]);
    const options: RpcOptions = {
      args: args(p),
      receive: (name, data) => this.notify(name, (data ?? {}) as Json),
      request: (name, data, id) => {
        const next = this.sequence.then(() => this.decision(name, (data ?? {}) as Json, id, live));
        this.sequence = next.then(
          () => {},
          () => {},
        );
        return next;
      },
    };
    const rpc = (this.rpc = new Rpc(exe, cwd, () => {}, options));
    try {
      await initialize(rpc, live);
      if (process.platform === "win32" && (await rpc.call<Json>("windowsSandbox/readiness", live)).status !== "ready")
        throw new Error("Windows 沙箱尚未就緒。");
      const config = (await rpc.call<Json>("config/read", live, { cwd, includeLayers: false })).config;
      const override = advanced(p);
      const who = await account(rpc, live, String(override.model_provider ?? config.model_provider ?? "openai"));
      await this.events.identify(who);
      if (who.canResume) {
        const usage = await rpc.call<Json>("account/rateLimits/read", live).then(usageOf, () => undefined);
        if (usage) this.events.usage(usage);
        if (usage?.exhausted) throw new TransientError("Codex 額度耗盡，等待重置。");
      }
      const disabled = (entries: Json = {}, mcp = false) =>
        Object.fromEntries(
          Object.keys(entries).map((k) => [k, mcp ? { enabled: false, command: "__disabled__" } : { enabled: false }]),
        );
      const resume =
        this.record.thread &&
        who.canResume &&
        this.record.identity === who.fingerprint &&
        this.record.provider === who.provider &&
        this.record.cwd === cwd;
      const skills = await this.skills(rpc, cwd, live);
      const params = {
        cwd,
        approvalPolicy: p.approval,
        approvalsReviewer: "user",
        model: p.model || undefined,
        sandbox: p.write ? "workspace-write" : "read-only",
        config: {
          ...override,
          features: features(p),
          web_search: p.search ? "live" : "disabled",
          ...(!p.mcp ? { mcp_servers: disabled(config.mcp_servers, true) } : {}),
          ...(!p.plugins ? { plugins: disabled(config.plugins) } : {}),
        },
      };
      const thread = await rpc.call<Json>(
        resume ? "thread/resume" : "thread/start",
        live,
        resume
          ? { ...params, threadId: this.record.thread, excludeTurns: true }
          : { ...params, ephemeral: !who.canResume, dynamicTools: [] },
        45000,
      );
      const actual = thread.sandbox;
      if (
        !thread.thread?.id ||
        !thread.cwd ||
        path.relative(cwd, thread.cwd) ||
        thread.approvalPolicy !== p.approval ||
        (thread.approvalsReviewer && thread.approvalsReviewer !== "user") ||
        actual?.type !== (p.write ? "workspaceWrite" : "readOnly") ||
        (!p.network && actual.networkAccess === true) ||
        (p.write &&
          (!actual.excludeTmpdirEnvVar ||
            !actual.excludeSlashTmp ||
            actual.writableRoots?.some((root: string) => !path.isAbsolute(root) || path.relative(cwd, root)))) ||
        (p.model && thread.model !== p.model)
      )
        throw new Error("Codex 未採用要求的模型、目錄、核准或沙箱，已停止。");
      const threadId = (this.record.thread = thread.thread.id);
      this.record.identity = who.fingerprint;
      this.record.provider = who.provider;
      this.record.cwd = cwd;
      await this.events.save();
      if (!p.mcp) {
        const servers = await rpc.call<Json>("mcpServerStatus/list", live, { threadId });
        if (
          servers.nextCursor ||
          servers.data.some(
            (m: Json) =>
              m.runtimeStatus !== "disabled" ||
              Object.keys(m.tools).length ||
              m.resources.length ||
              m.resourceTemplates.length,
          )
        )
          throw new Error("無法確認外部工具已停用。");
      }
      if (p.mcp) {
        const servers = await rpc.call<Json>("mcpServerStatus/list", live, { threadId }).catch(() => undefined);
        for (const m of servers?.data ?? [])
          this.events.event(
            "tool",
            "MCP · " + m.name + " · " + m.runtimeStatus + " · " + Object.keys(m.tools ?? {}).length + " 項工具",
          );
      }
      if (!p.hooks) {
        const status = await rpc.call<Json>("hooks/list", live, { threadId });
        if (status.data.some((d: Json) => d.errors.length || d.hooks.some((h: Json) => h.enabled !== false)))
          throw new Error("無法確認 Codex Hooks 已停用。");
      }
      this.events.event(
        "status",
        [resume ? "延續對話" : "開始對話", thread.model, thread.modelProvider, p.effort, actual.type]
          .filter(Boolean)
          .join(" · "),
      );
      let text = prompt;
      for (let n = 0; n < this.flow.turns; n++) {
        if (n) await this.events.verify();
        this.last = "";
        const turnSignal = AbortSignal.any([live, AbortSignal.timeout(1800000)]);
        const started = await rpc.call<Json>("turn/start", turnSignal, {
          threadId,
          cwd,
          model: p.model || undefined,
          effort: p.effort || undefined,
          approvalPolicy: p.approval,
          approvalsReviewer: "user",
          sandboxPolicy: sandbox(p, cwd),
          input: [{ type: "text", text, text_elements: [] }, ...(n ? [] : skills)],
        });
        const id = (this.turn = started.turn.id);
        const finished = await rpc.waitForTurn(id, turnSignal);
        this.turn = undefined;
        if (finished.status !== "completed") {
          const why = JSON.stringify(finished.error?.codexErrorInfo ?? "");
          if (/usageLimitExceeded|quotaExceeded/i.test(why)) {
            this.events.usage({ percent: 100, exhausted: true });
            throw new TransientError("Codex 額度耗盡，等待重置。");
          }
          if (/connectionFailed|serverOverloaded|responseStreamDisconnected/i.test(why))
            throw new TransientError("Codex 連線中斷。");
          throw new Error("Codex 回合未完成，請檢查設定與工作目錄。");
        }
        const last = this.last.trimStart();
        if (last.startsWith("[QUESTION]")) {
          const answer = await this.ask(
            { title: "需要補充說明", text: last.slice(10), fields: [{ name: "reply", text: "回覆" }] },
            live,
          );
          if (!answer.ok) throw new Error("您已取消回答。");
          text = answer.values.reply!;
          this.events.event("user", text);
        } else if (last.startsWith("[CONTINUE]")) text = "請接續上次進度。";
        else {
          this.record.summary = scrub(last).slice(0, 8000);
          await this.events.save();
          return;
        }
      }
      throw new Error("已達回合上限，請檢查後手動繼續。");
    } finally {
      scoped.abort();
      if (this.turn && this.record.thread) await rpc.interrupt(this.record.thread, this.turn);
      await this.sequence;
      this.turn = undefined;
      this.rpc = undefined;
      try {
        await rpc.close();
      } finally {
        if (
          this.scratch &&
          within(await realpath(os.tmpdir()), this.scratch) &&
          path.basename(this.scratch).startsWith("symphony-skills-")
        )
          await rm(this.scratch, { recursive: true, force: true });
      }
    }
  }
}
