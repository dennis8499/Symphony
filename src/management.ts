import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { ProfileLock, profilePipe, Store } from "./storage";
import type { Secrets } from "./controller";

export type ManagementState = "initializing" | "available" | "owner" | "other" | "waiting" | "unknown";
export type TransferMode = "inspect" | "wait" | "stop";
export interface TransferExpectation { ownerId: string; activity: string; }
export interface TransferResult { kind: "acquired" | "released" | "busy" | "waiting" | "notOwner" | "changed";
  running?: boolean; publishing?: boolean; ownerId?: string; activity?: string; }

const secretKey = "symphony.management.control";
const maxMessage = 4096;

/** The profile lock, handover gate and control channel are deliberately separate. */
export class Management {
  private lock?: ProfileLock;
  private releasing?: Promise<void>;
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  private readonly id = randomUUID();
  private token = "";

  constructor(private readonly store: Store, private readonly secrets: Secrets,
    private readonly onTransfer: (mode: TransferMode | "status", activity?: string) => Promise<TransferResult>,
    private readonly onAcquired: () => Promise<void>, private readonly changed: () => void,
    private readonly lockIdentity = store.root) {}

  get owned(): boolean { return Boolean(this.lock); }
  get instanceId(): string { return this.id; }

  private async ensureServer(): Promise<void> {
    if (this.server) { return; }
    const pipe = await profilePipe(this.store.root, `control-${this.id}`);
    const server = createServer((socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
      socket.on("error", () => {});
      socket.setTimeout(60_000, () => socket.destroy());
      let input = "";
      socket.on("data", (data: Buffer) => {
        input += data.toString("utf8");
        if (Buffer.byteLength(input) > maxMessage) { socket.destroy(); return; }
        const end = input.indexOf("\n");
        if (end < 0) { return; }
        socket.removeAllListeners("data");
        let value: unknown;
        try { value = JSON.parse(input.slice(0, end)); } catch { socket.destroy(); return; }
        const request = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
        const provided = typeof request.token === "string" && /^[a-f0-9]{64}$/.test(request.token) ? Buffer.from(request.token, "hex") : Buffer.alloc(0);
        const expected = /^[a-f0-9]{64}$/.test(this.token) ? Buffer.from(this.token, "hex") : Buffer.alloc(0);
        const mode = request.mode;
        if (!this.owned || provided.length !== 32 || expected.length !== 32 || !timingSafeEqual(provided, expected) ||
          (mode !== "status" && mode !== "inspect" && mode !== "wait" && mode !== "stop")) { socket.destroy(); return; }
        if ((mode === "wait" || mode === "stop") && (request.ownerId !== this.id ||
          typeof request.activity !== "string" || !/^[a-f0-9-]{36}$/.test(request.activity))) {
          socket.end(`${JSON.stringify({ kind: "changed" })}\n`);
          return;
        }
        void this.onTransfer(mode, typeof request.activity === "string" ? request.activity : undefined)
          .then((result) => socket.end(`${JSON.stringify(result)}\n`), () => socket.destroy());
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      const ready = () => { server.removeListener("error", reject); resolve(); };
      if (typeof pipe === "string") { server.listen(pipe, ready); } else { server.listen(pipe, ready); }
    });
    server.on("error", () => {});
    server.unref();
    this.server = server;
  }

  private async request(mode: TransferMode | "status", expected?: TransferExpectation): Promise<TransferResult> {
    const info = await this.store.managerInfo();
    const token = await this.secrets.get(secretKey);
    if (!info || !token || !/^[a-f0-9]{64}$/.test(token)) { throw new Error("無法聯絡管理視窗。請重新載入或關閉該視窗後再試。"); }
    const pipe = await profilePipe(this.store.root, `control-${info.id}`);
    return new Promise<TransferResult>((resolve, reject) => {
      const socket = typeof pipe === "string" ? createConnection(pipe) : createConnection(pipe);
      let input = "";
      let settled = false;
      const finish = (error?: Error, value?: TransferResult) => {
        if (settled) { return; }
        settled = true;
        socket.destroy();
        if (error || !value) { reject(error ?? new Error("管理視窗未回應，請稍後再試。")); }
        else { resolve(value); }
      };
      socket.setTimeout(mode === "inspect" ? 60_000 : 5000, () => finish(new Error("管理視窗未回應，請稍後再試。")));
      socket.once("error", () => finish(new Error("無法聯絡管理視窗。請重新載入或關閉該視窗後再試。")));
      socket.once("end", () => finish());
      socket.once("connect", () => socket.write(`${JSON.stringify({ token, mode, ...expected })}\n`));
      socket.on("data", (data: Buffer) => {
        input += data.toString("utf8");
        if (Buffer.byteLength(input) > maxMessage) { finish(); return; }
        const end = input.indexOf("\n");
        if (end < 0) { return; }
        try {
          const value = JSON.parse(input.slice(0, end)) as TransferResult;
          if (!value || !["released", "busy", "waiting", "notOwner", "changed"].includes(value.kind) ||
            (value.running !== undefined && typeof value.running !== "boolean") ||
            (value.publishing !== undefined && typeof value.publishing !== "boolean") ||
            (value.ownerId !== undefined && !/^[a-f0-9-]{36}$/.test(value.ownerId)) ||
            (value.activity !== undefined && !/^[a-f0-9-]{36}$/.test(value.activity))) { finish(); return; }
          finish(undefined, value);
        } catch { finish(); }
      });
    });
  }

  private async pipePresent(): Promise<boolean | undefined> {
    return ProfileLock.present(this.lockIdentity);
  }

  async status(): Promise<ManagementState> {
    if (this.owned) { return "owner"; }
    try {
      const result = await this.request("status");
      if (result.kind === "busy" || result.kind === "released") { return "other"; }
      if (result.kind === "waiting") { return "waiting"; }
    } catch { /* A stale or inaccessible endpoint is not proof of another owner. */ }
    const present = await this.pipePresent();
    return present === false ? "available" : present === true ? "other" : "unknown";
  }

  async check(): Promise<TransferResult> {
    if (this.owned) { return { kind: "acquired" }; }
    try { return await this.request("status"); }
    catch (error) {
      const present = await this.pipePresent();
      if (present === false) { return { kind: "released" }; }
      if (present === true) { return { kind: "busy" }; }
      throw error;
    }
  }

  private async becomeOwner(lock: ProfileLock): Promise<void> {
    this.lock = lock;
    try {
      await this.ensureServer();
      this.token = randomBytes(32).toString("hex");
      await this.secrets.store(secretKey, this.token);
      await this.store.saveManagerInfo({ id: this.id });
      await this.onAcquired();
      this.changed();
    } catch (error) {
      await this.store.saveManagerInfo(null).catch(() => {});
      this.lock = undefined;
      await lock.close();
      throw error;
    }
  }

  async claim(mode: TransferMode = "inspect", expected?: TransferExpectation, awaitingRelease = false): Promise<TransferResult> {
    if (this.owned) { return { kind: "acquired" }; }
    let gate = await ProfileLock.acquire(this.lockIdentity, "handoff");
    // The outgoing owner can have dropped its owner pipe while still closing the handoff gate.
    const waiting = !gate && awaitingRelease && mode === "inspect";
    for (let attempt = 0; waiting && !gate && attempt < 40; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      gate = await ProfileLock.acquire(this.lockIdentity, "handoff");
    }
    if (!gate) { throw new Error("另一個視窗正在取得或釋放管理權，請稍後再試。"); }
    try {
      let lock = mode === "inspect" ? await ProfileLock.acquire(this.lockIdentity) : undefined;
      if (!lock && waiting) { return { kind: "changed" }; }
      if (!lock) {
        let result: TransferResult;
        try { result = await this.request(mode, expected); }
        catch (error) {
          const present = await this.pipePresent();
          if (present === true) {
            throw new Error("此資料夾已由另一個 Symphony 視窗管理。請在原視窗釋放管理權後再試。");
          }
          if (mode !== "inspect" && present === false) { return { kind: "waiting" }; }
          throw error;
        }
        if (result.kind !== "released") { return result; }
        if (mode !== "inspect") { return { kind: "waiting" }; }
        lock = await ProfileLock.acquire(this.lockIdentity);
        if (!lock) { throw new Error("管理權尚未釋放，請稍後再試。"); }
      }
      await this.becomeOwner(lock);
      return { kind: "acquired" };
    } finally { await gate.close(); }
  }

  async releaseOwned(beforeUnlock?: () => Promise<void>): Promise<void> {
    if (this.releasing) { return this.releasing; }
    const lock = this.lock;
    if (!lock) { return; }
    const releasing = (async () => {
      await this.store.saveManagerInfo(null);
      // Still holding the owner lock here. Never clear a lease after the next owner can start.
      try {
        await beforeUnlock?.();
        await lock.close();
      } catch (error) {
        await this.store.saveManagerInfo({ id: this.id });
        throw error;
      }
      if (this.lock === lock) { this.lock = undefined; }
      this.changed();
    })();
    this.releasing = releasing;
    try { await releasing; } finally { if (this.releasing === releasing) { this.releasing = undefined; } }
  }

  async withGate<T>(action: () => Promise<T>): Promise<T> {
    const gate = await ProfileLock.acquire(this.lockIdentity, "handoff");
    if (!gate) { throw new Error("另一個視窗正在取得或釋放管理權，請稍後再試。"); }
    try { return await action(); } finally { await gate.close(); }
  }

  async close(beforeUnlock?: () => Promise<void>): Promise<void> {
    if (this.lock) { await this.releaseOwned(beforeUnlock); }
    for (const socket of this.sockets) { socket.destroy(); }
    if (this.server) { await new Promise<void>((resolve) => this.server!.close(() => resolve())); this.server = undefined; }
  }
}
