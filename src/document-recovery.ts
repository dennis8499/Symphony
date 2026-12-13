import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, unlink, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { checkoutIdentity, type Checkout, type Git } from "./git";

export interface DocumentOwner { runId: string; checkout: string; }
export type ConfirmOrphans = (files: string[]) => Promise<boolean>;
export const documentTemp = /^\.symphony-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;
export class InterruptedDocumentError extends Error {
  constructor() { super("發現尚未完成寫入的文件，保留上次儲存的版本。請確認先前的任務已停止再復原。"); }
}

// A cancelled tool request can outlive its RPC. Count it until the last file handle is closed.
const writers = new Map<string, number>();
const recovering = new Set<string>();
function key(checkout: string): string {
  const normalized = path.resolve(checkout);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
export async function documentWrite(checkout: string, action: () => Promise<void>): Promise<void> {
  const id = key(checkout);
  if (recovering.has(id)) { throw new InterruptedDocumentError(); }
  writers.set(id, (writers.get(id) ?? 0) + 1);
  try { await action(); }
  finally {
    const count = writers.get(id)! - 1;
    if (count) { writers.set(id, count); } else { writers.delete(id); }
  }
}

function relative(repo: string, file: string): string { return path.relative(repo, file).split(path.sep).join("/"); }
function journal(repo: string, file: string): string { return path.join(path.dirname(repo), path.basename(file) + ".json"); }
function fileId(stat: { dev: bigint; ino: bigint }): string { return `${stat.dev}:${stat.ino}`; }

// Keep provenance outside the checkout. A crash before the identity is synced requires manual consent.
export async function journalDocument(repo: string, file: string, target: string, handle: FileHandle, owner: DocumentOwner): Promise<string> {
  const record = { version: 1, ...owner, file: relative(repo, file), target: relative(repo, target),
    fileId: fileId(await handle.stat({ bigint: true })) };
  const entry = journal(repo, file);
  await writeFile(entry, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
  return entry;
}

async function optional(file: string) {
  return lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") { throw error; }
    return undefined;
  });
}

async function directory(folder: string): Promise<void> {
  const info = await lstat(folder);
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(folder, await realpath(folder))) {
    throw new Error("無法核對 SDLC 文件目錄，已保留原始檔案。");
  }
}

async function describe(repo: string, file: string, owner: DocumentOwner) {
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 1048576n ||
      path.relative(file, await realpath(file))) { throw new Error("無法核對暫存檔，已保留原始檔案。"); }
  const name = relative(repo, file);
  const digest = createHash("sha256").update(await readFile(file)).digest("hex");
  const id = fileId(stat);
  const entry = journal(repo, file);
  const info = await optional(entry);
  let target: string | undefined;
  if (info) {
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.size > 16384n) {
      throw new Error("無法核對文件寫入紀錄。");
    }
    const raw = await readFile(entry, "utf8");
    try {
      const data = JSON.parse(raw);
      if (data?.version === 1 && data.runId === owner.runId && data.checkout === owner.checkout &&
          data.file === name && data.fileId === id && stat.ino !== 0n && typeof data.target === "string" &&
          path.posix.dirname(data.target) === path.posix.dirname(name)) { target = data.target; }
    } catch { /* A torn journal cannot authorize a move. */ }
  }
  return { file: name, fileId: id, digest, target };
}

async function inventory(repo: string, owner: DocumentOwner) {
  const root = path.join(repo, "bdd-docs");
  const results: Awaited<ReturnType<typeof describe>>[] = [];
  let count = 0;
  async function walk(folder: string, depth: number): Promise<void> {
    if (depth > 64) { throw new Error("SDLC 文件路徑過深。"); }
    await directory(folder);
    for (const item of await readdir(folder, { withFileTypes: true })) {
      if (++count > 50000) { throw new Error("SDLC 文件數量超過檢查上限。"); }
      const file = path.join(folder, item.name);
      if (item.isSymbolicLink()) { throw new Error("無法核對含連結的 SDLC 文件目錄。"); }
      if (documentTemp.test(item.name)) {
        results.push(await describe(repo, file, owner));
      } else if (item.isDirectory()) { await walk(file, depth + 1); }
    }
  }
  if (await optional(root)) { await walk(root, 0); }
  return results.sort((a, b) => a.file.localeCompare(b.file));
}

/** Only called while the manager owns the manual recovery fence and the operator has confirmed shutdown. */
export async function recoverDocuments(checkout: Checkout, runId: string, git: Git, signal: AbortSignal,
  restoreSwap: () => Promise<void>, confirm?: ConfirmOrphans): Promise<void> {
  const id = key(checkout.path);
  if (writers.has(id) || recovering.has(id)) { throw new InterruptedDocumentError(); }
  recovering.add(id);
  try {
    const repo = await realpath(checkout.path);
    const owner = { runId, checkout: checkoutIdentity(checkout) };
    signal.throwIfAborted();
    await restoreSwap();
    const files = await inventory(repo, owner);
    if (!files.length) { return; }
    const checkTracking = async () => {
      if ((await git.trackedReports(checkout, files.map(item => item.file), signal)).size) {
        throw new Error("Git 已追蹤暫存檔，請先人工核對，未移動檔案。");
      }
    };
    await checkTracking();
    const legacy = files.filter(item => !item.target);
    if (legacy.length) {
      if (!await confirm?.(legacy.map(item => `${JSON.stringify(item.file)}  SHA-256 ${item.digest}`))) {
        throw new Error("未確認隔離來源不明的暫存檔，已保留原始檔案。");
      }
      if (JSON.stringify(await inventory(repo, owner)) !== JSON.stringify(files)) {
        throw new Error("暫存檔已變更，請重新確認。");
      }
      await checkTracking();
    }
    const root = path.join(path.dirname(repo), "sdlc-quarantine");
    await mkdir(root, { recursive: true });
    await directory(root);
    for (const item of files) {
      signal.throwIfAborted();
      const source = path.join(repo, item.file);
      const folder = await mkdtemp(path.join(root, "saved-"));
      const manifest = { version: 1, ...owner, ...item, confirmedLegacy: !item.target, savedAt: new Date().toISOString() };
      await writeFile(path.join(folder, "manifest.json"), JSON.stringify(manifest), { flag: "wx", mode: 0o600, flush: true });
      if (JSON.stringify(await describe(repo, source, owner)) !== JSON.stringify(item)) {
        throw new Error("暫存檔已變更，請重新確認。");
      }
      signal.throwIfAborted();
      await rename(source, path.join(folder, "document.tmp"));
      if (item.target) { await unlink(journal(repo, source)).catch(() => {}); }
    }
    if ((await inventory(repo, owner)).length) { throw new InterruptedDocumentError(); }
  } finally { recovering.delete(id); }
}
