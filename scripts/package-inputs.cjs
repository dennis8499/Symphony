const fs = require("node:fs/promises");
const { createHash } = require("node:crypto");
const path = require("node:path");

const inputs = [
  "src", "core", ".cargo", "rust-toolchain", "rust-toolchain.toml", "tsconfig.json", "package.json", "package-lock.json",
  "README.md", "LICENSE", "NOTICE", ".vscodeignore", "media", "scripts/package.cjs", "scripts/package-inputs.cjs", "scripts/stage-sdlc.cjs",
  "CodexSDLC/AGENTS.md", "CodexSDLC/.codex/config.toml", "CodexSDLC/.codex/hooks.json", "CodexSDLC/.codex/agents",
  "CodexSDLC/.codex/bdd-workflow", "CodexSDLC/.codex/scripts", "CodexSDLC/.agents/skills",
  "CodexSDLC/symphony/runtime.cjs", "CodexSDLC/symphony/build-forward.ps1", "CodexSDLC/symphony/build-sandbox.ps1",
];

async function fingerprint(root, selected = inputs) {
  const digest = createHash("sha256");
  const optional = new Set([".cargo", "rust-toolchain", "rust-toolchain.toml"]);
  const walk = async (relative) => {
    if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).some((part) => !part || part === "." || part === "..")) {
      throw new Error("Invalid package input path.");
    }
    if (relative.replace(/\\/g, "/") === "core/target") return;
    const file = path.join(root, relative);
    const info = await fs.lstat(file).catch((error) => {
      if (error.code === "ENOENT" && optional.has(relative)) { digest.update(`missing:${relative}`); return undefined; }
      throw error;
    });
    if (!info) return;
    if (info.isSymbolicLink()) throw new Error(`Package input is a link: ${relative}`);
    if (info.isDirectory()) {
      for (const name of (await fs.readdir(file)).sort()) await walk(`${relative}/${name}`);
      return;
    }
    if (!info.isFile()) throw new Error(`Package input is not a regular file: ${relative}`);
    const name = Buffer.from(relative.replace(/\\/g, "/"));
    const content = await fs.readFile(file);
    digest.update(`${name.length}:${content.length}:`).update(name).update(content);
  };
  for (const relative of [...selected].sort()) await walk(relative);
  return digest.digest("hex");
}

async function verifyRecordedPackage(root, record, selected = inputs) {
  if (!record || record.generatedBy !== "symphony-package-v1" || record.schema !== 2 || typeof record.file !== "string" ||
    path.basename(record.file) !== record.file || !/^[a-f0-9]{64}$/.test(record.sha256 ?? "")) {
    throw new Error("Build a Symphony VSIX before running the installed extension test.");
  }
  const hash = async (file) => createHash("sha256").update(await fs.readFile(file)).digest("hex");
  const vsix = path.join(root, record.file);
  if (await hash(vsix) !== record.sha256) throw new Error("The packaged VSIX differs from the latest build record.");
  if (await fingerprint(root, selected) !== record.sourceDigest || !Array.isArray(record.files) || !record.fileHashes ||
    typeof record.fileHashes !== "object" || Object.keys(record.fileHashes).length !== record.files.length) {
    throw new Error("The packaged VSIX is stale; rebuild it before testing.");
  }
  for (const file of record.files) {
    if (typeof file !== "string" || path.isAbsolute(file) || file.split(/[\\/]/).some((part) => !part || part === "." || part === "..") ||
      !/^[a-f0-9]{64}$/.test(record.fileHashes[file] ?? "") || await hash(path.join(root, file)) !== record.fileHashes[file]) {
      throw new Error("The packaged VSIX is stale; rebuild it before testing.");
    }
  }
  return vsix;
}

module.exports = { fingerprint, verifyRecordedPackage };
