import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { within } from "./git";
import { documentWrite, journalDocument, type DocumentOwner } from "./document-recovery";

export interface ApprovedSpec { featureId: string; digest: string; specLength: number; }

function documentParts(name: string): string[] {
  if (!name || name.length > 1000 || name.includes("\0") || path.isAbsolute(name) || /^[A-Za-z]:/.test(name)) {
    throw new Error("SDLC document paths must be inside bdd-docs.");
  }
  const parts = name.replace(/\\/g, "/").split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) { throw new Error("SDLC document paths must be inside bdd-docs."); }
  return parts;
}

async function documentRoot(checkout: string): Promise<string> {
  const repo = await realpath(checkout);
  const root = path.join(repo, "bdd-docs");
  await mkdir(root, { recursive: true });
  const info = await lstat(root);
  const actual = await realpath(root);
  if (!info.isDirectory() || info.isSymbolicLink() || !within(repo, actual)) { throw new Error("SDLC documents must be a regular directory."); }
  return actual;
}

const writing = new Set<string>();

/** The analysis turn may only write documents through this bounded interface. */
export async function writeSdlcDocument(checkout: string, name: string, content: string, signal?: AbortSignal, owner?: DocumentOwner): Promise<void> {
  return documentWrite(checkout, () => saveDocument(checkout, name, content, signal, owner));
}

async function saveDocument(checkout: string, name: string, content: string, signal?: AbortSignal, owner?: DocumentOwner): Promise<void> {
  if (typeof content !== "string" || Buffer.byteLength(content) > 1024 * 1024) { throw new Error("SDLC document is too large."); }
  const parts = documentParts(name);
  const root = await documentRoot(checkout);
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    const next = path.join(parent, part);
    await mkdir(next, { recursive: false }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") { throw error; } });
    const info = await lstat(next);
    const actual = await realpath(next);
    if (!info.isDirectory() || info.isSymbolicLink() || !within(root, actual)) { throw new Error("SDLC documents cannot contain links."); }
    parent = actual;
  }
  const file = path.join(parent, parts.at(-1)!);
  const key = process.platform === "win32" ? file.toLowerCase() : file;
  if (writing.has(key)) { throw new Error("同一份 SDLC 文件正在寫入，請稍後再試。"); }
  writing.add(key);
  try {
    signal?.throwIfAborted();
    await replaceDocument(path.dirname(root), parent, file, content, signal, owner);
  } finally { writing.delete(key); }
}

async function replaceDocument(repo: string, parent: string, file: string, content: string, signal?: AbortSignal, owner?: DocumentOwner): Promise<void> {
  const old = await lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") { return undefined; } throw error; });
  if (old && (!old.isFile() || old.isSymbolicLink())) { throw new Error("SDLC documents must be regular files."); }
  const baseline = old && await readFile(file);
  const temp = path.join(parent, `.symphony-${randomUUID()}.tmp`);
  const handle = await open(temp, "wx", 0o600);
  let journal: string | undefined;
  let renamed = false;
  try {
    try {
      if (owner) { journal = await journalDocument(repo, temp, file, handle, owner); }
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally { await handle.close(); }
    const now = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") { throw error; }
      return undefined;
    });
    if (await realpath(parent) !== parent || (now ? !now.isFile() || now.isSymbolicLink() ||
      !baseline?.equals(await readFile(file)) : baseline !== undefined)) {
      throw new Error("SDLC document changed during writing; the current file was preserved.");
    }
    signal?.throwIfAborted();
    await rename(temp, file);
    renamed = true;
  } finally {
    const removed = renamed || await unlink(temp).then(() => true, () => false);
    if (removed && journal) { await unlink(journal).catch(() => {}); }
  }
}

/** Bind all existing specification text; only a new dated delivery section may be appended. */
export async function specForApproval(checkout: string, featureId: string, baseline?: ApprovedSpec): Promise<{ approval: ApprovedSpec; details: string }> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(featureId) || featureId.length > 100) { throw new Error("Invalid SDLC feature identifier."); }
  const root = await documentRoot(checkout);
  const folder = path.join(root, featureId);
  const info = await lstat(folder);
  const actual = await realpath(folder);
  if (!info.isDirectory() || info.isSymbolicLink() || !within(root, actual)) { throw new Error("Invalid SDLC feature directory."); }
  const read = async (name: string, required: boolean): Promise<string> => {
    const file = path.join(actual, name);
    const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT" && !required) { return undefined; } throw error; });
    if (!stat) { return ""; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024 || !within(actual, await realpath(file))) {
      throw new Error("SDLC specification must be a regular file.");
    }
    return readFile(file, "utf8");
  };
  const spec = (await read("spec.md", true)).replace(/\r\n/g, "\n");
  const model = (await read("data-model.md", false)).replace(/\r\n/g, "\n");
  if (!spec.trim()) { throw new Error("The SDLC specification is empty."); }
  let approvedText = spec;
  if (baseline) {
    if (baseline.featureId !== featureId || !Number.isSafeInteger(baseline.specLength) || baseline.specLength < 1 || baseline.specLength > spec.length) {
      throw new Error("The approved SDLC specification is unavailable or has changed.");
    }
    approvedText = spec.slice(0, baseline.specLength);
    const suffix = spec.slice(baseline.specLength);
    if (suffix) {
      const delivery = /^(?:\n*##[ \t]+交付[ \t]+[—–-]{1,2}[ \t]*\d{4}[-/]\d{1,2}[-/]\d{1,2}[ \t]*(?:\n|$)(?:(?!^##[ \t])[\s\S])*)+$/m.exec(suffix);
      if (!delivery || delivery.index !== 0 || delivery[0].length !== suffix.length) {
        throw new Error("The approved SDLC specification changed; it must be confirmed again before review.");
      }
    }
  }
  const digest = createHash("sha256").update(JSON.stringify([featureId, approvedText, model])).digest("hex");
  return { approval: { featureId, digest, specLength: approvedText.length },
    details: `bdd-docs/${featureId}/spec.md\n\n${spec}${model ? `\n\nbdd-docs/${featureId}/data-model.md\n\n${model}` : ""}` };
}
