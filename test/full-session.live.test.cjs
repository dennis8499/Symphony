const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const { makeTemp, removeTemp } = require("./fixtures/safe-temp.cjs");
const path = require("node:path");
const { findCodex, Rpc } = require("../dist/codex");
const { prepareSdlcRuntime } = require("../dist/runtime");
const { runSdlcSession } = require("../dist/sdlc-session");
const { disableMcpServers } = require("./fixtures/codex-isolation.cjs");

test("SDLC session waits for specification approval before starting implementation", {
  skip: process.env.SYMPHONY_TEST_REAL_SDLC !== "1" ? "Set SYMPHONY_TEST_REAL_SDLC=1 to use installed local tools" : false,
}, async (t) => {
  const parent = await makeTemp("symphony-full-live-");
  const cwd = path.join(parent, "repo");
  await fs.mkdir(cwd);
  let requests = 0;
  let reviewTools;
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) { chunks.push(chunk); }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests++;
    const questionArgs = JSON.stringify({ questions: [{ id: "scope", header: "Scope", question: "Continue?", isSecret: false,
      options: [{ label: "Yes", description: "Continue" }, { label: "No", description: "Stop" }] }] });
    if (requests === 6) reviewTools = body.tools.map(tool => tool.name ?? tool.type);
    const content = JSON.stringify(requests === 6 ? {verdict:"PASS", findings:[]} :
      { status: requests === 4 ? "prepared" : "completed", featureId: "fixture-task", testResults: [], summary: "ok", blockers: [] });
    const item = requests === 1 ? { id: "fc_document", type: "function_call", name: "symphony_write_document", call_id: "call_document",
      arguments: JSON.stringify({ path: "fixture-task/spec.md", content: "# Fixture specification\nApproved scope\n" }), status: "completed" }
      : requests === 2 ? { id: "fc_question", type: "function_call", name: "symphony_ask_user", call_id: "call_question",
      arguments: questionArgs, status: "completed" }
      : requests === 3 ? { id: "fc_approval", type: "function_call", name: "symphony_approve_spec", call_id: "call_approval",
        arguments: JSON.stringify({ featureId: "fixture-task" }), status: "completed" }
      : { id: "msg_done", type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: content, annotations: [] }] };
    const emit = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    emit("response.created", { response: { id: `resp_${requests}`, object: "response", created_at: 1, status: "in_progress", output: [] } });
    if (item.type === "function_call") {
      emit("response.output_item.added", { output_index: 0, item: { ...item, arguments: "", status: "in_progress" } });
      emit("response.function_call_arguments.delta", { item_id: item.id, output_index: 0, delta: item.arguments });
      emit("response.function_call_arguments.done", { item_id: item.id, output_index: 0, arguments: item.arguments });
    } else {
      emit("response.output_item.added", { output_index: 0, item: { ...item, content: [], status: "in_progress" } });
      emit("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: content });
    }
    emit("response.output_item.done", { output_index: 0, item });
    emit("response.completed", { response: { id: `resp_${requests}`, object: "response", created_at: 1, status: "completed", output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); await removeTemp(parent, "symphony-full-live-"); });
  const executable = await findCodex("");
  const runtime = await prepareSdlcRuntime(path.resolve(__dirname, "../dist/sdlc"), cwd, executable, {}, AbortSignal.timeout(120_000));
  const signal = AbortSignal.timeout(60_000);
  let simulatedTrust = false;
  let asked = 0;
  let approved = 0;
  let stages = [];
  let reachedApproval;
  const approvalReached = new Promise((resolve) => { reachedApproval = resolve; });
  let allowCall;
  const approvalGate = new Promise((resolve) => { allowCall = resolve; });
  let fixtureConfig;
  const createRpc = (file, directory, logger, options) => {
    const rpc = new Rpc(file, directory, logger, { ...options,
      args: [...options.args.slice(0, -3), "-c", "features.plugins=false", "-c", "features.apps=false", ...options.args.slice(-3)],
      env: { ...options.env, SYMPHONY_FAKE_MODEL_TOKEN: "fixture" } });
    const auxiliary = directory === runtime.root;
    return { notify: rpc.notify.bind(rpc), waitForTurn: rpc.waitForTurn.bind(rpc), interrupt: rpc.interrupt.bind(rpc), close: rpc.close.bind(rpc),
      async call(method, active, params, timeout) {
        if (method === "thread/start" && !auxiliary) {
          const disable = (entries) => Object.fromEntries(Object.keys(entries ?? {}).map((name) => [name, { enabled: false }]));
          params = { ...params, ephemeral: true, model: "gpt-5.4", modelProvider: "symphony_fixture", config: { ...params.config,
            // The final review must disable these integrations itself.
            ...(params.approvalPolicy === "never" ? {} : {
              mcp_servers: disableMcpServers(fixtureConfig?.mcp_servers), plugins: disable(fixtureConfig?.plugins) }),
            model_providers: { symphony_fixture: { name: "Fixture", base_url: `http://127.0.0.1:${server.address().port}/v1`,
              wire_api: "responses", env_key: "SYMPHONY_FAKE_MODEL_TOKEN", requires_openai_auth: false } } } };
        }
        if (method === "config/batchWrite") { simulatedTrust = true; return {}; }
        let result;
        try { result = await rpc.call(method, active, params, timeout); }
        catch (error) { throw new Error(`${auxiliary ? "auxiliary" : "primary"} ${method}: ${error.message}`); }
        if (method === "config/read") { fixtureConfig = result.config; }
        if (method === "mcpServerStatus/list") {
          for (const server of result.data) {
            assert.equal(server.runtimeStatus, "disabled");
            assert.equal(Object.keys(server.tools).length, 0);
          }
        }
        if (method === "hooks/list" && params.cwds && result.data.flatMap((entry) => entry.hooks)
          .some((hook) => hook.enabled && ["trusted", "managed"].includes(hook.trustStatus) && hook.eventName === "sessionStart")) {
          throw new Error("A trusted external SessionStart hook prevents an isolated test");
        }
        if (method === "hooks/list" && params.threadId && simulatedTrust) {
          for (const entry of result.data) for (const hook of entry.hooks) {
            if (hook.source === "sessionFlags") { hook.trustStatus = "trusted"; }
          }
        }
        return result;
      } };
  };
  const running = runSdlcSession(executable, cwd, "fixture issue", signal, () => {}, {
    runtime, onThread: async (_id, stage) => { stages.push(stage); }, onNativeQuestion: async () => ({}),
    onHookApproval: async () => true,
    onHookApproved: async () => {}, onSpecApproved: async () => { approved++; },
    onQuestion: async (question) => { asked++; assert.equal(question.questions[0].id, "scope"); return { scope: "Yes" }; },
    onSpecApproval: async (spec, details) => { assert.equal(spec.featureId, "fixture-task");
      assert.match(details, /Approved scope/); reachedApproval(); return approvalGate; },
  }, createRpc);
  let assertionError;
  try {
    await Promise.race([approvalReached, running.then(() => { throw new Error("The task finished before specification approval"); })]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(requests, 3, "The model continued before specification approval");
    assert.deepEqual(stages, ["analysis"]);
  } catch (error) { assertionError = error; }
  finally { allowCall(true); }
  const outcome = await running;
  if (assertionError) { throw assertionError; }
  assert.equal(outcome.featureId, "fixture-task");
  assert.equal(asked, 1);
  assert.equal(approved, 1);
  assert.equal(requests, 5);
  assert.deepEqual(stages, ["analysis", "implementation"]);
  const {runFinalReview} = require("../dist/final-review");
  const result = await runFinalReview(executable, { runId:"fixture", review:{sha:"a".repeat(40),baseSha:"b".repeat(40),target:"main"},
    treeSha:"c".repeat(40), diff:"diff --git a/file b/file\n+ok", specification:"Approved scope" },
    undefined, AbortSignal.timeout(60_000), () => {}, createRpc);
  assert.equal(result.verdict,"PASS");
  assert.equal(requests,6);
  assert.deepEqual(reviewTools.filter(name => /exec_command|shell|spawn_agent|mcp__|web_search|request_permissions/.test(name)), []);
});
