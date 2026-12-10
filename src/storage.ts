import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { tmpdir } from "node:os";
import type { Job } from "./core";
import type { Review } from "./git";
import type { GitLabUser, Group } from "./gitlab";
import type { Publication } from "./publish";

export interface Connection { url: string; user: GitLabUser; group: Group; enabled: boolean; revision?: string; }
export interface RunRecord { job: Job; review?: Review; mr?: Publication; }
export type Records = Record<string, RunRecord>;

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
      await mkdir(path.dirname(file), { recursive: true });
      const staged = `${file}.${randomUUID()}.tmp`;
      try { await writeFile(staged, json, { flag: "wx" }); await rename(staged, file); }
      finally { await unlink(staged).catch(() => {}); }
    });
    this.writes = saving.catch(() => {});
    return saving;
  }

  connection(): Promise<Connection | null> { return this.read(path.join(this.root, "connection.json"), null); }
  saveConnection(connection: Connection | null): Promise<void> { return this.write(path.join(this.root, "connection.json"), connection); }
  account(connection: Connection): string { return path.join(this.root, "accounts", accountKey(connection)); }
  records(connection: Connection): Promise<Records> { return this.read(path.join(this.account(connection), "runs.json"), {}); }
  saveRecords(connection: Connection, records: Records): Promise<void> { return this.write(path.join(this.account(connection), "runs.json"), records); }
}

export class ProfileLock {
  private constructor(private readonly server: Server) {}

  static async acquire(storageDirectory: string): Promise<ProfileLock | undefined> {
    await mkdir(storageDirectory, { recursive: true });
    const location = await realpath(storageDirectory);
    const windows = process.platform === "win32";
    const identity = windows ? location.toLowerCase() : location;
    const hash = createHash("sha256").update(identity).digest("hex").slice(0, 28);
    const pipe = windows ? `\\\\.\\pipe\\symphony-gitlab-${hash}` : path.join(tmpdir(), `symphony-gitlab-${hash}.sock`);
    const server = createServer((connection) => connection.destroy());
    return new Promise((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE" || error.code === "EACCES") { resolve(undefined); }
        else { reject(error); }
      });
      server.listen(pipe, () => resolve(new ProfileLock(server)));
      server.unref();
    });
  }

  async close(): Promise<void> { await new Promise<void>((resolve) => this.server.close(() => resolve())); }
}
