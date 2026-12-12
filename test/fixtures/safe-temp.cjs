const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

async function makeTemp(prefix) {
  const root = await fs.realpath(os.tmpdir());
  return fs.mkdtemp(path.join(root, prefix));
}

async function removeTemp(directory, prefix) {
  const root = await fs.realpath(os.tmpdir());
  const actual = await fs.realpath(directory).catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (!actual) return;
  const relative = path.relative(root, actual);
  if (!relative || relative.includes(path.sep) || path.isAbsolute(relative) || !relative.startsWith(prefix)) {
    throw new Error("Refusing to remove a test directory outside the intended temporary root.");
  }
  await fs.rm(actual, { recursive: true, force: true, maxRetries: 3 });
}

module.exports = { makeTemp, removeTemp };
