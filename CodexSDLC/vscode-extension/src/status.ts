// doctor 的結構化結果 → 狀態列要顯示什麼。**不 import vscode**，只吃 contract.ts 驗過的欄位。
//
// 刻意不推測「現在在流程的第幾步」：流程狀態活在對話裡，磁碟上只有 spec.md，
// 靠檔案反推會猜錯 —— 一個顯示錯階段的狀態列比沒有狀態列更糟。這裡只顯示**檔案與腳本說得準**的事。

import type { DoctorData, EnvironmentItem } from './contract';

export type Level = 'ok' | 'warn' | 'error';

// 「這一條按下去要跑什麼」。只放**不需要參數**的指令 —— 這裡看不到 root，編不出帶路徑的呼叫。
export interface IssueAction { contextValue?: string; command?: { command: string; title: string } }

export interface Issue {
  level: Level;
  badge: string;      // 狀態列上的短字
  detail: string;     // tooltip 的一行
  fix?: IssueAction;  // 面板那一行的按鈕；沒有就只能「顯示輸出」
}

export interface StatusView {
  text: string;
  level: Level;
  tooltip: string[];
  issues: Issue[];
}

const rank: Record<Level, number> = { ok: 0, warn: 1, error: 2 };

function localTime(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
}

// 環境：只有 doctor 算成問題的那三種上狀態列。名稱、會壞在哪、怎麼補都由 doctor 給 —— 這裡不自己維護一份工具清單。
// unknown（查不到）與 not-applicable（這個專案用不到）只進 tooltip：理由同 doctor，查不到不等於有問題，但要講。
function envProblem(e: EnvironmentItem): { badge: string; what: string } | undefined {
  switch (e.status) {
    case 'missing': return { badge: `缺 ${e.name}`, what: `找不到 ${e.name}` };
    case 'mismatch': return { badge: `${e.name} 版本不符`, what: `${e.name} 的版本對不上（${e.source ?? '專案'} 要 ${e.required ?? '?'}）` };
    case 'below-verified': return { badge: `${e.name} 太舊`, what: `${e.name} ${e.found ?? ''} 比實測過的 ${e.required ?? ''} 舊` };
    default: return undefined;
  }
}

export function issuesFromDoctor(d: DoctorData): Issue[] {
  const issues: Issue[] = [];

  // Codex 的信任狀態不在這裡看（4.10.0 起 doctor 預設就不問）：問它要另外叫起一個 codex 子行程，
  // 而它回答的問題在這個介面裡按不動。檔不在就不一樣 —— 整層不存在、沒有任何跡象，而且補得回來。
  // 讀到舊工作流（或終端機加了 -CheckHookTrust）回的 untrusted／unknown 時也一樣不報：見下面那一條。
  if (d.hooks.status === 'no-hooks') {
    issues.push({
      level: 'error',
      badge: '$(shield) 沒有 hooks.json',
      detail: '.codex/hooks.json 不在 —— 機械強制層整層不存在：寫檔與委派完全沒有人擋，而且 Codex 不會提示。用發佈物把工具檔補回來。',
      fix: { contextValue: 'toolFilesMissing', command: { command: 'codexSdlc.repair', title: '補回工具檔' } },
    });
  }

  // 4.19.0 起：信任狀態問不到，但「沒在跑」看得到 —— agent 寫了產出，之後沒有任何一支 hook 跑（心跳沒變新）。
  // 跟 no-hooks 同一個嚴重度：那段時間寫檔與委派沒有人擋，而且 Codex 不會提示。
  // 4.28.0 起有按鈕：trust-hooks 替他在 Codex 信任（VS Code 的 Codex chat 沒有審核畫面，以前只能叫他去終端機）。
  if (d.heartbeat?.status === 'silent' && d.heartbeat.lastOutput) {
    const last = d.heartbeat.lastRun ? `最後一次是 ${localTime(d.heartbeat.lastRun)}` : '一次都沒有';
    issues.push({
      level: 'error',
      badge: '$(shield) hooks 沒在跑',
      detail: `${d.heartbeat.lastOutput.path} 在 ${localTime(d.heartbeat.lastOutput.at)} 被 agent 寫過，之後沒有任何一支 hook 跑（${last}）—— 寫檔與委派沒有人擋。多半是 Codex 還沒信任 hooks：按「在 Codex 信任 hooks」，或在終端機的專案目錄開 codex，出現「Hooks need review」時選 Trust all and continue。那個檔若是你手動改的，可以忽略。`,
      fix: { contextValue: 'hooksSilent', command: { command: 'codexSdlc.trustHooks', title: '在 Codex 信任 hooks' } },
    });
  }

  if (d.config.exists && !d.config.parsable) {
    issues.push({ level: 'error', badge: '$(error) 設定檔壞了', detail: 'sdlc.config.json 解析不了 —— apply 與 doctor 都讀不到你的設定。' });
  }
  if (d.tuning.status === 'stale') {
    issues.push({
      level: 'warn',
      badge: '$(sync) 調校未套用',
      detail: `sdlc.config.json 改過但沒有 apply：${d.tuning.stale.join('、')} —— 不 apply 的話流程用的是舊值，而畫面上看不出來。`,
      fix: { contextValue: 'tuningPending', command: { command: 'codexSdlc.apply', title: 'apply' } },
    });
  }
  if (d.config.comments) {
    issues.push({
      level: 'warn',
      badge: '$(comment) 設定檔有註解',
      detail: 'sdlc.config.json 裡有註解 —— 這個檔不支援註解，下一次 update 或在面板裡改值時會不見（會先備份）。要留的說明請搬進 _note。',
    });
  }
  const badCheck = d.lint.violations.find((v) => v.rule === 'update-check-invalid');
  if (badCheck) {
    issues.push({
      level: 'warn',
      badge: '$(cloud) 更新檢查頻率寫壞了',
      detail: `${badCheck.detail} —— 不認得的值照 daily 算，會連網檢查。在側邊欄「進階」→「更新」裡重選一次。`,
      fix: { command: { command: 'codexSdlc.openAdvanced', title: '開啟進階設定' } },
    });
  }
  if (!d.review.valid) {
    issues.push({
      level: 'warn',
      badge: '$(debug-restart) 修正輪上限寫壞了',
      detail: `sdlc.config.json 的 review.maxRounds 不是 1–5 的整數 —— 審核實際照預設 ${d.review.maxRounds} 輪算，你設的值沒有生效。`,
      fix: { command: { command: 'codexSdlc.openSettings', title: '開啟設定面板' } },
    });
  }
  // 調校區塊對不上時 agent-lint（檢查 9）也會紅；review.maxRounds 寫壞時檢查 13 也會紅 ——
  // 同一件事已經由上面那幾條講了，而且那幾條才說得出修法。重複報一次，狀態列會把「agent-lint」排在最前面，
  // 使用者看到的就不是能直接動手的那一句。
  const covered = new Set(['tuning-block-stale', 'tuning-block-missing', 'sdlc-config-unparsable', 'review-max-rounds-invalid', 'review-config-invalid', 'update-check-invalid']);
  const violations = d.lint.violations.filter((v) => !covered.has(v.rule));
  if (d.lint.ran && !d.lint.passed && (violations.length > 0 || d.lint.violations.length === 0)) {
    const n = violations.length;
    issues.push({
      level: 'error',
      badge: '$(error) agent-lint',
      detail: n > 0 ? `agent-lint ${n} 項違規：${violations.slice(0, 3).map((v) => v.rule).join('、')}${n > 3 ? '…' : ''}` : 'agent-lint 沒有跑完',
    });
  }
  for (const f of d.guidelines.filter((g) => g.level === 'warn')) {
    issues.push({ level: 'warn', badge: '$(law) 規範', detail: f.text });
  }
  // 只改 doctor 不改這裡的話，終端機紅、狀態列綠 —— 這一段就是為了不讓那件事發生。
  for (const e of d.environment) {
    const p = envProblem(e);
    if (p) issues.push({ level: 'error', badge: `$(tools) ${p.badge}`, detail: `${p.what} —— ${e.breaks}。${e.hint ?? ''}`.trim() });
  }
  // model／effort 在這台的 Codex 上跑不起來（4.15.0 起）。只報 problem：只在別台才出事的（warn）留在面板那一行，
  // 每次開視窗都在狀態列喊一個這台沒事的風險，狀態列就沒人看了。
  for (const f of d.models?.agents.filter((a) => a.level === 'problem') ?? []) {
    issues.push({
      level: 'error',
      badge: `$(error) ${f.agent} 跑不起來`,
      detail: `${f.agent}：${f.message ?? ''}${f.suggestion ? ` —— 改：${f.suggestion}` : ''}`,
      fix: { command: { command: 'codexSdlc.openSettings', title: '開啟設定面板' } },
    });
  }
  return issues.sort((a, b) => rank[b.level] - rank[a.level]);
}

function hookLine(d: DoctorData): string | undefined {
  // skipped＝這次沒去問 Codex（extension 一律如此）。沒什麼好說的，就別佔 tooltip 一行。
  if (d.hooks.status === 'skipped') return undefined;
  if (d.hooks.status === 'no-hooks') return '機械強制層：這個專案沒有 .codex/hooks.json（見上）';
  return `機械強制層：.codex/hooks.json 在（${d.hooks.status}）`;
}

export function statusFromDoctor(d: DoctorData, now: Date): StatusView {
  const issues = issuesFromDoctor(d);
  const level: Level = issues.reduce<Level>((acc, i) => (rank[i.level] > rank[acc] ? i.level : acc), 'ok');

  let text = level === 'ok' ? `$(check) SDLC ${d.version.contract}` : `$(warning) SDLC ${d.version.contract}`;
  if (issues.length > 0) text += ` · ${issues[0].badge}${issues.length > 1 ? ` +${issues.length - 1}` : ''}`;
  const showUpdate = d.update.newer && !d.update.seen && d.update.latest;
  if (showUpdate) text += ` $(arrow-up) ${d.update.latest}`;

  const tooltip: string[] = [`工作流 ${d.version.contract}（最低相容 ${d.version.minCompatible}）`];
  for (const i of issues) tooltip.push(`${i.level === 'error' ? '✖' : '⚠'} ${i.detail}`);
  const hooks = hookLine(d);
  if (hooks) tooltip.push(hooks);
  for (const e of d.environment.filter((x) => x.status === 'unknown' || x.status === 'not-applicable')) {
    tooltip.push(`${e.name}：${e.status === 'unknown' ? `查不到 —— ${e.hint ?? ''}` : e.breaks}`);
  }
  tooltip.push(
    d.tuning.status === 'in-sync' ? '調校：sdlc.config.json 與 agent 定義一致'
      : d.tuning.status === 'no-config' ? '調校：沒有 sdlc.config.json（全部交給 Codex CLI 決定）'
        : `調校：${d.tuning.status}`,
  );
  tooltip.push(`審核修正輪上限：${d.review.maxRounds} 輪（${d.review.source === 'config' ? 'sdlc.config.json 的 review.maxRounds' : '預設'}）`);
  if (d.models) {
    tooltip.push(d.models.catalog.available
      ? `model／effort：對照這台 Codex ${d.models.catalog.codexVersion ?? ''} 的模型清單`
      : d.models.catalog.reason === 'codex-not-found'
        ? 'model／effort：沒對 Codex 驗證（找不到 codex —— 裝在別處就設定 codexSdlc.codexPath）'
        : 'model／effort：沒對 Codex 驗證（這台問不到模型清單）');
  }
  if (d.lint.ran && d.lint.passed) tooltip.push('agent-lint：通過');
  if (showUpdate) tooltip.push(`有新版 ${d.update.latest} —— 點狀態列選「升級」；只看變更：Codex SDLC：whatsnew`);
  else if (d.update.check === 'never') tooltip.push('更新檢查：關閉（update.check = never）');
  for (const e of d.editor.installed.filter((x) => !x.compatible)) {
    tooltip.push(`${e.product} 裝的 extension ${e.version} 跟這個專案的 -Json 形狀對不上 —— 換成這一版發佈物附的 vsix`);
  }
  tooltip.push(`最後檢查：${now.toLocaleTimeString()}`);
  return { text, level, tooltip, issues };
}

export type FailureKind = 'pwsh-missing' | 'workflow-too-old' | 'schema-mismatch' | 'script-failed';

export function statusFromFailure(kind: FailureKind, message: string): StatusView {
  const badge = {
    'pwsh-missing': '$(error) SDLC：找不到 pwsh',
    'workflow-too-old': '$(warning) SDLC：工作流太舊',
    'schema-mismatch': '$(warning) SDLC：版本不相容',
    'script-failed': '$(error) SDLC：健檢失敗',
  }[kind];
  return { text: badge, level: kind === 'workflow-too-old' || kind === 'schema-mismatch' ? 'warn' : 'error', tooltip: [message], issues: [] };
}
