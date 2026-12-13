import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import path from "node:path";
import type { Job } from "./core";
import type { Review } from "./git";
import type { GitLabUser, Group } from "./gitlab";
import type { Publication } from "./publish";
import type { PreparedRuntime } from "./runtime";
import type { ApprovedSpec } from "./spec";
import type { LocalTestReports } from "./delivery";
import type { FinalVerdict } from "./final-review";

export interface Connection { url: string; user: GitLabUser; group: Group; enabled: boolean; revision?: string; }
export interface SdlcPending { groupId?: number; id: string; kind: "question" | "hooks" | "native" | "spec" | "mcp"; }
export interface SdlcState {
  runtime: PreparedRuntime; threadId?: string; pending?: SdlcPending; interruptedPending?: SdlcPending;
  stage?: "analysis" | "implementation"; approvedSpec?: ApprovedSpec; analysisThreadId?: string; legacyThreadId?: string; restartRequired?: boolean;
  mcpServers?: string[]; databaseMcpServers?: string[]; toolCatalogDigest?: string;
}
export interface ReviewEvidence {
  runId: string; reviewSha: string; specDigest: string; reviewDigest: string; reviewVerdict: "PASS" | "FAIL" | "UNKNOWN";
  version?: 2; treeSha?: string; baseSha?: string; target?: string;
  originalVerdict?: "PASS" | "FAIL" | "UNKNOWN"; finalReview?: FinalVerdict; finalDigest?: string;
}
export interface RunRecord {
  revision?: number; job: Job; review?: Review; mr?: Publication; sdlc?: SdlcState; deliveryWarnings?: string[];
  evidence?: ReviewEvidence; history?: { review: Review; evidence?: ReviewEvidence }[];
  publicationPending?: boolean;
  publicationRetryAt?: number;
  candidateRunId?: string;
  activeRework?: { checkout: string; sha: string };
  localTestReports?: LocalTestReports;
}
export type Records = Record<string, RunRecord>;
export type FinalReviewCheckpoint = { checkout: string; revision: number } & (
  { stage: "preparing" } |
  { stage: "saved"; review: Review; evidence: ReviewEvidence; warnings: string[] }
);
export interface RunGuard { id: string; account: string; issue: string; finalReviewCheckpoint?: FinalReviewCheckpoint; }
export interface ManagerInfo { id: string; }

export function accountKey(connection: Pick<Connection, "url" | "user">): string {
  return createHash("sha256").update(`${connection.url}\0${connection.user.id}`).digest("hex");
}

export class Store {
  private writes = Promise.resolve();
  constructor(readonly root: string) {}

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

  dispatchLease(): Promise<boolean> { return this.read(path.join(this.root, "dispatch-lease.json"), false); }
  saveDispatchLease(active: boolean): Promise<void> { return this.write(path.join(this.root, "dispatch-lease.json"), active); }
  connection(): Promise<Connection | null> { return this.read(path.join(this.root, "connection.json"), null); }
  saveConnection(connection: Connection | null): Promise<void> { return this.write(path.join(this.root, "connection.json"), connection); }
  accountDirectory(account: string): string {
    if (!/^[a-f0-9]{64}$/.test(account)) { throw new Error("Invalid Symphony account identity."); }
    return path.join(this.root, "accounts", account);
  }
  account(connection: Connection): string { return this.accountDirectory(accountKey(connection)); }
  records(connection: Connection): Promise<Records> { return this.read(path.join(this.account(connection), "runs.json"), {}); }
  saveRecords(connection: Connection, records: Records): Promise<void> { return this.write(path.join(this.account(connection), "runs.json"), records); }
  recordsForAccount(account: string): Promise<Records> {
    return this.read(path.join(this.accountDirectory(account), "runs.json"), {});
  }
  saveRecordsForAccount(account: string, records: Records): Promise<void> {
    return this.write(path.join(this.accountDirectory(account), "runs.json"), records);
  }
  async runGuard(): Promise<RunGuard | null> {
    const guard = await this.read<RunGuard | null>(path.join(this.root, "run-guard.json"), null);
    if (guard && (!/^[a-f0-9-]{36}$/.test(guard.id) || !/^[a-f0-9]{64}$/.test(guard.account) ||
      !/^\d+:\d+$/.test(guard.issue))) { throw new Error("Could not read Symphony local state."); }
    const checkpoint = guard?.finalReviewCheckpoint;
    if (checkpoint !== undefined && (!checkpoint || typeof checkpoint.checkout !== "string" ||
        !Number.isSafeInteger(checkpoint.revision) || checkpoint.revision < 0 ||
        (checkpoint.stage !== "preparing" && (checkpoint.stage !== "saved" || !checkpoint.review || !checkpoint.evidence ||
          !Array.isArray(checkpoint.warnings) || !checkpoint.warnings.every(warning => typeof warning === "string"))))) {
      throw new Error("無法讀取候選版本的復原紀錄，請先核對本機備份。");
    }
    return guard;
  }
  saveRunGuard(guard: RunGuard | null): Promise<void> { return this.write(path.join(this.root, "run-guard.json"), guard); }
  async managerInfo(): Promise<ManagerInfo | null> {
    const info = await this.read<ManagerInfo | null>(path.join(this.root, "manager.json"), null);
    if (info && !/^[a-f0-9-]{36}$/.test(info.id)) { throw new Error("Could not read Symphony local state."); }
    return info;
  }
  saveManagerInfo(info: ManagerInfo | null): Promise<void> { return this.write(path.join(this.root, "manager.json"), info); }
  approvedRuntime(): Promise<string | null> { return this.read(path.join(this.root, "approved-runtime.json"), null); }
  saveApprovedRuntime(digest: string): Promise<void> { return this.write(path.join(this.root, "approved-runtime.json"), digest); }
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
