export interface HookGroup { matcher?: string; hooks: { type: string; command?: string; commandWindows?: string; timeout: number }[]; }
export type HookConfig = Record<string, HookGroup[]>;
export interface SessionHook {
  source: string; eventName: string; matcher?: string | null; timeoutSec: number; handlerType: string; command?: string;
  enabled: boolean; key: string; currentHash: string; trustStatus: string;
}

export function verifySessionHooks(config: HookConfig, reported: SessionHook[], windows = process.platform === "win32"): SessionHook[] {
  const expected: { event: string; matcher: string | null; timeout: number; command: string }[] = [];
  for (const [event, groups] of Object.entries(config)) {
    if (!/^(PreToolUse|PostToolUse)$/.test(event) || !Array.isArray(groups)) { throw new Error("Invalid SDLC hook configuration."); }
    for (const group of groups) {
      if (!Array.isArray(group.hooks)) { throw new Error("Invalid SDLC hook configuration."); }
      for (const hook of group.hooks) {
        const command = windows ? hook.commandWindows ?? hook.command : hook.command;
        if (hook.type !== "command" || typeof command !== "string" || !Number.isInteger(hook.timeout)) {
          throw new Error("Invalid SDLC hook configuration.");
        }
        expected.push({ event: event[0]!.toLowerCase() + event.slice(1), matcher: group.matcher ?? null, timeout: hook.timeout, command });
      }
    }
  }
  const own = reported.filter((hook) => hook.source === "sessionFlags");
  if (!expected.length || own.length !== expected.length) { throw new Error("Codex hooks do not match the SDLC runtime."); }
  const unused = [...expected];
  const keys = new Set<string>();
  for (const hook of own) {
    const index = unused.findIndex((item) => item.event === hook.eventName && item.matcher === (hook.matcher ?? null) &&
      item.timeout === hook.timeoutSec && item.command === hook.command && hook.handlerType === "command");
    if (index < 0 || !hook.key || keys.has(hook.key) || !/^sha256:[a-f0-9]{64}$/.test(hook.currentHash) ||
      !["trusted", "managed", "untrusted", "modified"].includes(hook.trustStatus)) {
      throw new Error("Codex hooks do not match the SDLC runtime.");
    }
    if (!hook.enabled) { throw new Error("An SDLC hook is disabled by Codex or policy."); }
    keys.add(hook.key);
    unused.splice(index, 1);
  }
  return own;
}

export function hookTrustEdits(hooks: SessionHook[], existing: Record<string, unknown>):
  { keyPath: string; mergeStrategy: "upsert"; value: string }[] {
  const edits: { keyPath: string; mergeStrategy: "upsert"; value: string }[] = [];
  for (const hook of hooks) {
    if (hook.trustStatus === "trusted" || hook.trustStatus === "managed") { continue; }
    const previous = existing[hook.key];
    // Session flag keys are shared by Codex clients. Never replace an existing
    // trust decision for another hook with the same position.
    if (hook.trustStatus === "modified" || previous !== undefined) {
      throw new Error("Cannot overwrite existing hook trust belonging to another Codex session.");
    }
    edits.push({ keyPath: `hooks.state.${JSON.stringify(hook.key)}.trusted_hash`, mergeStrategy: "upsert", value: hook.currentHash });
  }
  return edits;
}
