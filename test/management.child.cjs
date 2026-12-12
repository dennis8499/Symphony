const { randomUUID } = require("node:crypto");
const { readFile, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { Controller } = require("../dist/controller");
const { Store } = require("../dist/storage");

const dir = process.argv[2];
const secretFile = path.join(dir, "test-secrets.json");
const values = async () => JSON.parse(await readFile(secretFile, "utf8").catch(() => "{}"));
const secrets = {
  get: async (key) => (await values())[key],
  store: async (key, value) => { const data = await values(); data[key] = value; await writeFile(secretFile, JSON.stringify(data)); },
  delete: async (key) => { const data = await values(); delete data[key]; await writeFile(secretFile, JSON.stringify(data)); },
};
const store = new Store(dir);
const app = new Controller(store, secrets, () => ({ codex: "", caFile: "" }), () => true, () => {}, () => {});
let finish;
let lastBusy;

process.on("message", async (message) => {
  try {
    let result;
    switch (message.action) {
      case "init": await app.init(); result = app.view(); break;
      case "claim":
        result = await app.claimManagement(message.mode, message.mode ? lastBusy : undefined);
        if (result.kind === "busy") { lastBusy = result; }
        break;
      case "status": result = { owner: app.view().owner, draining: app.view().draining, recovering: app.view().recovering }; break;
      case "start": {
        if (message.guard) { await store.saveRunGuard({ id: randomUUID(), account: "a".repeat(64), issue: "8:1" }); }
        const stop = new AbortController();
        const done = new Promise((resolve) => { finish = () => { app.session.active = undefined; resolve(); }; });
        app.session = { lifetime: new AbortController(), active: { key: "8:1", stop, done }, records: {},
          busyIssues: new Set(), labelUpdates: new Map() };
        stop.signal.addEventListener("abort", finish, { once: true });
        result = true;
        break;
      }
      case "finish": finish(); result = true; break;
      case "confirm": await app.confirmRecovery(); result = true; break;
      case "close": await app.close(); result = true; break;
      default: throw new Error("Unknown test action");
    }
    process.send({ id: message.id, result });
    if (message.action === "close") { process.disconnect(); }
  } catch (error) { process.send({ id: message.id, error: error.message }); }
});
