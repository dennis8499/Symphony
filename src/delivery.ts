import { lstat, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { checkoutIdentity, type Checkout, type Git, within } from "./git";
import { childEnvironment, command, CommandError } from "./process";
import type { PreparedRuntime } from "./runtime";

export interface SdlcOutcome { status: "completed" | "blocked"; featureId: string; testResults: string[]; summary: string; blockers: string[]; }

export function parseSdlcOutcome(value: string): SdlcOutcome {
  let data: unknown;
  try { data = JSON.parse(value); } catch { throw new Error("Codex did not return a valid SDLC completion receipt."); }
  if (!data || typeof data !== "object" || Array.isArray(data)) { throw new Error("Codex did not return a valid SDLC completion receipt."); }
  const o = data as Record<string, unknown>;
  if (!['completed', 'blocked'].includes(String(o.status)) || typeof o.featureId !== "string" ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(o.featureId) || o.featureId.length > 100 ||
    typeof o.summary !== "string" || o.summary.length > 8000 || !Array.isArray(o.testResults) || o.testResults.length > 50 ||
    !o.testResults.every((p) => typeof p === "string" && p.length <= 1000) || !Array.isArray(o.blockers) || o.blockers.length > 50 ||
    !o.blockers.every((p) => typeof p === "string" && p.length <= 2000)) {
    throw new Error("Codex did not return a valid SDLC completion receipt.");
  }
  return o as unknown as SdlcOutcome;
}

export function deliveryWarnings(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) { throw new Error("SDLC delivery check returned an invalid receipt."); }
  const receipt = value as { passed?: unknown; gates?: unknown; reminder?: unknown };
  if (receipt.passed !== true) { throw new Error("SDLC delivery check did not pass; inspect the local documents before retrying."); }
  const warnings: string[] = [];
  if (receipt.gates && typeof receipt.gates === "object" && !Array.isArray(receipt.gates)) {
    const gates = receipt.gates as Record<string, unknown>;
    for (const [key, title] of Object.entries({ dlp: "敏感資料掃描", guideline: "規範檢查", components: "元件規範", architecture: "架構檢查" })) {
      if (["error", "disabled", "no-git", "no-rules"].includes(String(gates[key]))) {
        warnings.push(`${title}未完成（${String(gates[key])}）。`);
      }
    }
  }
  if (typeof receipt.reminder === "string" && receipt.reminder.trim()) {
    warnings.push("請確認僅以替身驗證的外部來源已記錄於交付文件。");
  }
  return warnings;
}

export interface DeliveryReceipt {
  warnings: string[];
  reviewVerdict: "PASS" | "FAIL" | "UNKNOWN";
  reviewDigest: string;
}

export async function readReview(cwd: string, featureId: string): Promise<{ digest: string; text: string }> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(featureId)) { throw new Error("Invalid SDLC feature identifier."); }
  const root = await realpath(cwd);
  const file = path.join(root, "bdd-docs", featureId, "review.md");
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024 || await realpath(file) !== file) {
    throw new Error("審核文件必須是工作目錄內的一般檔案。");
  }
  const data = await readFile(file);
  return { digest: createHash("sha256").update(data).digest("hex"), text: data.toString("utf8").replace(/^\uFEFF/, "") };
}

export function deliveryReceipt(value: unknown, featureId: string, runId: string | undefined,
  before: string, after: { digest: string; text: string }): DeliveryReceipt {
  const warnings = deliveryWarnings(value);
  const data = value as { feature_id?: unknown; review?: { verdict?: unknown; path?: unknown } };
  const verdict = data.review?.verdict;
  const lines = after.text.split(/\r?\n/).map((line) => line.trim());
  const verdicts = lines.filter((line) => /^VERDICT\s*:/i.test(line));
  const ids = lines.filter((line) => /^Symphony-Run\s*:/i.test(line));
  const valid = data.feature_id === featureId && data.review?.path === `bdd-docs/${featureId}/review.md` &&
    after.digest === before && verdicts.length === 1 && /^VERDICT[ \t]*:[ \t]*(PASS|FAIL)$/.exec(verdicts[0]!)?.[1] === verdict;
  const fresh = runId && ids.length === 1 && ids[0]?.trim() === `Symphony-Run: ${runId}`;
  const reviewVerdict = valid && verdict === "FAIL" ? "FAIL" : valid && fresh && verdict === "PASS" ? "PASS" : "UNKNOWN";
  if (reviewVerdict === "UNKNOWN") { warnings.push("缺少可核對的本輪審核紀錄，請重新審核。"); }
  return { warnings, reviewVerdict, reviewDigest: after.digest };
}

export interface LocalTestReports { checkout: string; files: Record<string, string>; }

async function reportDigest(checkout: string, relative: string): Promise<string> {
  if (!relative || path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative) ||
    relative.split(/[\\/]/).some((part) => part === ".." || part === "." || !part)) {
    throw new Error("SDLC test results must be paths inside the issue checkout.");
  }
  if (!/\.(?:trx|xml)$/i.test(relative)) { throw new Error("SDLC test results must be TRX or JUnit XML files."); }
  const file = path.join(checkout, relative);
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 32 * 1024 * 1024 || !within(checkout, file) || await realpath(file) !== file) {
    throw new Error("SDLC test results must be regular files inside the issue checkout.");
  }
  const bytes = await readFile(file);
  const content = bytes.subarray(0, 16 * 1024).toString("utf8");
  if (!/<(?:[\w.-]+:)?(?:TestRun|testsuites?)\b/i.test(content)) { throw new Error("SDLC test results must be TRX or JUnit XML files."); }
  return createHash("sha256").update(bytes).digest("hex");
}

export async function reportSet(repo: Checkout, git: Git, current: string[], previous: LocalTestReports | undefined,
  signal: AbortSignal): Promise<LocalTestReports> {
  const checkout = checkoutIdentity(repo);
  const root = await realpath(repo.path);
  const files: Record<string, string> = {};
  for (const value of current) {
    const name = value.replace(/\\/g, "/");
    files[name] = await reportDigest(root, name);
  }
  if (previous?.checkout === checkout) {
    for (const [name, digest] of Object.entries(previous.files)) {
      signal.throwIfAborted();
      if (files[name]) { continue; }
      try {
        if (await reportDigest(root, name) === digest) { files[name] = digest; }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code && (error as NodeJS.ErrnoException).code !== "ENOENT") { throw error; }
        // A removed or repurposed report no longer qualifies for exclusion.
      }
    }
  }
  if (Object.keys(files).length) {
    const tracked = await git.trackedReports(repo, Object.keys(files), signal);
    for (const name of tracked) {
      if (current.some(value => value.replace(/\\/g, "/") === name)) { throw new Error("An SDLC test result would hide a tracked project file from review."); }
      delete files[name];
    }
  }
  return { checkout, files };
}

export async function deliveryCheck(cwd: string, runtime: PreparedRuntime, outcome: SdlcOutcome, signal: AbortSignal,
  runId?: string): Promise<DeliveryReceipt> {
  if (outcome.status !== "completed") { throw new Error("SDLC is blocked and is not ready for review."); }
  const checkout = await realpath(cwd);
  for (const relative of outcome.testResults) { await reportDigest(checkout, relative); }
  const before = await readReview(checkout, outcome.featureId);
  const parent = await realpath(path.dirname(checkout));
  const id = randomUUID();
  const receipt = path.join(parent, `sdlc-delivery-${id}.json`);
  const wrapper = path.join(parent, `sdlc-delivery-${id}.ps1`);
  const script = "param([string]$Receipt)\n$ErrorActionPreference = 'Stop'\n" +
    "$r = Get-Content -LiteralPath $Receipt -Raw -Encoding UTF8 | ConvertFrom-Json\n" +
    "& (Join-Path $env:SYMPHONY_SDLC_ROOT '.codex/scripts/delivery-check.ps1') -FeatureId $r.featureId -TestResults @($r.testResults) -Json\nexit $LASTEXITCODE\n";
  try {
    await writeFile(receipt, JSON.stringify({ featureId: outcome.featureId, testResults: outcome.testResults }), { flag: "wx" });
    await writeFile(wrapper, script, { flag: "wx" });
    const env = { ...childEnvironment(), SYMPHONY_SDLC_ROOT: runtime.root, SYMPHONY_SDLC_CONFIG: runtime.configFile };
    const output = await command(runtime.pwsh, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", wrapper, receipt],
      { cwd: checkout, env, captureFailureOutput: true, signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
    let result: unknown;
    try { result = JSON.parse(output.toString("utf8")) as typeof result; }
    catch { throw new Error("SDLC delivery check returned an invalid receipt."); }
    return deliveryReceipt(result, outcome.featureId, runId, before.digest, await readReview(checkout, outcome.featureId));
  } catch (error) {
    if (error instanceof CommandError) {
      let codes: string[] = [];
      try {
        const result = JSON.parse(error.output?.toString("utf8") ?? "") as { problems?: { code?: unknown }[] };
        if (Array.isArray(result.problems)) {
          codes = result.problems.map((problem) => problem.code).filter((code): code is string =>
            typeof code === "string" && /^[a-z0-9-]{1,64}$/.test(code)).slice(0, 10);
        }
      } catch { /* Only safe diagnostic codes are reported. */ }
      throw new Error(`SDLC delivery check did not pass${codes.length ? ` (${codes.join(", ")})` : ""}; inspect the local documents before retrying.`);
    }
    throw error;
  } finally { await Promise.all([rm(wrapper, { force: true }), rm(receipt, { force: true })]); }
}
