const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const net = require('node:net');
const { prepareRuntime, auditRuntime } = require('./runtime.cjs');

// A slow Windows runner can spend most of a fixture's budget starting a fresh shell.
// Scope this override to test children only. Never shorten or disable the normal timeout.
const timeoutFloor = Number(process.env.SYMPHONY_TEST_POWERSHELL_TIMEOUT_MS ?? 0);
assert.ok(Number.isSafeInteger(timeoutFloor) && timeoutFloor >= 0 && timeoutFloor <= 120000,
  'SYMPHONY_TEST_POWERSHELL_TIMEOUT_MS must be an integer from 0 to 120000.');
const shellTimeout = (normal) => Math.max(normal, timeoutFloor);

const source = path.resolve(__dirname, '..');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('portable runtime is reproducible and retains the source release', async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-sdlc-runtime-test-'));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const before = await fs.readFile(path.join(source, '.codex', 'hooks.json'));
  const gates = ['dlp-gate.ps1', 'guideline-gate.ps1', 'build-check.ps1'];
  const sourceGates = new Map();
  for (const name of gates) sourceGates.set(name, await fs.readFile(path.join(source, '.codex', 'scripts', name), 'utf8'));
  const sourceAgents = new Map();
  for (const name of ['sa-analyst', 'implementer', 'reviewer']) {
    sourceAgents.set(name, await fs.readFile(path.join(source, '.codex', 'agents', `${name}.toml`), 'utf8'));
  }
  const first = path.join(sandbox, 'output with spaces', 'first');
  const second = path.join(sandbox, 'another output', 'second');
  const a = await prepareRuntime(source, first);
  const b = await prepareRuntime(source, second);
  assert.equal(a.workflowVersion, '5.3.1');
  assert.deepEqual(a, b);
  assert.equal(hash(await fs.readFile(path.join(source, '.codex', 'hooks.json'))), hash(before));

  for (const root of [first, second]) {
    assert.deepEqual(await auditRuntime(root), []);
    const original = await fs.readFile(path.join(source, '.codex', 'scripts', 'delivery-check.ps1'));
    assert.deepEqual(await fs.readFile(path.join(root, '.codex', 'scripts', 'delivery-check.ps1')), original);
    const prompt = await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8');
    assert.match(prompt, /pwsh -NoProfile -ExecutionPolicy Bypass -File "\$env:SYMPHONY_SDLC_ROOT\/\.codex\/scripts\/delivery-check\.ps1"/);
    const agent = await fs.readFile(path.join(root, '.codex', 'agents', 'sa-analyst.toml'), 'utf8');
    assert.match(agent, /pwsh -NoProfile -ExecutionPolicy Bypass -File "\$env:SYMPHONY_SDLC_ROOT\/\.codex\/scripts\/repo-index\.ps1"/);
    for (const name of sourceAgents.keys()) {
      const runtimeAgent = await fs.readFile(path.join(root, '.codex', 'agents', `${name}.toml`), 'utf8');
      assert.match(runtimeAgent, /^sandbox_mode = "workspace-write"$/m, name);
      assert.doesNotMatch(runtimeAgent, /^sandbox_mode\s*=\s*"danger-full-access"/m, name);
      assert.equal(await fs.readFile(path.join(source, '.codex', 'agents', `${name}.toml`), 'utf8'), sourceAgents.get(name));
    }
    const hooks = JSON.parse(await fs.readFile(path.join(root, '.codex', 'hooks.json'), 'utf8'));
    const entries = Object.values(hooks.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks));
    assert.equal(entries.length, 4);
    assert.ok(entries.every((h) => h.command.includes('"$SYMPHONY_SDLC_ROOT/.codex/scripts/')));
    assert.ok(entries.every((h) => h.commandWindows.includes('"$env:SYMPHONY_SDLC_ROOT/.codex/scripts/')));
    assert.equal(entries.filter((h) => h.command.includes('/build-forward.ps1"')).length, 1);
    assert.ok(entries.every((h) => !h.command.includes('/build-check.ps1"')));
    for (const name of ['build-forward.ps1', 'build-sandbox.ps1']) {
      const rel = `.codex/scripts/${name}`;
      assert.equal(a.files[rel], hash(await fs.readFile(path.join(root, rel))));
      assert.deepEqual(await fs.readFile(path.join(root, rel)), await fs.readFile(path.join(__dirname, name)));
    }
    assert.match(await fs.readFile(path.join(root, '.codex', 'scripts', 'agent-lint.ps1'), 'utf8'), /'build-forward\.ps1'\s*=\s*@\('apply_patch'\)/);
    for (const group of hooks.hooks.PostToolUse) {
      const matcher = new RegExp(group.matcher);
      assert.ok(matcher.test('exec_command'), group.matcher);
      assert.ok(matcher.test('write_stdin'), group.matcher);
    }
    const parsers = [];
    for (const name of gates) {
      const generated = await fs.readFile(path.join(root, '.codex', 'scripts', name), 'utf8');
      const parser = /function Read-HookPayload\([\s\S]*?\n}\r?\n/.exec(generated);
      assert.ok(parser, name);
      parsers.push(parser[0]);
      assert.equal(await fs.readFile(path.join(source, '.codex', 'scripts', name), 'utf8'), sourceGates.get(name));
    }
    assert.ok(parsers.every((parser) => parser === parsers[0]), 'all three gates must use the same payload parser');
    const handoff = await fs.readFile(path.join(root, '.codex', 'scripts', 'handoff-lint.ps1'), 'utf8');
    assert.match(handoff, /SYMPHONY_SDLC_CONFIG/);
    assert.match(handoff, /SYMPHONY_SDLC_ROOT/);
    const sdlc = await fs.readFile(path.join(root, '.codex', 'scripts', 'sdlc.ps1'), 'utf8');
    assert.match(sdlc, /function Get-SymphonyConfigPath/);
    assert.match(sdlc, /\$agentDir = Join-Path \(Get-SymphonyToolRoot \$root\) '\.codex\/agents'/);
    assert.match(sdlc, /reason = 'symphony-session-hooks'/);
    assert.match(sdlc, /error = 'symphony-managed'/);
    const learning = await fs.readFile(path.join(root, '.agents', 'skills', 'review-learning', 'SKILL.md'), 'utf8');
    assert.match(learning, /pwsh -NoProfile -ExecutionPolicy Bypass -File "\$env:SYMPHONY_SDLC_ROOT\/\.codex\/scripts\/sdlc\.ps1" learn/);
    assert.doesNotMatch(learning, /\.\.\/\.codex\/bdd-workflow\/rules\.schema\.json/);
  }
});

const psParserAvailable = process.platform === 'win32' && spawnSync('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'
], { timeout: shellTimeout(10000), stdio: 'ignore' }).status === 0;

test('generated production PowerShell scripts parse when read as UTF-8', { skip: !psParserAvailable }, async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-sdlc-runtime-test-'));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const output = path.join(sandbox, 'runtime with spaces');
  await prepareRuntime(source, output);
  const expression = String.raw`
$ErrorActionPreference = 'Stop'
$bad = @()
Get-ChildItem -LiteralPath (Join-Path $env:SYMPHONY_SDLC_TEST_ROOT '.codex/scripts') -Filter '*.ps1' -File -Recurse |
  Where-Object { $_.FullName -notmatch '[\\/]tests[\\/]' } | ForEach-Object {
    $tokens = $null; $errors = $null
    $inputText = [IO.File]::ReadAllText($_.FullName, [Text.Encoding]::UTF8)
    [Management.Automation.Language.Parser]::ParseInput($inputText, [ref]$tokens, [ref]$errors) | Out-Null
    foreach ($e in @($errors)) { $bad += "$($_.Name):$($e.Extent.StartLineNumber):$($e.ErrorId)" }
  }
if ($bad.Count) { [Console]::Error.WriteLine(($bad -join [Environment]::NewLine)); exit 1 }
`;
  const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(expression, 'utf16le').toString('base64')], {
    env: { ...process.env, SYMPHONY_SDLC_TEST_ROOT: output }, encoding: 'utf8', timeout: shellTimeout(30000),
  });
  if (ps.error) throw ps.error;
  assert.equal(ps.status, 0, ps.stderr || String(ps.error));
});

const pwshProbe = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], {
  timeout: shellTimeout(10000), encoding: 'utf8', windowsHide: true,
});
const pwshAvailable = pwshProbe.status === 0 && Number(pwshProbe.stdout.trim()) >= 7;

test('build hook forwards events and fails closed when its broker is unavailable or invalid', {
  skip: !(pwshAvailable || psParserAvailable),
}, async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-sdlc-forward-test-'));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const output = path.join(sandbox, 'runtime');
  const issue = path.join(sandbox, 'issue');
  await fs.mkdir(issue);
  const manifest = await prepareRuntime(source, output);
  assert.ok(manifest.files['.codex/scripts/build-forward.ps1']);
  const shim = path.join(output, '.codex', 'scripts', 'build-forward.ps1');
  const token = 'a'.repeat(64);
  const received = [];
  const server = net.createServer((socket) => {
    let line = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      line += chunk;
      if (!line.includes('\n')) return;
      const request = JSON.parse(line.slice(0, line.indexOf('\n')));
      received.push(request);
      const reply = received.length === 1 ? { exit: 0, stdout: '建置完成\n', stderr: '' }
        : received.length === 2 ? { exit: 2, stdout: '', stderr: '建置失敗\n' }
          : { exit: 0, stdout: 'invalid response', stderr: 4 };
      socket.end(JSON.stringify(reply) + '\n');
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.listening ? new Promise((resolve) => server.close(resolve)) : undefined);
  const port = server.address().port;
  const host = pwshAvailable ? 'pwsh' : 'powershell.exe';
  const run = (payload, chosenToken = token) => new Promise((resolve, reject) => {
    const child = spawn(host, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', shim], {
      cwd: issue, windowsHide: true, env: { ...process.env, SYMPHONY_SDLC_BUILD_PORT: String(port),
        SYMPHONY_SDLC_BUILD_TOKEN: chosenToken }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    const timer = setTimeout(() => child.kill(), 20000);
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.stdin.on('error', () => {});
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8') }); });
    child.stdin.end(payload);
  });
  const event = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: { command: 'fixture' } });
  assert.deepEqual(await run(event), { code: 0, stdout: '建置完成\n', stderr: '' });
  assert.deepEqual(received[0], { token, payload: event });
  assert.deepEqual(await run(event), { code: 2, stdout: '', stderr: '建置失敗\n' });
  assert.equal((await run(event)).code, 2, 'invalid broker responses cannot allow execution');
  assert.equal((await run(event, 'not-a-token')).code, 2, 'invalid broker configuration cannot allow execution');
  assert.equal((await run('x'.repeat(1024 * 1024 + 1))).code, 2, 'oversized hook events cannot allow execution');
  assert.equal(received.length, 3);
  await new Promise((resolve) => server.close(resolve));
  assert.equal((await run(event)).code, 2, 'an unavailable broker cannot allow execution');
});

test('sandbox build wrapper reads a bounded request and propagates the check result', {
  skip: !(pwshAvailable || psParserAvailable),
}, async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-sdlc-wrapper-test-'));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const scripts = path.join(sandbox, 'scripts with spaces');
  await fs.mkdir(scripts);
  await fs.copyFile(path.join(__dirname, 'build-sandbox.ps1'), path.join(scripts, 'build-sandbox.ps1'));
  await fs.writeFile(path.join(scripts, 'build-check.ps1'),
    "param([string]$Payload, [int]$DebounceSeconds = 90)\nif ($Payload -eq '{\"fixture\":true}' -and $DebounceSeconds -eq 0) { [Console]::Out.Write('received'); exit 0 }\nexit 2\n");
  const request = path.join(sandbox, 'request.json');
  await fs.writeFile(request, '{"fixture":true}');
  const host = pwshAvailable ? 'pwsh' : 'powershell.exe';
  const invoke = (file) => spawnSync(host, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(scripts, 'build-sandbox.ps1'), '-Request', file], { cwd: sandbox, encoding: 'utf8', timeout: shellTimeout(15000), windowsHide: true });
  const ok = invoke(request);
  assert.equal(ok.status, 0, ok.stderr || String(ok.error));
  assert.equal(ok.stdout, 'received');
  const positional = spawnSync(host, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(scripts, 'build-sandbox.ps1'), request], { cwd: sandbox, encoding: 'utf8', timeout: shellTimeout(15000), windowsHide: true });
  assert.equal(positional.status, 0, positional.stderr || String(positional.error));
  assert.equal(positional.stdout, 'received');
  assert.equal(invoke('request.json').status, 2, 'the request path must be absolute');
  await fs.writeFile(request, 'x'.repeat(1024 * 1024 + 1));
  assert.equal(invoke(request).status, 2, 'oversized request files are rejected');
});

async function runPostToolGateCases(t, host) {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-sdlc-gate-test-'));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const output = path.join(sandbox, 'runtime with spaces');
  const issue = path.join(sandbox, 'issue with spaces');
  for (const dir of ['bdd-docs', 'guidelines', 'src']) await fs.mkdir(path.join(issue, dir), { recursive: true });
  // PostToolUse receives an event immediately after a file change. Generating the
  // runtime and starting multiple shells can outlast the hook's 120-second window.
  const writeNotes = () => fs.writeFile(path.join(issue, 'bdd-docs', 'notes.md'), 'Contact test.user@example.com');
  const writeQuery = () => fs.writeFile(path.join(issue, 'src', 'query.sql'), 'SELECT * FROM t WITH (NOLOCK)');
  const writeSource = () => fs.writeFile(path.join(issue, 'src', 'App.cs'), 'class App {}');
  await fs.writeFile(path.join(issue, 'guidelines', 'rules.json'), JSON.stringify({ rules: [
    { id: 'no-nolock', pattern: 'NOLOCK', severity: 'block', message: 'no nolock' },
  ] }));
  await prepareRuntime(source, output);
  const windowsPowerShell = host === 'powershell.exe';
  if (windowsPowerShell) {
    const addBom = async (dir) => {
      for (const e of await fs.readdir(dir, { withFileTypes: true })) {
        const file = path.join(dir, e.name);
        if (e.isDirectory()) await addBom(file);
        else if (e.name.endsWith('.ps1')) await fs.writeFile(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), await fs.readFile(file)]));
      }
    };
    await addBom(path.join(output, '.codex', 'scripts'));
  }
  const invoke = (script, tool, command, args = [], extra = {}) => {
    const input = tool === 'write_stdin' ? { session_id: 7, chars: command } : { cmd: command, ...extra };
    if (windowsPowerShell && script === 'dlp-gate.ps1') args = [...args, '-ScanScript', path.join(output, '.codex', 'scripts', 'dlp-residual-scan.ps1')];
    const result = spawnSync(host, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(output, '.codex', 'scripts', script), ...args], {
      cwd: issue, input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: input }),
      encoding: 'utf8', timeout: shellTimeout(15000), windowsHide: true,
    });
    if (result.error) throw result.error;
    return result;
  };
  for (const tool of ['exec_command', 'write_stdin']) {
    await writeNotes();
    const writeDlp = invoke('dlp-gate.ps1', tool, "Set-Content -LiteralPath 'bdd-docs/notes.md' -Value 'x'", ['-Json']);
    assert.equal(writeDlp.status, 2, `${tool}: ${writeDlp.stderr}`);
    await writeQuery();
    const writeRules = invoke('guideline-gate.ps1', tool, "Set-Content -LiteralPath 'src/query.sql' -Value 'x'", ['-Json']);
    assert.equal(writeRules.status, 2, `${tool}: ${writeRules.stderr}`);
    await writeSource();
    const writeCode = invoke('build-check.ps1', tool, "Set-Content -LiteralPath 'src/App.cs' -Value 'x'", ['-WhatIfPaths']);
    assert.equal(writeCode.status, 0, `${tool}: ${writeCode.stderr}`);
    assert.match(writeCode.stdout, /triggering=1/, tool);
  }
  // Reads of recently edited files must still be recognized as reads.
  await writeNotes();
  const readDlp = invoke('dlp-gate.ps1', 'exec_command', "Get-Content -LiteralPath 'bdd-docs/notes.md'", ['-Json']);
  assert.equal(readDlp.status, 0, readDlp.stderr);
  await writeQuery();
  const readRules = invoke('guideline-gate.ps1', 'exec_command', "Get-Content -LiteralPath 'src/query.sql'", ['-Json']);
  assert.equal(readRules.status, 0, readRules.stderr);
  await writeSource();
  const readCode = invoke('build-check.ps1', 'exec_command', "Get-Content -LiteralPath 'src/App.cs'", ['-WhatIfPaths']);
  assert.equal(readCode.status, 0, readCode.stderr);
  assert.match(readCode.stdout, /triggering=0/);
  await writeQuery();
  const pipeline = invoke('guideline-gate.ps1', 'exec_command', "Get-Content 'src/query.sql' | Set-Content 'src/query.sql'", ['-Json']);
  assert.equal(pipeline.status, 2, pipeline.stderr || pipeline.stdout);
  await writeQuery();
  const nested = invoke('guideline-gate.ps1', 'exec_command', 'Set-Content -Path query.sql -Value x', ['-Json'], { workdir: path.join(issue, 'src') });
  assert.equal(nested.status, 2, nested.stderr || nested.stdout);
  for (const [script, args] of [['dlp-gate.ps1', ['-Json']], ['guideline-gate.ps1', ['-Json']], ['build-check.ps1', ['-WhatIfPaths']]]) {
    const poll = invoke(script, 'write_stdin', '', args);
    assert.equal(poll.status, 0, poll.stderr);
    if (script === 'build-check.ps1') assert.match(poll.stdout, /triggering=0/);
  }
}

test('PowerShell 7: post-tool gates detect writes and avoid flagging simple reads', { skip: !pwshAvailable }, async (t) => {
  await runPostToolGateCases(t, 'pwsh');
});

test('Windows PowerShell 5.1 compatibility: post-tool gates detect writes and avoid flagging simple reads', { skip: !psParserAvailable }, async (t) => {
  await runPostToolGateCases(t, 'powershell.exe');
});

test('apply tunes runtime agents and does not touch Issue files', { skip: !pwshAvailable }, async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-sdlc-runtime-test-'));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const output = path.join(sandbox, 'runtime with spaces');
  const issue = path.join(sandbox, 'issue with spaces');
  const config = path.join(sandbox, 'effective config.json');
  await fs.mkdir(path.join(issue, '.codex', 'agents'), { recursive: true });
  await fs.mkdir(path.join(issue, '.claude'), { recursive: true });
  const userAgent = path.join(issue, '.codex', 'agents', 'reviewer.toml');
  const userClaude = path.join(issue, '.claude', 'settings.json');
  await fs.writeFile(userAgent, 'user-owned agent');
  await fs.writeFile(userClaude, '{"user-owned": true}');
  await fs.writeFile(config, JSON.stringify({ agents: { reviewer: { model: 'test-model', effort: 'high' } } }));
  await prepareRuntime(source, output);
  const env = { ...process.env, SYMPHONY_SDLC_ROOT: output, SYMPHONY_SDLC_CONFIG: config };
  const script = path.join(output, '.codex', 'scripts', 'sdlc.ps1');
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    'apply', '-Json', '-CodexPath', path.join(sandbox, 'codex-does-not-exist')], {
    env, cwd: issue, encoding: 'utf8', timeout: shellTimeout(45000), windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.equal(JSON.parse(result.stdout).exit, 0);
  const reviewer = await fs.readFile(path.join(output, '.codex', 'agents', 'reviewer.toml'), 'utf8');
  assert.match(reviewer, /^model = "test-model"$/m);
  assert.match(reviewer, /^model_reasoning_effort = "high"$/m);
  assert.match(reviewer, /^sandbox_mode = "workspace-write"$/m);
  assert.equal(await fs.readFile(userAgent, 'utf8'), 'user-owned agent');
  assert.equal(await fs.readFile(userClaude, 'utf8'), '{"user-owned": true}');
  const trust = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, 'trust-hooks', '-Json'], {
    env, cwd: issue, encoding: 'utf8', timeout: shellTimeout(10000), windowsHide: true,
  });
  assert.equal(trust.status, 2);
  assert.equal(JSON.parse(trust.stdout).data.error, 'symphony-managed');
  await fs.rm(path.join(output, '.codex', 'scripts', 'agent-lint.ps1'));
  const doctor = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, 'doctor', '-Json'], {
    env, cwd: issue, encoding: 'utf8', timeout: shellTimeout(10000), windowsHide: true,
  });
  assert.equal(doctor.status, 2);
  assert.equal(JSON.parse(doctor.stdout).data.error, 'runtime-incomplete');
});

// Windows PowerShell 5.1 needs a BOM for UTF-8 source files. This temporary
// fixture adds one only to the copies, so the apply path can still be exercised
// when the actual PowerShell 7 host is unavailable. It does not replace the
// PowerShell 7 integration test above.
test('apply path uses runtime agent files in a Windows PowerShell compatibility fixture', { skip: !psParserAvailable }, async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-sdlc-runtime-test-'));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const output = path.join(sandbox, 'runtime with spaces');
  const issue = path.join(sandbox, 'issue with spaces');
  const config = path.join(sandbox, 'effective config.json');
  await fs.mkdir(path.join(issue, '.codex', 'agents'), { recursive: true });
  const userAgent = path.join(issue, '.codex', 'agents', 'reviewer.toml');
  await fs.writeFile(userAgent, 'user-owned agent');
  await fs.writeFile(config, JSON.stringify({ agents: { reviewer: { model: 'test-model', effort: 'high' } } }));
  await prepareRuntime(source, output);
  const addBom = async (dir) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await addBom(full);
      else if (e.name.endsWith('.ps1')) await fs.writeFile(full, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), await fs.readFile(full)]));
    }
  };
  await addBom(path.join(output, '.codex', 'scripts'));
  const env = { ...process.env, SYMPHONY_SDLC_ROOT: output, SYMPHONY_SDLC_CONFIG: config };
  const script = path.join(output, '.codex', 'scripts', 'sdlc.ps1');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    'apply', '-Json', '-CodexPath', path.join(sandbox, 'codex-does-not-exist')], {
    env, cwd: issue, encoding: 'utf8', timeout: shellTimeout(15000), windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.equal(JSON.parse(result.stdout).exit, 0);
  const reviewer = await fs.readFile(path.join(output, '.codex', 'agents', 'reviewer.toml'), 'utf8');
  assert.match(reviewer, /^model = "test-model"$/m);
  assert.match(reviewer, /^model_reasoning_effort = "high"$/m);
  assert.match(reviewer, /^sandbox_mode = "workspace-write"$/m);
  assert.equal(await fs.readFile(userAgent, 'utf8'), 'user-owned agent');
});

test('runtime generation rejects existing outputs and nested destinations', async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-sdlc-runtime-test-'));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const existing = path.join(sandbox, 'existing');
  await fs.mkdir(existing);
  await fs.writeFile(path.join(existing, 'keep.txt'), 'unchanged');
  await assert.rejects(prepareRuntime(source, existing), /already exists/i);
  assert.equal(await fs.readFile(path.join(existing, 'keep.txt'), 'utf8'), 'unchanged');
  await assert.rejects(prepareRuntime(source, path.join(source, 'generated-runtime')), /inside/i);
});

test('audit rejects an unportable workflow command', async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-sdlc-runtime-test-'));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const output = path.join(sandbox, 'output');
  await prepareRuntime(source, output);
  const promptFile = path.join(output, 'AGENTS.md');
  const prompt = await fs.readFile(promptFile, 'utf8');
  await fs.writeFile(promptFile, prompt.replace('pwsh -NoProfile -ExecutionPolicy Bypass -File "', 'pwsh -NoProfile -File "') + '\n`pwsh -File .codex/scripts/delivery-check.ps1`\n');
  const agentFile = path.join(output, '.codex', 'agents', 'reviewer.toml');
  const agent = await fs.readFile(agentFile, 'utf8');
  await fs.writeFile(agentFile, agent.replace('sandbox_mode = "workspace-write"', 'sandbox_mode = "danger-full-access"\nsandbox_workspace_write.network_access = true'));
  const hookFile = path.join(output, '.codex', 'hooks.json');
  const hooks = JSON.parse(await fs.readFile(hookFile, 'utf8'));
  Object.values(hooks.hooks)[0][0].hooks[0].commandWindows = '& ./.codex/scripts/handoff-lint.ps1';
  hooks.hooks.PostToolUse[0].matcher = 'Edit|Write';
  const build = hooks.hooks.PostToolUse.flatMap((group) => group.hooks)
    .find((hook) => hook.command.includes('/build-forward.ps1"'));
  assert.ok(build);
  build.command = build.command.replace('build-forward.ps1', 'build-check.ps1');
  build.commandWindows = build.commandWindows.replace('build-forward.ps1', 'build-check.ps1');
  await fs.writeFile(hookFile, JSON.stringify(hooks));
  await fs.appendFile(path.join(output, '.codex', 'scripts', 'build-forward.ps1'), '\n# altered\n');
  const findings = await auditRuntime(output);
  assert.ok(findings.some((f) => f.includes('AGENTS.md') && f.includes('delivery-check.ps1')));
  assert.ok(findings.some((f) => f.includes('AGENTS.md') && f.includes('execution policy')));
  assert.ok(findings.some((f) => f.includes('hooks.json') && f.includes('nonportable Windows')));
  assert.ok(findings.some((f) => f.includes('hooks.json') && f.includes('matcher')));
  assert.ok(findings.some((f) => f.includes('unexpected, duplicate, or nonportable command')));
  assert.ok(findings.some((f) => f.includes('modified sandbox adapter build-forward.ps1')));
  assert.ok(findings.some((f) => f.includes('reviewer.toml') && f.includes('sandbox')));
  assert.ok(findings.some((f) => f.includes('reviewer.toml') && f.includes('sandbox workspace policy')));
});
