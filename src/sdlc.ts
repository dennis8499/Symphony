import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { within } from "./git";

export interface SdlcPreferences {
  pwshPath?: string;
  reviewMaxRounds?: number;
  agentModels?: Record<string, string>;
  agentEfforts?: Record<string, string>;
}
export interface SdlcConfig {
  review: { maxRounds: number };
  agents: Record<string, { model: string; effort: string }>;
  update?: { check?: string; source?: string };
}

const names = ["sa-analyst", "implementer", "reviewer", "orchestrator"];
const efforts = new Set(["inherit", "low", "medium", "high", "xhigh", "max", "ultra"]);
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function validateAgent(name: string, value: unknown): { model?: string; effort?: string } {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(name) || !isObject(value) ||
    Object.keys(value).some((key) => key !== "model" && key !== "effort")) {
    throw new Error(`Invalid SDLC agent settings: ${name}.`);
  }
  const { model, effort } = value;
  if (model !== undefined && (typeof model !== "string" || !/^\S{1,128}$/.test(model))) {
    throw new Error(`Invalid SDLC model for ${name}.`);
  }
  if (effort !== undefined && (typeof effort !== "string" || !efforts.has(effort))) {
    throw new Error(`Invalid SDLC effort for ${name}.`);
  }
  return { model: model as string | undefined, effort: effort as string | undefined };
}

export function resolveSdlcConfig(global: SdlcPreferences, input: unknown): SdlcConfig {
  if (!isObject(input)) { throw new Error("Invalid sdlc.config.json: expected an object."); }
  const known = new Set(["$schema", "_note", "workflow-version", "models-checked-with", "review", "agents", "update"]);
  if (Object.keys(input).some((key) => !known.has(key))) { throw new Error("Invalid sdlc.config.json: unknown setting."); }
  for (const key of ["$schema", "_note", "workflow-version", "models-checked-with"]) {
    if (input[key] !== undefined && typeof input[key] !== "string") { throw new Error(`Invalid sdlc.config.json: ${key} must be a string.`); }
  }
  const review = input.review === undefined ? {} : input.review;
  if (!isObject(review) || Object.keys(review).some((key) => key !== "maxRounds")) { throw new Error("Invalid SDLC review settings."); }
  const maxRounds = review.maxRounds ?? global.reviewMaxRounds ?? 3;
  if (!Number.isInteger(maxRounds) || (maxRounds as number) < 1 || (maxRounds as number) > 5) {
    throw new Error("Invalid SDLC review.maxRounds: use an integer from 1 to 5.");
  }
  const projectAgents = input.agents === undefined ? {} : input.agents;
  if (!isObject(projectAgents)) { throw new Error("Invalid SDLC agents settings."); }
  const models = global.agentModels ?? {};
  const agentEfforts = global.agentEfforts ?? {};
  if (!isObject(models) || !isObject(agentEfforts)) { throw new Error("Invalid global SDLC agent settings."); }
  const agents: SdlcConfig["agents"] = Object.create(null) as SdlcConfig["agents"];
  for (const name of new Set([...names, ...Object.keys(models), ...Object.keys(agentEfforts), ...Object.keys(projectAgents)])) {
    const defaults = validateAgent(name, { model: models[name] ?? "inherit", effort: agentEfforts[name] ?? "inherit" });
    const project = projectAgents[name] === undefined ? {} : validateAgent(name, projectAgents[name]);
    agents[name] = { model: project.model ?? defaults.model!, effort: project.effort ?? defaults.effort! };
  }
  let update: SdlcConfig["update"];
  if (input.update !== undefined) {
    if (!isObject(input.update) || Object.keys(input.update).some((key) => !["check", "source", "channel"].includes(key)) ||
      (input.update.check !== undefined && !["daily", "never"].includes(String(input.update.check))) ||
      (input.update.source !== undefined && typeof input.update.source !== "string")) {
      throw new Error("Invalid SDLC update settings.");
    }
    update = { check: input.update.check as string | undefined, source: input.update.source as string | undefined };
  }
  return { review: { maxRounds: maxRounds as number }, agents, update };
}

export async function checkProjectWorkflowVersion(cwd: string): Promise<void> {
  const file = path.join(cwd, ".codex", "bdd-workflow", "bdd-workflow-version.json");
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || !within(await realpath(cwd), await realpath(file)) || info.size > 1024 * 1024) {
      throw new Error("The project SDLC version file must be a regular file inside the checkout.");
    }
    let value: unknown;
    try { value = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")); }
    catch { throw new Error("The project SDLC version file is invalid."); }
    if (!isObject(value) || typeof value["contract-version"] !== "string") { throw new Error("The project SDLC version file is invalid."); }
    if (value["contract-version"] !== "5.3.1") { throw new Error("The project's SDLC version conflicts with Symphony's SDLC 5.3.1 runtime."); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") { throw error; }
  }
}

export async function projectSdlcConfig(cwd: string, preferences: SdlcPreferences): Promise<SdlcConfig> {
  await checkProjectWorkflowVersion(cwd);
  const file = path.join(cwd, "sdlc.config.json");
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || !within(await realpath(cwd), await realpath(file)) || info.size > 128 * 1024) {
      throw new Error("sdlc.config.json must be a regular file inside the checkout and at most 128 KiB.");
    }
    let input: unknown;
    try { input = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")); }
    catch { throw new Error("Invalid sdlc.config.json: the file is not valid JSON."); }
    return resolveSdlcConfig(preferences, input);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { return resolveSdlcConfig(preferences, {}); }
    throw error;
  }
}
