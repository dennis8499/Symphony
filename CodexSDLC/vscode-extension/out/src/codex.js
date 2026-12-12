"use strict";
// 找 Codex 執行檔、決定要帶給 sdlc.ps1 哪些跟 codex 有關的參數。**不 import vscode** —— 這一層要能在純 Node 底下測。
//
// model／effort 的選項與驗證來自 sdlc.ps1 問 codex 本身要來的清單（codex debug models），extension 不自己維護。
// 只用 VS Code 的 Codex chat、從沒裝過 CLI 的人，PATH 上沒有 codex —— 但 OpenAI 的 VS Code 擴充（openai.chatgpt）
// 自己帶了一份，他的 chat 與子代理就是那一份在跑。它裝在哪只有 VS Code 說得準（Insiders、Cursor、可攜版、Remote
// 的擴充目錄都不一樣），所以 extension 問 VS Code，再用 -EditorCodexPath 交給 sdlc.ps1。
// 找的順序（-CodexPath ＞ PATH ＞ 擴充內附的）只在腳本那一側定義一次，這裡不重寫。
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.MIN_EDITOR_CODEX_VERSION = exports.MIN_CODEX_PATH_VERSION = exports.OPENAI_EXTENSION_ID = void 0;
exports.findBundledCodex = findBundledCodex;
exports.codexArgs = codexArgs;
const path = __importStar(require("node:path"));
const contract_1 = require("./contract");
exports.OPENAI_EXTENSION_ID = 'openai.chatgpt';
// sdlc.ps1 從這一版起認得 -CodexPath；更舊的帶了整支腳本參數錯誤。
exports.MIN_CODEX_PATH_VERSION = '4.11.0';
// sdlc.ps1 從這一版起認得 -EditorCodexPath。
exports.MIN_EDITOR_CODEX_VERSION = '4.34.0';
// 擴充內附的 codex：<extensionPath>/bin/ 底下兩層內的 codex(.exe)，跟 sdlc.ps1 的 Find-EditorBundledCodex 同一套找法
// （觀察到的形狀是 bin/<平台>/codex.exe）。位置是推的、沒在裝了 OpenAI 擴充的機器上看過（docs/maintainers.md）。
function findBundledCodex(extensionPath, platform, list) {
    const p = platform === 'win32' ? path.win32 : path.posix;
    const want = platform === 'win32' ? 'codex.exe' : 'codex';
    const same = (a) => (platform === 'win32' ? a.toLowerCase() === want : a === want);
    const walk = (dir, depth) => {
        const entries = list(dir);
        const hit = entries.find((e) => !e.dir && same(e.name));
        if (hit)
            return p.join(dir, hit.name);
        if (depth === 0)
            return undefined;
        for (const e of entries.filter((x) => x.dir).sort((a, b) => a.name.localeCompare(b.name))) {
            const r = walk(p.join(dir, e.name), depth - 1);
            if (r)
                return r;
        }
        return undefined;
    };
    return walk(p.join(extensionPath, 'bin'), 2);
}
function codexArgs(i) {
    const v = i.scriptVersion;
    const knows = (min) => !!v && (0, contract_1.compareVersions)(v, min) >= 0;
    const setting = i.setting.trim();
    let problem;
    if (setting) {
        // 指錯了不帶過去：帶了，腳本只會說「找不到 codex，去設定 codexSdlc.codexPath」—— 而他就是設了才壞的。
        if (!i.settingExists)
            problem = `設定 codexSdlc.codexPath 指向的檔不在：${setting} —— 先改回自動找（PATH 上的，再來是 OpenAI 擴充內附的）`;
        else if (knows(exports.MIN_CODEX_PATH_VERSION))
            return { args: ['-CodexPath', setting] };
    }
    const args = i.editorCodex && knows(exports.MIN_EDITOR_CODEX_VERSION) ? ['-EditorCodexPath', i.editorCodex] : [];
    return problem ? { args, problem } : { args };
}
