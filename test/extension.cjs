const assert = require("node:assert/strict");
const { writeFile } = require("node:fs/promises");
const vscode = require("vscode");

exports.run = async () => {
  const extension = vscode.extensions.getExtension("symphony-local.symphony-gitlab");
  assert.ok(extension, "Symphony is available to the desktop Extension Host");
  await extension.activate();
  assert.equal(extension.isActive, true);
  const commands = await vscode.commands.getCommands();
  assert.ok(commands.includes("symphony.connect"));
  assert.ok(commands.includes("symphony.review"));
  assert.ok(commands.includes("symphony.rebuild"));
  assert.ok(commands.includes("symphony.publish"));
  const { planTick } = require("../dist/core");
  assert.deepEqual(planTick([{ key: "4:10", ready: true, createdAt: "2026-01-01" }], true, undefined, 1), { stop: false, next: "4:10" });
  await vscode.commands.executeCommand("symphony.refresh");
  await writeFile(process.env.SYMPHONY_EXTENSION_TEST_RESULT, "passed");
  console.log("PASS: VS Code activated Symphony, registered commands and ran its packaged Wasm scheduler.");
};
