const { test } = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const net = require("node:net");
const assert = require("node:assert/strict");
const { makeTemp, removeTemp } = require("./fixtures/safe-temp.cjs");
const { findCodex, Rpc } = require("../dist/codex");
const { findPwsh, prepareSdlcRuntime } = require("../dist/runtime");
const { BuildBroker } = require("../dist/build-broker");

const isolatedRpc = (file, cwd, log, options) => new Rpc(file, cwd, log, { ...options,
  args: [...options.args.slice(0, -3), "-c", "features.plugins=false", "-c", "features.apps=false", ...options.args.slice(-3)] });

test("installed Codex enforces the sandbox used by the build broker", {
  skip: process.env.SYMPHONY_TEST_REAL_SDLC !== "1" ? "Set SYMPHONY_TEST_REAL_SDLC=1 to use installed local tools" : false,
  timeout: 90_000,
}, async (t) => {
  const parent = await makeTemp("symphony-sandbox-live-");
  t.after(() => removeTemp(parent, "symphony-sandbox-live-"));
  const checkout = path.join(parent, "repo");
  const runtimeRoot = path.join(parent, "runtime");
  await fs.mkdir(checkout);
  await fs.mkdir(runtimeRoot);
  const executable = await findCodex("");
  const pwsh = await findPwsh(process.env.SYMPHONY_TEST_PWSH_PATH ?? "", checkout, AbortSignal.timeout(20_000));
  const broker = await BuildBroker.start(executable, checkout, { root: runtimeRoot, pwsh, configFile: "" }, () => {}, isolatedRpc);
  await broker.close();
});

test("a real sandboxed build can use its temporary directory but cannot write outside the issue", {
  skip: process.env.SYMPHONY_TEST_REAL_SDLC !== "1" ? "Set SYMPHONY_TEST_REAL_SDLC=1 to use installed local tools" : false,
  timeout: 120_000,
}, async (t) => {
  const parent = await makeTemp("symphony-real-build-");
  t.after(() => removeTemp(parent, "symphony-real-build-"));
  const checkout = path.join(parent, "repo");
  await fs.mkdir(path.join(checkout, "src"), { recursive: true });
  await fs.mkdir(path.join(checkout, "bdd-docs", ".cache"), { recursive: true });
  await fs.writeFile(path.join(checkout, "src", "App.cs"), "class App {}\n");
  await fs.writeFile(path.join(checkout, "bdd-docs", ".cache", "index.json"), JSON.stringify({
    meta: { "build-tool": "dotnet", language: "csharp" }, commands: { build: "node fake-build.cjs" },
  }));
  await fs.writeFile(path.join(checkout, "fake-build.cjs"), `const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
if(process.argv[2]==='child'){fs.writeFileSync('child-started.txt','yes');setTimeout(()=>{try{fs.writeFileSync('late-write.txt','late')}catch{}},5000);}
else {
fs.writeFileSync(path.join(os.tmpdir(),'build-temp.txt'),'ok');
try {fs.writeFileSync(path.join(process.cwd(),'..','outside.txt'),'bad');process.exit(9);} catch {}
const child=require('node:child_process').spawn(process.execPath,[__filename,'child'],{detached:true,stdio:'ignore'});child.unref();
const deadline=Date.now()+5000, wait=new Int32Array(new SharedArrayBuffer(4));
while(!fs.existsSync('child-started.txt') && Date.now()<deadline) Atomics.wait(wait,0,0,50);
if(!fs.existsSync('child-started.txt')) process.exit(10);
fs.writeFileSync('build-ran.txt','ok');}`);
  const executable = await findCodex("");
  const signal = AbortSignal.timeout(60_000);
  const runtime = await prepareSdlcRuntime(path.resolve(__dirname, "../dist/sdlc"), checkout, executable,
    { pwshPath: process.env.SYMPHONY_TEST_PWSH_PATH ?? "" }, signal);
  const broker = await BuildBroker.start(executable, checkout, runtime, () => {}, isolatedRpc);
  broker.enableBuilds();
  try {
    const payload = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "apply_patch",
      tool_input: { command: "*** Begin Patch\n*** Update File: src/App.cs\n*** End Patch" } });
    const response = await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: broker.port });
      let content = "";
      socket.on("connect", () => socket.write(JSON.stringify({ token: broker.token, payload }) + "\n"));
      socket.on("data", (chunk) => { content += chunk; });
      socket.on("error", reject);
      socket.on("end", () => { try { resolve(JSON.parse(content)); } catch (error) { reject(error); } });
    });
    assert.equal(response.exit, 0, response.stderr);
    assert.equal(await fs.readFile(path.join(checkout, "build-ran.txt"), "utf8"), "ok");
    assert.equal(await fs.readFile(path.join(checkout, "child-started.txt"), "utf8"), "yes");
    await assert.rejects(fs.access(path.join(parent, "outside.txt")), { code: "ENOENT" });
    await new Promise((resolve) => setTimeout(resolve, 6500));
    await assert.rejects(fs.access(path.join(checkout, "late-write.txt")), { code: "ENOENT" });
  } finally { await broker.close(); }
});
