"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const codex_1 = require("../src/codex");
// 假的目錄樹：key 是目錄（已經 join 好的路徑），value 是裡面的東西。
function tree(dirs) {
    return (dir) => dirs[dir] ?? [];
}
(0, node_test_1.test)('OpenAI 擴充內附的 codex：bin/<平台>/codex.exe 找得到（Windows 不分大小寫）', () => {
    const ext = 'C:\\Users\\u\\.vscode\\extensions\\openai.chatgpt-26.5.1-win32-x64';
    const list = tree({
        [`${ext}\\bin`]: [{ name: 'windows-x86_64', dir: true }],
        [`${ext}\\bin\\windows-x86_64`]: [{ name: 'rg.exe', dir: false }, { name: 'Codex.EXE', dir: false }],
    });
    strict_1.default.equal((0, codex_1.findBundledCodex)(ext, 'win32', list), `${ext}\\bin\\windows-x86_64\\Codex.EXE`);
});
(0, node_test_1.test)('macOS／Linux 找的是沒有副檔名的 codex；兩層以內才算', () => {
    const ext = '/home/u/.vscode/extensions/openai.chatgpt-26.5.1-linux-x64';
    const deep = tree({
        [`${ext}/bin`]: [{ name: 'a', dir: true }],
        [`${ext}/bin/a`]: [{ name: 'b', dir: true }],
        [`${ext}/bin/a/b`]: [{ name: 'c', dir: true }, { name: 'codex', dir: false }],
        [`${ext}/bin/a/b/c`]: [{ name: 'codex', dir: false }],
    });
    strict_1.default.equal((0, codex_1.findBundledCodex)(ext, 'linux', deep), `${ext}/bin/a/b/codex`);
    const tooDeep = tree({
        [`${ext}/bin`]: [{ name: 'a', dir: true }],
        [`${ext}/bin/a`]: [{ name: 'b', dir: true }],
        [`${ext}/bin/a/b`]: [{ name: 'c', dir: true }],
        [`${ext}/bin/a/b/c`]: [{ name: 'codex', dir: false }],
    });
    strict_1.default.equal((0, codex_1.findBundledCodex)(ext, 'linux', tooDeep), undefined);
});
(0, node_test_1.test)('擴充裡沒有 bin／沒有 codex → undefined（交給 sdlc.ps1 自己找）', () => {
    strict_1.default.equal((0, codex_1.findBundledCodex)('/x/openai.chatgpt-1', 'darwin', tree({})), undefined);
    strict_1.default.equal((0, codex_1.findBundledCodex)('C:\\x', 'win32', tree({ 'C:\\x\\bin': [{ name: 'codex.cmd', dir: false }] })), undefined);
});
(0, node_test_1.test)('沒設 codexPath、PATH 上的事交給腳本：只帶擴充內附的位置', () => {
    const r = (0, codex_1.codexArgs)({ setting: '', settingExists: false, editorCodex: 'C:\\e\\codex.exe', scriptVersion: codex_1.MIN_EDITOR_CODEX_VERSION });
    strict_1.default.deepEqual(r, { args: ['-EditorCodexPath', 'C:\\e\\codex.exe'] });
});
(0, node_test_1.test)('舊版 sdlc.ps1 不認得 -EditorCodexPath → 不帶（帶了整支腳本參數錯誤）', () => {
    strict_1.default.deepEqual((0, codex_1.codexArgs)({ setting: '', settingExists: false, editorCodex: 'C:\\e\\codex.exe', scriptVersion: '4.33.0' }).args, []);
    strict_1.default.deepEqual((0, codex_1.codexArgs)({ setting: '', settingExists: false, editorCodex: 'C:\\e\\codex.exe' }).args, [], '看不出版本就一個都不帶');
});
(0, node_test_1.test)('設了 codexPath 而且檔在 → 只帶 -CodexPath（它優先於一切）；4.11.0 以前的腳本不認得就不帶', () => {
    strict_1.default.deepEqual((0, codex_1.codexArgs)({ setting: ' D:\\codex.exe ', settingExists: true, editorCodex: 'C:\\e\\codex.exe', scriptVersion: '4.34.0' }), { args: ['-CodexPath', 'D:\\codex.exe'] });
    strict_1.default.deepEqual((0, codex_1.codexArgs)({ setting: 'D:\\codex.exe', settingExists: true, scriptVersion: '4.11.0' }).args, ['-CodexPath', 'D:\\codex.exe']);
    strict_1.default.deepEqual((0, codex_1.codexArgs)({ setting: 'D:\\codex.exe', settingExists: true, scriptVersion: '4.10.0' }).args, []);
});
(0, node_test_1.test)('codexPath 指向不在的檔 → 不帶過去、講明是設定錯，照舊自動找', () => {
    const r = (0, codex_1.codexArgs)({ setting: 'D:\\nope\\codex.exe', settingExists: false, editorCodex: 'C:\\e\\codex.exe', scriptVersion: '4.34.0' });
    strict_1.default.deepEqual(r.args, ['-EditorCodexPath', 'C:\\e\\codex.exe']);
    strict_1.default.match(r.problem ?? '', /codexSdlc\.codexPath.*D:\\nope\\codex\.exe/);
});
