import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { within } from "./git";
import { documentTemp, InterruptedDocumentError } from "./document-recovery";

type Files = Map<string, Buffer>;
type Hashes = Record<string, string>;
interface ProjectState { version: 1; generation: string; base: Hashes; }
interface CheckoutState { version: 1; generation: string; baseSha: string; }

const hash = (value: Buffer | undefined) => value === undefined ? undefined : createHash("sha256").update(value).digest("hex");

async function readJson<T>(file: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(file, "utf8")) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { return undefined; }
    throw new Error("Could not read local SDLC document state.");
  }
}

async function saveJson(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: "wx", flush: true });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }).catch(() => {}); }
}

async function scan(root: string): Promise<Files> {
  const files: Files = new Map();
  let rootInfo;
  try { rootInfo = await lstat(root); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { return files; }
    throw error;
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) { throw new Error("SDLC documents must be a regular directory."); }
  const names = new Set<string>();
  async function walk(folder: string, prefix: string): Promise<void> {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (documentTemp.test(entry.name)) { throw new InterruptedDocumentError(); }
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const file = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) { throw new Error(`SDLC documents cannot contain links: ${relative}`); }
      if (entry.isDirectory()) { await walk(file, relative); continue; }
      if (!entry.isFile()) { throw new Error(`SDLC documents contain an unsupported file: ${relative}`); }
      const folded = process.platform === "win32" ? relative.toLowerCase() : relative;
      if (names.has(folded)) { throw new Error(`SDLC documents contain duplicate paths: ${relative}`); }
      names.add(folded);
      files.set(relative, await readFile(file));
    }
  }
  await walk(root, "");
  return files;
}

function generationDigest(files: Files): string {
  const entries = [...files].map(([name, bytes]) => [name, hash(bytes)] as const);
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export async function inspectGeneration(dir: string): Promise<{ bytes: number; digest: string }> {
  const files = await scan(dir);
  return { bytes: [...files.values()].reduce((total, value) => total + value.length, 0), digest: generationDigest(files) };
}

function hashes(files: Files): Hashes {
  return Object.fromEntries([...files].map(([name, value]) => [name, hash(value)!]));
}

async function populate(root: string, files: Files): Promise<void> {
  await mkdir(root, { recursive: true });
  for (const [relative, data] of files) {
    const file = path.join(root, ...relative.split("/"));
    if (!within(root, file)) { throw new Error("Invalid SDLC document path."); }
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data, { flag: "wx" });
  }
}

/** A local, versioned project document store. No SDLC document is added to the review commit. */
export class LocalArtifacts {
  constructor(private readonly root: string) {}

  private async project(): Promise<string> {
    await mkdir(this.root, { recursive: true });
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink()) { throw new Error("Invalid SDLC project storage."); }
    return realpath(this.root);
  }

  private async state(project: string): Promise<ProjectState | undefined> {
    const state = await readJson<ProjectState>(path.join(project, "current.json"));
    if (state && (state.version !== 1 || !/^[a-f0-9-]{36}$/.test(state.generation) ||
      !state.base || typeof state.base !== "object" || Array.isArray(state.base))) {
      throw new Error("Could not read local SDLC document state.");
    }
    return state;
  }

  private async snapshot(project: string, files: Files, base: Hashes): Promise<ProjectState> {
    const generation = randomUUID();
    const versions = path.join(project, "versions");
    await mkdir(versions, { recursive: true });
    const dir = path.join(versions, generation);
    await populate(dir, files);
    // A detached digest distinguishes our immutable snapshots from legacy or edited directories.
    await saveJson(path.join(versions, `${generation}.json`), { version: 1, digest: generationDigest(files) });
    return { version: 1, generation, base };
  }

  private async version(project: string, generation: string): Promise<Files> {
    if (!/^[a-f0-9-]{36}$/.test(generation)) { throw new Error("Invalid SDLC document generation."); }
    const directory = path.join(project, "versions", generation);
    const info = await lstat(directory).catch(() => undefined);
    if (!info?.isDirectory() || info.isSymbolicLink() || !within(project, await realpath(directory))) {
      throw new Error("The saved SDLC document generation is unavailable; the checkout was preserved.");
    }
    return scan(directory);
  }

  private merge(base: Files, checkout: Files, current: Files): Files {
    const merged: Files = new Map();
    for (const name of new Set([...base.keys(), ...checkout.keys(), ...current.keys()])) {
      const original = base.get(name);
      const local = checkout.get(name);
      const latest = current.get(name);
      let selected: Buffer | undefined;
      if (hash(local) === hash(latest)) { selected = local; }
      else if (hash(local) === hash(original)) { selected = latest; }
      else if (hash(latest) === hash(original)) { selected = local; }
      else { throw new Error(`SDLC document conflict: ${name}`); }
      if (selected !== undefined) { merged.set(name, selected); }
    }
    return merged;
  }

  /** Restore the old directory if a process stopped during the directory swap. */
  async recoverSwap(parent: string, checkout: string): Promise<void> {
    const journal = path.join(parent, "sdlc-documents-transaction.json");
    const pending = await readJson<{ version: number; scratch: string }>(journal);
    if (!pending) { return; }
    if (pending.version !== 1 || !/^\.sdlc-docs-[A-Za-z0-9]+$/.test(pending.scratch)) {
      throw new Error("The interrupted SDLC document transaction is invalid; the checkout was preserved.");
    }
    const scratch = path.join(parent, pending.scratch);
    const info = await lstat(scratch).catch(() => undefined);
    if (!info?.isDirectory() || info.isSymbolicLink() || !within(parent, await realpath(scratch))) {
      throw new Error("The interrupted SDLC document transaction is unavailable; the checkout was preserved.");
    }
    const destination = path.join(checkout, "bdd-docs");
    const backup = path.join(scratch, "previous");
    const saved = await lstat(backup).catch(() => undefined);
    if (saved) {
      if (!saved.isDirectory() || saved.isSymbolicLink()) { throw new Error("The interrupted SDLC document backup is invalid."); }
      const destinationInfo = await lstat(destination).catch(() => undefined);
      if (destinationInfo) {
        if (!destinationInfo.isDirectory() || destinationInfo.isSymbolicLink()) { throw new Error("SDLC documents must be a regular directory."); }
        await rename(destination, path.join(scratch, `interrupted-${randomUUID()}`));
      }
      await rename(backup, destination);
    }
    // Keep the recovered scratch directory: it can contain an interrupted copy.
    await rm(journal, { force: true });
  }

  private async replaceCheckout(cwd: string, files: Files, expected: Files): Promise<void> {
    const checkout = await realpath(cwd);
    const parent = await realpath(path.dirname(checkout));
    if (!within(parent, checkout)) { throw new Error("Invalid SDLC checkout path."); }
    const destination = path.join(checkout, "bdd-docs");
    const scratch = await mkdtemp(path.join(parent, ".sdlc-docs-"));
    const next = path.join(scratch, "next");
    const backup = path.join(scratch, "previous");
    const journal = path.join(parent, "sdlc-documents-transaction.json");
    let hadPrevious = false;
    let keepScratch = false;
    try {
      await populate(next, files);
      await saveJson(journal, { version: 1, scratch: path.basename(scratch) });
      try {
        const info = await lstat(destination);
        if (!info.isDirectory() || info.isSymbolicLink()) { throw new Error("SDLC documents must be a regular directory."); }
        await rename(destination, backup);
        hadPrevious = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") { throw error; }
      }
      try {
        if (hadPrevious ? generationDigest(await scan(backup)) !== generationDigest(expected) : expected.size !== 0) {
          throw new Error("SDLC document conflict: files changed during synchronization.");
        }
        await rename(next, destination);
      } catch (error) {
        if (hadPrevious) {
          try { await rename(backup, destination); }
          catch { keepScratch = true; throw new Error(`Could not restore SDLC documents; the saved copy is in ${backup}.`); }
        }
        throw error;
      }
      await rm(journal, { force: true });
    } finally {
      if (!keepScratch) {
        try { await rm(journal, { force: true }); } catch { keepScratch = true; }
      }
      if (!keepScratch && within(parent, scratch)) { await rm(scratch, { recursive: true, force: true }).catch(() => {}); }
    }
  }

  async prepare(cwd: string, baseSha: string): Promise<void> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseSha)) { throw new Error("Invalid SDLC checkout base."); }
    const project = await this.project();
    const checkout = await realpath(cwd);
    const parent = await realpath(path.dirname(checkout));
    await this.recoverSwap(parent, checkout);
    const marker = path.join(parent, "sdlc-documents.json");
    const state = await this.state(project);
    const existing = await readJson<CheckoutState>(marker);
    if (existing) {
      if (existing.version !== 1 || existing.baseSha !== baseSha || !state) {
        throw new Error("SDLC document conflict: this checkout and the local project documents have diverged.");
      }
      // The generation marker can predate a crashed writer. Inspect the working copy before starting any SDLC turn.
      const local = await scan(path.join(checkout, "bdd-docs"));
      if (existing.generation !== state.generation) {
        const [base, latest] = await Promise.all([
          this.version(project, existing.generation), this.version(project, state.generation),
        ]);
        const next = await this.snapshot(project, this.merge(base, local, latest), state.base);
        await this.replaceCheckout(checkout, await this.version(project, next.generation), local);
        await saveJson(path.join(project, "current.json"), next);
        await saveJson(marker, { version: 1, generation: next.generation, baseSha });
      }
      return;
    }
    const repoFiles = await scan(path.join(checkout, "bdd-docs"));
    const localFiles = state ? await this.version(project, state.generation) : new Map<string, Buffer>();
    const merged = new Map<string, Buffer>();
    for (const name of new Set([...repoFiles.keys(), ...localFiles.keys(), ...Object.keys(state?.base ?? {})])) {
      const repo = repoFiles.get(name);
      const local = localFiles.get(name);
      const prior = state?.base[name];
      let selected: Buffer | undefined;
      if (!state) { selected = repo; }
      else if (hash(repo) === hash(local)) { selected = local; }
      else if (prior === undefined && repo === undefined) { selected = local; }
      else if (prior === undefined && local === undefined) { selected = repo; }
      else if (hash(repo) === prior) { selected = local; }
      else if (hash(local) === prior) { selected = repo; }
      else { throw new Error(`SDLC document conflict: ${name}`); }
      if (selected !== undefined) { merged.set(name, selected); }
    }
    const next = await this.snapshot(project, merged, hashes(repoFiles));
    await this.replaceCheckout(checkout, merged, repoFiles);
    await saveJson(path.join(project, "current.json"), next);
    await saveJson(marker, { version: 1, generation: next.generation, baseSha });
  }

  async save(cwd: string, baseSha: string): Promise<void> {
    const project = await this.project();
    const checkout = await realpath(cwd);
    const parent = await realpath(path.dirname(checkout));
    await this.recoverSwap(parent, checkout);
    const marker = path.join(parent, "sdlc-documents.json");
    let state = await this.state(project);
    let previous = await readJson<CheckoutState>(marker);
    if (state && previous?.version === 1 && previous.baseSha === baseSha && previous.generation !== state.generation) {
      await this.prepare(checkout, baseSha);
      state = await this.state(project);
      previous = await readJson<CheckoutState>(marker);
    }
    if (!state || !previous || previous.version !== 1 || previous.baseSha !== baseSha || previous.generation !== state.generation) {
      throw new Error("SDLC document conflict: this checkout and the local project documents have diverged.");
    }
    const files = await scan(path.join(checkout, "bdd-docs"));
    const saved = await this.version(project, state.generation);
    if (files.size === saved.size && [...files].every(([name, data]) => saved.get(name)?.equals(data))) { return; }
    const next = await this.snapshot(project, files, state.base);
    await saveJson(path.join(project, "current.json"), next);
    await saveJson(marker, { version: 1, generation: next.generation, baseSha });
  }
}
