import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Rpc, type RpcOptions } from "./codex";
import { BuildBroker } from "./build-broker";
import { parseSdlcOutcome, type SdlcOutcome } from "./delivery";
import { hookTrustEdits, verifySessionHooks, type HookConfig, type SessionHook } from "./hooks";
import { approveSpecTool, inputQuestions, inputResponse, nativeInteraction, operatorTool, writeDocumentTool, type InputQuestion } from "./interaction";
import { specForApproval, writeSdlcDocument, type ApprovedSpec } from "./spec";
import { within } from "./git";
import { childEnvironment } from "./process";
import { ActiveTimeout } from "./timeout";
import type { PreparedRuntime } from "./runtime";

interface EffectiveConfig { hooks?: { state?: Record<string, unknown> }; }
interface HookList { data: { hooks: SessionHook[]; errors: unknown[] }[]; }
interface ThreadResult { thread: { id: string }; sandbox: { type?: string; networkAccess?: boolean }; approvalPolicy: string; model?: string; }
interface CompletedTurn { id: string; status: string; }
interface RpcClient {
  call<T>(method: string, signal: AbortSignal, params?: object, timeout?: number): Promise<T>;
  notify(method: string): void;
  waitForTurn(id: string, signal: AbortSignal): Promise<CompletedTurn>;
  interrupt(threadId: string, turnId: string): Promise<void>;
  close(): Promise<void>;
}
export type SdlcRpcFactory = (executable: string, cwd: string, log: (message: string) => void, options: RpcOptions) => RpcClient;
export interface SdlcQuestion { threadId: string; turnId: string; questions: InputQuestion[]; }
export interface SdlcSessionOptions {
  runtime: PreparedRuntime;
  threadId?: string;
  stage?: "analysis" | "implementation";
  approvedSpec?: ApprovedSpec;
  runtimeApproved?: boolean;
  runId?: string;
  checkoutIdentity?: string;
  resumeInput?: string;
  onThread: (threadId: string, stage: "analysis" | "implementation") => Promise<void>;
  onQuestion: (question: SdlcQuestion) => Promise<Record<string, string>>;
  onNativeQuestion: (questions: InputQuestion[], details: string) => Promise<Record<string, string>>;
  onHookApproval: () => Promise<boolean>;
  onHookApproved: () => Promise<void>;
  onSpecApproval: (approval: ApprovedSpec, details: string) => Promise<boolean>;
  onSpecApproved: (approval: ApprovedSpec) => Promise<void>;
}

const receiptSchema = {
  type: "object", additionalProperties: false,
  properties: { status: { type: "string", enum: ["completed", "blocked"] }, featureId: { type: "string" },
    testResults: { type: "array", items: { type: "string" } }, summary: { type: "string" }, blockers: { type: "array", items: { type: "string" } } },
  required: ["status", "featureId", "testResults", "summary", "blockers"],
};
const analysisSchema = { ...receiptSchema, properties: { ...receiptSchema.properties,
  status: { type: "string", enum: ["prepared", "blocked"] } } };

async function analysisAgents(runtime: PreparedRuntime, descriptions: Record<string, string>): Promise<{ root: string; agents: Record<string, unknown> }> {
  const parent = await realpath(path.dirname(runtime.root));
  const root = await mkdtemp(path.join(parent, ".sdlc-analysis-"));
  try {
    const agents: Record<string, unknown> = { max_threads: 5, max_depth: 2 };
    for (const [name, description] of Object.entries(descriptions)) {
      let text = await readFile(path.join(runtime.root, ".codex", "agents", `${name}.toml`), "utf8");
      const matches = [...text.matchAll(/^sandbox_mode[ \t]*=[ \t]*"workspace-write"[ \t]*\r?$/gm)];
      const end = text.lastIndexOf("'''");
      if (matches.length !== 1 || end < 0) { throw new Error("Cannot prepare read-only SDLC analysis agents."); }
      text = text.replace(/^sandbox_mode[ \t]*=[ \t]*"workspace-write"[ \t]*\r?$/m, 'sandbox_mode = "read-only"');
      const at = text.lastIndexOf("'''");
      text = text.slice(0, at) + "\n本階段只能讀取專案，不得寫檔或要求升權；分析內容回傳主代理，由主代理寫入 SDLC 文件。\n" + text.slice(at);
      const file = path.join(root, `${name}.toml`);
      await writeFile(file, text, { flag: "wx" });
      agents[name] = { description, config_file: file };
    }
    return { root, agents };
  } catch (error) {
    if (within(parent, root)) { await rm(root, { recursive: true, force: true }).catch(() => {}); }
    throw error;
  }
}

const args = (hooks: boolean): string[] => ["-c", 'sandbox_mode="workspace-write"',
  "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.writable_roots=[]",
  "-c", `features.hooks=${hooks}`, "-c", 'web_search="disabled"',
  ...(process.platform === "win32" ? ["-c", 'windows.sandbox="elevated"'] : []),
  "app-server", "--listen", "stdio://"];


async function initialize(rpc: RpcClient, cwd: string, signal: AbortSignal): Promise<EffectiveConfig> {
  await rpc.call("initialize", signal, { clientInfo: { name: "symphony_gitlab", title: "Symphony for GitLab", version: "0.1.3" },
    capabilities: { experimentalApi: true } });
  rpc.notify("initialized");
  const result = await rpc.call<{ config: EffectiveConfig }>("config/read", signal, { cwd, includeLayers: false });
  if (!result.config || typeof result.config !== "object") { throw new Error("Could not read Codex settings."); }
  return result.config;
}

function verifiedSandbox(result: ThreadResult, stage: "analysis" | "implementation"): void {
  const expected = stage === "analysis" ? "readOnly" : "workspaceWrite";
  // Codex 0.177.3 defines an omitted networkAccess as false.
  if (result.sandbox?.type !== expected || (result.sandbox.networkAccess !== undefined && result.sandbox.networkAccess !== false)) {
    throw new Error("Codex did not apply the required workspace sandbox and approval policy.");
  }
}

async function validateModelSettings(rpc: RpcClient, runtime: PreparedRuntime, currentModel: string | undefined, signal: AbortSignal): Promise<void> {
  const configured = Object.entries(runtime.config.agents);
  if (configured.every(([, setting]) => setting.model === "inherit" && setting.effort === "inherit")) { return; }
  const catalog: { id: string; model: string; supportedReasoningEfforts: { reasoningEffort: string }[] }[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const response = await rpc.call<{ data: typeof catalog; nextCursor?: string | null }>("model/list", signal, { cursor, limit: 100, includeHidden: true });
    if (!Array.isArray(response.data)) { throw new Error("Cannot validate SDLC models against Codex."); }
    catalog.push(...response.data);
    cursor = response.nextCursor ?? undefined;
    if (cursor && (seen.has(cursor) || seen.size >= 100)) { throw new Error("Codex model pagination did not advance."); }
    if (cursor) { seen.add(cursor); }
  } while (cursor);
  for (const [name, setting] of configured) {
    if (setting.model === "inherit" && setting.effort === "inherit") { continue; }
    const wanted = setting.model === "inherit" ? currentModel : setting.model;
    const match = catalog.find((model) => model.id === wanted || model.model === wanted);
    if (!match) { throw new Error(`The configured SDLC model for ${name} is not available in Codex.`); }
    if (setting.effort !== "inherit" && !match.supportedReasoningEfforts?.some((effort) => effort.reasoningEffort === setting.effort)) {
      throw new Error(`The configured SDLC reasoning effort for ${name} is not supported by its model.`);
    }
  }
}

function flattened(list: HookList): SessionHook[] {
  if (!Array.isArray(list.data) || list.data.some((entry) => !Array.isArray(entry.hooks) || !Array.isArray(entry.errors) || entry.errors.length)) {
    throw new Error("Codex could not verify its hook configuration.");
  }
  return list.data.flatMap((entry) => entry.hooks);
}

export async function runSdlcSession(executable: string, cwd: string, prompt: string, signal: AbortSignal,
  log: (message: string) => void, options: SdlcSessionOptions,
  createRpc: SdlcRpcFactory = (file, directory, logger, rpcOptions) => new Rpc(file, directory, logger, rpcOptions)): Promise<SdlcOutcome> {
  const timer = new ActiveTimeout(30 * 60 * 1000, signal);
  const runSignal = timer.signal;
  const runtime = options.runtime;
  const baseEnv = childEnvironment();
  const hookDocument = JSON.parse(await readFile(path.join(runtime.root, ".codex", "hooks.json"), "utf8")) as { hooks: HookConfig };
  const hookText = JSON.stringify(hookDocument.hooks);
  if (/build-check\.ps1/i.test(hookText)) {
    timer.close();
    throw new Error("This task uses an older build hook. Preserve its workspace and restart it with the current runtime.");
  }
  let buildBroker: BuildBroker | undefined;
  try {
    if (/build-forward\.ps1/i.test(hookText)) { buildBroker = await BuildBroker.start(executable, cwd, runtime, log, createRpc); }
  } catch (error) { timer.close(); throw error; }
  const env = { ...baseEnv, PATH: `${path.dirname(runtime.pwsh)}${path.delimiter}${baseEnv.PATH ?? ""}`,
    SYMPHONY_SDLC_ROOT: runtime.root, SYMPHONY_SDLC_CONFIG: runtime.configFile,
    ...(buildBroker ? { SYMPHONY_SDLC_BUILD_PORT: String(buildBroker.port), SYMPHONY_SDLC_BUILD_TOKEN: buildBroker.token } : {}) };
  let threadId: string | undefined;
  let turnId: string | undefined;
  let final = "";
  let stage: "analysis" | "implementation" = options.stage ?? "analysis";
  let approved = options.approvedSpec;
  let runtimeApproved = options.runtimeApproved === true;
  let analysisRoot: string | undefined;
  let awaiting = false;
  const questionCalls = new Set<string>();
  const documentStop = new AbortController();
  const documentSignal = AbortSignal.any([runSignal, documentStop.signal]);
  const documentWrites = new Set<Promise<void>>();
  let acceptingDocuments = stage === "analysis";
  let writeFailed = false;
  const requireApproval = async (allowDelivery: boolean) => {
    if (!approved || (await specForApproval(cwd, approved.featureId, allowDelivery ? approved : undefined))
      .approval.digest !== approved.digest) {
      throw new Error("The approved SDLC specification is unavailable or has changed.");
    }
  };
  const pauseFor = async <T>(action: () => Promise<T>): Promise<T> => {
    if (awaiting) { throw new Error("Codex requested more than one simultaneous operator action."); }
    awaiting = true;
    timer.pause();
    try { return await action(); } finally { timer.resume(); awaiting = false; }
  };
  const primary = createRpc(executable, cwd, log, { args: args(true), env,
    onRequest: async (method, params) => {
      // Some native interactions can arrive while thread/start is still waiting
      // for its response. Save the provisional thread so a restart can recover.
      if (!threadId && method === "mcpServer/elicitation/request" && params && typeof params === "object" &&
        typeof (params as { threadId?: unknown }).threadId === "string") {
        const candidate = (params as { threadId: string }).threadId;
        if (!candidate || candidate.length > 256) { throw new Error("Invalid Codex thread identity."); }
        threadId = candidate;
        await options.onThread(candidate, stage);
      }
      if (method === "item/tool/requestUserInput") {
        const question = inputQuestions(params);
        if (!question.blocking || question.threadId !== threadId || (turnId && question.turnId !== turnId)) {
          throw new Error("Codex requested input without a safely blocking turn.");
        }
        const answer = await pauseFor(() => options.onQuestion(question));
        runSignal.throwIfAborted();
        return inputResponse(question.questions, answer);
      }
      if (method === "item/tool/call" && params && typeof params === "object") {
        const call = params as { threadId?: unknown; turnId?: unknown; callId?: unknown; tool?: unknown; arguments?: unknown };
        if ([operatorTool.name, writeDocumentTool.name, approveSpecTool.name].includes(String(call.tool))) {
          if (call.threadId !== threadId || typeof call.turnId !== "string" || (turnId && call.turnId !== turnId) ||
            typeof call.callId !== "string" || !call.callId || call.callId.length > 256 || questionCalls.has(`${threadId}\0${call.callId}`) ||
            !call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) {
            throw new Error("Codex requested an invalid or repeated user question.");
          }
          questionCalls.add(`${threadId}\0${call.callId}`);
          const arguments_ = call.arguments as Record<string, unknown>;
          if (call.tool === writeDocumentTool.name) {
            if (!acceptingDocuments || typeof arguments_.path !== "string" || typeof arguments_.content !== "string" ||
              Object.keys(arguments_).some((key) => key !== "path" && key !== "content")) { throw new Error("Invalid SDLC document request."); }
            documentSignal.throwIfAborted();
            const owner = options.runId && options.checkoutIdentity
              ? { runId: options.runId, checkout: options.checkoutIdentity } : undefined;
            const saving = writeSdlcDocument(cwd, arguments_.path, arguments_.content, documentSignal, owner);
            documentWrites.add(saving);
            try { await saving; }
            catch (error) { writeFailed = true; throw error; }
            finally { documentWrites.delete(saving); }
            return { success: true, contentItems: [{ type: "inputText", text: `bdd-docs/${arguments_.path}` }] };
          }
          if (call.tool === approveSpecTool.name) {
            if (!acceptingDocuments || typeof arguments_.featureId !== "string" || Object.keys(arguments_).length !== 1) {
              throw new Error("Invalid SDLC specification approval request.");
            }
            await Promise.all(documentWrites);
            const candidate = await specForApproval(cwd, arguments_.featureId);
            if (!acceptingDocuments || writeFailed) { throw new Error("The specification cannot be approved."); }
            const accepted = await pauseFor(() => options.onSpecApproval(candidate.approval, candidate.details));
            runSignal.throwIfAborted();
            if (!accepted) { return { success: false, contentItems: [{ type: "inputText", text: "The specification was not approved." }] }; }
            const current = await specForApproval(cwd, arguments_.featureId);
            if (!acceptingDocuments || current.approval.digest !== candidate.approval.digest) { throw new Error("The specification changed while awaiting approval."); }
            await options.onSpecApproved(candidate.approval);
            approved = candidate.approval;
            return { success: true, contentItems: [{ type: "inputText", text: "Specification approved. End this turn with status prepared." }] };
          }
          const question = inputQuestions({ threadId: call.threadId, turnId: call.turnId, isBlocking: true,
            questions: (call.arguments as { questions?: unknown }).questions });
          const answer = await pauseFor(() => options.onQuestion(question));
          runSignal.throwIfAborted();
          return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(inputResponse(question.questions, answer)) }] };
        }
      }
      const native = nativeInteraction(method, params, threadId, turnId);
      if (native) {
        if (stage === "analysis" && method.startsWith("item/") && method.endsWith("/requestApproval")) {
          native.questions[0]!.options = native.questions[0]!.options.filter((option) => option.label === "拒絕" || option.label === "取消");
          if (!native.questions[0]!.options.length) { throw new Error("Additional permissions cannot be granted before the specification is approved."); }
          native.details += "\n\n規格核准前不能授予額外執行或寫入權限。";
        }
        const answers = await pauseFor(() => options.onNativeQuestion(native.questions, native.details));
        runSignal.throwIfAborted();
        if (stage === "analysis" && method.startsWith("item/") && method.endsWith("/requestApproval") &&
          !native.questions[0]!.options.some((option) => option.label === answers.decision)) {
          throw new Error("Additional permissions cannot be granted before the specification is approved.");
        }
        return native.response(answers);
      }
      throw new Error(`Codex requested an unsupported action (${method}).`);
    },
    onNotification: (method, params) => {
      if (method !== "item/completed" || !params || typeof params !== "object") { return; }
      const item = params as { threadId?: string; item?: { type?: string; phase?: string | null; text?: string } };
      if (item.threadId === threadId && item.item?.type === "agentMessage" &&
        (item.item.phase === "final_answer" || item.item.phase == null) && typeof item.item.text === "string") {
        final = item.item.text;
      }
    } });
  try {
    const config = await initialize(primary, cwd, runSignal);
    if (process.platform === "win32") {
      const windows = await primary.call<{ status: string }>("windowsSandbox/readiness", runSignal);
      if (windows.status !== "ready") { throw new Error("Set up the Codex Windows sandbox before starting the issue."); }
    }
    const account = await primary.call<{ account: unknown; requiresOpenaiAuth: boolean }>("account/read", runSignal, { refreshToken: false });
    if (account.requiresOpenaiAuth && !account.account) { throw new Error("Sign in to Codex CLI before starting the issue."); }
    const preflight = flattened(await primary.call<HookList>("hooks/list", runSignal, { cwds: [cwd] }));
    if (preflight.some((hook) => hook.source !== "sessionFlags" && hook.enabled &&
      /(?:handoff-lint|dlp-gate|guideline-gate|build-check)\.ps1/i.test(hook.command ?? ""))) {
      throw new Error("The project already defines an SDLC hook; resolve the duplicate before dispatching.");
    }
    const instructions = (await readFile(path.join(runtime.root, "AGENTS.md"), "utf8")) +
      "\n\n## Symphony 人工確認\n本工作階段所有使用者問題、方案定案和批准，一律呼叫 symphony_ask_user 並等待實際回覆。" +
      "內建 request_user_input 在此執行模式不可用，不得使用文字回覆或假設代替人工確認。每題明確填入 id、header、question、options、isSecret。\n";
    await primary.call("skills/extraRoots/set", runSignal, { extraRoots: [path.join(runtime.root, ".agents", "skills")] });
    const descriptions: Record<string, string> = { "sa-analyst": "Analyze the repository and propose options.",
      implementer: "Implement and test an approved SDLC slice.", reviewer: "Review the implementation and report findings." };
    const implementationAgents: Record<string, unknown> = { max_threads: 5, max_depth: 2 };
    for (const [name, description] of Object.entries(descriptions)) {
      implementationAgents[name] = { description, config_file: path.join(runtime.root, ".codex", "agents", `${name}.toml`) };
    }
    const orchestra = runtime.config.agents.orchestrator;
    const startThread = async (requestedId?: string): Promise<void> => {
      threadId = requestedId;
      turnId = undefined;
      let agents = implementationAgents;
      let guidance = instructions;
      if (stage === "analysis") {
        const prepared = await analysisAgents(runtime, descriptions);
        analysisRoot = prepared.root;
        agents = prepared.agents;
        guidance += "\n規格核准前所有代理都只能讀取專案，不得寫程式或要求額外寫入權限。" +
          "子代理將文件內容回傳主代理；主代理以 symphony_write_document 寫 bdd-docs 下的文件。" +
          "準備好 spec.md 與必要的 data-model.md 後呼叫 symphony_approve_spec，等待使用者核准。" +
          "核准成功後立即結束本回合，回傳 status=prepared 與核准的 featureId；不要開始實作。\n";
      }
      const threadOptions = { cwd, sandbox: stage === "analysis" ? "read-only" : "workspace-write", developerInstructions: guidance,
        ...(orchestra?.model !== "inherit" ? { model: orchestra?.model } : {}),
        config: { hooks: hookDocument.hooks, agents, features: { hooks: true }, web_search: "disabled" } };
      if (stage === "implementation") { await requireApproval(Boolean(requestedId)); }
      const thread = requestedId
        ? await primary.call<ThreadResult>("thread/resume", runSignal, { ...threadOptions, threadId: requestedId }, 30_000)
        : await primary.call<ThreadResult>("thread/start", runSignal, { ...threadOptions, ephemeral: false,
          dynamicTools: stage === "analysis" ? [operatorTool, writeDocumentTool, approveSpecTool] : [operatorTool] }, 30_000);
      const provisional = threadId;
      threadId = thread.thread.id;
      if (!requestedId && provisional && provisional !== threadId) { throw new Error("Codex returned a different thread identity."); }
      if (requestedId && threadId !== requestedId) { throw new Error("Codex resumed a different thread."); }
      verifiedSandbox(thread, stage);
      await validateModelSettings(primary, runtime, thread.model, runSignal);
      await options.onThread(threadId, stage);
      const sessionHooks = verifySessionHooks(hookDocument.hooks,
        flattened(await primary.call<HookList>("hooks/list", runSignal, { threadId })));
      const edits = hookTrustEdits(sessionHooks, config.hooks?.state ?? {});
      if (edits.length || !runtimeApproved) {
        const accepted = await pauseFor(() => options.onHookApproval());
        if (!accepted) { throw new Error("SDLC hooks were not approved."); }
        runSignal.throwIfAborted();
        const latest = await primary.call<{ config: EffectiveConfig; layers?: { name: { type: string; profile?: string | null }; version: string }[] }>(
          "config/read", runSignal, { cwd, includeLayers: true });
        const userLayer = latest.layers?.find((layer) => layer.name.type === "user" && !layer.name.profile);
        if (!userLayer?.version) { throw new Error("Cannot safely update the Codex hook trust configuration."); }
        const currentHooks = verifySessionHooks(hookDocument.hooks,
          flattened(await primary.call<HookList>("hooks/list", runSignal, { threadId })));
        if (currentHooks.some((hook, index) => hook.key !== sessionHooks[index]?.key || hook.currentHash !== sessionHooks[index]?.currentHash)) {
          throw new Error("The SDLC hook configuration changed while awaiting approval.");
        }
        const currentEdits = hookTrustEdits(currentHooks, latest.config.hooks?.state ?? {});
        if (currentEdits.length) {
          await primary.call("config/batchWrite", runSignal, { edits: currentEdits, expectedVersion: userLayer.version, reloadUserConfig: true });
        }
        const checked = verifySessionHooks(hookDocument.hooks,
          flattened(await primary.call<HookList>("hooks/list", runSignal, { threadId })));
        if (checked.some((hook) => hook.trustStatus !== "trusted" && hook.trustStatus !== "managed")) {
          throw new Error("Codex did not confirm trust for all SDLC hooks.");
        }
        await options.onHookApproved();
        runtimeApproved = true;
      }
    };
    const executeTurn = async (text: string): Promise<void> => {
      final = "";
      turnId = undefined;
      if (stage === "implementation") {
        await requireApproval(options.stage === "implementation");
        buildBroker?.enableBuilds();
      }
      const started = await primary.call<{ turn: CompletedTurn }>("turn/start", runSignal, { threadId, cwd,
        sandboxPolicy: stage === "analysis" ? { type: "readOnly", networkAccess: false }
          : { type: "workspaceWrite", writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
        ...(orchestra?.effort !== "inherit" ? { effort: orchestra?.effort } : {}),
        outputSchema: stage === "analysis" ? analysisSchema : receiptSchema,
        input: [{ type: "text", text, text_elements: [] }] });
      turnId = started.turn.id;
      const completed = await primary.waitForTurn(turnId, runSignal);
      if (completed.status !== "completed") { throw new Error("Codex did not complete the SDLC turn."); }
    };
    if (options.threadId && !options.stage) { throw new Error("This interrupted task uses an older workflow. Preserve its workspace and restart it."); }
    await startThread(options.threadId);
    if (stage === "analysis") {
      await executeTurn(options.resumeInput ?? `${prompt}\n\n先完成需求分析並準備規格；必須取得使用者明確核准後結束本回合。`);
      // Close admission before the first await. Completed failures may already have left the set.
      acceptingDocuments = false;
      await Promise.allSettled(documentWrites);
      documentStop.abort();
      runSignal.throwIfAborted();
      let prepared: { status?: unknown; featureId?: unknown };
      try { prepared = JSON.parse(final) as typeof prepared; } catch { throw new Error("Codex did not return a valid analysis receipt."); }
      if (writeFailed || awaiting || prepared.status !== "prepared" || !approved || prepared.featureId !== approved.featureId) {
        throw new Error("The SDLC specification was not approved or has changed.");
      }
      stage = "implementation";
      await startThread();
    }
    const reviewInstruction = options.runId
      ? `\n本輪必須重新委派 reviewer 審核目前變更。請 reviewer 在本輪 review.md 的 VERDICT 行之後另起一行寫入「Symphony-Run: ${options.runId}」，移除舊識別碼。不得沿用先前結論。`
      : "";
    await executeTurn((options.stage === "implementation" && options.resumeInput ? options.resumeInput
      : `${prompt}\n\n使用者已核准 bdd-docs/${approved!.featureId}/spec.md。依該規格從實作開始，完成審核與交付；新增的交付紀錄標題使用「## 交付 —— YYYY-MM-DD」。結束時提供指定 JSON 收據。`) + reviewInstruction);
    const outcome = parseSdlcOutcome(final);
    if (outcome.status !== "completed") { throw new Error("SDLC is blocked and is not ready for review."); }
    if (!approved || outcome.featureId !== approved.featureId ||
      (await specForApproval(cwd, approved.featureId, approved)).approval.digest !== approved.digest) {
      throw new Error("The approved SDLC specification changed; it must be confirmed again before review.");
    }
    return outcome;
  } catch (error) {
    if (threadId && turnId) { await primary.interrupt(threadId, turnId); }
    if (timer.expired && !signal.aborted) { throw new Error("The Codex turn exceeded 30 minutes of active execution."); }
    throw error;
  } finally {
    timer.close();
    documentStop.abort();
    await Promise.allSettled(documentWrites);
    try { await primary.close(); } finally {
      try { await buildBroker?.close(); } finally {
        if (analysisRoot && within(await realpath(path.dirname(runtime.root)), analysisRoot)) {
          await rm(analysisRoot, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  }
}
