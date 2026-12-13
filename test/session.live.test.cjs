const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { makeTemp, removeTemp } = require("./fixtures/safe-temp.cjs");
const { findCodex, Rpc } = require("../dist/codex");
const { prepareSdlcRuntime } = require("../dist/runtime");
const { runSdlcSession } = require("../dist/sdlc-session");
const { disableMcpServers } = require("./fixtures/codex-isolation.cjs");

test("real Codex loads the isolated SDLC session and stops before an unapproved hook or model turn", {
  skip: process.env.SYMPHONY_TEST_REAL_SDLC !== "1" ? "Set SYMPHONY_TEST_REAL_SDLC=1 to use installed local tools" : false,
}, async (t) => {
  const parent = await makeTemp("symphony-session-live-");
  t.after(() => removeTemp(parent, "symphony-session-live-"));
  const cwd = path.join(parent, "repo");
  await fs.mkdir(cwd);
  const executable = await findCodex("");
  const runtime = await prepareSdlcRuntime(path.resolve(__dirname, "../dist/sdlc"), cwd, executable, {}, AbortSignal.timeout(120_000));
  for (const approve of [false, true]) {
    const signal = AbortSignal.timeout(60_000);
    let simulatedTrust = false;
    let untrusted;
    let prompted = false;
    let fixtureConfig;
    const createRpc = (file, directory, logger, options) => {
      const rpc = new Rpc(file, directory, logger, { ...options,
        args: [...options.args.slice(0, -3), "-c", "features.plugins=false", "-c", "features.apps=false", ...options.args.slice(-3)] });
      return {
        notify: rpc.notify.bind(rpc), waitForTurn: rpc.waitForTurn.bind(rpc), interrupt: rpc.interrupt.bind(rpc), close: rpc.close.bind(rpc),
        async call(method, active, params, timeout) {
          if (method === "turn/start") { throw new Error("Stopped before model turn"); }
          if (method === "thread/start") {
            const disable = (entries) => Object.fromEntries(Object.keys(entries ?? {}).map((name) => [name, { enabled: false }]));
            params = { ...params, ephemeral: true, config: { ...params.config,
              mcp_servers: disableMcpServers(fixtureConfig?.mcp_servers), plugins: disable(fixtureConfig?.plugins) } };
          }
          if (method === "config/batchWrite") {
            assert.ok(params.expectedVersion);
            assert.ok(approve && prompted && untrusted > 0);
            assert.equal(params.edits.length, untrusted);
            simulatedTrust = true;
            return {};
          }
          const result = await rpc.call(method, active, params, timeout);
          if (method === "config/read") { fixtureConfig = result.config; }
          if (method === "hooks/list" && params.cwds && result.data.flatMap((entry) => entry.hooks)
            .some((hook) => hook.enabled && ["trusted", "managed"].includes(hook.trustStatus) && hook.eventName === "sessionStart")) {
            throw new Error("A trusted external SessionStart hook prevents an isolated test");
          }
          if (method === "hooks/list" && params.threadId && !simulatedTrust) {
            const hooks = result.data.flatMap((entry) => entry.hooks).filter((hook) => hook.source === "sessionFlags");
            assert.equal(hooks.length, 4);
            untrusted = hooks.filter((hook) => !["trusted", "managed"].includes(hook.trustStatus)).length;
          }
          if (method === "hooks/list" && params.threadId && simulatedTrust) {
            for (const entry of result.data) for (const hook of entry.hooks) {
              if (hook.source === "sessionFlags") { hook.trustStatus = "trusted"; }
            }
          }
          return result;
        },
      };
    };
    await assert.rejects(runSdlcSession(executable, cwd, "fixture issue", signal, () => {}, {
      runtime, onThread: async () => {}, onNativeQuestion: async () => ({}),
      onQuestion: async () => { throw new Error("Unexpected question"); }, onHookApproval: async () => { prompted = true; return approve; },
      onHookApproved: async () => {}, onSpecApproval: async () => false, onSpecApproved: async () => {},
    }, createRpc), approve ? /Stopped before model turn/ : /SDLC hooks were not approved/);
    assert.equal(prompted, true);
    assert.equal(simulatedTrust, approve && untrusted > 0);
  }
});
