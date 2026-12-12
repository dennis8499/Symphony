const { ProfileLock } = require("../dist/storage");

(async () => {
  const lock = await ProfileLock.acquireEndpoint(JSON.parse(process.argv[2]));
  if (!lock) { throw new Error("Test endpoint is already in use"); }
  process.send({ ready: true });
  process.on("disconnect", () => { void lock.close().finally(() => process.exit()); });
})().catch((error) => { process.stderr.write(error.message); process.exitCode = 1; });
