import { createHash, randomUUID, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import path from "node:path";
import type { Secrets } from "./controller";
import type { Job } from "./core";
import type { Checkout, Review } from "./git";
import type { GitLabUser, Group } from "./gitlab";
import type { Publication } from "./publish";
export interface Connection { url: string; user: GitLabUser; group: Group; enabled: boolean; revision?: string; }
export interface RunRecord {
  revision?: number;
  target?: string;
  manual?: boolean;
  manualOnly?: boolean;
  projectPath?: string;
  groupId?: number;
  started?: number;
  tokens?: number;
  pushed?: boolean;
  mergedAt?: number;
  cleaned?: boolean;
  restored?: boolean;
  deleting?: boolean;
  hookPending?: boolean;
  legacy?: boolean;
  job: Job;
  checkout?: Checkout;
  review?: Review;
  history?: Review[];
  mr?: Publication;
  publicationPending?: boolean;
  publicationRetryAt?: number;
}
export type Records = Record<string, RunRecord>;
export interface SnapshotCheckpoint {
  checkout: string;
  revision: number;
  review?: Review;
}
export interface RunGuard { id: string; account: string; issue: string; snapshot?: SnapshotCheckpoint; }
export interface ManagerInfo { id: string; }

export interface WorkspaceStateStore {
  get<T>(key: string, defaultValue?: T): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

interface WorkspaceProfile {
  version: 1;
  connection: Connection | null;
}

interface WorkspaceScopeMap { version: 1; legacyWorkspace: string | null; }

const workspaceProfileKey = "symphony.workspaceProfile.v1";
const workspaceScopeMapFile = "workspace-scope.json";

export function accountKey(connection: Pick<Connection, "url" | "user">): string {
  return createHash("sha256").update(`${connection.url}\0${connection.user.id}`).digest("hex");
}

export class Store {
  private writes = Promise.resolve();
  // Locks span upgrades. Read v2 as a backup, never rewrite its task records.
  private guardWrites = Promise.resolve();
  private readonly stateRoot: string;
  private readonly profileKey: string;
  constructor(readonly root: string, private readonly workspaceState?: WorkspaceStateStore, workspaceId?: string) {
    this.stateRoot = path.join(root, "v3");
    this.profileKey = workspaceState && workspaceId ? `${workspaceProfileKey}.${workspaceId}` : workspaceProfileKey;
  }

  /** Keep the legacy profile attached to one workspace so existing worktrees stay in place. */
  static async openWorkspace(globalRoot: string, workspaceId: string, localFolder: boolean,
    workspaceState?: WorkspaceStateStore): Promise<Store> {
    if (!/^[a-f0-9]{24}$/.test(workspaceId)) { throw new Error("Invalid Symphony workspace identity."); }
    if (!localFolder) {
      try {
        const map = JSON.parse(await readFile(path.join(globalRoot, workspaceScopeMapFile), "utf8")) as WorkspaceScopeMap;
        if (map.version !== 1 || (map.legacyWorkspace !== null && !/^[a-f0-9]{24}$/.test(map.legacyWorkspace))) {
          throw new Error("Invalid workspace storage map.");
        }
        if (map.legacyWorkspace && map.legacyWorkspace !== workspaceId) {
          return new Store(path.join(globalRoot, "workspaces", workspaceId));
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") { throw new Error("Could not read Symphony workspace storage."); }
      }
      return new Store(globalRoot);
    }

    await mkdir(globalRoot, { recursive: true });
    const gate = await ProfileLock.acquire(globalRoot, "workspace-map");
    if (!gate) { throw new Error("Symphony workspace storage is being initialized. Retry in a moment."); }
    try {
      const mapPath = path.join(globalRoot, workspaceScopeMapFile);
      let map: WorkspaceScopeMap | undefined;
      try {
        map = JSON.parse(await readFile(mapPath, "utf8")) as WorkspaceScopeMap;
        if (map.version !== 1 || (map.legacyWorkspace !== null && !/^[a-f0-9]{24}$/.test(map.legacyWorkspace))) {
          throw new Error("Invalid workspace storage map.");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") { throw new Error("Could not read Symphony workspace storage."); }
      }

      if (!map) {
        const legacyFiles = [
          path.join(globalRoot, "manager.json"),
          path.join(globalRoot, "v3", "connection.json"),
          path.join(globalRoot, "v3", "accounts"),
          path.join(globalRoot, "v2", "connection.json"),
          path.join(globalRoot, "v2", "accounts"),
          path.join(globalRoot, "connection.json"),
        ];
        let hasLegacy = false;
        for (const file of legacyFiles) {
          try { await lstat(file); hasLegacy = true; break; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") { throw error; } }
        }
        let legacyWorkspace: string | null = null;
        if (hasLegacy) {
          const legacyOwner = await ProfileLock.acquire(globalRoot);
          if (!legacyOwner) {
            throw new Error("請先關閉仍在管理 Symphony 的舊視窗，再初始化資料夾工作區。");
          }
          await legacyOwner.close();
          legacyWorkspace = workspaceId;
        }
        map = { version: 1, legacyWorkspace };
        const staged = `${mapPath}.${randomUUID()}.tmp`;
        try {
          await writeFile(staged, JSON.stringify(map), { flag: "wx", flush: true });
          await rename(staged, mapPath);
        } finally { await unlink(staged).catch(() => {}); }
      }

      const storeRoot = map.legacyWorkspace === workspaceId
        ? globalRoot
        : path.join(globalRoot, "workspaces", workspaceId);
      return new Store(storeRoot, workspaceState, workspaceId);
    } finally { await gate.close(); }
  }

  private async read<T>(file: string, fallback: T): Promise<T> {
    try { return JSON.parse(await readFile(file, "utf8")) as T; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { return fallback; }
      throw new Error("Could not read Symphony local state.");
    }
  }

  private write(file: string, value: unknown): Promise<void> {
    const json = JSON.stringify(value);
    const saving = this.writes.then(async () => {
      const staged = `${file}.${randomUUID()}.tmp`;
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(staged, json, { flag: "wx", flush: true });
        await rename(staged, file);
      } finally { await unlink(staged).catch(() => {}); }
    });
    this.writes = saving.catch(() => {});
    return saving;
  }

  dispatchLease(): Promise<boolean> { return this.read(path.join(this.stateRoot, "dispatch-lease.json"), false); }
  saveDispatchLease(active: boolean): Promise<void> { return this.write(path.join(this.stateRoot, "dispatch-lease.json"), active); }
  async connection(): Promise<Connection | null> {
    const savedProfile = this.workspaceState?.get<WorkspaceProfile>(this.profileKey);
    if (savedProfile?.version === 1 && Object.hasOwn(savedProfile, "connection")) { return savedProfile.connection; }
    const current = await this.read<Connection | null | undefined>(path.join(this.stateRoot, "connection.json"), undefined);
    let previous = current;
    if (previous === undefined) {
      // Reuse the existing GitLab identity, never its automatic dispatch switch.
      const old = await this.read<Connection | null | undefined>(path.join(this.root, "v2", "connection.json"), undefined);
      previous = old === undefined ? await this.read<Connection | null>(path.join(this.root, "connection.json"), null) : old;
      if (previous) { previous = { ...previous, enabled: false }; }
    }
    if (this.workspaceState) {
      const profile: WorkspaceProfile = { version: 1, connection: previous ?? null };
      await this.workspaceState.update(this.profileKey, profile);
    }
    return previous ?? null;
  }
  async saveConnection(connection: Connection | null): Promise<void> {
    if (!this.workspaceState) { return this.write(path.join(this.stateRoot, "connection.json"), connection); }
    const profile: WorkspaceProfile = { version: 1, connection };
    await this.workspaceState.update(this.profileKey, profile);
  }
  accountDirectory(account: string): string {
    if (!/^[a-f0-9]{64}$/.test(account)) { throw new Error("Invalid Symphony account identity."); }
    return path.join(this.stateRoot, "accounts", account);
  }
  account(connection: Connection): string { return this.accountDirectory(accountKey(connection)); }
  records(connection: Connection): Promise<Records> { return this.recordsForAccount(accountKey(connection)); }
  saveRecords(connection: Connection, records: Records): Promise<void> { return this.write(path.join(this.account(connection), "runs.json"), records); }
  async recordsForAccount(account: string): Promise<Records> {
    const current = await this.read<Records | undefined>(path.join(this.accountDirectory(account), "runs.json"), undefined);
    if (current) return current;
    const old = await this.read<Records>(path.join(this.root, "v2", "accounts", account, "runs.json"), {});
    for (const record of Object.values(old)) {
      record.legacy = true;
      if (["queued","retryWaiting"].includes(record.job.phase)) record.job.phase = "paused";
    }
    return old;
  }
  saveRecordsForAccount(account: string, records: Records): Promise<void> {
    return this.write(path.join(this.accountDirectory(account), "runs.json"), records);
  }
  async runGuards(): Promise<RunGuard[]> {
    const saved = await this.read<RunGuard[] | undefined>(path.join(this.stateRoot,"guards.json"), undefined);
    const old = saved ? null : await this.read<RunGuard | null>(path.join(this.root,"v2","run-guard.json"), null);
    const guards = saved ?? (old ? [old] : []);
    for (const g of guards) {
      if (!g || !/^[a-f0-9-]{36}$/.test(g.id) || !/^[a-f0-9]{64}$/.test(g.account) || !/^\d+:\d+$/.test(g.issue) ||
          (g.snapshot !== undefined && (!g.snapshot || typeof g.snapshot.checkout !== "string" ||
          !Number.isSafeInteger(g.snapshot.revision) || g.snapshot.revision < 0))) throw new Error("無法讀取任務復原紀錄。");
    }
    return guards;
  }
  async runGuard(): Promise<RunGuard | null> { return (await this.runGuards())[0] ?? null; }
  saveRunGuard(guard: RunGuard | null, completedId?: string): Promise<void> {
    const saving = this.guardWrites.then(async () => {
      const guards = (await this.runGuards()).filter(g => g.id !== (guard?.id ?? completedId));
      if (guard) guards.push(guard);
      await this.write(path.join(this.stateRoot,"guards.json"), guard || completedId ? guards : []);
    });
    this.guardWrites = saving.catch(() => {});
    return saving;
  }

  private key?: Promise<Buffer>;
  private encryptionKey(secrets: Secrets, create: boolean): Promise<Buffer> {
    this.key ??= (async () => {
      const name = "symphony.encryption.v3";
      let raw = await secrets.get(name);
      if (!raw && create) { raw = randomBytes(32).toString("base64"); await secrets.store(name, raw); }
      if (!raw || Buffer.from(raw,"base64").length !== 32) throw new Error("找不到本機加密金鑰。請還原 VS Code 設定檔。");
      return Buffer.from(raw,"base64");
    })().catch(error => { this.key = undefined; throw error; });
    return this.key;
  }
  private privatePath(connection: Connection, key: string) {
    if (!/^(settings-\d+(?:-[a-f0-9]{24})?|task-\d+-\d+)$/.test(key)) throw new Error("無效的儲存識別碼。");
    return path.join(this.account(connection), key + ".enc");
  }
  async loadPrivate<T>(secrets: Secrets, c: Connection, name: string, fallback: T, fallbackNames: string[] = []): Promise<T> {
    const readEntry = async (entryName: string): Promise<string | undefined> => {
      const saved = entryName.startsWith("settings-")
        ? this.workspaceState?.get<string>(`symphony.private.${entryName}`) : undefined;
      if (saved !== undefined) { return saved; }
      return (await this.read<string | null>(this.privatePath(c, entryName), null)) ?? undefined;
    };
    let entry = await readEntry(name);
    let storedName = name;
    if (entry === undefined) {
      for (const oldName of fallbackNames) {
        entry = await readEntry(oldName);
        if (entry !== undefined) { storedName = oldName; break; }
      }
    }
    if (entry !== undefined && storedName === name && name.startsWith("settings-") && this.workspaceState) {
      await this.workspaceState.update(`symphony.private.${name}`, entry);
    }
    if (entry === undefined || entry === null) return fallback;
    const data = Buffer.from(entry,"base64");
    const d = createDecipheriv("aes-256-gcm",await this.encryptionKey(secrets,false),data.subarray(0,12));
    d.setAAD(Buffer.from(accountKey(c)+storedName));
    d.setAuthTag(data.subarray(12,28));
    const value = JSON.parse(Buffer.concat([d.update(data.subarray(28)),d.final()]).toString("utf8")) as T;
    if (storedName !== name && name.startsWith("settings-") && this.workspaceState) {
      await this.savePrivate(secrets, c, name, value);
      await this.workspaceState.update(`symphony.private.${storedName}`, undefined);
    }
    return value;
  }
  async savePrivate(secrets: Secrets,c: Connection,name: string,value: unknown) {
    const iv = randomBytes(12);
    const enc = createCipheriv("aes-256-gcm",await this.encryptionKey(secrets,true),iv);
    enc.setAAD(Buffer.from(accountKey(c)+name));
    const data = Buffer.concat([enc.update(JSON.stringify(value),"utf8"),enc.final()]);
    const entry = Buffer.concat([iv,enc.getAuthTag(),data]).toString("base64");
    if (name.startsWith("settings-") && this.workspaceState) {
      await this.workspaceState.update(`symphony.private.${name}`, entry);
    } else {
      await this.write(this.privatePath(c,name), entry);
    }
  }
  async deletePrivate(c: Connection,name: string) {
    if (name.startsWith("settings-") && this.workspaceState) {
      await this.workspaceState.update(`symphony.private.${name}`, undefined);
    }
    await unlink(this.privatePath(c,name)).catch(e => { if(e.code !== "ENOENT") throw e; });
  }
  async managerInfo(): Promise<ManagerInfo | null> {
    const info = await this.read<ManagerInfo | null>(path.join(this.root, "manager.json"), null);
    if (info && !/^[a-f0-9-]{36}$/.test(info.id)) { throw new Error("Could not read Symphony local state."); }
    return info;
  }
  saveManagerInfo(info: ManagerInfo | null): Promise<void> { return this.write(path.join(this.root, "manager.json"), info); }
}

export type ProfileEndpoint = string | { host: "127.0.0.1"; port: number };
const arbitrationPort = 19019;

export function profileEndpoint(identity: string, purpose: string, platform: string): ProfileEndpoint {
  const normalized = platform === "win32" ? identity.toLowerCase() : identity;
  const digest = createHash("sha256").update(normalized).digest();
  const hash = digest.toString("hex").slice(0, 28);
  if (platform === "win32") {
    const suffix = purpose === "owner" ? "" : `-${purpose}`;
    return `\\\\.\\pipe\\symphony-gitlab-${hash}${suffix}`;
  }
  if (purpose === "owner" || purpose === "handoff") {
    const owner = digest.readUInt32BE(0) % 40000;
    const gate = (owner + 1 + digest.readUInt32BE(4) % 39999) % 40000;
    return { host: "127.0.0.1", port: 20000 + (purpose === "owner" ? owner : gate) };
  }
  const control = createHash("sha256").update(`${normalized}\0${purpose}`).digest("hex").slice(0, 40);
  return path.posix.join("/tmp", `symphony-${control}.sock`);
}

export function profileCandidates(identity: string, purpose: string, platform: string): ProfileEndpoint[] {
  const first = profileEndpoint(identity, purpose, platform);
  if (typeof first === "string") { return [first]; }
  const endpoints: ProfileEndpoint[] = [first];
  const ports = new Set([first.port]);
  for (let index = 1; endpoints.length < 8; index++) {
    const hash = createHash("sha256").update(`${identity}\0${purpose}\0${index}`).digest();
    const port = 20000 + hash.readUInt32BE(0) % 40000;
    if (!ports.has(port)) { ports.add(port); endpoints.push({ host: "127.0.0.1", port }); }
  }
  return endpoints;
}

function lockSignature(identity: string, purpose: string): string {
  return `symphony-lock:${createHash("sha256").update(`${identity}\0${purpose}`).digest("hex")}`;
}

async function probeEndpoint(endpoint: Exclude<ProfileEndpoint, string>, signature: string): Promise<"free" | "same" | "other" | "unknown"> {
  return new Promise((resolve) => {
    const socket = createConnection(endpoint);
    let input = "";
    let done = false;
    const finish = (value: "free" | "same" | "other" | "unknown") => {
      if (!done) { done = true; socket.destroy(); resolve(value); }
    };
    socket.setTimeout(500, () => finish("unknown"));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED" ? "free" : "unknown"));
    socket.once("end", () => finish(input ? "other" : "unknown"));
    socket.on("data", (chunk: Buffer) => {
      input += chunk.toString("utf8");
      if (input.length > 256) { finish("other"); return; }
      const end = input.indexOf("\n");
      if (end >= 0) { finish(input.slice(0, end) === signature ? "same" : "other"); }
    });
  });
}

export async function profilePipe(storageDirectory: string, purpose = "owner"): Promise<ProfileEndpoint> {
  await mkdir(storageDirectory, { recursive: true });
  const location = await realpath(storageDirectory);
  return profileEndpoint(location, purpose, process.platform);
}

export class ProfileLock {
  private constructor(private readonly server: Server) {}

  static async acquire(storageDirectory: string, purpose = "owner"): Promise<ProfileLock | undefined> {
    await mkdir(storageDirectory, { recursive: true });
    return this.acquireIdentity(await realpath(storageDirectory), purpose, process.platform);
  }

  static async acquireIdentity(identity: string, purpose: string, platform: string): Promise<ProfileLock | undefined> {
    const candidates = profileCandidates(identity, purpose, platform);
    if (typeof candidates[0] === "string") { return this.acquireEndpoint(candidates[0]); }
    let arbitration: ProfileLock | undefined;
    for (let attempt = 0; attempt < 100 && !arbitration; attempt++) {
      arbitration = await this.acquireEndpoint({ host: "127.0.0.1", port: arbitrationPort });
      if (!arbitration) { await new Promise((resolve) => setTimeout(resolve, 20)); }
    }
    if (!arbitration) { throw new Error("本機管理協調通道被占用，請稍後再試。"); }
    try {
      const signature = lockSignature(identity, purpose);
      for (let attempt = 0; attempt < 8; attempt++) {
        let available: Exclude<ProfileEndpoint, string> | undefined;
        for (const candidate of candidates) {
          if (typeof candidate === "string") { continue; }
          const status = await probeEndpoint(candidate, signature);
          if (status === "same") { return undefined; }
          if (status === "unknown") { throw new Error("無法安全確認本機管理通道，請稍後再試。"); }
          if (status === "free" && !available) { available = candidate; }
        }
        if (!available) { throw new Error("本機管理通道已被占用，請稍後再試。"); }
        const lock = await this.acquireEndpoint(available, signature);
        if (lock) { return lock; }
      }
      throw new Error("無法取得本機管理通道，請稍後再試。");
    } finally { await arbitration.close(); }
  }

  static async present(storageDirectory: string, purpose = "owner"): Promise<boolean | undefined> {
    await mkdir(storageDirectory, { recursive: true });
    const identity = await realpath(storageDirectory);
    const candidates = profileCandidates(identity, purpose, process.platform);
    const first = candidates[0];
    if (typeof first === "string") {
      return new Promise((resolve) => {
        const socket = createConnection(first);
        let done = false;
        const finish = (value: boolean | undefined) => { if (!done) { done = true; socket.destroy(); resolve(value); } };
        socket.setTimeout(1500, () => finish(undefined));
        socket.once("connect", () => finish(true));
        socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOENT" ? false : undefined));
      });
    }
    const signature = lockSignature(identity, purpose);
    let uncertain = false;
    for (const candidate of candidates) {
      if (typeof candidate === "string") { continue; }
      const status = await probeEndpoint(candidate, signature);
      if (status === "same") { return true; }
      if (status === "unknown") { uncertain = true; }
    }
    return uncertain ? undefined : false;
  }

  static async acquireEndpoint(pipe: ProfileEndpoint, signature?: string): Promise<ProfileLock | undefined> {
    const server = createServer((connection) => {
      connection.on("error", () => {});
      if (signature) { connection.end(`${signature}\n`); } else { connection.destroy(); }
    });
    return new Promise((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE" || error.code === "EACCES") { resolve(undefined); }
        else { reject(error); }
      });
      if (typeof pipe === "string") { server.listen(pipe, () => resolve(new ProfileLock(server))); }
      else { server.listen(pipe, () => resolve(new ProfileLock(server))); }
      server.unref();
    });
  }

  async close(): Promise<void> { await new Promise<void>((resolve) => this.server.close(() => resolve())); }
}
