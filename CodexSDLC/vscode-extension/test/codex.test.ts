import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codexArgs, findBundledCodex, MIN_EDITOR_CODEX_VERSION, type DirEntry } from '../src/codex';

// 假的目錄樹：key 是目錄（已經 join 好的路徑），value 是裡面的東西。
function tree(dirs: Record<string, DirEntry[]>) {
  return (dir: string) => dirs[dir] ?? [];
}

test('OpenAI 擴充內附的 codex：bin/<平台>/codex.exe 找得到（Windows 不分大小寫）', () => {
  const ext = 'C:\\Users\\u\\.vscode\\extensions\\openai.chatgpt-26.5.1-win32-x64';
  const list = tree({
    [`${ext}\\bin`]: [{ name: 'windows-x86_64', dir: true }],
    [`${ext}\\bin\\windows-x86_64`]: [{ name: 'rg.exe', dir: false }, { name: 'Codex.EXE', dir: false }],
  });
  assert.equal(findBundledCodex(ext, 'win32', list), `${ext}\\bin\\windows-x86_64\\Codex.EXE`);
});

test('macOS／Linux 找的是沒有副檔名的 codex；兩層以內才算', () => {
  const ext = '/home/u/.vscode/extensions/openai.chatgpt-26.5.1-linux-x64';
  const deep = tree({
    [`${ext}/bin`]: [{ name: 'a', dir: true }],
    [`${ext}/bin/a`]: [{ name: 'b', dir: true }],
    [`${ext}/bin/a/b`]: [{ name: 'c', dir: true }, { name: 'codex', dir: false }],
    [`${ext}/bin/a/b/c`]: [{ name: 'codex', dir: false }],
  });
  assert.equal(findBundledCodex(ext, 'linux', deep), `${ext}/bin/a/b/codex`);
  const tooDeep = tree({
    [`${ext}/bin`]: [{ name: 'a', dir: true }],
    [`${ext}/bin/a`]: [{ name: 'b', dir: true }],
    [`${ext}/bin/a/b`]: [{ name: 'c', dir: true }],
    [`${ext}/bin/a/b/c`]: [{ name: 'codex', dir: false }],
  });
  assert.equal(findBundledCodex(ext, 'linux', tooDeep), undefined);
});

test('擴充裡沒有 bin／沒有 codex → undefined（交給 sdlc.ps1 自己找）', () => {
  assert.equal(findBundledCodex('/x/openai.chatgpt-1', 'darwin', tree({})), undefined);
  assert.equal(findBundledCodex('C:\\x', 'win32', tree({ 'C:\\x\\bin': [{ name: 'codex.cmd', dir: false }] })), undefined);
});

test('沒設 codexPath、PATH 上的事交給腳本：只帶擴充內附的位置', () => {
  const r = codexArgs({ setting: '', settingExists: false, editorCodex: 'C:\\e\\codex.exe', scriptVersion: MIN_EDITOR_CODEX_VERSION });
  assert.deepEqual(r, { args: ['-EditorCodexPath', 'C:\\e\\codex.exe'] });
});

test('舊版 sdlc.ps1 不認得 -EditorCodexPath → 不帶（帶了整支腳本參數錯誤）', () => {
  assert.deepEqual(codexArgs({ setting: '', settingExists: false, editorCodex: 'C:\\e\\codex.exe', scriptVersion: '4.33.0' }).args, []);
  assert.deepEqual(codexArgs({ setting: '', settingExists: false, editorCodex: 'C:\\e\\codex.exe' }).args, [], '看不出版本就一個都不帶');
});

test('設了 codexPath 而且檔在 → 只帶 -CodexPath（它優先於一切）；4.11.0 以前的腳本不認得就不帶', () => {
  assert.deepEqual(codexArgs({ setting: ' D:\\codex.exe ', settingExists: true, editorCodex: 'C:\\e\\codex.exe', scriptVersion: '4.34.0' }), { args: ['-CodexPath', 'D:\\codex.exe'] });
  assert.deepEqual(codexArgs({ setting: 'D:\\codex.exe', settingExists: true, scriptVersion: '4.11.0' }).args, ['-CodexPath', 'D:\\codex.exe']);
  assert.deepEqual(codexArgs({ setting: 'D:\\codex.exe', settingExists: true, scriptVersion: '4.10.0' }).args, []);
});

test('codexPath 指向不在的檔 → 不帶過去、講明是設定錯，照舊自動找', () => {
  const r = codexArgs({ setting: 'D:\\nope\\codex.exe', settingExists: false, editorCodex: 'C:\\e\\codex.exe', scriptVersion: '4.34.0' });
  assert.deepEqual(r.args, ['-EditorCodexPath', 'C:\\e\\codex.exe']);
  assert.match(r.problem ?? '', /codexSdlc\.codexPath.*D:\\nope\\codex\.exe/);
});
