export interface InputOption { label: string; description: string; }
export interface InputQuestion { id: string; header: string; question: string; options: InputOption[]; isSecret: boolean; }
export interface PendingInput { id: string; threadId: string; turnId: string; questions: InputQuestion[]; }

/** The built-in request_user_input is unavailable in Codex Default mode. */
export const operatorTool = {
  type: "function" as const, name: "symphony_ask_user",
  description: "Ask the user for SDLC decisions. The call waits until the user answers. Use this for every clarification, specification approval and other human decision.",
  inputSchema: { type: "object", additionalProperties: false, properties: {
    questions: { type: "array", minItems: 1, maxItems: 3, items: { type: "object", additionalProperties: false, properties: {
      id: { type: "string" }, header: { type: "string" }, question: { type: "string" }, isSecret: { type: "boolean" },
      options: { type: "array", items: { type: "object", additionalProperties: false, properties: {
        label: { type: "string" }, description: { type: "string" } }, required: ["label", "description"] } },
    }, required: ["id", "header", "question", "options", "isSecret"] } },
  }, required: ["questions"] },
};

export const writeDocumentTool = {
  type: "function" as const, name: "symphony_write_document",
  description: "Write a local SDLC document during analysis. Paths are relative to bdd-docs; project code cannot be changed by this tool.",
  inputSchema: { type: "object", additionalProperties: false, properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"] },
};

export const approveSpecTool = {
  type: "function" as const, name: "symphony_approve_spec",
  description: "Present the completed local specification and data model to the user for explicit approval before implementation.",
  inputSchema: { type: "object", additionalProperties: false, properties: { featureId: { type: "string" } }, required: ["featureId"] },
};

export function inputQuestions(value: unknown): { threadId: string; turnId: string; blocking: boolean; questions: InputQuestion[] } {
  if (!value || typeof value !== "object" || Array.isArray(value)) { throw new Error("Codex returned an invalid question."); }
  const raw = value as Record<string, unknown>;
  if (typeof raw.threadId !== "string" || typeof raw.turnId !== "string" || typeof raw.isBlocking !== "boolean" ||
    !Array.isArray(raw.questions) || raw.questions.length < 1 || raw.questions.length > 3) {
    throw new Error("Codex returned an invalid question.");
  }
  const ids = new Set<string>();
  const questions = raw.questions.map((item: unknown): InputQuestion => {
    if (!item || typeof item !== "object" || Array.isArray(item)) { throw new Error("Codex returned an invalid question."); }
    const q = item as Record<string, unknown>;
    if (typeof q.id !== "string" || !q.id || q.id.length > 128 || ids.has(q.id) ||
      typeof q.question !== "string" || !q.question || q.question.length > 12_000 ||
      typeof q.header !== "string" || q.header.length > 500 ||
      (q.options !== undefined && q.options !== null && (!Array.isArray(q.options) || q.options.length > 10))) {
      throw new Error("Codex returned an invalid question.");
    }
    ids.add(q.id);
    const options = (q.options ?? []) as unknown[];
    return { id: q.id, header: q.header, question: q.question, isSecret: q.isSecret === true,
      options: options.map((entry): InputOption => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) { throw new Error("Codex returned an invalid option."); }
        const option = entry as Record<string, unknown>;
        if (typeof option.label !== "string" || !option.label || option.label.length > 1000 ||
          typeof option.description !== "string" || option.description.length > 4000) {
          throw new Error("Codex returned an invalid option.");
        }
        return { label: option.label, description: option.description };
      }) };
  });
  return { threadId: raw.threadId, turnId: raw.turnId, blocking: raw.isBlocking, questions };
}

export function inputResponse(questions: InputQuestion[], answers: Record<string, string>): { answers: Record<string, { answers: string[] }> } {
  if (Object.keys(answers).length !== questions.length || questions.some((q) =>
    !Object.hasOwn(answers, q.id) || typeof answers[q.id] !== "string" || !answers[q.id]!.trim() || answers[q.id]!.length > 16_000)) {
    throw new Error("Answer each Codex question before continuing.");
  }
  return { answers: Object.fromEntries(questions.map((q) => [q.id, { answers: [answers[q.id]!] }])) };
}

/** Render Codex's own interactive requests without changing its approval policy. */
export function nativeInteraction(method: string, value: unknown, threadId?: string, turnId?: string):
  { questions: InputQuestion[]; details: string; response: (answers: Record<string, string>) => unknown } | undefined {
  const approvals = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"]);
  if (!approvals.has(method) && method !== "mcpServer/elicitation/request") { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) { throw new Error("Codex returned an invalid interactive request."); }
  const request = value as Record<string, unknown>;
  if (!threadId || request.threadId !== threadId || (turnId && request.turnId != null && request.turnId !== turnId)) {
    throw new Error("Codex requested input for a different task.");
  }
  const details = JSON.stringify(request, null, 2);
  if (!details || Buffer.byteLength(details) > 64 * 1024) { throw new Error("Codex interactive request is too large."); }
  const labels: Record<string, string> = { accept: "批准本次", acceptForSession: "此工作階段允許", decline: "拒絕", cancel: "取消" };
  if (method === "mcpServer/elicitation/request") {
    const mode = request.mode;
    if (mode === "url") {
      const questions: InputQuestion[] = [{ id: "answer", header: "Codex 互動請求", question: "請查看詳細內容並完成操作。", isSecret: false,
        options: [{ label: "已完成", description: "回覆 Codex 繼續" }, { label: "取消", description: "取消此請求" }] }];
      return { questions, details, response: (answers) => {
        if (answers.answer !== "已完成" && answers.answer !== "取消") { throw new Error("Choose a valid response."); }
        return { action: answers.answer === "已完成" ? "accept" : "cancel" };
      } };
    }
    if (mode !== "form" && mode !== "openai/form" && mode !== "openaiForm" && mode !== "openai/userVerification") {
      throw new Error("This Codex interactive request cannot be presented by Symphony.");
    }
    const questions: InputQuestion[] = [{ id: "answer", header: "Codex 互動請求",
      question: mode === "openai/userVerification" ? "完成驗證後輸入要求的 JSON 憑證，或選擇拒絕。" : "請依詳細內容輸入 JSON 物件，或選擇拒絕。", isSecret: mode === "openai/userVerification",
      options: [{ label: "拒絕", description: "拒絕此請求" }, { label: "取消", description: "取消此請求" }] }];
    return { questions, details, response: (answers) => {
      if (answers.answer === "拒絕") { return { action: "decline" }; }
      if (answers.answer === "取消") { return { action: "cancel" }; }
      let content: unknown;
      try { content = JSON.parse(answers.answer ?? ""); } catch { throw new Error("Enter a valid JSON object."); }
      if (!content || typeof content !== "object" || Array.isArray(content)) { throw new Error("Enter a valid JSON object."); }
      return { action: "accept", content };
    } };
  }
  const decisions = method === "item/permissions/requestApproval"
    ? ["accept", "decline"]
    : Array.isArray(request.availableDecisions) && request.availableDecisions.length
      ? request.availableDecisions : ["accept", "decline", "cancel"];
  const choices = new Map<string, unknown>();
  for (const decision of decisions) {
    let label: string;
    if (typeof decision === "string" && labels[decision]) { label = labels[decision]!; }
    else if (decision && typeof decision === "object" && !Array.isArray(decision) && "acceptWithExecpolicyAmendment" in decision) {
      label = "批准並更新命令規則";
    } else if (decision && typeof decision === "object" && !Array.isArray(decision) && "applyNetworkPolicyAmendment" in decision) {
      label = `套用網路規則 ${choices.size + 1}`;
    } else { continue; }
    if (choices.has(label)) { throw new Error("Codex returned ambiguous approval choices."); }
    choices.set(label, decision);
  }
  if (!choices.size) { throw new Error("Codex returned unsupported approval choices."); }
  const questions: InputQuestion[] = [{ id: "decision", header: "Codex 需要確認", question: "請查看詳細內容後選擇。", isSecret: false,
    options: [...choices.keys()].map((label) => ({ label, description: "" })) }];
  return { questions, details, response: (answers) => {
    if (!choices.has(answers.decision ?? "")) { throw new Error("Choose a valid response."); }
    const selected = choices.get(answers.decision!);
    if (method === "item/permissions/requestApproval") {
      return { permissions: selected === "accept" ? request.permissions : {}, scope: "turn" };
    }
    return { decision: selected };
  } };
}
