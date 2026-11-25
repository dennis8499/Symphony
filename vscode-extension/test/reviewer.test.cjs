const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { createHash } = require('node:crypto');
const { access, mkdir, mkdtemp, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join } = require('node:path');
const { test } = require('node:test');
const { readOutcome, reviewerPrompt } = require('../out/reviewer');

const sha = content => createHash('sha256').update(content).digest('hex');
const baseSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);
const requestId = '1'.repeat(32);
const mergeStart = '<!-- merge-confirmations:start -->';
const mergeEnd = '<!-- merge-confirmations:end -->';
const releaseStart = '<!-- release-checklist:start -->';
const releaseEnd = '<!-- release-checklist:end -->';

async function fixture(t, tool = 'merge-reviewer') {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'symphony-receipt-'));
  t.after(async () => {
    const target = await realpath(root);
    assert.equal(dirname(target), temp);
    assert.match(basename(target), /^symphony-receipt-[a-z\d]+$/i);
    await rm(target, { recursive: true, force: true });
  });

  const merge = tool === 'merge-reviewer';
  const repo = join(root, 'repo');
  const runtimeRoot = join(root, 'reviewer');
  const runnerRuntime = `${runtimeRoot}-workflow-kit`;
  const requestPath = join(runnerRuntime, 'launch', `${requestId}.json`);
  const installRoot = join(root, 'removed-workflowkit');
  const runnerPath = join(installRoot, 'run.py');
  const helperPath = join(installRoot, 'review_session.py');
  const reportPath = join(repo, 'review-reports', 'review.md');
  const jobPath = join(runtimeRoot, 'jobs', `${requestId}.json`);
  const base = 'refs/heads/symphony-base';
  const head = 'refs/heads/symphony-head';
  const inputs = { workspace: repo, project: repo, base, head };
  const request = JSON.stringify({
    schema: 'ReviewLaunchRequest/v1', request_id: requestId, tool, runtime_root: runtimeRoot, ...inputs,
    draft_format: merge ? 'compact' : 'v3',
    ...(merge ? { no_fetch: true } : {}),
    binding: {
      schema: 'InstalledReviewerBinding/v1', tool, script_path: helperPath,
      workflow_kit_runner: { script_path: runnerPath },
    },
  });
  const binding = {
    tool, requestId, installRoot, python: join(root, 'removed-python.exe'), repo, runtimeRoot, runnerRuntime,
    base, head, baseSha, headSha, requestPath, requestSha256: sha(request), runnerPath, helperPath,
  };

  const prefix = '# Reviewer 報告\n';
  const mergeSuffix = `\n### 固定版本\n\n| Repo | 角色 | 來源 | 完整 SHA |\n| --- | --- | --- | --- |\n| repo | seed | base | \`${baseSha}\` |\n| repo | seed | head | \`${headSha}\` |\n`;
  const suffix = merge ? mergeSuffix : '\n## 固定審查結果\n';
  const markerStart = merge ? mergeStart : releaseStart;
  const markerEnd = merge ? mergeEnd : releaseEnd;
  const body = `${prefix}${markerStart}\n原始人工記錄\n${markerEnd}${suffix}`;
  const staticBody = merge ? `${prefix}${mergeStart}\n<editable-human-confirmations>\n${mergeEnd}${suffix}` : prefix + suffix;
  const reviewOutcome = {
    schema: merge ? 'MergeReviewOutcome/v1' : 'ReleaseReviewOutcome/v1',
    review_complete: merge, review_status: merge ? 'complete' : 'partial', gaps: [],
    ...(merge ? { outcome_available: true, remaining: {}, pending_confirmation_count: 0 } : {}),
  };
  const job = {
    schema: merge ? 'MergeReviewSession/v1' : 'ReleaseReviewSession/v1',
    ...(!merge ? { tool } : {}),
    request_id: requestId, runtime_root: runtimeRoot, inputs, state: 'published', report_path: reportPath,
    review_outcome: reviewOutcome,
    ...(merge ? { report_sha256: sha(body), report_receipt: {
      policy: 'merge-report-static-body/v1', report_sha256: sha(body), static_body_sha256: sha(staticBody), review_outcome: reviewOutcome,
    } } : { report_static_sha256: sha(staticBody), fixed_identity: { base_sha: baseSha, head_sha: headSha, base_input: base, head_input: head } }),
  };
  const saveJob = value => writeFile(jobPath, JSON.stringify(value));
  await Promise.all([requestPath, reportPath, jobPath].map(file => mkdir(dirname(file), { recursive: true })));
  await Promise.all([writeFile(requestPath, request), writeFile(reportPath, body), saveJob(job)]);
  return { binding, body, job, reportPath, request, saveJob };
}

for (const [label, tool] of [['Merge', 'merge-reviewer'], ['Release', 'release-reviewer']]) {
  test(`${label} published v1 receipts allow human edits after tools are removed`, async t => {
    const { binding, body, reportPath } = await fixture(t, tool);
    await assert.rejects(access(binding.runnerPath), { code: 'ENOENT' });
    await assert.rejects(access(binding.python), { code: 'ENOENT' });
    const edited = body.replace('原始人工記錄', '人工完成覆核\n包含多行紀錄');
    // Release uses universal newline conversion, including existing Windows-edited reports.
    await writeFile(reportPath, tool === 'release-reviewer' ? edited.replace(/\n/g, '\r\n') : edited);
    assert.deepEqual(await readOutcome(binding), { state: 'published', reportPath, reviewComplete: tool === 'merge-reviewer' });
  });

  test(`${label} receipt rejects edits outside the human region`, async t => {
    const { binding, body, reportPath } = await fixture(t, tool);
    await writeFile(reportPath, body.replace('# Reviewer 報告', '# 標題遭修改'));
    await assert.rejects(readOutcome(binding), /報告內容與原生收據不符/);
  });

  test(`${label} receipt rejects a valid report for a different fixed commit`, async t => {
    const { binding } = await fixture(t, tool);
    await assert.rejects(readOutcome({ ...binding, headSha: 'c'.repeat(40) }), /固定提交不符/);
  });
}

test('v1 Merge reports with legacy full-file hashes retain unknown completeness', async t => {
  const { binding, body, job, reportPath, saveJob } = await fixture(t);
  await saveJob({ ...job, report_receipt: null, review_outcome: undefined });
  assert.deepEqual(await readOutcome(binding), { state: 'published', reportPath });
  await writeFile(reportPath, body.replace('原始人工記錄', '人工完成覆核'));
  await assert.rejects(readOutcome(binding), /報告內容與原生收據不符/);
});

test('Merge receipt rejects a conflicting saved review outcome', async t => {
  const { binding, job, saveJob } = await fixture(t);
  await saveJob({ ...job, review_outcome: { ...job.review_outcome, review_complete: false } });
  await assert.rejects(readOutcome(binding), /審查結果與原生收據不符/);
});

test('Merge receipt rejects duplicate confirmation markers in the edited region', async t => {
  const { binding, body, reportPath } = await fixture(t);
  await writeFile(reportPath, body.replace('原始人工記錄', mergeStart));
  await assert.rejects(readOutcome(binding), /人工確認區塊格式無效/);
});

test('Release receipt rejects reordered checklist markers', async t => {
  const { binding, body, reportPath } = await fixture(t, 'release-reviewer');
  const reorder = body.replace(releaseStart, releaseEnd).replace(`${releaseEnd}\n##`, `${releaseStart}\n##`);
  await writeFile(reportPath, reorder);
  await assert.rejects(readOutcome(binding), /人工 Checklist 區塊格式無效/);
});

test('published receipt rejects an original request with modified bytes', async t => {
  const { binding, request } = await fixture(t);
  await writeFile(binding.requestPath, `${request}\n`);
  await assert.rejects(readOutcome(binding), /原始請求 SHA 不符/);
});

test('published receipt rejects a valid report outside the owned report directory', async t => {
  const { binding, body, job, saveJob } = await fixture(t);
  const elsewhere = join(binding.repo, 'outside.md');
  await writeFile(elsewhere, body);
  await saveJob({ ...job, report_path: elsewhere });
  await assert.rejects(readOutcome(binding), /報告路徑與固定 Repo 不符/);
});

test('published receipt rejects invalid UTF-8 bytes in an editable region', async t => {
  const { binding, body, reportPath } = await fixture(t, 'release-reviewer');
  const [before, after] = body.split('原始人工記錄');
  await writeFile(reportPath, Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)]));
  await assert.rejects(readOutcome(binding), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
});

function outcomeWithBoundStatus(handler) {
  const modulePath = require.resolve('../out/reviewer');
  const cached = require.cache[modulePath];
  const original = childProcess.execFile;
  childProcess.execFile = (executable, args, options, callback) => {
    Promise.resolve().then(() => handler(executable, args, options)).then(
      status => callback(null, { stdout: JSON.stringify(status) }), callback,
    );
  };
  delete require.cache[modulePath];
  try {
    return require(modulePath).readOutcome;
  } finally {
    require.cache[modulePath] = cached;
    childProcess.execFile = original;
  }
}

test('an unfinished native phase continues to use the original bound status command', async t => {
  const { binding, job, saveJob } = await fixture(t, 'release-reviewer');
  await saveJob({ ...job, state: 'validating' });
  const observed = [];
  const outcome = outcomeWithBoundStatus((executable, args, { cwd }) => {
    observed.push({ executable, args, cwd });
    return { schema: 'ReleaseReviewStatusSummary/v1', request_id: requestId, state: 'validating' };
  });
  assert.deepEqual(await outcome(binding), { state: 'validating' });
  assert.deepEqual(observed, [{ executable: binding.python, cwd: binding.repo,
    args: ['-X', 'utf8', '-B', binding.runnerPath, '--review-request', binding.requestPath,
      '--expected-request-sha256', binding.requestSha256, '--action', 'status'] }]);
});

test('reads an unfinished historical outcome without starting the Reviewer runner', async t => {
  const { binding, job, saveJob } = await fixture(t, 'release-reviewer');
  await saveJob({ ...job, state: 'validating' });
  const outcome = outcomeWithBoundStatus(() => assert.fail('Historical scan started the Reviewer runner'));
  assert.deepEqual(await outcome(binding, undefined, 'terminal'), { state: 'validating' });
});

test('confirms a saved cancellation with the original bound status command', async t => {
  const { binding, job, saveJob } = await fixture(t);
  await saveJob({ ...job, state: 'cancelled' });
  const outcome = outcomeWithBoundStatus((executable, args) => {
    assert.equal(executable, binding.python);
    assert.deepEqual(args.slice(-6), ['--review-request', binding.requestPath,
      '--expected-request-sha256', binding.requestSha256, '--action', 'status']);
    return { schema: 'MergeReviewStatusSummary/v1', request_id: requestId, state: 'cancelled' };
  });
  assert.deepEqual(await outcome(binding, undefined, 'terminal'), { state: 'cancelled' });
});

for (const [label, tool] of [['Merge', 'merge-reviewer'], ['Release', 'release-reviewer']]) {
  test(`${label} confirms a saved failure through the original bound status command`, async t => {
    const { binding, job, saveJob } = await fixture(t, tool);
    await saveJob({ ...job, state: 'failed', phase: 'terminal', report_path: undefined });
    const observed = [];
    const outcome = outcomeWithBoundStatus((executable, args, { cwd }) => {
      observed.push({ executable, args, cwd });
      return { schema: `${label}ReviewStatusSummary/v1`, request_id: requestId, state: 'failed' };
    });

    assert.deepEqual(await outcome(binding, undefined, 'terminal'), { state: 'failed' });
    assert.deepEqual(observed, [{ executable: binding.python, cwd: binding.repo,
      args: ['-X', 'utf8', '-B', binding.runnerPath, '--review-request', binding.requestPath,
        '--expected-request-sha256', binding.requestSha256, '--action', 'status'] }]);
  });
}

test('does not infer a failure from a saved record when bound status reports a different state', async t => {
  const { binding, job, saveJob } = await fixture(t);
  await saveJob({ ...job, state: 'failed', phase: 'terminal', report_path: undefined });
  const outcome = outcomeWithBoundStatus(() => ({ schema: 'MergeReviewStatusSummary/v1', request_id: requestId, state: 'ready' }));

  assert.deepEqual(await outcome(binding, undefined, 'terminal'), { state: 'ready' });
});

test('rejects a bound failure status for the wrong request or tool', async t => {
  const { binding, job, saveJob } = await fixture(t);
  await saveJob({ ...job, state: 'failed', phase: 'terminal', report_path: undefined });
  for (const status of [
    { schema: 'MergeReviewStatusSummary/v1', request_id: '2'.repeat(32), state: 'failed' },
    { schema: 'ReleaseReviewStatusSummary/v1', request_id: requestId, state: 'failed' },
  ]) {
    const outcome = outcomeWithBoundStatus(() => status);
    await assert.rejects(outcome(binding, undefined, 'terminal'), /Reviewer 狀態與固定請求不符/);
  }
});

test('a report published during bound status is verified from the latest native receipt', async t => {
  const { binding, job, reportPath, saveJob } = await fixture(t);
  await saveJob({ ...job, state: 'validating' });
  const outcome = outcomeWithBoundStatus(async () => {
    await saveJob(job);
    return { schema: 'MergeReviewStatusSummary/v1', request_id: requestId, state: 'published' };
  });
  assert.deepEqual(await outcome(binding), { state: 'published', reportPath, reviewComplete: true });
});

test('PowerShell reviewer commands preserve every native argument across smart punctuation', { skip: process.platform !== 'win32' }, () => {
  const root = "C:\\審查工作區\\Team's ‘notes’ ‚archive‛ [fixed] $cash & more";
  const binding = {
    tool: 'merge-reviewer', requestId, baseSha, headSha, repo: join(root, 'repo'), runtimeRoot: join(root, 'runtime'),
    python: join(root, 'python.exe'), runnerPath: join(root, 'run.py'), helperPath: join(root, 'review_session.py'),
    skillPath: join(root, 'SKILL.md'), requestPath: join(root, 'request.json'), requestSha256: 'd'.repeat(64),
  };
  const commands = reviewerPrompt(binding).split('\n').filter(line => line.startsWith('& '));
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$commands = ConvertFrom-Json -InputObject $env:SYMPHONY_TEST_COMMANDS
foreach ($command in $commands) {
    $tokens = $null
    $errors = $null
    $tree = [System.Management.Automation.Language.Parser]::ParseInput($command, [ref]$tokens, [ref]$errors)
    if ($errors) { throw $errors[0].Message }
    $parts = $tree.EndBlock.Statements[0].PipelineElements[0].CommandElements
    [Console]::WriteLine((ConvertTo-Json -InputObject @($parts | ForEach-Object Value) -Compress))
    if ($parts.Value -contains 'step') { $nativeArgs = $command.Substring($parts[1].Extent.StartOffset) }
}
$probe = '& $env:SYMPHONY_TEST_NODE_PATH -e ''process.stdout.write(JSON.stringify(process.argv.slice(1)))'' -- ' + $nativeArgs
$result = & ([scriptblock]::Create($probe))
if ($LASTEXITCODE -ne 0) { throw 'Native argv probe failed.' }
[Console]::WriteLine($result)`;
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const probe = childProcess.spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    env: { ...process.env, SYMPHONY_TEST_NODE_PATH: process.execPath, SYMPHONY_TEST_COMMANDS: JSON.stringify(commands) },
    encoding: 'utf8', windowsHide: true, timeout: 45_000,
  });
  assert.equal(probe.error?.message, undefined);
  assert.equal(probe.status, 0, probe.stderr);
  const output = probe.stdout.trimEnd().split(/\r?\n/).map(line => JSON.parse(line));
  const bound = action => ['-X', 'utf8', '-B', binding.runnerPath, '--review-request', binding.requestPath,
    '--expected-request-sha256', binding.requestSha256, '--action', action];
  const step = ['-X', 'utf8', '-B', binding.runnerPath, '--', binding.python, '-X', 'utf8', '-B', binding.helperPath,
    'step', '--runtime-root', binding.runtimeRoot, '--request-id', binding.requestId];
  const expected = [bound('start'), bound('status'), step, bound('check'), bound('finish'), bound('status')];
  assert.deepEqual(output, [...expected.map(args => [binding.python, ...args]), step]);
});
