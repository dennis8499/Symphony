import { Liquid, yaml, toml, toYaml, serializeToml } from "./vendor";
import type { Issue } from "./core";

export type Mode = "restricted" | "development" | "custom";
export interface Policy {
  mode: Mode;
  model: string;
  effort: string;
  write: boolean;
  network: boolean;
  search: boolean;
  mcp: boolean;
  apps: boolean;
  plugins: boolean;
  hooks: boolean;
  agents: boolean;
  permissions: boolean;
  approval: "on-request" | "untrusted" | "never";
  toml: string;
}
export interface Layer {
  policy?: Partial<Policy>;
  workflow?: string;
  preset?: Binding;
}
export interface ProjectSettings extends Layer {
  auto?: boolean;
  advancedAuto?: boolean;
  target?: string;
  big5?: boolean;
}
export interface DocumentTemplate {
  name: string;
  kind: "workflow" | "skill";
  text: string;
  version: number;
  builtin?: boolean;
}
export interface Binding {
  workflow: string;
  skills: string[];
}
export interface Rule extends Binding {
  project: number;
  label: string;
  enabled: boolean;
}
export interface Preferences extends Layer {
  selected?: number[];
  projects: Record<string, ProjectSettings>;
  poll: number;
  max: number;
  perProject: number;
  autoClean: boolean;
  days: number;
  templates: DocumentTemplate[];
  rules: Rule[];
}
export function defaults(): Preferences {
  return { projects: {}, poll: 30, max: 3, perProject: 1, autoClean: false, days: 7, templates: [], rules: [] };
}
export function preset(mode: Mode): Policy {
  const full = mode === "development";
  return {
    mode,
    model: "",
    effort: "",
    write: true,
    network: full,
    search: full,
    mcp: full,
    apps: full,
    plugins: full,
    hooks: full,
    agents: full,
    permissions: full,
    approval: "on-request",
    toml: "",
  };
}
function mergeTables(parent: Record<string, unknown>, child: Record<string, unknown>): Record<string, unknown> {
  const table = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
  const result = Object.assign(Object.create(null), parent) as Record<string, unknown>;
  for (const [key, value] of Object.entries(child)) {
    const inherited = parent[key];
    if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error("不支援此設定鍵。");
    result[key] = table(value) && table(inherited) ? mergeTables(inherited, value) : value;
  }
  return result;
}
export function effective(p: Preferences, project: number, automatic = false): Policy {
  const layer = p.projects[project];
  const result = { ...preset("restricted"), ...p.policy, ...layer?.policy };
  if (p.policy?.toml && layer?.policy?.toml)
    result.toml = serializeToml(mergeTables(toml(p.policy.toml), toml(layer.policy.toml)));
  if (automatic && !layer?.advancedAuto) return { ...preset("restricted"), model: result.model, effort: result.effort };
  return result;
}
export function advanced(p: Policy) {
  if (!p.toml.trim()) return {};
  const data = toml(p.toml);
  // Permission boundaries are represented by the typed controls, never by free-form overrides.
  const allowed = [
    "model_provider",
    "model_providers",
    "model_verbosity",
    "model_reasoning_summary",
    "personality",
    "service_tier",
    "mcp_servers",
    "skills",
    "plugins",
    "tools",
    "shell_environment_policy",
    "model_context_window",
    "model_auto_compact_token_limit",
  ];
  for (const k of Object.keys(data)) if (!allowed.includes(k)) throw new Error("不支援的 TOML 欄位 " + k);
  if (/(?:token|password|secret|api_key|authorization)\s*=/i.test(p.toml))
    throw new Error("請改用環境變數名稱或 CLI 登入。");
  const check = (value: unknown) => {
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        if (/^(?:__proto__|constructor|prototype)$|(?:password|api_?key|authorization|secret|token)$/i.test(k))
          throw new Error("請改用環境變數名稱或 CLI 登入。");
        check(v);
      }
    }
  };
  check(data);
  if (!p.mcp) delete data.mcp_servers;
  if (!p.plugins) delete data.plugins;
  return data;
}
export const hooks = ["after_create", "before_run", "after_run", "before_remove"] as const;
type Hook = (typeof hooks)[number];
interface Params {
  body: string;
  mode?: string;
  turns?: number;
  timeout?: number;
  scripts: Partial<Record<Hook, string>>;
}
function integer(n: unknown, min: number, max: number, title: string): number {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < min || n > max)
    throw new Error(`${title} 必須介於 ${min} 與 ${max}。`);
  return n;
}
function parse(text: string): Params {
  if (typeof text !== "string" || Buffer.byteLength(text) > 131072) throw new Error("文件上限 128 KiB。");
  const match = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$(?:\n)?/m.exec(text);
  if (/^---\r?\n/.test(text) && (!match || match.index !== 0)) throw new Error("YAML 標頭未結束。");
  if (!match || match.index !== 0) return { body: text, scripts: {} };
  const meta = yaml(match[1]!, { maxAliasCount: 0, prettyErrors: false }) ?? {};
  if (typeof meta !== "object" || Array.isArray(meta)) throw new Error("YAML 標頭必須為物件。");
  if (meta.prompt_mode !== undefined && !["inherit", "append", "replace"].includes(meta.prompt_mode))
    throw new Error("prompt_mode 無效。");
  for (const section of [meta.agent, meta.hooks]) {
    if (section !== undefined && (!section || typeof section !== "object" || Array.isArray(section)))
      throw new Error("agent 和 hooks 必須為物件。");
  }
  const result: Params = { body: text.slice(match[0].length), scripts: {}, mode: meta.prompt_mode };
  if (meta.agent?.max_turns !== undefined) result.turns = integer(meta.agent.max_turns, 1, 100, "回合數");
  if (meta.hooks?.timeout_ms !== undefined) result.timeout = integer(meta.hooks.timeout_ms, 1, 3600000, "Hook 逾時");
  for (const k of hooks) {
    const script = meta.hooks?.[k];
    if (script !== undefined) {
      if (typeof script !== "string") throw new Error("Hook 必須為文字。");
      result.scripts[k] = script;
    }
  }
  return result;
}
/** Only flat, known headers can be round-tripped through the structured editor. */
export function templateForm(name: string, kind: string, text: string, values?: Record<string, unknown>) {
  if (!validName.test(name) || !["workflow", "skill"].includes(kind)) throw new Error("範本名稱或類別無效。");
  const parsed = parse(text);
  const header = text
    .slice(0, text.length - parsed.body.length)
    .replace(/^---[ \t]*\r?\n/, "")
    .replace(/^---[ \t]*\r?\n?$/m, "");
  const meta = header ? (yaml(header, { maxAliasCount: 0, prettyErrors: false }) ?? {}) : {};
  const only = (v: object, keys: string[]) => Object.keys(v).every((k) => keys.includes(k));
  if (
    /(^|\s)#/m.test(header) ||
    !only(meta, kind === "skill" ? ["name", "description"] : ["tracker", "agent", "hooks"]) ||
    !only(meta.agent ?? {}, ["max_turns"]) ||
    !only(meta.hooks ?? {}, [...hooks, "timeout_ms"])
  )
    throw new Error("此範本含註解或額外欄位，請使用 Markdown / YAML 編輯。");
  if (!values)
    return {
      body: parsed.body,
      description: meta.description ?? "",
      turns: parsed.turns ?? 20,
      timeout: parsed.timeout ?? 60000,
      ...parsed.scripts,
    };
  if (typeof values.body !== "string") throw new Error("缺少範本正文。");
  if (kind === "skill") {
    if (typeof values.description !== "string" || !values.description.trim()) throw new Error("請填寫技能說明。");
    meta.name = name;
    meta.description = values.description;
  } else {
    meta.agent = { max_turns: integer(values.turns, 1, 100, "回合數") };
    meta.hooks = { timeout_ms: integer(values.timeout, 1, 3600000, "Hook 逾時") };
    for (const k of hooks) if (typeof values[k] === "string" && values[k]) meta.hooks[k] = values[k];
  }
  const result = "---\n" + toYaml(meta) + "---\n" + values.body;
  parse(result);
  return result;
}
const examples = [
  ["feature", "功能開發", "確認需求與驗收條件，實作最小完整變更，補上測試並說明相容性。"],
  ["bugfix", "錯誤修復", "先建立能重現錯誤的測試，確認根因，修正後再執行回歸測試。"],
  ["review", "程式碼審查", "檢查行為、回歸風險與缺少的測試，依嚴重程度列出檔案和行號。"],
  ["verify", "測試驗證", "逐項對照驗收條件，記錄測試指令、結果及未驗證的情境。"],
  ["blank", "空白", ""],
];
export const builtins: DocumentTemplate[] = examples.flatMap(([id, title, body]) => {
  const name = "symphony-" + id;
  return [
    {
      name,
      version: 1,
      kind: "workflow" as const,
      builtin: true,
      text: `---\ntracker:\n  kind: gitlab\n  required_labels: ["symphony:ready"]\nagent:\n  max_turns: 20\nhooks:\n  timeout_ms: 60000\n---\n${id === "blank" ? "" : "請處理 {{ issue.identifier }} {{ issue.title }}。\n"}${body}`,
    },
    {
      name,
      version: 1,
      kind: "skill" as const,
      builtin: true,
      text: `---\nname: ${name}\ndescription: ${title}\n---\n${body}`,
    },
  ];
});
export function library(p: Preferences) {
  return [...builtins, ...p.templates];
}
export const validName = /^[a-z0-9][a-z0-9-]{0,62}$/;
export function validate(p: Preferences) {
  integer(p.max, 1, 32, "總並行數");
  integer(p.perProject, 1, 32, "專案並行數");
  integer(p.days, 0, 3650, "保留天數");
  integer(p.poll, 0, 86400, "輪詢秒數");
  if (
    typeof p.autoClean !== "boolean" ||
    !p.projects ||
    Array.isArray(p.projects) ||
    typeof p.projects !== "object" ||
    !Array.isArray(p.rules) ||
    !Array.isArray(p.templates) ||
    JSON.stringify(p).length > 4000000
  )
    throw new Error("設定格式或大小無效。");
  if (p.selected !== undefined) {
    if (!Array.isArray(p.selected) || p.selected.length === 0) throw new Error("至少選擇一個專案。");
    for (const id of p.selected) integer(id, 1, Number.MAX_SAFE_INTEGER, "專案");
  }
  const docs = library(p);
  const seen = new Set<string>();
  for (const d of docs) {
    if (
      typeof d.name !== "string" ||
      !validName.test(d.name) ||
      !["skill", "workflow"].includes(d.kind) ||
      seen.has(d.kind + d.name)
    )
      throw new Error("範本名稱重複或無效。");
    seen.add(d.kind + d.name);
    integer(d.version, 1, Number.MAX_SAFE_INTEGER, "範本版本");
    parse(d.text);
    if (d.kind === "skill") {
      const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(d.text);
      const def = header && yaml(header[1]!, { maxAliasCount: 0, prettyErrors: false });
      if (def?.name !== d.name || typeof def.description !== "string" || !def.description.trim())
        throw new Error("Skill 的 name 必須符合檔名，並填寫 description。");
    }
  }
  const binding = (b: Binding) => {
    if (!seen.has("workflow" + b.workflow) || !Array.isArray(b.skills)) throw new Error("請先解除失效的工作流程綁定。");
    const names = new Set<string>();
    for (const source of b.skills) {
      const [kind, name, ...extra] = source.split(":");
      if (
        extra.length ||
        !name ||
        !kind ||
        !validName.test(name) ||
        names.has(name) ||
        !["library", "project", "installed"].includes(kind) ||
        (kind === "library" && !seen.has("skill" + name))
      )
        throw new Error("技能重複、遺失或來源無效 " + source);
      names.add(name);
    }
  };
  for (const r of p.rules) {
    integer(r.project, 1, Number.MAX_SAFE_INTEGER, "專案");
    if (typeof r.label !== "string" || !r.label.trim() || typeof r.enabled !== "boolean")
      throw new Error("需指定標籤。");
    binding(r);
  }
  const base = preset("restricted");
  for (const [key, layer] of [["0", p], ...Object.entries(p.projects)] as [string, ProjectSettings][]) {
    if (
      !/^(0|[1-9]\d*)$/.test(key) ||
      (key === "0" && layer !== p) ||
      !layer ||
      Array.isArray(layer) ||
      typeof layer !== "object"
    )
      throw new Error("無效專案。");
    for (const name of ["auto", "advancedAuto", "big5"] as const)
      if (layer[name] !== undefined && typeof layer[name] !== "boolean") throw new Error("無效的專案選項。");
    if (layer.target !== undefined && (typeof layer.target !== "string" || layer.target.length > 512))
      throw new Error("目標分支無效。");
    if (layer.workflow !== undefined) parse(layer.workflow);
    if (layer.preset) binding(layer.preset);
    if (
      layer.policy !== undefined &&
      (!layer.policy || typeof layer.policy !== "object" || Array.isArray(layer.policy))
    )
      throw new Error("執行環境無效。");
    for (const [k, v] of Object.entries(layer.policy ?? {})) {
      if (!Object.hasOwn(base, k) || typeof v !== typeof base[k as keyof Policy])
        throw new Error("不支援的執行設定 " + k);
    }
    const policy = effective(p, Number(key));
    if (
      !["development", "restricted", "custom"].includes(policy.mode) ||
      !["never", "on-request", "untrusted"].includes(policy.approval) ||
      !["", "none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(policy.effort) ||
      policy.model.trim() !== policy.model ||
      policy.model.length > 160 ||
      policy.toml.length > 131072
    )
      throw new Error("模型、推理強度或核准方式無效。");
    advanced(policy);
  }
}
export interface Workflow {
  text: string;
  reason: string;
  skills: { name: string; source: string; text?: string; version?: number }[];
  turns: number;
  timeout: number;
  scripts: Params["scripts"];
}
export function resolveWorkflow(
  p: Preferences,
  issue: Issue,
  projectPath: string,
  repository: string | undefined,
  bundled: string,
  attempt = 0,
  automatic = false,
): Workflow {
  const project = p.projects[issue.projectId];
  const rule = p.rules.find((r) => r.enabled && r.project === issue.projectId && issue.labels.includes(r.label));
  const choice = rule ?? project?.preset ?? p.preset;
  const docs = library(p);
  const template = choice && docs.find((t) => t.kind === "workflow" && t.name === choice.workflow);
  if (choice && !template) throw new Error("工作流程範本已遺失。");
  const flow = parse(repository ?? template?.text ?? bundled);
  let reason = template
    ? `${rule ? "標籤 " + rule.label : project?.preset ? "專案預設" : "工作區預設"} · ${template.name} v${template.version}`
    : repository === undefined
      ? "內建工作流程"
      : "WORKFLOW.md";
  if (repository !== undefined && template) flow.body += "\n\n" + parse(template.text).body;
  let skills = (choice?.skills ?? []).map((id) => {
    const [source, name] = id.split(":") as [string, string];
    const doc = source === "library" ? docs.find((x) => x.kind === "skill" && x.name === name) : undefined;
    if (source === "library" && !doc) throw new Error("找不到技能 " + name);
    return { source, name, text: doc?.text, version: doc?.version };
  });
  for (const layer of [p, project]) {
    if (!layer?.workflow) continue;
    const next = parse(layer.workflow);
    if (next.mode === "replace") {
      flow.body = next.body;
      skills = [];
      reason += " · 已取代";
    } else if (next.mode !== "inherit") flow.body += "\n\n" + next.body;
    flow.turns = next.turns ?? flow.turns;
    flow.timeout = next.timeout ?? flow.timeout;
    Object.assign(flow.scripts, next.scripts);
  }
  if (automatic && !project?.advancedAuto && (skills.length || Object.values(flow.scripts).some(Boolean)))
    throw new Error("自動任務使用技能或腳本前須在專案開啟進階權限。");
  const engine = new Liquid({
    strictVariables: true,
    strictFilters: true,
    ownPropertyOnly: true,
    parseLimit: 524288,
    renderLimit: 500,
    memoryLimit: 2000000,
  });
  for (const tag of ["include", "render", "layout"])
    engine.registerTag(tag, {
      parse() {
        throw new Error("不允許外部範本。");
      },
      render() {},
    });
  const assignees = issue.assignees ?? [];
  const text = engine.parseAndRenderSync(
    flow.body,
    {
      attempt: attempt || null,
      issue: {
        ...issue,
        id: issue.key,
        identifier: projectPath + "#" + issue.iid,
        state: "opened",
        project_id: issue.projectId,
        labels: issue.labels.map((a) => a.toLowerCase()),
        url: issue.webUrl,
        created_at: issue.createdAt,
        updated_at: issue.updatedAt ?? null,
        assignees,
        assignee_id: assignees.length === 1 ? assignees[0] : null,
        priority: null,
        branch_name: null,
        blocked_by: [],
        dispatchable: issue.ready,
        native_ref: { project_id: issue.projectId, iid: issue.iid },
      },
    },
    { templateLimit: 50000 },
  );
  if (Buffer.byteLength(text) > 524288) throw new Error("產生的提示過大。");
  return { text, reason, skills, turns: flow.turns ?? 20, timeout: flow.timeout ?? 60000, scripts: flow.scripts };
}
