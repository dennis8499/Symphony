import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { inspectGeneration } from "./artifacts";
import { within } from "./git";

const generationId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
interface Candidate { project: string; id: string; bytes: number; digest: string; }
export interface StoragePreview {
  sessionId: string; versions: number; bytes: number; candidates: Candidate[];
}

async function checked(file: string, directory: boolean): Promise<boolean> {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile()) || await realpath(file) !== file) {
      throw new Error("本機儲存路徑異常，已停止清理。");
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { return false; }
    throw error;
  }
}

async function marker(file: string): Promise<string | undefined> {
  if (!await checked(file, false)) { return undefined; }
  const data = JSON.parse(await readFile(file, "utf8"));
  if (data.version !== 1 || typeof data.generation !== "string" || !generationId.test(data.generation)) {
    throw new Error("文件版本紀錄不完整，已停止清理。");
  }
  return data.generation;
}

async function references(account: string, project: string, docs: string): Promise<Set<string>> {
  const current = await marker(path.join(docs, "current.json"));
  if (!current) { throw new Error("找不到目前文件版本，已停止清理。"); }
  const keep = new Set([current]);
  const work = path.join(account, "workspaces", project);
  if (await checked(work, true)) {
    // Scan every checkout, including previous default branches and archived workspaces.
    for (const item of await readdir(work, { withFileTypes: true })) {
      if (item.isSymbolicLink()) { throw new Error("工作目錄含有連結，已停止清理。"); }
      if (!item.isDirectory()) { continue; }
      const folder = path.join(work, item.name);
      await checked(folder, true);
      const saved = await marker(path.join(folder, "sdlc-documents.json"));
      if (saved) { keep.add(saved); }
    }
  }
  return keep;
}

export async function storagePreview(root: string, sessionId: string): Promise<StoragePreview> {
  const result: StoragePreview = { sessionId, versions: 0, bytes: 0, candidates: [] };
  const account = await realpath(root);
  const projects = path.join(account, "projects");
  if (!await checked(projects, true)) { return result; }
  for (const project of (await readdir(projects)).sort()) {
    if (!/^[1-9]\d*$/.test(project)) { continue; }
    const docs = path.join(projects, project, "sdlc");
    const versions = path.join(docs, "versions");
    if (!await checked(docs, true) || !await checked(versions, true)) { continue; }
    const keep = await references(account, project, docs);
    for (const id of (await readdir(versions)).sort()) {
      if (!generationId.test(id)) { continue; }
      const dir = path.join(versions, id);
      if (!await checked(dir, true)) { continue; }
      const { bytes, digest } = await inspectGeneration(dir);
      result.versions++;
      result.bytes += bytes;
      if (keep.has(id) || !await checked(dir + ".json", false)) { continue; }
      const recorded = JSON.parse(await readFile(dir + ".json", "utf8"));
      if (recorded.version === 1 && recorded.digest === digest) { result.candidates.push({ project, id, bytes, digest }); }
    }
  }
  return result;
}

export async function cleanStorage(root: string, preview: StoragePreview, signal: AbortSignal,
  trash: (file: string) => PromiseLike<void>): Promise<void> {
  const account = await realpath(root);
  const current = await storagePreview(account, preview.sessionId);
  if (JSON.stringify(current) !== JSON.stringify(preview)) { throw new Error("文件版本已變更，請重新預覽。"); }
  for (const { project, id, digest } of current.candidates) {
    const docs = path.join(account, "projects", project, "sdlc");
    const dir = path.join(docs, "versions", id);
    if (!within(account, dir) || !await checked(dir, true) || !await checked(dir + ".json", false) ||
      (await references(account, project, docs)).has(id) || (await inspectGeneration(dir)).digest !== digest) {
      throw new Error("文件版本已變更，請重新預覽。");
    }
    signal.throwIfAborted();
    await trash(dir);
    await trash(dir + ".json");
  }
}
