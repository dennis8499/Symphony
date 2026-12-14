const { mkdtemp, mkdir, readFile, realpath, rm, writeFile } = require("node:fs/promises");
const { spawn } = require("node:child_process");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { verifyRecordedPackage } = require("./package-inputs.cjs");

async function run(executable, args, env, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const collect = (chunk) => { output = (output + chunk.toString("utf8")).slice(-32_768); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => child.kill(), timeout);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`VS Code test exited with status ${code}.\n${output}`));
      else resolve(output);
    });
  });
}

async function main() {
  const workspace = path.resolve(__dirname, "..");
  let vsix;
  if (process.env.SYMPHONY_VSIX) {
    vsix = path.resolve(process.env.SYMPHONY_VSIX);
  } else {
    const record = JSON.parse(await readFile(path.join(workspace, "dist", "symphony-vsix-latest.json"), "utf8"));
    vsix = await verifyRecordedPackage(workspace, record);
  }
  const tempRoot = await realpath(tmpdir());
  const temporary = await mkdtemp(path.join(tempRoot, "symphony-vsix-test-"));
  try {
    const profile = path.join(temporary, "profile");
    const extensions = path.join(temporary, "extensions");
    const harness = path.join(temporary, "harness");
    const sentinel = path.join(temporary, "passed.txt");
    await mkdir(harness);
    await writeFile(path.join(harness, "package.json"), JSON.stringify({ name: "symphony-vsix-test-harness", publisher: "symphony-test",
      version: "0.0.1", engines: { vscode: "^1.100.0" }, main: "./index.cjs", activationEvents: ["*"] }));
    await writeFile(path.join(harness, "index.cjs"), "exports.activate = () => {};\n");
    const executable = process.env.SYMPHONY_CODE_EXE || (process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "Code.exe") : "code");
    const env = { ...process.env, SYMPHONY_TEST_INSTALLED_EXTENSIONS: extensions, SYMPHONY_TEST_INSTALLED_RESULT: sentinel };
    let installArgs = ["--user-data-dir", profile, "--extensions-dir", extensions, "--install-extension", vsix, "--force"];
    let installEnv = env;
    if (process.platform === "win32") {
      const installation = path.dirname(executable);
      const launcher = await readFile(path.join(installation, "bin", "code.cmd"), "utf8");
      const match = /"%~dp0\.\.\\([^"\r\n]*resources\\app\\out\\cli\.js)"/i.exec(launcher);
      if (!match) throw new Error("Could not locate the VS Code command-line entry point.");
      const cli = path.resolve(installation, match[1]);
      const relative = path.relative(installation, cli);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Invalid VS Code command-line entry point.");
      installArgs = [cli, ...installArgs];
      installEnv = { ...env, ELECTRON_RUN_AS_NODE: "1" };
    }
    await run(executable, installArgs, installEnv, 60_000);
    const output = await run(executable, ["--skip-welcome", "--skip-release-notes", "--user-data-dir", profile, "--extensions-dir", extensions,
      "--extensionDevelopmentPath", harness, "--extensionTestsPath", path.join(workspace, "test", "installed-extension.cjs")], env, 120_000);
    if (await readFile(sentinel, "utf8").catch(() => "") !== "passed") { throw new Error(`VS Code did not complete the installed VSIX test.\n${output}`); }
    console.log("PASS: installed VSIX activated and its bundled workflow and TypeScript core passed verification.");
  } finally {
    const actual = await realpath(temporary).catch(() => "");
    if (actual && path.dirname(actual) === tempRoot && path.basename(actual).startsWith("symphony-vsix-test-")) {
      await rm(actual, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
