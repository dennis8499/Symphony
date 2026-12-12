const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { makeTemp, removeTemp } = require("./fixtures/safe-temp.cjs");
const { findCodex, Rpc } = require("../dist/codex");
const { disableMcpServers } = require("./fixtures/codex-isolation.cjs");
const { childEnvironment } = require("../dist/process");
const { operatorTool } = require("../dist/interaction");

test("real Codex completes a turn against an isolated local mock model", {
  skip: process.env.SYMPHONY_TEST_REAL_SDLC !== "1" ? "Set SYMPHONY_TEST_REAL_SDLC=1 to use installed local tools" : false,
}, async (t) => {
  const cwd = await makeTemp("symphony-model-live-");
  const analystFile = path.join(cwd, "analyst.toml");
  const analystSource = await fs.readFile(path.resolve(__dirname, "../dist/sdlc/.codex/agents/sa-analyst.toml"), "utf8");
  await fs.writeFile(analystFile, `model = "gpt-5.4-mini"\nmodel_reasoning_effort = "low"\n${analystSource}`);
  let modelRequests = 0;
  let offeredTools = [];
  let spawnFields = [];
  const events = [];
  let questionOutput;
  let spawnOutput;
  let sawAnalyst;
  let childHasMcp = false;
  let childModel;
  let childEffort;
  const analyst = new Promise((resolve) => { sawAnalyst = resolve; });
  let receivedQuestion;
  const question = new Promise((resolve) => { receivedQuestion = resolve; });
  let answerQuestion;
  const answerGate = new Promise((resolve) => { answerQuestion = resolve; });
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) { chunks.push(chunk); }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { response.writeHead(400); response.end(); return; }
    modelRequests++;
    if (JSON.stringify(body.input ?? []).includes("# SA Analyst")) {
      childHasMcp = (body.tools ?? []).some((tool) => tool.name === "symphony_mcp_probe");
      childModel = body.model;
      childEffort = body.reasoning?.effort;
      sawAnalyst();
    }
    questionOutput ??= (body.input ?? []).find((entry) => entry.type === "function_call_output" && entry.call_id === "call_fixture")?.output;
    spawnOutput ??= (body.input ?? []).find((entry) => entry.type === "function_call_output" && entry.call_id === "call_spawn")?.output;
    offeredTools = (body.tools ?? []).map((tool) => ({ name: tool.name, type: tool.type,
      tools: (tool.tools ?? []).map((entry) => entry.name) })).filter((tool) => typeof tool.name === "string");
    if (modelRequests === 1) {
      const spawn = (body.tools ?? []).find((tool) => tool.name === "multi_agent_v1")?.tools?.find((tool) => tool.name === "spawn_agent");
      spawnFields = Object.keys(spawn?.parameters?.properties ?? {});
    }
    const result = JSON.stringify({ status: "completed", featureId: "fixture-task", testResults: [], summary: "ok", blockers: [] });
    const argumentsText = JSON.stringify({ questions: [{ id: "scope", header: "Scope", question: "Continue?", isSecret: false,
      options: [{ label: "Yes", description: "Continue" }, { label: "No", description: "Stop" }] }] });
    const isQuestion = modelRequests === 1;
    const isSpawn = modelRequests === 2;
    const toolArguments = isQuestion ? argumentsText : JSON.stringify({ agent_type: "sa-analyst", fork_context: false, message: "fixture delegate" });
    const item = isQuestion ? { id: "fc_fixture", type: "function_call", name: "symphony_ask_user",
      arguments: toolArguments, call_id: "call_fixture", status: "completed" }
      : isSpawn ? { id: "fc_spawn", type: "function_call", name: "spawn_agent", namespace: "multi_agent_v1",
        arguments: toolArguments, call_id: "call_spawn", status: "completed" }
      : { id: `msg_fixture_${modelRequests}`, type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: result, annotations: [] }] };
    const emit = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    emit("response.created", { response: { id: "resp_fixture", object: "response", created_at: 1, status: "in_progress", output: [] } });
    if (isQuestion || isSpawn) {
      emit("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", arguments: "" } });
      emit("response.function_call_arguments.delta", { item_id: item.id, output_index: 0, delta: toolArguments });
      emit("response.function_call_arguments.done", { item_id: item.id, output_index: 0, arguments: toolArguments });
    } else {
      emit("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } });
      emit("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: result });
    }
    emit("response.output_item.done", { output_index: 0, item });
    emit("response.completed", { response: { id: "resp_fixture", object: "response", created_at: 1, status: "completed",
      output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const executable = await findCodex("");
  let answer = "";
  const rpc = new Rpc(executable, cwd, () => {}, { args: ["-c", "features.hooks=false", "-c", "features.apps=false",
    "-c", "features.plugins=false", "-c", 'approval_policy="never"',
    "-c", 'history.persistence="none"', "app-server", "--listen", "stdio://"],
    env: { ...childEnvironment(), SYMPHONY_FAKE_MODEL_TOKEN: "fixture" },
    onRequest: async (method, params) => {
      assert.equal(method, "item/tool/call");
      assert.equal(params.tool, "symphony_ask_user");
      receivedQuestion(params);
      return answerGate;
    },
    onNotification: (method, params) => {
      if (method.startsWith("turn/") || method === "item/completed") { events.push({ method, type: params.item?.type, status: params.turn?.status }); }
      if (method === "item/completed" && params.item?.type === "agentMessage") { answer = params.item.text; }
    } });
  t.after(async () => { await rpc.close(); await new Promise((resolve) => server.close(resolve)); await removeTemp(cwd, "symphony-model-live-"); });
  const signal = AbortSignal.timeout(60_000);
  await rpc.call("initialize", signal, { clientInfo: { name: "symphony_model_test", version: "1" }, capabilities: { experimentalApi: true } });
  rpc.notify("initialized");
  const { config } = await rpc.call("config/read", signal, { cwd, includeLayers: false });
  const disable = (entries) => Object.fromEntries(Object.keys(entries ?? {}).map((name) => [name, { enabled: false }]));
  const thread = await rpc.call("thread/start", signal, { cwd, ephemeral: true, sandbox: "workspace-write", approvalPolicy: "never", dynamicTools: [operatorTool,
    { type: "function", name: "symphony_mcp_probe", description: "fixture", inputSchema: { type: "object", additionalProperties: false, properties: {} } }],
    model: "gpt-5.4", modelProvider: "symphony_fixture", config: { mcp_servers: disableMcpServers(config.mcp_servers), plugins: disable(config.plugins),
      features: { hooks: false, apps: false, plugins: false }, agents: { max_threads: 5, max_depth: 2,
        "sa-analyst": { description: "Analyze", config_file: analystFile },
        implementer: { description: "Implement", config_file: path.resolve(__dirname, "../dist/sdlc/.codex/agents/implementer.toml") },
        reviewer: { description: "Review", config_file: path.resolve(__dirname, "../dist/sdlc/.codex/agents/reviewer.toml") } },
      model_providers: { symphony_fixture: { name: "Fixture",
        base_url: `http://127.0.0.1:${port}/v1`, wire_api: "responses", env_key: "SYMPHONY_FAKE_MODEL_TOKEN", requires_openai_auth: false } } } }, 30_000);
  const turn = await rpc.call("turn/start", signal, { threadId: thread.thread.id, cwd, approvalPolicy: "never",
    input: [{ type: "text", text: "Return the local test receipt.", text_elements: [] }] });
  let timeout;
  const asked = await Promise.race([question, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(
    `Codex did not request user input: ${JSON.stringify({ modelRequests, events, questionOutput })}`)), 10_000); })]);
  clearTimeout(timeout);
  assert.equal(asked.arguments.questions[0].id, "scope");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(modelRequests, 1);
  answerQuestion({ success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ answers: { scope: { answers: ["Yes"] } } }) }] });
  assert.equal((await rpc.waitForTurn(turn.turn.id, signal)).status, "completed");
  assert.equal(JSON.parse(answer).featureId, "fixture-task");
  assert.ok(modelRequests >= 3);
  assert.match(JSON.stringify(questionOutput), /Yes/);
  assert.ok(spawnFields.includes("agent_type"));
  assert.ok(spawnOutput, "Codex did not return a delegation result");
  assert.doesNotMatch(JSON.stringify(spawnOutput), /error|unknown agent|failed to/i);
  let analystTimeout;
  try { await Promise.race([analyst, new Promise((_, reject) => { analystTimeout = setTimeout(() => reject(new Error("Custom analyst instructions were not loaded")), 5000); })]); }
  finally { clearTimeout(analystTimeout); }
  assert.equal(childHasMcp, false, "The orchestrator must broker MCP calls for subagents");
  assert.equal(childModel, "gpt-5.4-mini");
  assert.equal(childEffort, "low");
  assert.ok(Array.isArray(offeredTools));
});
