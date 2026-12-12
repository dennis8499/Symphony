const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const path = require("node:path");
const { prepareRuntime } = require("../CodexSDLC/symphony/runtime.cjs");

async function verifyPrevious(root) {
  const manifest = JSON.parse(await fs.readFile(path.join(root, "symphony-runtime-manifest.json"), "utf8"));
  if (manifest.schema !== 1 || !manifest.files || typeof manifest.files !== "object" ||
      Array.isArray(manifest.files) || typeof manifest.workflowVersion !== "string") {
    throw new Error("Existing SDLC build output has no valid managed manifest.");
  }
  let count = 0;
  async function walk(directory, relative) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) throw new Error("Existing SDLC build output contains an unsupported file.");
      if (entry.isDirectory()) { await walk(path.join(directory, entry.name), name); continue; }
      if (name === "symphony-runtime-manifest.json") continue;
      const expected = manifest.files[name];
      const actual = crypto.createHash("sha256").update(await fs.readFile(path.join(directory, entry.name))).digest("hex");
      if (!/^[a-f0-9]{64}$/.test(expected ?? "") || actual !== expected) {
        throw new Error("Existing SDLC build output was modified; preserve it before rebuilding.");
      }
      count++;
    }
  }
  await walk(root, "");
  if (count !== Object.keys(manifest.files).length) throw new Error("Existing SDLC build output is incomplete; preserve it before rebuilding.");
}

async function main() {
  const workspace = await fs.realpath(path.resolve(__dirname, ".."));
  const dist = path.join(workspace, "dist");
  await fs.mkdir(dist, { recursive: true });
  const stat = await fs.lstat(dist);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(dist) !== dist) {
    throw new Error("The build output must be a real dist directory in this workspace.");
  }
  const scratch = await fs.mkdtemp(path.join(dist, ".sdlc-build-"));
  const staged = path.join(scratch, "runtime");
  const destination = path.join(dist, "sdlc");
  const previous = path.join(scratch, "previous");
  let movedPrevious = false;
  let keepScratch = false;
  try {
    await prepareRuntime(path.join(workspace, "CodexSDLC"), staged);
    let info;
    try { info = await fs.lstat(destination); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (info) {
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Existing SDLC build output is not a managed directory.");
      await verifyPrevious(destination);
      await fs.rename(destination, previous);
      movedPrevious = true;
    }
    try { await fs.rename(staged, destination); }
    catch (error) {
      if (movedPrevious) {
        try { await fs.rename(previous, destination); }
        catch { keepScratch = true; throw new Error(`Could not restore the previous SDLC build; it remains at ${previous}.`); }
      }
      throw error;
    }
    console.log("Staged CodexSDLC 5.3.1 for the Symphony extension.");
  } finally {
    if (!keepScratch) {
      const actual = await fs.realpath(scratch).catch(() => "");
      if (actual && path.dirname(actual) === dist && path.basename(actual).startsWith(".sdlc-build-")) {
        await fs.rm(actual, { recursive: true, force: true });
      }
    }
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
