const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { makeTemp, removeTemp } = require("./fixtures/safe-temp.cjs");
const { findCodex } = require("../dist/codex");
const { prepareSdlcRuntime, verifyAppliedRuntime } = require("../dist/runtime");
const { deliveryCheck } = require("../dist/delivery");

test("installed Codex and PowerShell prepare an isolated SDLC runtime", {
  skip: process.env.SYMPHONY_TEST_REAL_SDLC !== "1" ? "Set SYMPHONY_TEST_REAL_SDLC=1 to use installed local tools" : false,
}, async (t) => {
  const parent = await makeTemp("symphony-runtime-live-");
  t.after(() => removeTemp(parent, "symphony-runtime-live-"));
  const checkout = path.join(parent, "repo");
  await fs.mkdir(checkout);
  await fs.writeFile(path.join(checkout, "sdlc.config.json"), JSON.stringify({ review: { maxRounds: 4 } }));
  const executable = await findCodex("");
  const runtime = await prepareSdlcRuntime(path.resolve(__dirname, "../dist/sdlc"), checkout, executable,
    {}, AbortSignal.timeout(120_000));
  assert.equal(runtime.config.review.maxRounds, 4);
  assert.equal(JSON.parse(await fs.readFile(runtime.configFile, "utf8")).review.maxRounds, 4);
  assert.match(await fs.readFile(path.join(runtime.root, ".codex", "agents", "reviewer.toml"), "utf8"), /sandbox_mode = "workspace-write"/);
  assert.deepEqual((await fs.readdir(checkout)).sort(), ["sdlc.config.json"]);
  const docs = path.join(checkout, "bdd-docs", "fixture-task");
  await fs.mkdir(docs, { recursive: true });
  await fs.writeFile(path.join(docs, "spec.md"), "# Fixture\n\n## 交付 —— 2026-12-12\n殘留風險：無\n");
  await fs.writeFile(path.join(docs, "review.md"), "VERDICT: PASS\nSymphony-Run: fixture-run\n");
  await fs.mkdir(path.join(checkout, "test-results"));
  await fs.writeFile(path.join(checkout, "test-results", "junit.xml"), '<testsuites><testsuite name="fixture" /></testsuites>');
  await fs.writeFile(path.join(checkout, "test-results", "not-report.xml"), "<application />");
  const outcome = { status: "completed", featureId: "fixture-task", testResults: ["test-results/junit.xml"], summary: "ok", blockers: [] };
  await assert.rejects(deliveryCheck(checkout, runtime, { ...outcome, testResults: ["test-results/not-report.xml"] }, AbortSignal.timeout(30_000)), /TRX or JUnit/);
  // Match the portable runtime suite's opt-in allowance for slower PowerShell hosts.
  const checkSignal = () => AbortSignal.timeout(Number(process.env.SYMPHONY_TEST_POWERSHELL_TIMEOUT_MS || 30_000));
  const approved = await deliveryCheck(checkout, runtime, outcome, checkSignal(), "fixture-run");
  assert.equal(approved.reviewVerdict, "PASS");
  await fs.writeFile(path.join(docs, "review.md"), "VERDICT: FAIL\n");
  await assert.rejects(deliveryCheck(checkout, runtime, outcome, checkSignal()), /review-fail-without-must/);
  await fs.writeFile(path.join(docs, "review.md"), "VERDICT: FAIL\n1. [必修] fixture.ts:1 —— 已接受風險\n");
  await fs.writeFile(path.join(docs, "spec.md"), "# Fixture\n\n## 交付 —— 2026-12-12\n殘留風險：fixture.ts 仍需後續處理。\n");
  const failed = await deliveryCheck(checkout, runtime, outcome, checkSignal(), "fixture-run");
  assert.equal(failed.reviewVerdict, "FAIL");
  await verifyAppliedRuntime(runtime, checkout, AbortSignal.timeout(30_000));
  await fs.appendFile(path.join(runtime.root, ".codex", "agents", "reviewer.toml"), "\n# changed\n");
  await assert.rejects(verifyAppliedRuntime(runtime, checkout, AbortSignal.timeout(30_000)), /modified/);
});
