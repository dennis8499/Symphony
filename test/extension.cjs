const assert = require("node:assert/strict");
const { writeFile } = require("node:fs/promises");
const path = require("node:path");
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
  assert.ok(commands.includes("symphony.dashboard"));
  assert.ok(commands.includes("symphony.markReady"));
  assert.ok(commands.includes("symphony.unmarkReady"));
  assert.ok(commands.includes("symphony.claimManagement"));
  assert.ok(commands.includes("symphony.checkManagement"));
  assert.ok(commands.includes("symphony.releaseManagement"));
  assert.ok(commands.includes("symphony.confirmRecovery"));
  assert.ok(commands.includes("symphony.answerInput"));
  assert.equal(commands.includes("symphony.configureMcp"), false);
  assert.ok(commands.includes("symphony.configureSdlcAgent"));
  assert.ok(commands.includes("symphony.sdlcDiagnostics"));
  const settings = extension.packageJSON.contributes.configuration.properties;
  assert.equal(settings["symphony.sdlc.pwshPath"].scope, "application");
  assert.equal(settings["symphony.sdlc.agentModels"].scope, "application");
  assert.equal(settings["symphony.sdlc.mcpServers"], undefined);
  const { ProfileLock } = require("../dist/storage");
  const storage = path.join(process.env.SYMPHONY_EXTENSION_TEST_PROFILE, "User", "globalStorage", "symphony-local.symphony-gitlab");
  const freeAtStartup = await ProfileLock.acquire(storage);
  assert.ok(freeAtStartup, "activation does not automatically claim management");
  await freeAtStartup.close();
  await vscode.commands.executeCommand("symphony.claimManagement");
  assert.equal(await ProfileLock.acquire(storage), undefined, "the command claims management");
  await vscode.commands.executeCommand("symphony.releaseManagement");
  const freeAfterRelease = await ProfileLock.acquire(storage);
  assert.ok(freeAfterRelease, "the command releases management");
  await freeAfterRelease.close();
  assert.ok(extension.packageJSON.contributes.viewsContainers.activitybar.some((view) => view.id === "symphony"));
  assert.ok(extension.packageJSON.contributes.views.symphony.some((view) => view.id === "symphony.issues"));
  const welcome = extension.packageJSON.contributes.viewsWelcome;
  for (const state of ["available", "other", "unknown", "waiting", "initializing"]) {
    assert.ok(welcome.some((entry) => entry.when.includes(`symphony.management == ${state}`)), `${state} has a distinct welcome state`);
  }
  assert.ok(welcome.some((entry) => entry.when.includes("symphony.recovering") && entry.contents.includes("symphony.confirmRecovery")));
  const { planTick } = require("../dist/core");
  assert.deepEqual(planTick([{ key: "4:10", ready: true, createdAt: "2026-01-01" }], true, undefined, 1), { stop: false, next: "4:10" });
  await vscode.commands.executeCommand("symphony.refresh");
  await vscode.commands.executeCommand("symphony.dashboard");
  await vscode.commands.executeCommand("symphony.dashboard");
  const dashboards = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs)
    .filter((tab) => tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("symphony.dashboard"));
  const deadline = Date.now() + 5000;
  while (dashboards().length === 0 && Date.now() < deadline) { await new Promise((resolve) => setTimeout(resolve, 50)); }
  assert.equal(dashboards().length, 1, "reopening the dashboard reuses the existing panel");
  await vscode.window.tabGroups.close(dashboards()[0]);
  await vscode.commands.executeCommand("symphony.dashboard");
  const reopenDeadline = Date.now() + 5000;
  while (dashboards().length === 0 && Date.now() < reopenDeadline) { await new Promise((resolve) => setTimeout(resolve, 50)); }
  assert.equal(dashboards().length, 1, "a closed dashboard can be opened again");
  await writeFile(process.env.SYMPHONY_EXTENSION_TEST_RESULT, "passed");
  console.log("PASS: VS Code activated Symphony, registered commands and ran its packaged Wasm scheduler.");
};
