"use strict";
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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
// extension 本身的形狀：這幾條每一條都守一個「靜默」的失效，而不是守功能。
const strict_1 = __importDefault(require("node:assert/strict"));
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const node_test_1 = require("node:test");
const contract_1 = require("../src/contract");
const ext = path.resolve(__dirname, '..', '..');
const repo = path.resolve(ext, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ext, 'package.json'), 'utf8'));
(0, node_test_1.test)('只在裝了工作流的工作區啟動（在每個專案都亮著的外掛，使用者的第一個動作是停用它）', () => {
    strict_1.default.deepEqual(pkg.activationEvents, ['workspaceContains:.codex/bdd-workflow/bdd-workflow-version.json']);
});
(0, node_test_1.test)('受限模式（不信任的工作區）不啟動 —— 它會執行工作區裡的 .ps1', () => {
    strict_1.default.equal(pkg.capabilities?.untrustedWorkspaces?.supported, false);
});
(0, node_test_1.test)('extension 讀的 -Json 形狀 = package.json 宣告的 = sdlc.ps1 產生的', () => {
    // 三處各寫一次，任一處改了另外兩處沒跟上，doctor 的相容性判斷與 extension 的解析就會各說各話。
    const sdlc = fs.readFileSync(path.join(repo, '.codex/scripts/sdlc.ps1'), 'utf8');
    const m = /^\$JsonSchema\s*=\s*(\d+)/m.exec(sdlc);
    strict_1.default.ok(m, 'sdlc.ps1 裡找不到 $JsonSchema');
    strict_1.default.equal(Number(m[1]), contract_1.SUPPORTED_SCHEMA);
    strict_1.default.equal(pkg.codexSdlc?.jsonSchema, contract_1.SUPPORTED_SCHEMA);
});
(0, node_test_1.test)('版本號 = 工作流的 contract-version（第四處版本號，agent-lint 檢查 11 也在守）', () => {
    const ver = JSON.parse(fs.readFileSync(path.join(repo, '.codex/bdd-workflow/bdd-workflow-version.json'), 'utf8'));
    strict_1.default.equal(pkg.version, ver['contract-version']);
});
(0, node_test_1.test)('extension ID 跟 sdlc.ps1 找已安裝版本用的一致', () => {
    const sdlc = fs.readFileSync(path.join(repo, '.codex/scripts/sdlc.ps1'), 'utf8');
    const m = /^\$ExtensionId\s*=\s*'([^']+)'/m.exec(sdlc);
    strict_1.default.equal(m?.[1], `${pkg.publisher}.${pkg.name}`);
});
(0, node_test_1.test)('宣告的指令與註冊的指令雙向一致', () => {
    const src = fs.readFileSync(path.join(ext, 'src/extension.ts'), 'utf8');
    const registered = [...src.matchAll(/reg\('([^']+)'/g)].map((x) => x[1]).sort();
    const declared = pkg.contributes.commands.map((c) => c.command).sort();
    strict_1.default.deepEqual(registered, declared);
});
(0, node_test_1.test)('VS Code settings 裡沒有工作流設定（唯一真相是 sdlc.config.json）', () => {
    // user settings 每機器一份、不進版控、團隊看不到 —— 設定放錯地方會靜默消失的同一個坑。
    const keys = Object.keys(pkg.contributes.configuration.properties);
    const leaked = keys.filter((k) => /(model|effort|tuning|preset|update|check|agent)/i.test(k));
    strict_1.default.deepEqual(leaked, []);
});
(0, node_test_1.test)('extension 自己不碰網路（check = never 的保證不能被它繞過）', () => {
    // 更新檢查一律交給 sdlc.ps1 check-update（它看 update.check）。extension 只會啟動行程。
    const outDir = path.join(ext, 'out', 'src');
    const offenders = [];
    for (const f of fs.readdirSync(outDir).filter((x) => x.endsWith('.js'))) {
        const js = fs.readFileSync(path.join(outDir, f), 'utf8');
        for (const re of [/require\("(node:)?(http|https|http2|net|tls|dgram)"\)/, /\bfetch\(/, /\bWebSocket\b/, /\bXMLHttpRequest\b/]) {
            if (re.test(js))
                offenders.push(`${f}: ${re}`);
        }
    }
    strict_1.default.deepEqual(offenders, []);
});
(0, node_test_1.test)('README 講清楚三件刻意不做的事與「移除專案不等於移除 extension」', () => {
    const readme = fs.readFileSync(path.join(ext, 'README.md'), 'utf8');
    strict_1.default.match(readme, /不推測/);
    strict_1.default.match(readme, /不(自己|自行)實作/);
    strict_1.default.match(readme, /不(把|將)工作流設定存(進|入) VS Code settings/);
    strict_1.default.match(readme, /--uninstall-extension codex-sdlc\.codex-sdlc/);
});
(0, node_test_1.test)('面板永遠在；還沒裝工作流時它是安裝入口（以前這裡什麼都沒有，使用者無路可走）', () => {
    const views = pkg.contributes.views.codexSdlc;
    strict_1.default.deepEqual(views.map((v) => v.id), ['codexSdlc.status', 'codexSdlc.settings', 'codexSdlc.advanced']);
    const settings = views.find((v) => v.id === 'codexSdlc.settings');
    strict_1.default.equal(settings.when, undefined, '掛了 when 的話，沒裝工作流的工作區又會變成一片空白');
    // 另外兩個只在裝了之後出現 —— 沒裝時只剩一個帶安裝按鈕的 view，不會有兩個空殼。
    for (const v of views.filter((x) => x !== settings))
        strict_1.default.equal(v.when, 'codexSdlc.active', `${v.id} 沒裝工作流時也會出現（空的）`);
    strict_1.default.equal(views.find((v) => v.id === 'codexSdlc.advanced').visibility, 'collapsed');
    const src0 = fs.readFileSync(path.join(ext, 'src/extension.ts'), 'utf8');
    for (const v of views)
        strict_1.default.ok(src0.includes(`'${v.id}'`), `${v.id} 宣告了，但 extension.ts 沒有替它建 view`);
    // 狀態是 webview（卡片）；宣告成 webview 卻沒註冊 provider，那一塊會永遠轉圈。
    strict_1.default.equal(views[0].type, 'webview');
    strict_1.default.match(src0, /registerWebviewViewProvider\(STATUS_VIEW/);
    // 強調色要宣告，不然樹與卡片拿到的是空值（ThemeColor 指到不存在的顏色就是沒顏色）。
    const colors = pkg.contributes.colors.map((c) => c.id);
    for (const c of ['codexSdlc.accent', 'codexSdlc.accentForeground'])
        strict_1.default.ok(colors.includes(c), `沒有宣告 ${c}`);
    // effort 訊號格：tree.ts 認得的每一級都要有三張圖，少一張那一行就沒有圖示。
    const levels = [...fs.readFileSync(path.join(ext, 'src/tree.ts'), 'utf8').match(/EFFORT_ICONS = new Set\(\[([^\]]+)\]/)[1].matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
    strict_1.default.ok(levels.length >= 7);
    for (const l of levels)
        for (const v of ['dark', 'light', 'error']) {
            strict_1.default.ok(fs.existsSync(path.join(ext, 'media/icons', `effort-${l}-${v}.svg`)), `少了 media/icons/effort-${l}-${v}.svg`);
        }
    const welcome = pkg.contributes.viewsWelcome.find((w) => w.view === 'codexSdlc.settings');
    strict_1.default.ok(welcome, '沒有 welcome view —— 面板會是空的，而使用者不知道要打哪個指令');
    strict_1.default.equal(welcome.when, '!codexSdlc.active');
    strict_1.default.match(welcome.contents, /command:codexSdlc\.install\)/);
    strict_1.default.match(welcome.contents, /command:codexSdlc\.installFrom\)/);
    const src = fs.readFileSync(path.join(ext, 'src/extension.ts'), 'utf8');
    strict_1.default.match(src, /setContext', 'codexSdlc\.active'/, 'extension 沒有設這個 context key —— welcome 與面板會同時出現');
    strict_1.default.ok(fs.existsSync(path.join(ext, pkg.contributes.viewsContainers.activitybar[0].icon)), '活動列圖示不存在');
});
(0, node_test_1.test)('不在背景問 Codex 的信任狀態；信任只在使用者按下去時寫（trust-hooks）；extension 自己不叫 codex', () => {
    // doctor 4.10.0 起預設就不問，所以這裡**問的那條路一個參數都不該出現** ——
    // 帶 -CheckHookTrust 等於把那個 15 秒的子行程請回背景健檢，而「沒信任」光知道也沒用。
    // 4.28.0 起 codexSdlc.trustHooks 回來了，但不是問：它是一次使用者點頭的動作，跑 sdlc.ps1 trust-hooks 直接寫信任
    // （VS Code 的 Codex chat 沒有「Hooks need review」，以前那句「去 codex 裡按」對它的使用者按不到）。
    // 4.34.0 起 codexSdlc.codexPath 回來了，意思也不同：它是「codex 在哪」，交給 sdlc.ps1 問模型清單（debug models，
    // 0.3 秒、快取 24 小時）—— 跟信任無關，也不讓背景健檢多問任何東西。
    // app-server 由 sdlc.ps1 叫，extension 自己不碰 codex。註解先拿掉：說明為什麼不做的句子本身會提到它。
    const src = fs.readFileSync(path.join(ext, 'src/extension.ts'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    strict_1.default.doesNotMatch(src, /app-server|CheckHookTrust/);
    strict_1.default.match(src, /runSdlc\(root, 'trust-hooks', \['-Yes'\]\)/, 'trustHooks 要經過 sdlc.ps1 trust-hooks（確認框之後才帶 -Yes）');
    const codexSrc = fs.readFileSync(path.join(ext, 'src/codex.ts'), 'utf8');
    strict_1.default.doesNotMatch(codexSrc, /child_process|spawn|exec/, 'codex.ts 只找檔，不執行 codex —— 要問 codex 的一律是 sdlc.ps1');
    const ids = pkg.contributes.commands.map((c) => c.command);
    strict_1.default.ok(!ids.includes('codexSdlc.pickCodex'), 'codexSdlc.pickCodex 還在');
    strict_1.default.ok(ids.includes('codexSdlc.trustHooks'), '「hooks 沒在跑」的按鈕指向 codexSdlc.trustHooks，它要有宣告');
});
(0, node_test_1.test)('內附的 payload 不進版控、但要進 vsix（repo 裡長期躺著第二份 .codex/ 就是分岔的形狀）', () => {
    strict_1.default.match(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), /^vscode-extension\/payload\/$/m);
    strict_1.default.doesNotMatch(fs.readFileSync(path.join(ext, '.vscodeignore'), 'utf8'), /^payload/m);
});
(0, node_test_1.test)('選單引用的指令都有宣告；需要參數的指令不出現在命令面板', () => {
    const declared = new Set(pkg.contributes.commands.map((c) => c.command));
    const menus = pkg.contributes.menus;
    for (const [where, items] of Object.entries(menus)) {
        for (const m of items)
            strict_1.default.ok(declared.has(m.command), `${where} 引用了沒宣告的 ${m.command}`);
    }
    const hidden = new Set(menus.commandPalette.filter((m) => m.when === 'false').map((m) => m.command));
    for (const c of ['codexSdlc.editSetting', 'codexSdlc.applyProposalFor', 'codexSdlc.openFile'])
        strict_1.default.ok(hidden.has(c), `${c} 從命令面板叫會沒有參數`);
});
(0, node_test_1.test)('面板的行內按鈕：tree.ts 產生的每一種標記都有對應的按鈕', () => {
    const tree = fs.readFileSync(path.join(ext, 'src/tree.ts'), 'utf8');
    const tags = new Set([...tree.matchAll(/contextValue: (?:[^,}]*\? )?'([A-Za-z]+)'(?: : '([A-Za-z]+)')?/g)].flatMap((m) => [m[1], m[2]]).filter(Boolean));
    const whens = pkg.contributes.menus['view/item/context'].map((m) => m.when).join(' ');
    for (const t of tags) {
        if (t === 'openable')
            continue; // 點一下就開，不需要行內按鈕
        strict_1.default.ok(whens.includes(t) || new RegExp(t.replace(/(On|Off)$/, '')).test(whens), `contextValue ${t} 沒有任何行內按鈕`);
    }
    strict_1.default.ok(tags.size >= 6, `只抓到 ${[...tags].join(',')} —— 這條測試的 regex 跟 tree.ts 對不上了`);
});
(0, node_test_1.test)('四步引導的每一頁都在，而且會進 vsix（.vscodeignore 沒排除它們）', () => {
    const steps = pkg.contributes.walkthroughs[0].steps;
    strict_1.default.equal(steps.length, 4);
    const ignore = fs.readFileSync(path.join(ext, '.vscodeignore'), 'utf8');
    for (const s of steps) {
        strict_1.default.ok(fs.existsSync(path.join(ext, s.media.markdown)), `${s.media.markdown} 不存在`);
        strict_1.default.match(s.description, /\]\(command:codexSdlc\.[A-Za-z]+\)/, '每一步都要有一個按鈕');
    }
    strict_1.default.doesNotMatch(ignore, /^media/m);
});
(0, node_test_1.test)('extension 自己不寫 sdlc.config.json（寫檔只經過 sdlc.ps1 set）', () => {
    // 以前 extension 自己做文字層修改；兩條寫檔路徑、兩套驗證，就是 set 要消掉的東西。
    for (const f of fs.readdirSync(path.join(ext, 'src'))) {
        const code = fs.readFileSync(path.join(ext, 'src', f), 'utf8');
        strict_1.default.doesNotMatch(code, /from 'jsonc-parser'[\s\S]*\b(modify|applyEdits)\b/, `${f} 又開始自己改設定檔了`);
        if (/writeFileSync/.test(code)) {
            strict_1.default.doesNotMatch(code, /writeFileSync\([^)]*CONFIG_REL/, `${f} 直接寫 sdlc.config.json`);
        }
    }
});
