const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { makeTemp, removeTemp } = require("./fixtures/safe-temp.cjs");
const { findCodex, Rpc } = require("../dist/codex");
const { codexConfigValue, disableMcpServers } = require("./fixtures/codex-isolation.cjs");

test("installed Codex can call an isolated mock MCP tool through app-server", {
  skip: process.env.SYMPHONY_TEST_REAL_SDLC !== "1" ? "Set SYMPHONY_TEST_REAL_SDLC=1 to use installed local tools" : false,
}, async (t) => {
  const cwd = await makeTemp("symphony-mcp-live-");
  const checkout = path.join(cwd, "checkout");
  await fs.mkdir(checkout);
  const executable = await findCodex("");
  const rpc = new Rpc(executable, cwd, () => {}, { args: ["-c", "features.hooks=false", "-c", "features.apps=false",
    "-c", "features.plugins=false", "-c", 'approval_policy="never"',
    "-c", `mcp_servers.symphony_test.command=${JSON.stringify(process.execPath)}`,
    "-c", `mcp_servers.symphony_test.args=[${JSON.stringify(path.resolve(__dirname, "fixtures/mock-mcp.cjs"))}]`,
    "app-server", "--listen", "stdio://"] });
  t.after(async () => { await rpc.close(); await removeTemp(cwd, "symphony-mcp-live-"); });
  const signal = AbortSignal.timeout(60_000);
  const call = async (method, params, timeout) => {
    try { return await rpc.call(method, signal, params, timeout); }
    catch (error) { throw new Error(`${method}: ${error.message}`); }
  };
  await call("initialize", { clientInfo: { name: "symphony_mcp_test", version: "1" }, capabilities: { experimentalApi: true } });
  rpc.notify("initialized");
  const { config } = await call("config/read", { cwd, includeLayers: false });
  const disable = (items) => Object.fromEntries(Object.keys(items ?? {}).map((name) => [name, { enabled: false }]));
  const thread = await call("thread/start", { cwd, ephemeral: true, sandbox: "workspace-write", approvalPolicy: "never",
    config: { features: { hooks: false, apps: false, plugins: false }, plugins: disable(config.plugins),
      mcp_servers: { ...disableMcpServers(config.mcp_servers), symphony_test: { ...codexConfigValue(config.mcp_servers.symphony_test), enabled: true, cwd: checkout } } } }, 30_000);
  assert.equal(thread.sandbox.type, "workspaceWrite");
  let server;
  for (let i = 0; i < 20; i++) {
    const status = await call("mcpServerStatus/list", { threadId: thread.thread.id, serverName: "symphony_test" });
    server = status.data.find((entry) => entry.name === "symphony_test");
    if (server?.tools?.inspect) { break; }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.ok(server?.tools?.inspect, "Mock server did not expose its test tool");
  const result = await call("mcpServer/tool/call", { threadId: thread.thread.id,
    server: "symphony_test", tool: "inspect", arguments: { scope: "one" } });
  assert.equal(result.content[0].text, "fixture:one");
  const location = await call("mcpServer/tool/call", { threadId: thread.thread.id,
    server: "symphony_test", tool: "inspect", arguments: { scope: "cwd" } });
  assert.equal(location.content[0].text, `fixture:${checkout}`);
});
