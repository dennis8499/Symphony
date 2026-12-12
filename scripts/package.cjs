const fs = require("node:fs/promises");
const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const path = require("node:path");
const { fingerprint } = require("./package-inputs.cjs");

async function main() {
  const root = await fs.realpath(path.resolve(__dirname, ".."));
  const sourceDigest = await fingerprint(root);
  await new Promise((resolve, reject) => {
    const npm = process.env.npm_execpath;
    if (!npm) { reject(new Error("Run the package task through npm so its build tools are available.")); return; }
    const child = spawn(process.execPath, [npm, "run", "build"], { cwd: root, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Package build failed (${code}).`)));
  });
  if (await fingerprint(root) !== sourceDigest) throw new Error("Package inputs changed during the build; rebuild before packaging.");
  const dist = path.join(root, "dist");
  const stat = await fs.lstat(dist);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(dist) !== dist) {
    throw new Error("Build output must be a regular dist directory.");
  }
  const manifestFile = path.join(dist, "symphony-vsix-latest.json");
  const existing = await fs.readFile(manifestFile, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
  if (existing) {
    let prior;
    try { prior = JSON.parse(existing); } catch { throw new Error("Existing package record is not managed by Symphony."); }
    if (prior.generatedBy !== "symphony-package-v1") throw new Error("Existing package record is not managed by Symphony.");
  }
  const scratch = await fs.mkdtemp(path.join(dist, ".package-"));
  const stage = path.join(scratch, "extension");
  const files = [];
  const fileHashes = {};
  let outputFile;
  let recorded = false;
  const copy = async (relative) => {
    const source = path.join(root, relative);
    const info = await fs.lstat(source);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Invalid package file: ${relative}`);
    const target = path.join(stage, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(source, target, require("node:fs").constants.COPYFILE_EXCL);
    const name = relative.replace(/\\/g, "/");
    files.push(name);
    fileHashes[name] = createHash("sha256").update(await fs.readFile(target)).digest("hex");
  };
  try {
    const { verifyRuntimePayload } = require(path.join(dist, "runtime.js"));
    const payload = await verifyRuntimePayload(path.join(dist, "sdlc"));
    for (const file of ["package.json", "README.md", "LICENSE", "NOTICE", ".vscodeignore",
      "media/dashboard.css", "media/dashboard.js", "media/symphony.svg",
      "dist/wasm/symphony_core.js", "dist/wasm/symphony_core_bg.wasm"]) await copy(file);
    const sources = await fs.readdir(path.join(root, "src"), { withFileTypes: true });
    for (const source of sources) {
      if (source.isDirectory() || source.isSymbolicLink()) throw new Error("Review the packaging rules for nested host sources.");
      if (source.isFile() && source.name.endsWith(".ts")) await copy(`dist/${source.name.slice(0, -3)}.js`);
    }
    await copy("dist/sdlc/symphony-runtime-manifest.json");
    for (const name of Object.keys(payload.manifest.files).sort()) await copy(`dist/sdlc/${name}`);
    const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
    const name = `symphony-gitlab-${pkg.version}-${Date.now()}-${randomUUID().slice(0, 8)}.vsix`;
    const output = path.join(root, name);
    try { await fs.lstat(output); throw new Error("Package output already exists."); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    outputFile = output;
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(root, "node_modules", "@vscode", "vsce", "vsce"),
        "package", "--no-dependencies", "--allow-missing-repository", "--out", output],
        { cwd: stage, stdio: "inherit", windowsHide: true });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`VSIX packaging failed (${code}).`)));
    });
    const sha256 = createHash("sha256").update(await fs.readFile(output)).digest("hex");
    if (await fingerprint(root) !== sourceDigest) throw new Error("Package inputs changed while creating the VSIX.");
    for (const [file, expected] of Object.entries(fileHashes)) {
      if (createHash("sha256").update(await fs.readFile(path.join(root, file))).digest("hex") !== expected) {
        throw new Error(`Package output changed while creating the VSIX: ${file}`);
      }
    }
    const record = { generatedBy: "symphony-package-v1", schema: 2, file: name, sha256, runtimeDigest: payload.digest,
      sourceDigest, files: files.sort(), fileHashes };
    const next = path.join(scratch, "latest.json");
    await fs.writeFile(next, JSON.stringify(record, null, 2) + "\n", { flag: "wx" });
    await fs.rename(next, manifestFile);
    recorded = true;
    console.log(`Packaged ${name} (SHA-256 ${sha256}).`);
  } finally {
    if (outputFile && !recorded && path.dirname(outputFile) === root && path.basename(outputFile).startsWith("symphony-gitlab-")) {
      await fs.rm(outputFile, { force: true }).catch(() => {});
    }
    const actual = await fs.realpath(scratch).catch(() => "");
    if (actual && path.dirname(actual) === dist && path.basename(actual).startsWith(".package-")) {
      await fs.rm(actual, { recursive: true, force: true });
    }
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
