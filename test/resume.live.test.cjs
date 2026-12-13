const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const { makeTemp, removeTemp } = require("./fixtures/safe-temp.cjs");
const path = require("node:path");
const { findCodex, Rpc, CodexShutdownUncertainError } = require("../dist/codex");
const { disableMcpServers } = require("./fixtures/codex-isolation.cjs");
const { childEnvironment } = require("../dist/process");
const { operatorTool } = require("../dist/interaction");

test("real Codex resumes a stopped thread and exposes the operator tool again", {
  skip: process.env.SYMPHONY_TEST_REAL_SDLC !== "1" ? "Set SYMPHONY_TEST_REAL_SDLC=1 to use installed local tools" : false,
}, async (t) => {
  const cwd = await makeTemp("symphony-resume-live-");
  let requests = 0;
  let firstOffered = false;
  let resumedOffered = false;
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) { chunks.push(chunk); }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests++;
    const offersOperator = (body.tools ?? []).some((tool) => tool.name === "symphony_ask_user");
    if (requests === 1) { firstOffered = offersOperator; }
    if (requests === 2) { resumedOffered = offersOperator; }
    const call = requests <= 2;
    const args = JSON.stringify({ questions: [{ id: "scope", header: "Scope", question: "Continue?", isSecret: false,
      options: [{ label: "Yes", description: "Continue" }, { label: "No", description: "Stop" }] }] });
    const item = call ? { id: `fc_${requests}`, type: "function_call", name: "symphony_ask_user", arguments: args,
      call_id: `call_${requests}`, status: "completed" } : { id: "msg_done", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "done", annotations: [] }] };
    const emit = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    emit("response.created", { response: { id: `response_${requests}`, object: "response", created_at: 1, status: "in_progress", output: [] } });
    if (call) {
      emit("response.output_item.added", { output_index: 0, item: { ...item, arguments: "", status: "in_progress" } });
      emit("response.function_call_arguments.delta", { item_id: item.id, output_index: 0, delta: args });
      emit("response.function_call_arguments.done", { item_id: item.id, output_index: 0, arguments: args });
    } else {
      emit("response.output_item.added", { output_index: 0, item: { ...item, content: [], status: "in_progress" } });
      emit("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: "done" });
    }
    emit("response.output_item.done", { output_index: 0, item });
    emit("response.completed", { response: { id: `response_${requests}`, object: "response", created_at: 1, status: "completed", output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const executable = await findCodex("");
  // Both processes need the same persistent thread, isolated from the operator's profile.
  const home = await makeTemp("symphony-resume-home-");
  const env = { ...childEnvironment(), CODEX_HOME: home, SYMPHONY_FAKE_MODEL_TOKEN: "fixture" };
  const args = ["-c", "features.hooks=false", "-c", "features.apps=false", "-c", "features.plugins=false", "-c", 'approval_policy="never"',
    "-c", 'history.persistence="none"', "app-server", "--listen", "stdio://"];
  const signal = AbortSignal.timeout(60_000);
  let threadId;
  let first;
  let second;
  async function startRpc(onRequest, activeSignal = signal) {
    const rpc = new Rpc(executable, cwd, () => {}, { args, env, onRequest });
    await rpc.call("initialize", activeSignal, { clientInfo: { name: "symphony_resume_test", version: "1" }, capabilities: { experimentalApi: true } });
    rpc.notify("initialized");
    return rpc;
  }
  t.after(async () => {
    await Promise.allSettled([first?.close(), second?.close()]);
    let cleanupError;
    let deleted = false;
    try {
      if (threadId) {
        const cleanupSignal = AbortSignal.timeout(120_000);
        const cleanup = await startRpc(undefined, cleanupSignal);
        let deletionError;
        try { await cleanup.call("thread/delete", cleanupSignal, { threadId }, 90_000); deleted = true; }
        catch (error) { deletionError = error; }
        try { await cleanup.close(); } catch (error) { if (!deletionError) { throw error; } }
        if (deletionError) { throw deletionError; }
      }
    } catch (error) { cleanupError = error; }
    finally {
      await new Promise((resolve) => server.close(resolve));
      await Promise.all([removeTemp(cwd, "symphony-resume-live-"), removeTemp(home, "symphony-resume-home-")]);
    }
    if (cleanupError) { throw new Error(`Could not complete temporary Codex thread cleanup ${threadId} (deleted=${deleted}): ${cleanupError.message}`); }
  });
  async function waitFor(promise, label) {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), 10_000); })]); }
    finally { clearTimeout(timer); }
  }
  async function step(label, promise) {
    if (process.env.SYMPHONY_TEST_DIAGNOSTICS === "1") { console.log(`Starting ${label}`); }
    try { const result = await promise; if (process.env.SYMPHONY_TEST_DIAGNOSTICS === "1") { console.log(`Completed ${label}`); } return result; }
    catch (error) { throw new Error(`${label}: ${error.message}`); }
  }
  let firstAsked;
  const firstQuestion = new Promise((resolve) => { firstAsked = resolve; });
  first = await step("first initialize", startRpc(async (_method, params) => { firstAsked(params); return new Promise(() => {}); }));
  const { config } = await step("config read", first.call("config/read", signal, { cwd, includeLayers: false }));
  const disable = (entries) => Object.fromEntries(Object.keys(entries ?? {}).map((name) => [name, { enabled: false }]));
  const threadConfig = { mcp_servers: disableMcpServers(config.mcp_servers), plugins: disable(config.plugins),
    features: { hooks: false, apps: false, plugins: false }, model_providers: { symphony_fixture: { name: "Fixture",
      base_url: `http://127.0.0.1:${port}/v1`, wire_api: "responses", env_key: "SYMPHONY_FAKE_MODEL_TOKEN", requires_openai_auth: false } } };
  const thread = await step("thread start", first.call("thread/start", signal, { cwd, ephemeral: false, sandbox: "workspace-write", approvalPolicy: "never",
    model: "gpt-5.4", modelProvider: "symphony_fixture", dynamicTools: [operatorTool], config: threadConfig }, 30_000));
  threadId = thread.thread.id;
  await step("first turn", first.call("turn/start", signal, { threadId, cwd, input: [{ type: "text", text: "Start fixture.", text_elements: [] }] }));
  const initial = await waitFor(firstQuestion, "No first question");
  assert.equal(initial.tool, "symphony_ask_user");
  try { await first.close(); } catch (error) { if (!(error instanceof CodexShutdownUncertainError)) { throw error; } }
  first = undefined;
  let secondAsked;
  const secondQuestion = new Promise((resolve) => { secondAsked = resolve; });
  second = await step("second initialize", startRpc(async (_method, params) => {
    secondAsked(params);
    return { success: true, contentItems: [{ type: "inputText", text: '{"answers":{"scope":{"answers":["Yes"]}}}' }] };
  }));
  const resumed = await step("thread resume", second.call("thread/resume", signal, { threadId, cwd, sandbox: "workspace-write", approvalPolicy: "never",
    model: "gpt-5.4", modelProvider: "symphony_fixture", config: threadConfig }, 30_000));
  assert.equal(resumed.thread.id, threadId);
  const turn = await step("resumed turn", second.call("turn/start", signal, { threadId, cwd,
    input: [{ type: "text", text: "Please ask the interrupted question again.", text_elements: [] }] }));
  const askedAgain = await waitFor(secondQuestion, "No renewed question");
  assert.equal(askedAgain.tool, "symphony_ask_user");
  assert.notEqual(askedAgain.callId, initial.callId);
  assert.equal((await second.waitForTurn(turn.turn.id, signal)).status, "completed");
  assert.equal(firstOffered, true);
  assert.equal(resumedOffered, true);
});
