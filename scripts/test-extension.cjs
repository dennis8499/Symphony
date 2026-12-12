const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { spawn } = require("node:child_process");
const path = require("node:path");
const { tmpdir } = require("node:os");

async function main() {
  const root = path.resolve(__dirname, "..");
  const temp = await mkdtemp(path.join(tmpdir(), "symphony-vscode-test-"));
  try {
    const executable = process.env.SYMPHONY_CODE_EXE || (process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "Code.exe") : "code");
    const sentinel = path.join(temp, "passed.txt");
    const child = spawn(executable, ["--disable-extensions", "--skip-welcome", "--skip-release-notes",
      "--user-data-dir", path.join(temp, "profile"), "--extensions-dir", path.join(temp, "extensions"),
      "--extensionDevelopmentPath", root, "--extensionTestsPath", path.join(root, "test", "extension.cjs")],
    { stdio: "inherit", windowsHide: true, env: { ...process.env, SYMPHONY_EXTENSION_TEST_RESULT: sentinel,
      SYMPHONY_EXTENSION_TEST_PROFILE: path.join(temp, "profile") } });
    const timeout = setTimeout(() => child.kill(), 120_000);
    try {
      const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
      if (code !== 0) { throw new Error(`VS Code extension test exited with status ${code}.`); }
      if (await readFile(sentinel, "utf8").catch(() => "") !== "passed") { throw new Error("VS Code exited before running the extension tests."); }
    } finally { clearTimeout(timeout); }
  } finally { await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
