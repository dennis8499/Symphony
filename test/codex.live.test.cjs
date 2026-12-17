const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { makeTemp, removeTemp } = require("./fixtures/safe-temp.cjs");
const { findCodex, Rpc, runCodex, workflowBody } = require("../dist/codex");

for (const interactive of [false, true])
  test(
    interactive
      ? "T60 native Codex streams two interactive turns with a loopback provider"
      : "T04 installed Codex completes one isolated turn with a loopback Responses provider",
    { timeout: 90000 },
    async (t) => {
      const cwd = await makeTemp("symphony-codex-live-");
      t.after(() => removeTemp(cwd, "symphony-codex-live-"));
      const requests = [];
      const server = http.createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        const item = {
          id: "msg_done",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: interactive && requests.length === 1 ? "[CONTINUE] more" : "ok",
              annotations: [],
            },
          ],
        };
        const emit = (type, data) =>
          response.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
        const metadata = { id: "resp_1", object: "response", created_at: 1 };
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        emit("response.created", { response: { ...metadata, status: "in_progress", output: [] } });
        emit("response.output_item.added", { output_index: 0, item: { ...item, content: [], status: "in_progress" } });
        emit("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: "ok" });
        emit("response.output_item.done", { output_index: 0, item });
        emit("response.completed", {
          response: {
            ...metadata,
            status: "completed",
            output: [item],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        });
        response.end();
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      t.after(() => {
        server.close();
        server.closeAllConnections();
      });
      process.env.SYMPHONY_FAKE_MODEL_KEY = "fixture";
      t.after(() => {
        delete process.env.SYMPHONY_FAKE_MODEL_KEY;
      });
      const call = Rpc.prototype.call;
      const methods = [];
      t.mock.method(Rpc.prototype, "call", async function (method, signal, params, timeout) {
        methods.push(method);
        if (interactive && method === "account/read") return { account: { type: "apiKey" } };
        if (method === "thread/start") {
          assert.equal(params.ephemeral, true);
          params = {
            ...params,
            model: "gpt-5.4",
            modelProvider: "symphony_fixture",
            config: {
              ...params.config,
              model_providers: {
                symphony_fixture: {
                  name: "Fixture",
                  base_url: "http://127.0.0.1:" + server.address().port + "/v1",
                  wire_api: "responses",
                  env_key: "SYMPHONY_FAKE_MODEL_KEY",
                  requires_openai_auth: false,
                },
              },
            },
          };
        }
        const result = await call.call(this, method, signal, params, timeout);
        if (method === "thread/start") {
          assert.equal(result.modelProvider, "symphony_fixture");
          assert.equal(result.sandbox.excludeTmpdirEnvVar, true);
          assert.equal(result.sandbox.excludeSlashTmp, true);
        }
        return result;
      });
      const prompt = (await workflowBody(cwd)) + "\nSymphony fixture issue #73";
      const { CodexSession } = require("../dist/agent");
      const { preset } = require("../dist/workflow");
      const data = { messages: [] };
      const agent = interactive
        ? new CodexSession(
            preset("restricted"),
            {
              skills: [
                {
                  name: "symphony-validation",
                  source: "library",
                  text: "---\nname: symphony-validation\ndescription: Validate this test\n---\nUse the fixture.",
                },
              ],
              turns: 2,
            },
            data,
            {
              event: (kind, text) => data.messages.push({ kind, text }),
              save: async () => {},
              verify: async () => {},
              identify: async () => {},
              usage: () => {},
              waiting: async () => {},
              changed: () => {},
            },
          )
        : undefined;
      await runCodex(
        await findCodex(process.env.SYMPHONY_CODEX_EXE || ""),
        cwd,
        prompt,
        AbortSignal.timeout(60000),
        () => {},
        agent,
      );
      assert.equal(methods.filter((m) => m === "thread/start").length, 1);
      assert.equal(methods.filter((m) => m === "turn/start").length, interactive ? 2 : 1);
      assert.equal(requests.length, interactive ? 2 : 1);
      if (interactive) {
        assert.equal(data.summary, "ok");
        assert.ok(data.messages.some((m) => m.kind === "assistant"));
      }
      assert.ok(requests[0].input.some((item) => item.content?.some((part) => part.text === prompt)));
      const names = requests[0].tools.map((tool) => tool.name || tool.type);
      assert.deepEqual(
        names.filter(
          (name) =>
            /^(mcp|spawn_agent|web_search|request_user_input|request_permissions)/.test(name) &&
            !(interactive && name === "request_user_input"),
        ),
        [],
      );
    },
  );

test("T61 before_run executes in an isolated Codex sandbox using UTF-8 PowerShell", { timeout: 60000 }, async (t) => {
  const cwd = await makeTemp("symphony-hook-live-");
  t.after(() => removeTemp(cwd, "symphony-hook-live-"));
  const { runHook } = require("../dist/agent");
  const { readFile } = require("node:fs/promises");
  const script = "Set-Content -LiteralPath './hook.txt' -Value '腳本檢查'";
  await runHook(
    await findCodex(process.env.SYMPHONY_CODEX_EXE || ""),
    cwd,
    { scripts: { before_run: script }, timeout: 20000 },
    "before_run",
    AbortSignal.timeout(45000),
  );
  assert.equal((await readFile(require("node:path").join(cwd, "hook.txt"), "utf8")).trim(), "腳本檢查");
});
