import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { within } from "./git";
import { childEnvironment, command } from "./process";
import { projectSdlcConfig, type SdlcConfig, type SdlcPreferences } from "./sdlc";

interface RuntimeManifest { schema: number; workflowVersion: string; files: Record<string, string>; }
export interface RuntimePayload { digest: string; manifest: RuntimeManifest; }
export interface PreparedRuntime {
  root: string; configFile: string; config: SdlcConfig; pwsh: string; digest: string;
  integrity: Record<string, string>; configDigest: string;
}

export function supportsSdlcVersion(value: string): boolean {
  const found = /\bcodex-cli\s+(\d+)\.(\d+)\.(\d+)([-+][^\s]+)?/i.exec(value);
  if (!found || found[4]?.startsWith("-")) { return false; }
  const numbers = found.slice(1, 4).map(Number);
  const minimum = [0, 177, 3];
  for (let index = 0; index < 3; index++) {
    if (numbers[index]! !== minimum[index]!) { return numbers[index]! > minimum[index]!; }
  }
  return true;
}

export function isPowerShellAlias(candidate: string, localAppData: string): boolean {
  if (!path.win32.isAbsolute(candidate) || !path.win32.isAbsolute(localAppData)) { return false; }
  const aliases = path.win32.join(localAppData, "Microsoft", "WindowsApps");
  const relative = path.win32.relative(aliases.toLowerCase(), path.win32.normalize(candidate).toLowerCase());
  return relative === "pwsh.exe" || relative === "microsoft.powershell_8wekyb3d8bbwe\\pwsh.exe";
}

/** Verify the full payload before copying it into an issue-specific runtime. */
export async function verifyRuntimePayload(root: string): Promise<RuntimePayload> {
  const actualRoot = await realpath(root);
  const bytes = await readFile(path.join(actualRoot, "symphony-runtime-manifest.json"));
  if (bytes.length > 2 * 1024 * 1024) { throw new Error("Invalid SDLC runtime manifest."); }
  let manifest: RuntimeManifest;
  try { manifest = JSON.parse(bytes.toString("utf8")) as RuntimeManifest; }
  catch { throw new Error("Invalid SDLC runtime manifest."); }
  if (manifest.schema !== 1 || manifest.workflowVersion !== "5.3.1" || !manifest.files ||
      typeof manifest.files !== "object" || Array.isArray(manifest.files)) {
    throw new Error("Invalid SDLC runtime manifest.");
  }
  const found = new Set<string>();
  async function walk(directory: string, relative: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) { throw new Error("Invalid SDLC runtime manifest: unexpected file type."); }
      if (entry.isDirectory()) { await walk(path.join(directory, entry.name), name); continue; }
      if (name === "symphony-runtime-manifest.json") { continue; }
      const expected = manifest.files[name];
      if (!expected || !/^[a-f0-9]{64}$/.test(expected)) { throw new Error("Invalid SDLC runtime manifest: unexpected file."); }
      const file = path.join(directory, entry.name);
      if (!within(actualRoot, await realpath(file))) { throw new Error("Invalid SDLC runtime manifest: file outside payload."); }
      const hash = createHash("sha256").update(await readFile(file)).digest("hex");
      if (hash !== expected) { throw new Error("Invalid SDLC runtime manifest: file was modified."); }
      found.add(name);
    }
  }
  await walk(actualRoot, "");
  if (found.size !== Object.keys(manifest.files).length) { throw new Error("Invalid SDLC runtime manifest: file is missing."); }
  return { digest: createHash("sha256").update(bytes).digest("hex"), manifest };
}

export async function findPwsh(explicit: string, cwd: string, signal: AbortSignal): Promise<string> {
  if (explicit && !path.isAbsolute(explicit)) { throw new Error("PowerShell 7 must be configured with an absolute executable path."); }
  const windows = process.platform === "win32";
  const name = windows ? "pwsh.exe" : "pwsh";
  const candidates = explicit ? [explicit] : (process.env.PATH ?? "").split(path.delimiter)
    .filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, name));
  if (!explicit && windows && process.env.ProgramFiles) { candidates.unshift(path.join(process.env.ProgramFiles, "PowerShell", "7", name)); }
  let packaged = false;
  for (const candidate of candidates) {
    signal.throwIfAborted();
    try {
      const windowsApps = windows && process.env.ProgramFiles ? path.join(process.env.ProgramFiles, "WindowsApps") : "";
      if (windows && (isPowerShellAlias(candidate, process.env.LOCALAPPDATA ?? "") ||
        (windowsApps && within(windowsApps, candidate)))) { packaged = true; continue; }
      let executable: string;
      try {
        executable = await realpath(candidate);
        if (!(await lstat(executable)).isFile()) { continue; }
        await access(executable, constants.X_OK);
      } catch {
        // Store app-execution aliases are reparse points whose targets may not
        // be readable with realpath, even when Windows can launch them.
        if (!windows || !isPowerShellAlias(candidate, process.env.LOCALAPPDATA ?? "") || !(await lstat(candidate)).isSymbolicLink()) { continue; }
        executable = path.resolve(candidate);
      }
      if (within(await realpath(cwd), executable)) { continue; }
      const output = (await command(executable, ["--version"], { cwd, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) })).toString("utf8");
      const version = /^PowerShell\s+(\d+)\./i.exec(output.trim());
      if (version && Number(version[1]) >= 7) { return executable; }
    } catch { signal.throwIfAborted(); }
  }
  if (packaged) {
    throw new Error("The Microsoft Store version of PowerShell cannot run inside the Codex sandbox. Install a non-Store PowerShell 7 and set Symphony: SDLC PowerShell Path.");
  }
  throw new Error("PowerShell 7 could not be started. Install it or set Symphony: SDLC PowerShell Path.");
}

export async function prepareSdlcRuntime(payload: string, cwd: string, executable: string,
  preferences: SdlcPreferences, signal: AbortSignal): Promise<PreparedRuntime> {
  const checkout = await realpath(cwd);
  const parent = await realpath(path.dirname(checkout));
  if (!within(parent, checkout)) { throw new Error("Invalid SDLC checkout."); }
  const verified = await verifyRuntimePayload(payload);
  const version = (await command(executable, ["--version"], { cwd: checkout, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) })).toString("utf8");
  if (!supportsSdlcVersion(version)) { throw new Error("Codex CLI 0.177.3 or newer is required for the SDLC workflow."); }
  const pwsh = await findPwsh(preferences.pwshPath ?? "", checkout, signal);
  const config = await projectSdlcConfig(checkout, preferences);
  const id = randomUUID();
  const root = path.join(parent, `sdlc-runtime-${id}`);
  const configFile = path.join(parent, `sdlc-config-${id}.json`);
  await mkdir(root);
  for (const name of Object.keys(verified.manifest.files)) {
    const source = path.join(payload, ...name.split("/"));
    const destination = path.join(root, ...name.split("/"));
    if (!within(root, destination)) { throw new Error("Invalid SDLC runtime file path."); }
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(source, destination, constants.COPYFILE_EXCL);
  }
  await copyFile(path.join(payload, "symphony-runtime-manifest.json"), path.join(root, "symphony-runtime-manifest.json"), constants.COPYFILE_EXCL);
  await verifyRuntimePayload(root);
  await writeFile(configFile, JSON.stringify(config, null, 2), { flag: "wx" });
  const env = { ...childEnvironment(), SYMPHONY_SDLC_ROOT: root, SYMPHONY_SDLC_CONFIG: configFile };
  const script = path.join(root, ".codex", "scripts", "sdlc.ps1");
  const output = await command(pwsh, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "apply", "-Json"],
    { cwd: checkout, env, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
  let result: { schema?: number; command?: string; exit?: number };
  try { result = JSON.parse(output.toString("utf8")) as typeof result; }
  catch { throw new Error("SDLC settings could not be applied: invalid PowerShell response."); }
  if (result.schema !== 1 || result.command !== "apply" || result.exit !== 0) { throw new Error("SDLC settings could not be applied."); }
  const integrity: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, original] of Object.entries(verified.manifest.files)) {
    const file = path.join(root, ...name.split("/"));
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || !within(root, await realpath(file))) { throw new Error("SDLC runtime changed during setup."); }
    const digest = createHash("sha256").update(await readFile(file)).digest("hex");
    if (!/^\.codex\/agents\/[^/]+\.toml$/.test(name) && digest !== original) { throw new Error("SDLC runtime changed during setup."); }
    integrity[name] = digest;
  }
  const configDigest = createHash("sha256").update(await readFile(configFile)).digest("hex");
  return verifyAppliedRuntime({ root, configFile, config, pwsh, digest: verified.digest, integrity, configDigest }, checkout, signal);
}

/** Refuse to resume a thread with different tools or effective settings. */
export async function verifyAppliedRuntime(runtime: PreparedRuntime, cwd: string, signal: AbortSignal): Promise<PreparedRuntime> {
  const checkout = await realpath(cwd);
  const parent = await realpath(path.dirname(checkout));
  if (!runtime || !path.isAbsolute(runtime.root) || !path.isAbsolute(runtime.configFile) ||
    path.dirname(runtime.root) !== parent || path.dirname(runtime.configFile) !== parent ||
    !/^sdlc-runtime-[a-f0-9-]{36}$/.test(path.basename(runtime.root)) ||
    path.basename(runtime.configFile) !== path.basename(runtime.root).replace("sdlc-runtime-", "sdlc-config-") + ".json") {
    throw new Error("The saved SDLC runtime location is invalid.");
  }
  const rootInfo = await lstat(runtime.root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || await realpath(runtime.root) !== runtime.root) {
    throw new Error("The saved SDLC runtime location is invalid.");
  }
  const manifestBytes = await readFile(path.join(runtime.root, "symphony-runtime-manifest.json"));
  if (createHash("sha256").update(manifestBytes).digest("hex") !== runtime.digest) { throw new Error("The saved SDLC runtime was modified."); }
  let manifest: RuntimeManifest;
  try { manifest = JSON.parse(manifestBytes.toString("utf8")) as RuntimeManifest; }
  catch { throw new Error("The saved SDLC runtime was modified."); }
  if (manifest.schema !== 1 || manifest.workflowVersion !== "5.3.1" || !manifest.files || !runtime.integrity ||
    Object.keys(manifest.files).length !== Object.keys(runtime.integrity).length) { throw new Error("The saved SDLC runtime was modified."); }
  let count = 0;
  async function walk(dir: string, relative: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) { throw new Error("The saved SDLC runtime was modified."); }
      if (entry.isDirectory()) { await walk(path.join(dir, entry.name), name); continue; }
      if (name === "symphony-runtime-manifest.json") { continue; }
      if (!Object.hasOwn(manifest.files, name) || !/^[a-f0-9]{64}$/.test(runtime.integrity[name] ?? "")) {
        throw new Error("The saved SDLC runtime was modified.");
      }
      const file = path.join(dir, entry.name);
      if (!within(runtime.root, await realpath(file)) || createHash("sha256").update(await readFile(file)).digest("hex") !== runtime.integrity[name]) {
        throw new Error("The saved SDLC runtime was modified.");
      }
      count++;
    }
  }
  await walk(runtime.root, "");
  if (count !== Object.keys(runtime.integrity).length) { throw new Error("The saved SDLC runtime was modified."); }
  const configInfo = await lstat(runtime.configFile);
  if (!configInfo.isFile() || configInfo.isSymbolicLink() || !within(parent, await realpath(runtime.configFile))) {
    throw new Error("The saved SDLC configuration was modified.");
  }
  const configBytes = await readFile(runtime.configFile);
  if (createHash("sha256").update(configBytes).digest("hex") !== runtime.configDigest) { throw new Error("The saved SDLC configuration was modified."); }
  let config: SdlcConfig;
  try { config = JSON.parse(configBytes.toString("utf8")) as SdlcConfig; }
  catch { throw new Error("The saved SDLC configuration was modified."); }
  const pwsh = await findPwsh(runtime.pwsh, checkout, signal);
  return { ...runtime, config, pwsh };
}
