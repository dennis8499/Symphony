const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const gitlab = require('../out/gitlab');
const reviewer = require('../out/reviewer');
const codex = require('../out/appServer');
const { ReviewQueue } = require('../out/jobs');

const connection = { baseUrl: 'https://gitlab.example.test', projectId: 1, projectPath: 'test/project', userId: 1 };
const environment = { installRoot: 'kit', python: 'python.exe', codex: 'codex.exe' };
const tool = 'merge-reviewer';
const snapshot = { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), targetBranch: 'main', sourceProjectId: 1 };
const mr = iid => ({ iid, title: `Fixture ${iid}`, sourceBranch: `feature/${iid}`, targetBranch: 'main', webUrl: `${connection.baseUrl}/test/project/-/merge_requests/${iid}` });

async function waitFor(condition) {
  const expires = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > expires) assert.fail('Review queue did not reach the expected state');
    await sleep(15);
  }
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'symphony-queue-'));
  const outcomes = new Map();
  const captured = [];
  const errors = [];
  const queues = [];
  t.after(async () => {
    for (const queue of queues) await queue.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  t.mock.method(gitlab, 'prepareRepository', async (_connection, _token, iid) => ({ base: 'base', head: `head-${iid}` }));
  t.mock.method(reviewer, 'bindReview', async inputs => ({ ...inputs, skillPath: 'SKILL.md', runtimeRoot: 'runtime', runnerRuntime: 'runner' }));
  t.mock.method(reviewer, 'startReview', async binding => {
    captured.push(binding.head);
    outcomes.set(binding.requestId, { state: 'ready' });
  });
  t.mock.method(reviewer, 'readOutcome', async binding => outcomes.get(binding.requestId) ?? { state: 'missing' });
  t.mock.method(reviewer, 'reviewerPrompt', binding => binding.requestId);
  const open = async () => {
    const queue = new ReviewQueue(root, async () => 'fixture-token', () => {}, error => errors.push(error));
    queues.push(queue);
    await queue.initialize();
    return queue;
  };
  const saveJobs = jobs => writeFile(join(root, 'jobs.json'), JSON.stringify({ version: 1, jobs }));
  return { open, saveJobs, captured, outcomes, errors };
}

function savedJob(iid, state) {
  const id = iid.toString(16).padStart(32, '0');
  return { id, connection, mr: mr(iid), tool, environment, snapshot, binding: { requestId: id }, state };
}

test('recovers native cancellations from pending and interrupted records on restart', async t => {
  const { open, saveJobs, outcomes } = await fixture(t);
  const pending = savedJob(1, 'cancelling');
  const interrupted = { ...savedJob(2, 'interrupted'), reportPath: 'stale.md' };
  const cancel = t.mock.method(reviewer, 'cancelReview', async () => {});
  const run = t.mock.method(codex, 'runCodex', async () => {});
  for (const job of [pending, interrupted]) outcomes.set(job.id, { state: 'cancelled' });
  await saveJobs([pending, interrupted]);

  for (let startup = 0; startup < 2; startup++) {
    const queue = await open();
    for (const { id, binding } of [pending, interrupted]) {
      const job = queue.find(id);
      assert.equal(job.state, 'cancelled');
      assert.equal(job.detail, '已取消。');
      assert.equal(job.reportPath, undefined);
      assert.deepEqual(job.binding, binding);
      assert.deepEqual(job.snapshot, snapshot);
      await queue.resume(id);
    }
    await queue.shutdown();
  }

  assert.deepEqual(reviewer.readOutcome.mock.calls.map(({ arguments: args }) => [args[0].requestId, args[2]]), [
    [pending.id, 'live'], [interrupted.id, 'terminal'],
  ]);
  assert.equal(reviewer.startReview.mock.callCount(), 0);
  assert.equal(cancel.mock.callCount(), 0);
  assert.equal(run.mock.callCount(), 0);
});

test('persists confirmed native failures from pending and historical records', async t => {
  const { open, saveJobs, outcomes } = await fixture(t);
  const failures = [
    savedJob(1, 'running'),
    savedJob(2, 'cancelling'),
    savedJob(3, 'interrupted'),
    { ...savedJob(4, 'blocked'), reportPath: 'stale.md', model: 'fixture-model', effort: 'high' },
  ];
  const alreadyFailed = { ...savedJob(5, 'failed'), detail: '原生審查已失敗。' };
  const cancel = t.mock.method(reviewer, 'cancelReview', async () => {});
  const run = t.mock.method(codex, 'runCodex', async () => {});
  for (const { id } of failures) outcomes.set(id, { state: 'failed' });
  await saveJobs([...failures, alreadyFailed]);

  for (let startup = 0; startup < 2; startup++) {
    const queue = await open();
    for (const { id, connection, mr, tool, binding, model, effort } of failures) {
      const job = queue.find(id);
      assert.equal(job.state, 'failed');
      assert.match(job.detail, /MR 清單.*新.*審查/);
      assert.equal(job.reportPath, undefined);
      assert.deepEqual(
        { connection: job.connection, mr: job.mr, tool: job.tool, binding: job.binding, model: job.model, effort: job.effort,
          snapshot: job.snapshot, environment: job.environment },
        { connection, mr, tool, binding, model, effort, snapshot, environment },
      );
      await queue.resume(id, 'updated-codex.exe');
      assert.equal(job.state, 'failed');
    }
    assert.deepEqual(queue.find(alreadyFailed.id), alreadyFailed);
    await queue.resume(alreadyFailed.id);
    await queue.shutdown();
  }

  assert.deepEqual(reviewer.readOutcome.mock.calls.map(({ arguments: args }) => [args[0].requestId, args[2]]), [
    [failures[0].id, 'live'], [failures[1].id, 'live'], [failures[2].id, 'terminal'], [failures[3].id, 'terminal'],
  ]);
  assert.equal(reviewer.startReview.mock.callCount(), 0);
  assert.equal(cancel.mock.callCount(), 0);
  assert.equal(run.mock.callCount(), 0);
});

test('restores verified reports while keeping unconfirmed jobs interrupted on restart', async t => {
  const { open, saveJobs, outcomes } = await fixture(t);
  const invalid = savedJob(1, 'cancelling');
  const resumable = { ...savedJob(2, 'interrupted'), detail: '上次執行已中斷。' };
  const complete = savedJob(3, 'running');
  const partial = savedJob(4, 'interrupted');
  const missing = savedJob(5, 'cancelling');
  outcomes.set(resumable.id, { state: 'validating' });
  outcomes.set(complete.id, { state: 'published', reportPath: 'complete.md', reviewComplete: true });
  outcomes.set(partial.id, { state: 'published', reportPath: 'partial.md', reviewComplete: false });
  reviewer.readOutcome.mock.mockImplementation(async binding => {
    if (binding.requestId === invalid.id) throw new Error('Cannot read native outcome');
    return outcomes.get(binding.requestId) ?? { state: 'missing' };
  });
  await saveJobs([invalid, resumable, complete, partial, missing]);

  const queue = await open();
  assert.equal(queue.find(invalid.id).state, 'interrupted');
  assert.match(queue.find(invalid.id).detail, /無法驗證上次的審查紀錄/);
  assert.deepEqual(queue.find(resumable.id), resumable);
  assert.equal(queue.find(missing.id).state, 'interrupted');
  assert.equal(queue.find(complete.id).state, 'completed');
  assert.equal(queue.find(complete.id).reportPath, 'complete.md');
  assert.equal(queue.find(partial.id).state, 'partial');
  assert.equal(queue.find(partial.id).reportPath, 'partial.md');
});

test('keeps historical blocked details when native failure cannot be confirmed', async t => {
  const { open, saveJobs, outcomes } = await fixture(t);
  const detail = '先前的審查工具發生錯誤。';
  const ready = { ...savedJob(1, 'blocked'), detail };
  const missing = { ...savedJob(2, 'blocked'), detail };
  const invalid = { ...savedJob(3, 'blocked'), detail };
  outcomes.set(ready.id, { state: 'ready' });
  reviewer.readOutcome.mock.mockImplementation(async (binding, _signal, scope) => {
    assert.equal(scope, 'terminal');
    if (binding.requestId === invalid.id) throw new Error('Cannot verify native status');
    return outcomes.get(binding.requestId) ?? { state: 'missing' };
  });
  await saveJobs([ready, missing, invalid]);

  const queue = await open();
  for (const job of [ready, missing, invalid]) assert.deepEqual(queue.find(job.id), job);
  assert.equal(reviewer.readOutcome.mock.callCount(), 3);
  assert.equal(reviewer.startReview.mock.callCount(), 0);
});

test('reconciles a failure discovered on resume while the same MR has a pending job', async t => {
  const { open, saveJobs, outcomes, captured } = await fixture(t);
  const previous = savedJob(1, 'interrupted');
  const captureNewJob = Promise.withResolvers();
  outcomes.set(previous.id, { state: 'ready' });
  await saveJobs([previous]);
  t.mock.method(gitlab, 'readSnapshot', async () => captureNewJob.promise);
  t.mock.method(codex, 'runCodex', async ({ prompt }) => {
    assert.notEqual(prompt, previous.id);
    outcomes.set(prompt, { state: 'published', reviewComplete: true, reportPath: 'fresh.md' });
    return { status: 'completed' };
  });
  const queue = await open();
  const pending = queue.enqueue(connection, previous.mr, tool, environment);
  try {
    await waitFor(() => queue.list().length === 2);
    assert.equal(queue.list()[0].state, 'queued');
    await assert.rejects(queue.resume(previous.id, 'updated-codex.exe'), /已有相同的審查在排隊或執行中/);
    assert.equal(queue.find(previous.id).state, 'interrupted');
    outcomes.set(previous.id, { state: 'failed' });
    await queue.resume(previous.id, 'updated-codex.exe');
    assert.equal(queue.find(previous.id).state, 'failed');
    assert.deepEqual(queue.find(previous.id).environment, environment);
    assert.deepEqual(queue.find(previous.id).binding, previous.binding);
    const previousReads = reviewer.readOutcome.mock.calls.filter(({ arguments: args }) => args[0].requestId === previous.id);
    assert.deepEqual(previousReads.map(({ arguments: args }) => args[2] ?? 'live'), ['terminal', 'live', 'live']);
    assert.equal(queue.list()[0].state, 'queued');
  } finally {
    captureNewJob.resolve(snapshot);
    await pending;
  }
  await waitFor(() => queue.list()[0].state === 'completed');
  assert.deepEqual(captured, ['head-1']);
});

test('dispatches in click order and coalesces pending duplicates', async t => {
  const { open, captured, outcomes, errors } = await fixture(t);
  const first = Promise.withResolvers();
  t.mock.method(gitlab, 'readSnapshot', async (_connection, _token, iid) => iid === 1 ? first.promise : snapshot);
  t.mock.method(codex, 'runCodex', async ({ prompt }) => {
    outcomes.set(prompt, { state: 'published', reviewComplete: true, reportPath: 'report.md' });
    return { status: 'completed' };
  });
  const queue = await open();
  const pending = queue.enqueue(connection, mr(1), tool, environment);
  await queue.enqueue(connection, mr(1), tool, environment);
  await queue.enqueue(connection, mr(2), tool, environment);
  assert.equal(queue.list().length, 2);
  assert.deepEqual(captured, []);
  first.resolve(snapshot);
  await pending;
  await waitFor(() => queue.list().every(job => job.state === 'completed'));
  assert.deepEqual(captured, ['head-1', 'head-2']);
  assert.deepEqual(errors, []);
});

test('a completed Codex turn requires a native report', async t => {
  const { open } = await fixture(t);
  t.mock.method(gitlab, 'readSnapshot', async () => snapshot);
  t.mock.method(codex, 'runCodex', async () => ({ status: 'completed' }));
  const queue = await open();
  await queue.enqueue(connection, mr(1), tool, environment);
  await waitFor(() => queue.list()[0].state === 'blocked');
  assert.equal(await queue.openReport(queue.list()[0].id), undefined);
});

test('settles a native start error as failed when terminal status confirms it', async t => {
  const { open, outcomes, errors } = await fixture(t);
  t.mock.method(gitlab, 'readSnapshot', async () => snapshot);
  const run = t.mock.method(codex, 'runCodex', async () => {});
  reviewer.startReview.mock.mockImplementation(async binding => {
    outcomes.set(binding.requestId, { state: 'failed' });
    throw new Error('Native capture failed');
  });

  const queue = await open();
  await queue.enqueue(connection, mr(1), tool, environment);
  await waitFor(() => queue.list()[0].state === 'failed');
  const [job] = queue.list();
  await queue.shutdown();
  assert.match(job.detail, /MR 清單.*新.*審查/);
  assert.equal(reviewer.readOutcome.mock.calls.at(-1).arguments[2], 'terminal');
  assert.equal(run.mock.callCount(), 0);
  assert.deepEqual(errors, []);
});

test('keeps the original start error when terminal status cannot be verified', async t => {
  const { open, errors } = await fixture(t);
  t.mock.method(gitlab, 'readSnapshot', async () => snapshot);
  const run = t.mock.method(codex, 'runCodex', async () => {});
  reviewer.startReview.mock.mockImplementation(async () => { throw new Error('Native capture failed'); });
  reviewer.readOutcome.mock.mockImplementation(async (_binding, _signal, scope) => {
    if (scope === 'terminal') throw new Error('Could not verify terminal status');
    return { state: 'missing' };
  });

  const queue = await open();
  await queue.enqueue(connection, mr(1), tool, environment);
  await waitFor(() => queue.list()[0].state === 'blocked');
  assert.match(queue.list()[0].detail, /Native capture failed/);
  assert.equal(reviewer.readOutcome.mock.calls.at(-1).arguments[2], 'terminal');
  assert.equal(run.mock.callCount(), 0);
  assert.deepEqual(errors, []);
});

test('settles the job as failed when Codex ends after a native failure', async t => {
  const { open, outcomes } = await fixture(t);
  t.mock.method(gitlab, 'readSnapshot', async () => snapshot);
  const run = t.mock.method(codex, 'runCodex', async ({ prompt }) => {
    outcomes.set(prompt, { state: 'failed' });
    return { status: 'interrupted' };
  });

  const queue = await open();
  await queue.enqueue(connection, mr(1), tool, environment);
  await waitFor(() => queue.list()[0].state === 'failed');
  const [job] = queue.list();
  assert.match(job.detail, /MR 清單.*新.*審查/);
  assert.equal(job.reportPath, undefined);
  await queue.resume(job.id);
  assert.equal(run.mock.callCount(), 1);
  assert.equal(reviewer.startReview.mock.callCount(), 1);
});

for (const { name, status, state, cancelCalls } of [
  { name: 'honors cancellation during a nonterminal start error lookup', status: 'ready', state: 'cancelled', cancelCalls: 1 },
  { name: 'honors cancellation when the start error lookup throws', status: undefined, state: 'cancelled', cancelCalls: 1 },
  { name: 'keeps a verified native failure found during cancellation', status: 'failed', state: 'failed', cancelCalls: 0 },
]) {
  test(name, { timeout: 10_000 }, async t => {
    const { open, errors } = await fixture(t);
    const checking = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.mock.method(gitlab, 'readSnapshot', async () => snapshot);
    const nativeCancel = t.mock.method(reviewer, 'cancelReview', async () => {});
    const run = t.mock.method(codex, 'runCodex', async () => {});
    reviewer.startReview.mock.mockImplementation(async () => { throw new Error('Native start failed'); });
    reviewer.readOutcome.mock.mockImplementation(async (binding, _signal, scope) => {
      if (scope !== 'terminal') return { state: 'missing' };
      checking.resolve(binding.requestId);
      await release.promise;
      if (!status) throw new Error('Could not read terminal status');
      return { state: status };
    });

    const queue = await open();
    let id;
    try {
      await queue.enqueue(connection, mr(1), tool, environment);
      id = await checking.promise;
      await queue.cancel(id);
      assert.equal(queue.find(id).state, 'cancelling');
    } finally {
      release.resolve();
    }
    await waitFor(() => queue.find(id).state === state);
    await queue.shutdown();
    assert.deepEqual(nativeCancel.mock.calls.map(({ arguments: args }) => args[0].requestId), cancelCalls ? [id] : []);
    assert.equal(run.mock.callCount(), 0);
    assert.deepEqual(errors, []);
  });
}

test('resume uses the newly configured Codex while preserving the request and fixed model', { timeout: 10_000 }, async t => {
  const { open, captured, outcomes } = await fixture(t);
  const running = Promise.withResolvers();
  t.mock.method(gitlab, 'readSnapshot', async () => snapshot);
  const run = t.mock.method(codex, 'runCodex', async ({ signal, onSelection, prompt }) => {
    await onSelection({ model: 'fixture-model', effort: 'high' });
    running.resolve(prompt);
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { status: 'interrupted' };
  });
  const queue = await open();
  await queue.enqueue(connection, mr(1), tool, environment);
  const id = await running.promise;
  await queue.shutdown();
  const resumed = await open();
  assert.equal(resumed.list()[0].state, 'interrupted');
  const originalBinding = structuredClone(resumed.find(id).binding);
  const originalSnapshot = structuredClone(resumed.find(id).snapshot);
  assert.equal(run.mock.callCount(), 1);
  run.mock.mockImplementation(async ({ executable, prompt, model, effort }) => {
    assert.equal(executable, 'updated-codex.exe');
    assert.equal(prompt, id);
    assert.equal(model, 'fixture-model');
    assert.equal(effort, 'high');
    outcomes.set(prompt, { state: 'published', reviewComplete: false, reportPath: 'partial.md' });
    return { status: 'completed' };
  });
  await resumed.resume(id, 'updated-codex.exe');
  await waitFor(() => resumed.list()[0].state === 'partial');
  assert.equal(await resumed.openReport(id), 'partial.md');
  assert.deepEqual(resumed.find(id).binding, originalBinding);
  assert.deepEqual(resumed.find(id).snapshot, originalSnapshot);
  assert.deepEqual(resumed.find(id).environment, { ...environment, codex: 'updated-codex.exe' });
  assert.equal(gitlab.prepareRepository.mock.callCount(), 1);
  assert.deepEqual(captured, ['head-1', 'head-1']);
});

test('explicit cancellation stops the active request and releases the next job', { timeout: 10_000 }, async t => {
  const { open, outcomes } = await fixture(t);
  const running = Promise.withResolvers();
  let firstRequest;
  t.mock.method(gitlab, 'readSnapshot', async () => snapshot);
  const nativeCancel = t.mock.method(reviewer, 'cancelReview', async binding => {
    outcomes.set(binding.requestId, { state: 'cancelled' });
  });
  t.mock.method(codex, 'runCodex', async ({ signal, prompt }) => {
    if (firstRequest) {
      outcomes.set(prompt, { state: 'published', reviewComplete: true, reportPath: 'report.md' });
      return { status: 'completed' };
    }
    firstRequest = prompt;
    running.resolve(prompt);
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { status: 'interrupted' };
  });
  const queue = await open();
  await queue.enqueue(connection, mr(1), tool, environment);
  await queue.enqueue(connection, mr(2), tool, environment);
  const id = await running.promise;
  await queue.cancel(id);
  await waitFor(() => queue.list()[0].state === 'completed');
  assert.equal(queue.find(id).state, 'cancelled');
  assert.equal(nativeCancel.mock.callCount(), 1);
  assert.equal(nativeCancel.mock.calls[0].arguments[0].requestId, id);
});

for (const scenario of [
  { name: 'cancels once when final status has no report', publication: false, readFails: false },
  { name: 'preserves a verified report found during cancellation', publication: true, readFails: false },
  { name: 'still cancels when the final status check fails', publication: false, readFails: true },
]) {
  test(scenario.name, { timeout: 10_000 }, async t => {
    const { open, outcomes } = await fixture(t);
    const checking = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(() => release.resolve());
    let firstRequest;
    t.mock.method(gitlab, 'readSnapshot', async () => snapshot);
    const nativeCancel = t.mock.method(reviewer, 'cancelReview', async binding => {
      outcomes.set(binding.requestId, { state: 'cancelled' });
    });
    reviewer.readOutcome.mock.mockImplementation(async binding => {
      if (binding.requestId === firstRequest) {
        checking.resolve();
        await release.promise;
        if (scenario.readFails) throw new Error('Cannot read final status');
      }
      return outcomes.get(binding.requestId) ?? { state: 'missing' };
    });
    t.mock.method(codex, 'runCodex', async ({ prompt }) => {
      if (!firstRequest) firstRequest = prompt;
      if (prompt !== firstRequest || scenario.publication) {
        outcomes.set(prompt, { state: 'published', reviewComplete: true, reportPath: 'report.md' });
      }
      return { status: 'completed' };
    });
    const queue = await open();
    try {
      await queue.enqueue(connection, mr(1), tool, environment);
      await checking.promise;
      await queue.enqueue(connection, mr(2), tool, environment);
      await queue.cancel(firstRequest);
      assert.equal(queue.find(firstRequest).state, 'cancelling');
    } finally {
      release.resolve();
    }
    await waitFor(() => queue.list()[0].state === 'completed');
    assert.equal(queue.find(firstRequest).state, scenario.publication ? 'completed' : 'cancelled');
    assert.equal(nativeCancel.mock.callCount(), scenario.publication ? 0 : 1);
    if (scenario.publication) assert.equal(await queue.openReport(firstRequest), 'report.md');
    else assert.equal(nativeCancel.mock.calls[0].arguments[0].requestId, firstRequest);
  });
}
