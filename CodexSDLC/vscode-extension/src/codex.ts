// 找 Codex 執行檔、決定要帶給 sdlc.ps1 哪些跟 codex 有關的參數。**不 import vscode** —— 這一層要能在純 Node 底下測。
//
// model／effort 的選項與驗證來自 sdlc.ps1 問 codex 本身要來的清單（codex debug models），extension 不自己維護。
// 只用 VS Code 的 Codex chat、從沒裝過 CLI 的人，PATH 上沒有 codex —— 但 OpenAI 的 VS Code 擴充（openai.chatgpt）
// 自己帶了一份，他的 chat 與子代理就是那一份在跑。它裝在哪只有 VS Code 說得準（Insiders、Cursor、可攜版、Remote
// 的擴充目錄都不一樣），所以 extension 問 VS Code，再用 -EditorCodexPath 交給 sdlc.ps1。
// 找的順序（-CodexPath ＞ PATH ＞ 擴充內附的）只在腳本那一側定義一次，這裡不重寫。

import * as path from 'node:path';
import { compareVersions } from './contract';

export const OPENAI_EXTENSION_ID = 'openai.chatgpt';
// sdlc.ps1 從這一版起認得 -CodexPath；更舊的帶了整支腳本參數錯誤。
export const MIN_CODEX_PATH_VERSION = '4.11.0';
// sdlc.ps1 從這一版起認得 -EditorCodexPath。
export const MIN_EDITOR_CODEX_VERSION = '4.34.0';

export interface DirEntry { name: string; dir: boolean }
// 讀不到（不存在、沒權限）回空陣列，不要丟例外。
export type ListDir = (dir: string) => DirEntry[];

// 擴充內附的 codex：<extensionPath>/bin/ 底下兩層內的 codex(.exe)，跟 sdlc.ps1 的 Find-EditorBundledCodex 同一套找法
// （觀察到的形狀是 bin/<平台>/codex.exe）。位置是推的、沒在裝了 OpenAI 擴充的機器上看過（docs/maintainers.md）。
export function findBundledCodex(extensionPath: string, platform: NodeJS.Platform, list: ListDir): string | undefined {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const want = platform === 'win32' ? 'codex.exe' : 'codex';
  const same = (a: string) => (platform === 'win32' ? a.toLowerCase() === want : a === want);
  const walk = (dir: string, depth: number): string | undefined => {
    const entries = list(dir);
    const hit = entries.find((e) => !e.dir && same(e.name));
    if (hit) return p.join(dir, hit.name);
    if (depth === 0) return undefined;
    for (const e of entries.filter((x) => x.dir).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = walk(p.join(dir, e.name), depth - 1);
      if (r) return r;
    }
    return undefined;
  };
  return walk(p.join(extensionPath, 'bin'), 2);
}

export interface CodexArgsInput {
  setting: string;               // codexSdlc.codexPath（空 = 自動找）
  settingExists: boolean;        // 那個檔在不在
  editorCodex?: string;          // OpenAI 擴充內附的那一份（沒裝擴充、或沒找到 = undefined）
  scriptVersion?: string;        // 這次要跑的那支 sdlc.ps1 的版本（看不出來 = 一個都不帶）
}
export interface CodexArgs { args: string[]; problem?: string }

export function codexArgs(i: CodexArgsInput): CodexArgs {
  const v = i.scriptVersion;
  const knows = (min: string) => !!v && compareVersions(v, min) >= 0;
  const setting = i.setting.trim();
  let problem: string | undefined;
  if (setting) {
    // 指錯了不帶過去：帶了，腳本只會說「找不到 codex，去設定 codexSdlc.codexPath」—— 而他就是設了才壞的。
    if (!i.settingExists) problem = `設定 codexSdlc.codexPath 指向的檔不在：${setting} —— 先改回自動找（PATH 上的，再來是 OpenAI 擴充內附的）`;
    else if (knows(MIN_CODEX_PATH_VERSION)) return { args: ['-CodexPath', setting] };
  }
  const args = i.editorCodex && knows(MIN_EDITOR_CODEX_VERSION) ? ['-EditorCodexPath', i.editorCodex] : [];
  return problem ? { args, problem } : { args };
}
