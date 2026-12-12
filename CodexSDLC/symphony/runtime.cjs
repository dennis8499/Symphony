'use strict';

// Build an isolated, portable copy. The source distribution and the target
// project are never modified. All relative paths in the workflow continue to
// refer to the project except paths that identify executable SDLC tools.
const fs = require('node:fs/promises');
const { constants: fsConstants } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const COMPONENTS = [
  'AGENTS.md', '.codex/config.toml', '.codex/hooks.json', '.codex/agents',
  '.codex/bdd-workflow', '.codex/scripts', '.agents/skills',
];
const SOURCE_HOOKS = new Set(['handoff-lint.ps1', 'dlp-gate.ps1', 'guideline-gate.ps1', 'build-check.ps1']);
const RUNTIME_HOOKS = new Set(['handoff-lint.ps1', 'dlp-gate.ps1', 'guideline-gate.ps1', 'build-forward.ps1']);
const BUILD_ADAPTERS = ['build-forward.ps1', 'build-sandbox.ps1'];
const RELATIVE_COMMAND = /(?<![\w./<>-])\.codex\/scripts\/([a-z0-9-]+\.ps1)\b/gi;
const PORTABLE_PREFIX = '"$env:SYMPHONY_SDLC_ROOT/.codex/scripts/';
const PROMPT_EXECUTION = /\bpwsh(?:[ \t]+-[a-z]+(?:[ \t]+[a-z]+)?)*[ \t]+(?="\$env:SYMPHONY_SDLC_ROOT\/\.codex\/scripts\/)/gi;
const SAFE_EXECUTION = 'pwsh -NoProfile -ExecutionPolicy Bypass -File ';

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return !!rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function replaceExactly(text, before, after, label) {
  const index = text.indexOf(before);
  if (index < 0 || text.indexOf(before, index + before.length) >= 0) {
    throw new Error(`Cannot safely adapt ${label}: expected exactly one source anchor`);
  }
  return text.slice(0, index) + after + text.slice(index + before.length);
}

async function copyItem(source, target) {
  const stat = await fs.lstat(source);
  if (stat.isSymbolicLink()) throw new Error(`Symbolic links are not allowed in the SDLC release: ${source}`);
  if (stat.isDirectory()) {
    await fs.mkdir(target, { recursive: true });
    const names = (await fs.readdir(source)).sort();
    for (const name of names) await copyItem(path.join(source, name), path.join(target, name));
  } else if (stat.isFile()) {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(source, target, fsConstants.COPYFILE_EXCL);
  } else {
    throw new Error(`Unsupported file in the SDLC release: ${source}`);
  }
}

async function visitFiles(root, base = root) {
  const result = [];
  for (const entry of (await fs.readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const full = path.join(root, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Symbolic links are not allowed in the runtime: ${full}`);
    if (entry.isDirectory()) result.push(...await visitFiles(full, base));
    else if (entry.isFile()) result.push({ full, rel: path.relative(base, full).split(path.sep).join('/') });
    else throw new Error(`Unsupported runtime entry: ${full}`);
  }
  return result;
}

async function updateText(file, edit) {
  const before = await fs.readFile(file, 'utf8');
  const after = edit(before);
  if (after !== before) await fs.writeFile(file, after, 'utf8');
}

function adaptPrompt(text) {
  // <path>/.codex/... explicitly denotes a user-selected release, not the
  // bundled runtime. Preserve those instructions. Quoting the environment
  // expansion handles spaces without evaluating characters in its value.
  text = text.replace(RELATIVE_COMMAND, (_whole, name) => `${PORTABLE_PREFIX}${name}"`);
  // The generated PowerShell files are unsigned; use the same process-scoped
  // execution-policy option as the source workflow's hooks.
  text = text.replace(PROMPT_EXECUTION, SAFE_EXECUTION);
  // These documents are workflow assets, not files in the Issue checkout.
  // Env references in prose are deliberately kept inside Markdown code spans.
  text = text.replace(/`(runbooks|policies|templates)\/([a-z0-9-]+\.md)`/gi,
    (_whole, dir, name) => '`$env:SYMPHONY_SDLC_ROOT/.codex/bdd-workflow/' + dir + '/' + name + '`');
  text = text.replace(/`(\.codex\/bdd-workflow\/[a-z0-9-]+\.(?:md|json))`/gi,
    (_whole, rel) => '`$env:SYMPHONY_SDLC_ROOT/' + rel + '`');
  text = text.replace(/`(\.codex\/agents\/|\.agents\/skills\/)`/g,
    (_whole, rel) => '`$env:SYMPHONY_SDLC_ROOT/' + rel + '`');
  // A checkout has no relative copy of the schema. Avoid suggesting an
  // invalid $schema value in a newly created project-owned guidelines file.
  return text.replace('帶 `"$schema": "../.codex/bdd-workflow/rules.schema.json"`', '不需加入指向專案內工具檔的 `$schema`');
}

function adaptAgent(text) {
  // Symphony starts the parent in workspace-write mode. Do not let an agent
  // definition request the upstream release's unrestricted sandbox.
  return replaceExactly(text, 'sandbox_mode = "danger-full-access"',
    'sandbox_mode = "workspace-write"', 'agent sandbox mode');
}

function adaptHandoff(text) {
  text = replaceExactly(text,
    "    [string]$ConfigFile = 'sdlc.config.json',",
    "    [string]$ConfigFile = $(if ($env:SYMPHONY_SDLC_CONFIG) { $env:SYMPHONY_SDLC_CONFIG } else { 'sdlc.config.json' }),",
    'handoff-lint configuration');
  text = replaceExactly(text,
    '        $toml = if ($agentType -match \'^[\\w.-]+$\') { ".codex/agents/$agentType.toml" } else { $null }',
    '        $toml = if ($agentType -match \'^[\\w.-]+$\') { if ($env:SYMPHONY_SDLC_ROOT) { Join-Path $env:SYMPHONY_SDLC_ROOT ".codex/agents/$agentType.toml" } else { ".codex/agents/$agentType.toml" } } else { $null }',
    'handoff-lint agent paths');
  return replaceExactly(text,
    "        $verPath = '.codex/bdd-workflow/bdd-workflow-version.json'",
    "        $verPath = if ($env:SYMPHONY_SDLC_ROOT) { Join-Path $env:SYMPHONY_SDLC_ROOT '.codex/bdd-workflow/bdd-workflow-version.json' } else { '.codex/bdd-workflow/bdd-workflow-version.json' }",
    'handoff-lint workflow version');
}

function adaptPostToolGate(text) {
  // Three upstream gates intentionally share an identical payload parser.
  // Keep that contract while recognizing the Codex 0.177 shell tool names.
  const oldFilter = "    if ($tool -match '^(Bash|shell|PowerShell)$') {";
  const newFilter = String.raw`    if ($tool -match '^(Bash|shell|PowerShell|exec_command|write_stdin)$') {
        # Simple standalone reads cannot write; do not flag recently modified
        # files just because the agent reads them. Complex commands still use
        # the existing timestamp filter, so shell operators cannot bypass it.
        $commandText = ''
        if ($scope -is [pscustomobject]) {
            foreach ($key in @('cmd', 'command', 'chars')) {
                if ($scope.PSObject.Properties[$key] -and $scope.$key -is [string]) { $commandText = [string]$scope.$key; break }
            }
        }
        if ($tool -eq 'exec_command' -and $commandText -match '^\s*(?:Get-Content|cat|head|tail|more|Select-String|rg|grep)(?:\s|$)' -and
            $commandText -notmatch '[\r\n;|&><\x60$()]' -and
            $commandText -notmatch '(?:^|\s)--pre(?:-glob)?(?:\s|=|$)') { $mentioned = @() }
        # exec_command can run in a directory below the Issue root. Resolve
        # relative arguments against that directory, not the hook process.
        if ($tool -eq 'exec_command' -and $scope -is [pscustomobject] -and
            $scope.PSObject.Properties['workdir'] -and $scope.workdir -is [string] -and $scope.workdir) {
            $shellWorkdir = [string]$scope.workdir
            if (-not [IO.Path]::IsPathRooted($shellWorkdir)) { $shellWorkdir = Join-Path (Get-Location).Path $shellWorkdir }
            $mentioned = @($mentioned | ForEach-Object { if ([IO.Path]::IsPathRooted($_)) { $_ } else { Join-Path $shellWorkdir $_ } })
        }`;
  text = replaceExactly(text, oldFilter, newFilter, 'post-tool shell filtering');
  const extractAnchor = "        if ($t -match '^[^\"''\\r\\n*]+\\.[A-Za-z0-9]{1,10}$') { $mentioned += $t }";
  const extractUnquoted = String.raw`
        if ($tool -match '^(Bash|shell|PowerShell|exec_command|write_stdin)$') {
            foreach ($m in [regex]::Matches($t, '(?<![\w.\\/-])((?:[A-Za-z]:)?[\\/]?(?:[\w.-]+[\\/])*[\w.-]+\.[A-Za-z0-9]{1,10})(?=$|[\s"''\x60;|&<>(){}])')) { $mentioned += $m.Groups[1].Value }
        }`;
  return replaceExactly(text, extractAnchor, extractAnchor + extractUnquoted, 'post-tool unquoted shell paths');
}

function adaptAgentLint(text) {
  const anchor = "$ErrorActionPreference = 'Stop'";
  const bootstrap = String.raw`# Symphony's copy stores tools separately from the checked-out project.
if ($env:SYMPHONY_SDLC_ROOT) {
    if (-not $PSBoundParameters.ContainsKey('AgentDir')) { $AgentDir = Join-Path $env:SYMPHONY_SDLC_ROOT '.codex/agents' }
    if (-not $PSBoundParameters.ContainsKey('OrchestratorFile')) { $OrchestratorFile = Join-Path $env:SYMPHONY_SDLC_ROOT 'AGENTS.md' }
    if (-not $PSBoundParameters.ContainsKey('VersionFile')) { $VersionFile = Join-Path $env:SYMPHONY_SDLC_ROOT '.codex/bdd-workflow/bdd-workflow-version.json' }
    if (-not $PSBoundParameters.ContainsKey('WorkflowConfig')) { $WorkflowConfig = Join-Path $env:SYMPHONY_SDLC_ROOT '.codex/config.toml' }
    if (-not $PSBoundParameters.ContainsKey('HooksFile')) { $HooksFile = Join-Path $env:SYMPHONY_SDLC_ROOT '.codex/hooks.json' }
    if (-not $PSBoundParameters.ContainsKey('ConfigSchema')) { $ConfigSchema = Join-Path $env:SYMPHONY_SDLC_ROOT '.codex/bdd-workflow/sdlc.config.schema.json' }
    if (-not $PSBoundParameters.ContainsKey('RulesSchema')) { $RulesSchema = Join-Path $env:SYMPHONY_SDLC_ROOT '.codex/bdd-workflow/rules.schema.json' }
    if (-not $PSBoundParameters.ContainsKey('ScriptDir')) { $ScriptDir = Join-Path $env:SYMPHONY_SDLC_ROOT '.codex/scripts' }
    if (-not $PSBoundParameters.ContainsKey('ClaudeFragment')) { $ClaudeFragment = Join-Path $env:SYMPHONY_SDLC_ROOT '.codex/bdd-workflow/claude-settings.json' }
    if (-not $PSBoundParameters.ContainsKey('ConfigFile') -and $env:SYMPHONY_SDLC_CONFIG) { $ConfigFile = $env:SYMPHONY_SDLC_CONFIG }
}

`;
  text = replaceExactly(text, anchor, bootstrap + anchor, 'agent-lint defaults');
  text = replaceExactly(text,
    "            'build-check.ps1'    = @('apply_patch')",
    "            'build-forward.ps1'  = @('apply_patch')", 'agent-lint sandboxed build hook');
  text = replaceExactly(text,
    "            $full = if ($p.base) { Join-Path $p.base $rel } else { $rel }",
    "            $full = if ($p.base) { Join-Path $p.base $rel } else { $rel }\n            if ($env:SYMPHONY_SDLC_ROOT) { $full = Join-Path $env:SYMPHONY_SDLC_ROOT $full }",
    'agent-lint reference paths');
  text = replaceExactly(text,
    '        if (-not (Test-Path ".agents/skills/$skill/SKILL.md")) {',
    '        $skillPath = if ($env:SYMPHONY_SDLC_ROOT) { Join-Path $env:SYMPHONY_SDLC_ROOT ".agents/skills/$skill/SKILL.md" } else { ".agents/skills/$skill/SKILL.md" }\n        if (-not (Test-Path $skillPath)) {',
    'agent-lint skill paths');
  text = replaceExactly(text,
    "                    $sm = [regex]::Match([string]$h.command, '-File\\s+(\\S+\\.ps1)')",
    "                    $sm = if ($env:SYMPHONY_SDLC_ROOT) { [regex]::Match([string]$h.command, '-File\\s+\"\\$SYMPHONY_SDLC_ROOT/(\\.codex/scripts/[a-z0-9-]+\\.ps1)\"') } else { [regex]::Match([string]$h.command, '-File\\s+(\\S+\\.ps1)') }",
    'agent-lint portable hook commands');
  text = replaceExactly(text,
    '                    if (-not (Test-Path $script)) {',
    '                    $scriptOnDisk = if ($env:SYMPHONY_SDLC_ROOT) { Join-Path $env:SYMPHONY_SDLC_ROOT $script } else { $script }\n                    if (-not (Test-Path $scriptOnDisk)) {',
    'agent-lint hook script paths');
  return replaceExactly(text,
    '                    if (-not (Test-Path -LiteralPath $script)) {',
    '                    $claudeScriptOnDisk = if ($env:SYMPHONY_SDLC_ROOT) { Join-Path $env:SYMPHONY_SDLC_ROOT $script } else { $script }\n                    if (-not (Test-Path -LiteralPath $claudeScriptOnDisk)) {',
    'agent-lint Claude hook script paths');
}

function adaptSdlc(text) {
  text = replaceExactly(text,
    "    [string]$ConfigFile = 'sdlc.config.json',",
    "    [string]$ConfigFile = $(if ($env:SYMPHONY_SDLC_CONFIG) { $env:SYMPHONY_SDLC_CONFIG } else { 'sdlc.config.json' }),",
    'sdlc configuration');
  const anchor = "if (-not $Source) { $Source = (Resolve-Path (Join-Path $PSScriptRoot '..\\..')).Path }";
  const helpers = String.raw`# In Symphony the project remains the working directory, while the immutable
# workflow release is supplied independently. Explicit absolute config paths
# are accepted; Join-Path would otherwise prepend the project root on Windows.
function Get-SymphonyConfigPath {
    if ([IO.Path]::IsPathRooted($ConfigFile)) { return $ConfigFile }
    return Join-Path $Target $ConfigFile
}
function Get-SymphonyToolRoot([string]$root) {
    if ($env:SYMPHONY_SDLC_ROOT -and $Command -notin @('install', 'update', 'fetch', 'managed-hooks', 'git-hooks', 'lab') -and
        [IO.Path]::GetFullPath($root) -eq [IO.Path]::GetFullPath($Target)) { return $env:SYMPHONY_SDLC_ROOT }
    return $root
}
`;
  text = replaceExactly(text, anchor, helpers + anchor, 'sdlc path helpers');
  const targetConfig = 'Join-Path $Target $ConfigFile';
  // Do not rewrite the helper itself, where Join-Path is still needed.
  const helperIndex = text.indexOf(helpers);
  const start = helperIndex + helpers.length;
  const before = text.slice(0, start);
  const rest = text.slice(start);
  const count = rest.split(targetConfig).length - 1;
  if (count !== 12) throw new Error(`Cannot safely adapt sdlc config paths: found ${count}, expected 12`);
  text = before + rest.split(targetConfig).join('Get-SymphonyConfigPath');
  const replacements = [
    ["    $v = Read-JsonFile (Join-Path $root $VersionRel)", "    $v = Read-JsonFile (Join-Path (Get-SymphonyToolRoot $root) $VersionRel)", 'version path'],
    ["    $lint = Join-Path $root '.codex/scripts/agent-lint.ps1'", "    $lint = Join-Path (Get-SymphonyToolRoot $root) '.codex/scripts/agent-lint.ps1'", 'lint path'],
    ["    $dir = Join-Path $root '.codex/agents'", "    $dir = Join-Path (Get-SymphonyToolRoot $root) '.codex/agents'", 'agent names'],
    ["    return Read-JsonFile (Join-Path $root $ConfigSchemaRel)", "    return Read-JsonFile (Join-Path (Get-SymphonyToolRoot $root) $ConfigSchemaRel)", 'schema path'],
    ["    $idx = Join-Path $Target '.codex/scripts/repo-index.ps1'", "    $idx = Join-Path (Get-SymphonyToolRoot $Target) '.codex/scripts/repo-index.ps1'", 'tuning index'],
    ["    $findings = @(Test-Guidelines $Target $Target)", "    $findings = @(Test-Guidelines $Target (Get-SymphonyToolRoot $Target))", 'guideline tooling'],
    ["        foreach ($f in @(Get-ChildItem (Join-Path $Target '.codex/agents') -Filter *.toml -File -ErrorAction SilentlyContinue)) {", "        foreach ($f in @(Get-ChildItem (Join-Path (Get-SymphonyToolRoot $Target) '.codex/agents') -Filter *.toml -File -ErrorAction SilentlyContinue)) {", 'doctor agent paths'],
    ["    $hooksFile = Join-Path $root $HooksRel", "    $hooksFile = Join-Path (Get-SymphonyToolRoot $root) $HooksRel", 'hook heartbeat'],
  ];
  for (const [beforeText, afterText, label] of replacements) text = replaceExactly(text, beforeText, afterText, `sdlc ${label}`);
  const agentDir = "    $agentDir = Join-Path $root '.codex/agents'";
  const agentCount = text.split(agentDir).length - 1;
  if (agentCount !== 2) throw new Error(`Cannot safely adapt sdlc agent directories: found ${agentCount}, expected 2`);
  text = text.split(agentDir).join("    $agentDir = Join-Path (Get-SymphonyToolRoot $root) '.codex/agents'");
  const oldHook = 'function Get-HookTrust([string]$target) {';
  text = replaceExactly(text, oldHook,
    oldHook + "\n    if ($env:SYMPHONY_SDLC_ROOT) { return [ordered]@{ status = 'unknown'; reason = 'symphony-session-hooks'; codex = $null; policy = (Get-ManagedHooksPolicy) } }",
    'sdlc hook trust');
  const unknown = "        'unknown' {\n            $why = if ($trust.reason -eq 'codex-not-found')";
  text = replaceExactly(text, unknown,
    "        'unknown' {\n            if ($trust.reason -eq 'symphony-session-hooks') { Warn 'Symphony session hooks have not been verified by this doctor; check their actual trust in Symphony.'; return 1 }\n            $why = if ($trust.reason -eq 'codex-not-found')",
    'sdlc session hook trust message');
  text = replaceExactly(text,
    '    if (Test-ClaudeInstalled $Target) {\n        $regen = @(Sync-ClaudeGenerated $Target)',
    '    if (-not $env:SYMPHONY_SDLC_ROOT -and (Test-ClaudeInstalled $Target)) {\n        $regen = @(Sync-ClaudeGenerated $Target)',
    'sdlc apply must not modify project Claude files');
  const doctor = 'function Invoke-Doctor {';
  text = replaceExactly(text, doctor, doctor + String.raw`
    if ($env:SYMPHONY_SDLC_ROOT -and -not (Test-Path -LiteralPath (Join-Path $env:SYMPHONY_SDLC_ROOT '.codex/scripts/agent-lint.ps1') -PathType Leaf)) {
        Warn 'Symphony SDLC runtime is incomplete: agent-lint.ps1 is missing.'
        $script:Data.error = 'runtime-incomplete'
        return 2
    }`, 'sdlc doctor must not skip missing lint');
  const run = '$code = switch ($Command) {';
  text = replaceExactly(text, run, String.raw`# Runtime installation and hook trust are owned by Symphony. Never let this
# copy install over a checked-out project's files or change global hook trust.
if ($env:SYMPHONY_SDLC_ROOT -and $Command -in @('install', 'update', 'fetch', 'git-hooks', 'managed-hooks', 'lab', 'trust-hooks')) {
    if ($Json) {
        [Console]::Out.WriteLine((@{ schema = 1; command = $Command; exit = 2; data = @{ error = 'symphony-managed' }; warnings = @('This action is managed by Symphony.'); output = @() } | ConvertTo-Json -Depth 8 -Compress))
    } else { [Console]::Error.WriteLine('This action is managed by Symphony.') }
    exit 2
}
` + run, 'sdlc managed actions');
  return text;
}

async function adaptHooks(file) {
  const doc = JSON.parse(await fs.readFile(file, 'utf8'));
  let count = 0;
  for (const [event, groups] of Object.entries(doc.hooks ?? {})) {
    for (const group of groups) {
      if (event === 'PostToolUse') group.matcher += '|^shell$|^Bash$|^PowerShell$|^exec_command$|^write_stdin$';
      for (const hook of group.hooks ?? []) {
        if (hook.type !== 'command') continue;
        const found = /\.codex\/scripts\/([a-z0-9-]+\.ps1)/i.exec(hook.command ?? '');
        if (!found || !SOURCE_HOOKS.has(found[1])) throw new Error('Unexpected hook command in SDLC release');
        const name = found[1] === 'build-check.ps1' ? 'build-forward.ps1' : found[1];
        hook.command = `pwsh -NoProfile -ExecutionPolicy Bypass -File "$SYMPHONY_SDLC_ROOT/.codex/scripts/${name}"`;
        hook.commandWindows = `$env:PSExecutionPolicyPreference='Bypass'; & "$env:SYMPHONY_SDLC_ROOT/.codex/scripts/${name}"; exit $LASTEXITCODE`;
        count++;
      }
    }
  }
  if (count !== SOURCE_HOOKS.size) throw new Error(`Expected ${SOURCE_HOOKS.size} SDLC hooks, found ${count}`);
  await fs.writeFile(file, JSON.stringify(doc, null, 2) + '\n', 'utf8');
}

function promptFile(rel) {
  return rel === 'AGENTS.md' || /^\.codex\/agents\/[^/]+\.toml$/.test(rel) || /^\.agents\/skills\/.+\.md$/.test(rel);
}

async function auditRuntime(root) {
  const findings = [];
  for (const { full, rel } of await visitFiles(root)) {
    if (!promptFile(rel)) continue;
    const text = await fs.readFile(full, 'utf8');
    for (const command of text.matchAll(PROMPT_EXECUTION)) {
      if (command[0] !== SAFE_EXECUTION) findings.push(`${rel}: PowerShell tool command lacks the required execution policy`);
    }
    if (/^\.codex\/agents\/[^/]+\.toml$/.test(rel)) {
      // The instructions are a TOML multiline literal, so text inside it is
      // not configuration. Check both sides of the literal for duplicate or
      // unsafe sandbox assignments.
      const start = /^developer_instructions[ \t]*=[ \t]*'''/m.exec(text);
      const end = start && text.indexOf("'''", start.index + start[0].length);
      if (!start || end < 0) findings.push(`${rel}: invalid agent instructions`);
      else {
        const settings = text.slice(0, start.index) + text.slice(end + 3);
        const modes = [...settings.matchAll(/^[ \t]*sandbox_mode[ \t]*=[ \t]*([^\r\n#]+?)[ \t]*(?:#.*)?$/gm)];
        if (modes.length !== 1 || modes[0][1] !== '"workspace-write"') findings.push(`${rel}: sandbox must be workspace-write`);
        if (/^[ \t]*(?:\[[ \t]*sandbox_workspace_write(?:[. \t\]])|sandbox_workspace_write[ \t]*[.=])/m.test(settings)) {
          findings.push(`${rel}: sandbox workspace policy must be inherited from Symphony`);
        }
      }
    }
    for (const m of text.matchAll(RELATIVE_COMMAND)) {
      // A match immediately preceded by our expansion is already portable.
      const before = text.slice(Math.max(0, m.index - PORTABLE_PREFIX.length), m.index);
      if (!before.endsWith('$env:SYMPHONY_SDLC_ROOT/')) findings.push(`${rel}: ${m[0]}`);
    }
    const paths = [...text.matchAll(/\.codex\/scripts\/([a-z0-9-]+\.ps1)\b/gi)];
    for (const m of paths) {
      try { await fs.access(path.join(root, '.codex', 'scripts', m[1])); }
      catch { findings.push(`${rel}: missing script ${m[1]}`); }
    }
  }
  try {
    const doc = JSON.parse(await fs.readFile(path.join(root, '.codex', 'hooks.json'), 'utf8'));
    const seen = new Set();
    for (const [event, groups] of Object.entries(doc.hooks ?? {})) for (const group of groups) for (const hook of group.hooks ?? []) {
      if (hook.type !== 'command') continue;
      if (event === 'PostToolUse') {
        const matcher = new RegExp(group.matcher);
        if (!matcher.test('exec_command') || !matcher.test('write_stdin')) findings.push('hooks.json: post-tool matcher misses shell tools');
      }
      const match = /^pwsh -NoProfile -ExecutionPolicy Bypass -File "\$SYMPHONY_SDLC_ROOT\/\.codex\/scripts\/([a-z0-9-]+\.ps1)"$/i.exec(hook.command ?? '');
      const name = match?.[1];
      if (!name || !RUNTIME_HOOKS.has(name) || seen.has(name)) {
        findings.push('hooks.json: unexpected, duplicate, or nonportable command');
        continue;
      }
      seen.add(name);
      if (hook.commandWindows !== `$env:PSExecutionPolicyPreference='Bypass'; & "$env:SYMPHONY_SDLC_ROOT/.codex/scripts/${name}"; exit $LASTEXITCODE`) findings.push(`hooks.json: nonportable Windows command for ${name}`);
      try { await fs.access(path.join(root, '.codex', 'scripts', name)); }
      catch { findings.push(`hooks.json: missing script ${name}`); }
    }
    for (const name of RUNTIME_HOOKS) if (!seen.has(name)) findings.push(`hooks.json: missing hook ${name}`);
    for (const name of BUILD_ADAPTERS) {
      try {
        const source = await fs.readFile(path.join(__dirname, name));
        const bundled = await fs.readFile(path.join(root, '.codex', 'scripts', name));
        if (!source.equals(bundled)) findings.push(`hooks.json: modified sandbox adapter ${name}`);
      } catch { findings.push(`hooks.json: missing sandbox adapter ${name}`); }
    }
  } catch { findings.push('hooks.json: unavailable or invalid JSON'); }
  return [...new Set(findings)].sort();
}

async function prepareRuntime(sourceRoot, outputRoot) {
  if (!path.isAbsolute(sourceRoot) || !path.isAbsolute(outputRoot)) throw new Error('Source and output must be absolute paths');
  const source = await fs.realpath(sourceRoot);
  const output = path.resolve(outputRoot);
  if (path.relative(source, output) === '' || inside(source, output) || inside(output, source)) throw new Error('Output must not be inside or contain the source');
  try { await fs.lstat(output); throw new Error(`Output already exists: ${output}`); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const parent = path.dirname(output);
  await fs.mkdir(parent, { recursive: true });
  const resolvedParent = await fs.realpath(parent);
  if (path.relative(resolvedParent, parent) !== '') throw new Error('Runtime output parent must not be a symbolic link');
  const stage = await fs.mkdtemp(path.join(resolvedParent, '.symphony-sdlc-'));
  if (!inside(resolvedParent, stage)) throw new Error('Invalid runtime staging path');
  try {
    for (const rel of COMPONENTS) await copyItem(path.join(source, rel), path.join(stage, rel));
    const versionPath = path.join(stage, '.codex', 'bdd-workflow', 'bdd-workflow-version.json');
    const version = JSON.parse(await fs.readFile(versionPath, 'utf8'))['contract-version'];
    if (version !== '5.3.1') throw new Error(`Unsupported SDLC workflow version: ${version}`);
    for (const { full, rel } of await visitFiles(stage)) {
      if (promptFile(rel)) await updateText(full, adaptPrompt);
      if (/^\.codex\/agents\/[^/]+\.toml$/.test(rel)) await updateText(full, adaptAgent);
    }
    await fs.appendFile(path.join(stage, 'AGENTS.md'), '\n\n## Symphony runtime paths\n\nSymphony keeps workflow tools outside the Issue checkout. Use `$env:SYMPHONY_SDLC_ROOT` for `.codex/` and `.agents/` tools, even when a diagnostic suggests a relative tool path; invoke scripts with `pwsh -NoProfile -ExecutionPolicy Bypass -File` and quote the whole PowerShell script path. Project files, `guidelines/`, and `bdd-docs/` remain relative to the Issue working directory.\n', 'utf8');
    await updateText(path.join(stage, '.codex', 'scripts', 'handoff-lint.ps1'), adaptHandoff);
    await updateText(path.join(stage, '.codex', 'scripts', 'agent-lint.ps1'), adaptAgentLint);
    await updateText(path.join(stage, '.codex', 'scripts', 'sdlc.ps1'), adaptSdlc);
    for (const gate of ['dlp-gate.ps1', 'guideline-gate.ps1', 'build-check.ps1']) {
      await updateText(path.join(stage, '.codex', 'scripts', gate), adaptPostToolGate);
    }
    for (const name of BUILD_ADAPTERS) {
      await copyItem(path.join(__dirname, name), path.join(stage, '.codex', 'scripts', name));
    }
    await adaptHooks(path.join(stage, '.codex', 'hooks.json'));
    const findings = await auditRuntime(stage);
    if (findings.length) throw new Error(`Unportable SDLC runtime references:\n${findings.join('\n')}`);
    const files = {};
    for (const { full, rel } of await visitFiles(stage)) files[rel] = crypto.createHash('sha256').update(await fs.readFile(full)).digest('hex');
    const manifest = { schema: 1, workflowVersion: version, files };
    await fs.writeFile(path.join(stage, 'symphony-runtime-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    // Claim the directory exclusively. Unlike rename-over-existing on POSIX,
    // this can never replace another process's existing (even empty) folder.
    // If copying fails, leave the new partial folder for its owner to inspect.
    await fs.mkdir(output);
    await copyItem(stage, output);
    return manifest;
  } finally {
    if (inside(resolvedParent, stage)) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { prepareRuntime, auditRuntime };

if (require.main === module) {
  const [source, output, ...extra] = process.argv.slice(2);
  if (!source || !output || extra.length) {
    console.error('Usage: node runtime.cjs <absolute-source-root> <absolute-new-output-root>');
    process.exitCode = 2;
  } else {
    prepareRuntime(path.resolve(source), path.resolve(output))
      .then((manifest) => console.log(JSON.stringify({ workflowVersion: manifest.workflowVersion, output: path.resolve(output), files: Object.keys(manifest.files).length })))
      .catch((error) => { console.error(error.message); process.exitCode = 1; });
  }
}
