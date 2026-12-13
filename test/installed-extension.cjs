const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");

exports.run = async () => {
  const extension = vscode.extensions.getExtension("symphony-local.symphony-gitlab");
  assert.ok(extension, "The packaged Symphony extension is installed");
  const installedRoot = path.resolve(process.env.SYMPHONY_TEST_INSTALLED_EXTENSIONS);
  const relative = path.relative(installedRoot, extension.extensionUri.fsPath);
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative), "The installed VSIX is used instead of the development checkout");
  await extension.activate();
  const commands = await vscode.commands.getCommands();
  for (const name of ["answerInput", "configureSdlcAgent", "sdlcDiagnostics", "review", "publish", "confirmPublish", "reconcile"]) {
    assert.ok(commands.includes(`symphony.${name}`), `${name} is registered`);
  }
  const runtime = require(path.join(extension.extensionUri.fsPath, "dist", "runtime.js"));
  const payload = await runtime.verifyRuntimePayload(path.join(extension.extensionUri.fsPath, "dist", "sdlc"));
  assert.equal(payload.manifest.workflowVersion, "5.3.1");
  assert.ok(payload.manifest.files["AGENTS.md"]);
  assert.ok(payload.manifest.files[".codex/hooks.json"]);
  const core = require(path.join(extension.extensionUri.fsPath, "dist", "core.js"));
  assert.equal(core.transition(undefined, { type: "start" }).phase, "running");
  await fs.writeFile(process.env.SYMPHONY_TEST_INSTALLED_RESULT, "passed");
  console.log("PASS: installed VSIX activated, registered SDLC commands and verified its runtime and Wasm core.");
};
