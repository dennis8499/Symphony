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
  for (const name of ["start", "stop", "retry", "review", "publish", "confirmPublish", "reconcile",
    "task","dispatch","takeOver","capture","interrupt","workspaceSettings","projects","templates","checkCodex","filterReady",
    "worktrees","restoreTask","deleteTask","lineFeedback","reviewEncoding","convert","browse","terminal","changes","history","switchWorkspace",
    "selectExecutionRoot", "resetExecutionRoot"]) {
    assert.ok(commands.includes(`symphony.${name}`), `${name} is registered`);
  }
  for (const name of ["answerInput", "configureSdlcAgent", "sdlcDiagnostics", "requestRework", "storage", "configureMcp"]) {
    assert.equal(commands.includes("symphony." + name), false, name);
  }
  const settings = extension.packageJSON.contributes.configuration.properties;
  assert.deepEqual(Object.keys(settings).sort(), ["symphony.codexExecutable", "symphony.gitlabCaFile", "symphony.gitlabVerifyTls"]);
  assert.equal(settings["symphony.gitlabVerifyTls"].default, false);
  assert.equal(settings["symphony.gitlabVerifyTls"].scope, "application");
  const root = extension.extensionUri.fsPath;
  assert.equal(extension.packageJSON.version, "0.2.0");
  const files = await fs.readdir(path.join(root, "dist"));
  for(const name of ["core","agent","tasks","workbench","editor","workflow","encoding","vendor"])assert.ok(files.includes(name+".js"));
  for(const asset of ["studio.js","studio.css"])await fs.access(path.join(root,"media",asset));
  const flows=require(path.join(root,"dist","workflow.js"));
  const prefs=flows.defaults();
  flows.validate(prefs);
  assert.equal(flows.resolveWorkflow(prefs,{projectId:7,key:"7:1",iid:1,title:"中文",labels:[]},"team/a",undefined,"{{ issue.title }}").text,"中文");
  const encoding=require(path.join(root,"dist","encoding.js"));
  assert.equal(encoding.decode(encoding.encode("測試","cp950",false)).text,"測試");
  assert.ok(files.every(name => name.endsWith(".js") && !/wasm|symphony_core/i.test(name)), "only compiled host modules");
  assert.equal(files.some(name => /sdlc|final-review|runtime\.js|build-broker|delivery\.js|artifacts\.js/i.test(name)), false);
  const { workflowBody } = require(path.join(root, "dist", "codex.js"));
  const cwd = path.dirname(process.env.SYMPHONY_TEST_INSTALLED_RESULT);
  const bundled = await fs.readFile(path.join(root, "WORKFLOW.md"), "utf8");
  assert.match(bundled, /GitLab Issue 工作指引/);
  assert.equal(await workflowBody(cwd), bundled.trim());
  await assert.rejects(fs.access(path.join(cwd, "WORKFLOW.md")), {code: "ENOENT"});
  const core = require(path.join(extension.extensionUri.fsPath, "dist", "core.js"));
  assert.equal(core.transition(undefined, { type: "start" }).phase, "running");
  assert.deepEqual(core.planTick([{ key: "1:2", ready: true, createdAt: "2026" }], true, undefined, 1), { stop: false, next: "1:2" });
  assert.deepEqual(core.reconciliationProjects("team", [{ id: 7, path_with_namespace: "team/a" }]), [{ id: 7, path: "team/a" }]);
  await fs.writeFile(process.env.SYMPHONY_TEST_INSTALLED_RESULT, "passed");
  console.log("PASS: installed VSIX activated, verified its bundled workflow and TypeScript core.");
};
