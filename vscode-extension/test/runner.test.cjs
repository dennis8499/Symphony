const assert = require('node:assert/strict');
const { readFile, realpath, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const test = require('node:test');
const { GitLabHttpError, issueUrl, mrUrl, workpadBody } = require('../out/gitlab');
const { RunManager } = require('../out/runner');
const { RunStore } = require('../out/runStore');
const { RedInputsError } = require('../out/git');

const base = '1'.repeat(40);
const tree = '2'.repeat(40);
const head = '3'.repeat(40);
const listId = number => 'gid://gitlab/List/' + number;
const settings = {
  baseUrl: 'https://gitlab.example.test', projectId: 10, projectPath: 'group/repo', userId: 7,
  board: { id: 'gid://gitlab/Board/11', name: 'Development' },
  ready: listId(12), progress: listId(13), review: listId(14),
};
const card = { iid: 42, title: 'Implement fixture', state: 'opened', confidential: false };
const token = 'synthetic-run-token';
const privateArg = 'LOCAL-CHECK-ARGUMENT-FIXTURE';
const privateSummary = 'LOCAL-IMPLEMENTATION-SUMMARY-FIXTURE';

test('blocks Draft MR creation when the Issue becomes confidential before the final read', async t => {
  const { store, manager, context, remote, events } = await fixture(t);
  let flips = 0;
  const flipAtCreate = async () => {
    if (flips || (await store.list())[0].pendingCreate !== 'mr' || remote.mr) return;
    await new Promise(resolve => setImmediate(resolve));
    remote.confidential = true;
    flips++;
  };
  const branch = context.client.branch;
  context.client.branch = async (...args) => {
    await flipAtCreate();
    return branch(...args);
  };
  const read = context.client.readWriteState;
  context.client.readWriteState = async (...args) => {
    if (args[2].branch && !args[2].mr) await flipAtCreate();
    return read(...args);
  };
  const run = await manager().start(context, card);
  assert.equal(flips, 1);
  assert.equal(run.phase, 'mr');
  assert.equal(remote.mr, undefined);
  assert.equal(events.filter(event => event === 'create-mr').length, 0);
});

test('blocks the verification Workpad PUT when the Issue becomes confidential', async t => {
  const { manager, context, remote, events } = await fixture(t);
  let flips = 0;
  const flip = async () => {
    if (flips) return;
    await new Promise(resolve => setImmediate(resolve));
    remote.confidential = true;
    flips++;
  };
  const read = context.client.readWriteState;
  context.client.readWriteState = async (...args) => {
    if (args[2].mr && args[2].note && !events.includes('update-note')) await flip();
    return read(...args);
  };
  const run = await manager().start(context, card);
  assert.equal(flips, 1);
  assert.equal(run.phase, 'finishWorkpad');
  assert.equal(events.filter(event => event === 'update-note').length, 0);
  assert.equal(remote.column, settings.progress);
});

test('blocks the Review move when the Issue becomes confidential after the move checkpoint', async t => {
  const { store, manager, context, remote, events } = await fixture(t);
  let flips = 0;
  const flipAtMove = async () => {
    if (flips || (await store.list())[0].pendingMove !== 'review') return;
    await new Promise(resolve => setImmediate(resolve));
    remote.confidential = true;
    flips++;
  };
  const branch = context.client.branch;
  context.client.branch = async (...args) => {
    await flipAtMove();
    return branch(...args);
  };
  const read = context.client.readWriteState;
  context.client.readWriteState = async (...args) => {
    if (args[2].mr) await flipAtMove();
    return read(...args);
  };
  const run = await manager().start(context, card);
  assert.equal(flips, 1);
  assert.equal(run.phase, 'review');
  assert.equal(run.pendingMove, undefined);
  assert.equal(remote.column, settings.progress);
  assert.equal(events.filter(event => event === 'move:Review').length, 0);
});

test('preserves an MR edit made during the delivery checks', async t => {
  const { store, manager, context, remote, events } = await fixture(t);
  const create = context.client.createMr;
  context.client.createMr = async (...args) => {
    const made = await create(...args);
    remote.mr.description = 'Human introduction';
    return { ...made };
  };
  let edits = 0;
  const edit = async () => {
    if (edits) return;
    await new Promise(resolve => setImmediate(resolve));
    remote.mr.description += '\n\nHuman edit during the branch lookup';
    edits++;
  };
  let sawMrRead = false;
  const show = context.client.mergeRequest;
  context.client.mergeRequest = async (...args) => {
    const value = await show(...args);
    if ((await store.list())[0].phase === 'finishWorkpad') sawMrRead = true;
    return value;
  };
  const branch = context.client.branch;
  context.client.branch = async (...args) => {
    if (sawMrRead) await edit();
    return branch(...args);
  };
  const read = context.client.readWriteState;
  context.client.readWriteState = async (...args) => {
    if (args[2].mr && (await store.list())[0].phase === 'finishWorkpad') await edit();
    return read(...args);
  };
  const run = await manager().start(context, card);
  assert.equal(edits, 1);
  assert.equal(run.status, 'complete');
  assert.equal(events.filter(event => event === 'update-mr').length, 1);
  assert.ok(remote.mr.description.startsWith('Human introduction\n\nHuman edit during the branch lookup'));
  assert.match(remote.mr.description, /本機驗證通過/);
});

test('requires confirmation for a deleted observed MR even without a pending POST', async t => {
  const { store, manager, context, remote, events } = await fixture(t);
  const find = context.client.findMr;
  context.client.findMr = async (_connection, source, target) => ({
    iid: 72, source, target, sourceProject: settings.projectId, targetProject: settings.projectId, sha: base,
    state: 'opened', draft: true, description: 'Observed fixture',
  });
  const observed = await manager().start(context, card);
  assert.equal(observed.unverifiedMr, 72);
  assert.equal(observed.pendingCreate, undefined);
  context.client.findMr = find;
  const show = context.client.mergeRequest;
  context.client.mergeRequest = (_connection, iid, ...rest) => {
    if (iid === 72) throw new GitLabHttpError(404);
    return show(_connection, iid, ...rest);
  };
  const consent = [];
  const denied = await manager().retry({ ...context, confirmMissing: async kind => {
    consent.push(kind);
    return false;
  } }, observed.id);
  assert.deepEqual(consent, ['mr']);
  assert.equal(denied.status, 'failed');
  assert.equal((await store.get(observed.id)).unverifiedMr, 72);
  assert.equal(remote.mr, undefined);
  const retried = await manager().retry({ ...context, confirmMissing: async kind => {
    consent.push(kind);
    return true;
  } }, observed.id);
  assert.deepEqual(consent, ['mr', 'mr']);
  assert.equal(retried.status, 'complete');
  assert.equal(retried.unverifiedMr, undefined);
  assert.equal(retried.head, head);
  assert.equal(events.filter(event => event === 'create-mr').length, 1);
});

test('retains an Issue check through workspace overlap and reapproval', async t => {
  const supplemental = ['node', 'issue-test.js'];
  const workspaceOnly = ['node', 'workspace-test.js'];
  const options = { commands: [workspaceOnly, supplemental], openAgent: pauseBeforeImplementation };
  const { manager, context, remote } = await fixture(t, options);
  remote.workspace.commands = [workspaceOnly];
  const initial = await manager().start(context, card);
  assert.equal(initial.phase, 'enter');
  delete options.openAgent;
  options.beforePush = async () => { throw new Error('Pause before publication'); };
  remote.workspace = { revision: 'fixture-2', commands: [supplemental] };
  const inputs = [];
  const reapprove = async (_issue, required, extra) => {
    inputs.push({ required, extra });
    return { mode: 'commands', commands: [...required, ...extra] };
  };
  const middle = await manager().retry({ ...context, confirmChecks: reapprove }, initial.id);
  assert.equal(middle.phase, 'push');
  assert.deepEqual(remote.commandCalls, [supplemental]);
  delete options.beforePush;
  remote.workspace = { revision: 'fixture-3', commands: [] };
  const finished = await manager().retry({ ...context, confirmChecks: reapprove }, initial.id);
  assert.deepEqual(inputs, [{ required: [supplemental], extra: [supplemental] }, { required: [], extra: [supplemental] }]);
  assert.equal(finished.status, 'complete');
  assert.deepEqual(remote.commandCalls, [supplemental, supplemental]);
});

function pauseBeforeImplementation(remote) {
  if (remote.planPrompts.length) throw new Error('Pause after check approval, before implementation');
}

async function fixture(t, options = {}) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'symphony-run-test-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), temp);
    await rm(root, { recursive: true, force: true });
  });
  const store = new RunStore(root);
  const columns = [
    { id: settings.ready, kind: 'label', title: 'Ready', label: 'Ready' },
    { id: settings.progress, kind: 'label', title: 'Doing', label: 'Doing' },
    { id: settings.review, kind: 'label', title: 'Review', label: 'Review' },
  ];
  if (options.backlog) columns[0] = { id: settings.ready, kind: 'backlog', title: 'Open' };
  const remote = {
    labels: options.backlog ? ['Bug'] : ['Ready', 'Bug'], column: settings.ready, state: 'opened', confidential: false,
    description: 'Acceptance: run the suite.', prompts: [], agentStarts: 0, pins: [], bodies: [],
    committedChecks: [], approvals: [], commandCalls: [], workspace: { revision: 'fixture-1', commands: [] },
    candidate: '0'.repeat(40), planPrompts: [],
  };
  const startingTree = remote.candidate;
  const trees = new Set();
  const plan = { outcome: 'ready', summary: 'Fixture plan', phases: [
    { title: 'Implement the fixture', objective: 'Implement the requested change', paths: ['src/'],
      acceptance: ['The change passes verification'], red: null, redReason: 'The fixture has no new test', checks: [] },
  ] };
  const events = [];
  const maybeLose = async action => {
    if (options.lose?.delete(action)) throw new Error('response lost');
  };
  const client = {
    userId: async () => settings.userId,
    project: async () => ({
      id: settings.projectId, path: settings.projectPath, cloneUrl: settings.baseUrl + '/' + settings.projectPath + '.git',
      defaultBranch: 'main', archived: false,
    }),
    lists: async () => columns,
    issue: async () => ({ ...card, state: remote.state, confidential: remote.confidential,
      labels: [...remote.labels], description: remote.description }),
    contains: async (_settings, list, iid) => iid === card.iid && list === remote.column,
    readWriteState: async (bound, iid, fields = {}) => {
      const lists = await client.lists(bound);
      const issue = await client.issue(bound.projectId, iid);
      const selected = Object.fromEntries(['ready', 'progress', 'review'].map(key => {
        const list = lists.find(list => list.id === bound[key]);
        if (!list) throw new Error('Fixture column was removed');
        return [key, list];
      }));
      return { issue, columns: selected, ready: remote.column === bound.ready, progress: remote.column === bound.progress,
        review: remote.column === bound.review, head: fields.branch ? remote.branch : undefined,
        mr: fields.mr ? { ...await client.mergeRequest(bound, fields.mr) } : undefined,
        note: fields.note ? { ...await client.workpadById(bound, iid, fields.note) } : undefined };
    },
    move: async (bound, _iid, from, to) => {
      const [pending] = await store.list();
      assert.equal(pending.pendingMove, to.id === bound.review ? 'review' : 'progress');
      assert.equal(remote.column, from.id);
      remote.column = to.id;
      remote.labels = remote.labels.filter(label => label !== from.label);
      remote.labels.push(to.label);
      events.push('move:' + to.label);
      await maybeLose('move:' + to.label);
    },
    workpad: async () => remote.note,
    workpadById: async (_settings, _iid, id) => {
      assert.equal(remote.note?.id, id);
      return remote.note;
    },
    createWorkpad: async (_settings, _iid, body) => {
      assert.equal((await store.list())[0].pendingCreate, 'workpad');
      events.push('create-note');
      remote.bodies.push(body);
      remote.note = { id: 51, author: settings.userId, body };
      await maybeLose('create-note');
      return remote.note;
    },
    updateWorkpad: async (_settings, _iid, note, body) => {
      assert.deepEqual(note, remote.note);
      if (note.body === body) return;
      await options.beforeNoteWrite?.(body);
      remote.note.body = body;
      remote.bodies.push(body);
      events.push('update-note');
    },
    branch: async () => remote.branch,
    findMr: async () => remote.mr,
    mergeRequest: async (_settings, id) => {
      assert.equal(remote.mr?.iid, id);
      return { ...remote.mr };
    },
    createMr: async (_settings, source, target, title, description) => {
      assert.equal((await store.list())[0].pendingCreate, 'mr');
      assert.equal(title, 'Draft: Symphony #42');
      assert.equal(description, '');
      assert.equal(remote.branch, options.commitSha ?? head);
      events.push('create-mr');
      remote.bodies.push(description);
      remote.mr = { iid: options.mrIid ?? 63, source, target, sourceProject: settings.projectId,
        targetProject: settings.projectId, sha: remote.branch, state: 'opened', draft: true, description };
      await maybeLose('create-mr');
      return remote.mr;
    },
    updateMrDescription: async (_settings, id, description) => {
      assert.equal(remote.mr.iid, id);
      remote.mr.description = description;
      remote.bodies.push(description);
      events.push('update-mr');
      return remote.mr;
    },
  };
  let stages = 0;
  const services = {
    codex: async () => {
      remote.agentStarts++;
      await options.openAgent?.(remote);
      let active = false;
      let turns = 0;
      return {
        get lastSessionId() { return options.sessionId; },
        plan: async loadPrompt => {
          remote.planPrompts.push(await loadPrompt());
          return options.plan ?? plan;
        },
        implement: async (loadPrompt, signal) => {
          active = true;
          await options.beforePrompt?.(remote);
          const prompt = await loadPrompt();
          events.push('implement');
          remote.prompts.push(prompt);
          if (turns++ === 0) assert.match(prompt, /Acceptance: run the suite/);
          assert.ok(!prompt.includes(token));
          const result = await options.implement?.(signal, remote, prompt);
          if (!options.manualTrees) remote.candidate = tree;
          if (result) return result;
          return { outcome: 'ready', summary: privateSummary, checks: [['unapproved-model-command']] };
        },
        check: async (command, signal) => {
          active = true;
          events.push('check:' + command.join(' '));
          remote.commandCalls.push(command);
          options.afterCheck?.(remote);
          await options.duringCheck?.(signal);
          if (options.checkError) throw options.checkError;
          return options.exitCode ?? 0;
        },
        observe: async (command, signal) => {
          active = true;
          events.push('red:' + command.join(' '));
          return await options.red?.(signal, remote) ?? { exitCode: 1, stdout: 'Expected assertion', stderr: '' };
        },
        close: async () => { if (active) events.push('close-agent'); },
      };
    },
    git: async path => ({
      pinnedBase: async () => undefined,
      readWorkflow: async () => options.missingWorkflow ? undefined : options.workflow ?? 'Issue {{ issue.identifier }}\n{{ issue.description }}',
      baseTree: async () => startingTree,
      snapshot: async (_base, _branch, signal) => {
        signal.throwIfAborted();
        return remote.candidate;
      },
      changedPaths: async (from, to) => from === to ? [] : options.paths?.(from, to) ?? ['src/feature.js'],
      testFingerprint: async (candidate, inputs) => options.fingerprint?.(candidate, inputs) ?? 'test-inputs',
      keepTree: async candidate => { trees.add(candidate); },
      hasTree: async candidate => trees.has(candidate),
      pin: async (_url, target, branch, credential, _signal, pinned) => {
        assert.equal(target, 'main');
        assert.match(branch, /^symphony\/issue-42-/);
        assert.match(path, /[\\/]runs[\\/].+[\\/]repo-[a-f0-9-]+$/);
        assert.equal(credential, token);
        remote.pins.push({ path, pinned });
        events.push('prepare');
        return base;
      },
      checkout: async (fixed, _branch, signal) => {
        assert.equal(fixed, base);
        assert.equal((await store.list())[0].base, fixed);
        await options.checkout?.(signal, remote.pins.length);
      },
      stage: async () => {
        events.push('stage');
        return ++stages === 2 && options.changeTree ? '4'.repeat(40) : remote.candidate;
      },
      commit: async (parent, _branch, candidate) => {
        assert.equal(parent, base);
        assert.equal(candidate, tree);
        assert.equal((await store.list())[0].phase, 'commit');
        events.push('commit');
        return options.commitSha ?? head;
      },
      recoverCommit: async () => options.recoveredCommit,
      committedTree: async (_base, _branch, candidate) => {
        remote.committedChecks.push({ path, candidate });
        assert.equal(candidate, options.commitSha ?? head);
        return tree;
      },
      push: async (_url, branch, sha, _token, _signal, beforeWrite) => {
        const [pending] = await store.list();
        assert.equal(pending.head, sha);
        assert.equal(pending.branch, branch);
        await options.beforePush?.();
        await beforeWrite?.();
        remote.branch = sha;
        events.push('push');
        await maybeLose('push');
      },
    }),
  };
  const snapshots = new Map();
  const plans = new Map();
  const context = {
    settings, token, client, codex: async () => 'C:/tools/codex.exe',
    workspaceChecks: async () => remote.workspace,
    loadChecks: async (id, approvalId) => {
      return snapshots.get(id + '/' + approvalId);
    },
    saveChecks: async (id, approvalId, checks) => snapshots.set(id + '/' + approvalId, checks),
    confirmChecks: async (issue, required, previous) => {
      remote.approvals.push({ issue, required, previous });
      return { mode: 'commands', commands: options.commands ?? [...required, ['node', '--test']] };
    },
    workflowPath: 'WORKFLOW.md',
    loadPlan: async (id, planId) => plans.get(id + '/' + planId),
    savePlan: async (id, planId, plan) => plans.set(id + '/' + planId, plan),
  };
  const manager = () => {
    const runner = new RunManager(store, undefined, undefined, services);
    if (options.manual) return runner;
    // The legacy delivery regression cases follow the same explicit actions as the VS Code UI.
    const advance = async (ctx, run) => {
      const approved = new Set();
      while (run.status === 'waiting') {
        const state = run.workflow.state;
        const key = state + ':' + run.workflow.phaseIndex;
        if (approved.has(key)) break;
        approved.add(key);
        const action = {
          phaseApproval: { kind: 'approvePhase', board: true },
          phaseReview: { kind: 'acceptPhase' },
          deliveryApproval: { kind: 'approveDelivery' },
        }[state];
        if (!action) break;
        run = await runner.act(ctx, run.id, run.revision, action);
      }
      return run;
    };
    let starting;
    let driven;
    return {
      start: (ctx, selected) => {
        const pending = runner.start(ctx, selected);
        if (starting !== pending) {
          starting = pending;
          driven = pending.then(run => advance(ctx, run));
        }
        return driven;
      },
      retry: async (ctx, id) => advance(ctx, await runner.retry(ctx, id)),
      recover: () => runner.recover(),
      cancel: id => runner.cancel(id),
      isCancellable: run => runner.isCancellable(run),
    };
  };
  return { root, store, manager, context, remote, events, columns };
}

const phase = (title, paths, checks = []) => ({
  title, paths, checks, objective: 'Complete ' + title, acceptance: ['Meet the Issue requirement'],
  red: null, redReason: 'The fixture uses an existing verification procedure',
});
const proposal = (...phases) => ({ outcome: 'ready', summary: 'Staged fixture', phases });
const approvePhase = (runner, ctx, run, board = true) =>
  runner.act(ctx, run.id, run.revision, { kind: 'approvePhase', board });
const acceptPhase = (runner, ctx, run) => runner.act(ctx, run.id, run.revision, { kind: 'acceptPhase' });
const deliver = (runner, ctx, run) => runner.act(ctx, run.id, run.revision, { kind: 'approveDelivery' });

test('runs two phases with separate board consent, reviews, and delivery approval across restarts', async t => {
  const firstTree = 'a'.repeat(40);
  const { manager, context, events, remote, store } = await fixture(t, {
    manual: true, manualTrees: true, workflow: '{{ issue.description }} :: attempt={{ attempt | default: "first" }}',
    plan: proposal(phase('First behavior', ['src/'], [['node', privateArg]]),
      phase('Second behavior', ['src/'], [['node', 'second-check.js']])),
    implement: async (_signal, remote) => { remote.candidate = remote.prompts.length === 1 ? firstTree : tree; },
  });
  let runner = manager();
  let run = await runner.start(context, card);
  assert.equal(run.workflow.state, 'phaseApproval');
  assert.match(remote.planPrompts[0], /attempt=first/);
  assert.deepEqual(events, ['prepare']);
  assert.equal(run.note, undefined);

  await manager().recover();
  assert.equal((await store.get(run.id)).status, 'waiting');
  const stale = run;
  run = await approvePhase(runner, context, run, false);
  assert.deepEqual(events, ['prepare']);
  await assert.rejects(approvePhase(runner, context, stale), /已變更/);
  run = await approvePhase(runner, context, run);
  assert.equal(run.workflow.state, 'phaseReview');
  assert.match(remote.prompts[0], /attempt=1/);
  assert.equal(run.workflow.preview, firstTree);
  assert.equal(remote.note.id, 51);
  assert.equal(remote.column, settings.progress);
  assert.ok(!events.includes('commit'));
  assert.deepEqual(remote.commandCalls, [['node', privateArg]]);
  assert.ok(!JSON.stringify(await store.get(run.id)).includes(privateArg));

  runner = manager();
  await runner.recover();
  run = await acceptPhase(runner, context, run);
  assert.equal(run.workflow.state, 'phaseApproval');
  assert.equal(run.workflow.phaseIndex, 1);
  assert.equal(remote.prompts.length, 1);
  run = await approvePhase(runner, context, run, false);
  assert.equal(run.workflow.state, 'phaseReview');
  assert.match(remote.prompts[1], /attempt=2/);
  assert.deepEqual(remote.commandCalls, [['node', privateArg], ['node', 'second-check.js'], ['node', '--test']]);
  run = await acceptPhase(runner, context, run);
  assert.equal(run.workflow.state, 'deliveryApproval');
  assert.ok(!events.includes('commit') && !events.includes('push'));
  run = await deliver(manager(), context, run);
  assert.equal(run.status, 'complete', run.log.join('\n'));
  assert.equal(run.head, head);
  assert.equal(remote.column, settings.review);
  assert.equal(events.filter(event => event === 'commit').length, 1);
  assert.ok(remote.bodies.every(body => !body.includes(privateArg)));
});

test('requires a new preview after a candidate changes and permits rejecting a phase for correction', async t => {
  const { manager, context, remote, events } = await fixture(t, { manual: true });
  const runner = manager();
  let run = await runner.start(context, card);
  run = await approvePhase(runner, context, run);
  remote.candidate = '8'.repeat(40);
  run = await acceptPhase(runner, context, run);
  assert.equal(run.workflow.state, 'phaseApproval');
  assert.equal(run.workflow.preview, remote.candidate);
  assert.ok(!events.includes('commit'));
  run = await approvePhase(runner, context, run, false);
  assert.equal(run.workflow.state, 'phaseReview');
  run = await runner.act(context, run.id, run.revision, { kind: 'rejectPhase' });
  assert.equal(run.workflow.state, 'phaseApproval');
  assert.ok(!events.includes('commit'));
});

test('replans changed Issue acceptance before the first write', async t => {
  const { manager, context, remote, events } = await fixture(t, { manual: true });
  const runner = manager();
  const first = await runner.start(context, card);
  remote.description += ' Include type checks.';
  const updated = await approvePhase(runner, context, first);
  assert.equal(updated.workflow.state, 'phaseApproval');
  assert.equal(updated.workflow.plans.length, 2);
  assert.notEqual(updated.workflow.plans[0].id, updated.workflow.plans[1].id);
  assert.match(remote.planPrompts[1], /Include type checks/);
  assert.deepEqual(events, ['prepare']);
});

test('invalidates initial GitLab consent when the configured Doing column changes before retry', async t => {
  const options = { manual: true, openAgent: pauseBeforeImplementation };
  const { manager, context, columns, events, remote } = await fixture(t, options);
  const runner = manager();
  let run = await runner.start(context, card);
  run = await approvePhase(runner, context, run);
  assert.equal(run.phase, 'enter');
  assert.equal(run.status, 'failed');
  assert.ok(run.workflow.boardApproval);
  delete options.openAgent;
  const progress = listId(99);
  columns[1] = { ...columns[1], id: progress };
  const updated = { ...context, settings: { ...settings, progress } };
  run = await runner.retry(updated, run.id);
  assert.equal(run.workflow.state, 'phaseApproval');
  assert.equal(run.workflow.boardApproval, undefined);
  assert.equal(run.settings.progress, progress);
  assert.equal(remote.column, settings.ready);
  assert.deepEqual(events, ['prepare']);
});

test('requires readable phase evidence at review and delivery approval', async t => {
  for (const gate of ['phase review', 'delivery approval']) {
    await t.test(gate, async t => {
      const { manager, context, events } = await fixture(t, { manual: true });
      const runner = manager();
      let run = await runner.start(context, card);
      run = await approvePhase(runner, context, run);
      if (gate === 'delivery approval') run = await acceptPhase(runner, context, run);
      const missing = { ...context, loadPlan: async () => undefined };
      run = gate === 'phase review' ? await acceptPhase(runner, missing, run) : await deliver(runner, missing, run);
      assert.equal(run.workflow.state, 'plan');
      assert.equal(run.status, 'waiting');
      assert.match(run.log.at(-1), /階段證據無法讀取/);
      assert.ok(!events.includes('commit') && !events.includes('push'));
    });
  }
});

test('preserves a missing workflow record and explicitly starts from a fresh baseline', async t => {
  const options = { manual: true, missingWorkflow: true };
  const { manager, context, events, store } = await fixture(t, options);
  const runner = manager();
  const blocked = await runner.start(context, card);
  assert.equal(blocked.status, 'failed');
  assert.match(blocked.log.at(-1), /missing_workflow_file/);
  assert.deepEqual(events, ['prepare']);
  options.missingWorkflow = false;
  const restored = await runner.act(context, blocked.id, blocked.revision, { kind: 'restart' });
  assert.notEqual(restored.id, blocked.id);
  assert.equal(restored.workflow.state, 'phaseApproval');
  assert.equal((await store.get(blocked.id)).status, 'superseded');
  assert.deepEqual(events, ['prepare', 'prepare']);
});

const redPhase = prepare => ({
  ...phase('Fail then pass', ['src/', 'test/']),
  red: { command: ['node', 'verify.js'], inputs: ['test/'], marker: 'Expected assertion', exitCode: 1, prepare },
  redReason: '',
});

test('observes Red at an unchanged baseline and persists it before resuming an interrupted implementation', async t => {
  let stop = true;
  let began;
  const turnStarted = new Promise(resolve => { began = resolve; });
  const { manager, context, events, store } = await fixture(t, {
    manual: true, plan: proposal(redPhase(false)),
    implement: async signal => {
      if (!stop) return;
      began();
      await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Interrupted')), { once: true }));
    },
  });
  const runner = manager();
  let run = await runner.start(context, card);
  const pending = approvePhase(runner, context, run);
  await turnStarted;
  const checkpoint = (await store.get(run.id)).workflow;
  assert.equal(checkpoint.red.tree, checkpoint.baseline);
  runner.cancel(run.id);
  run = await pending;
  assert.equal(run.status, 'interrupted');
  stop = false;
  run = await manager().retry(context, run.id);
  assert.equal(run.workflow.state, 'phaseReview');
  assert.equal(events.filter(event => event === 'red:node verify.js').length, 1);
  assert.equal(events.filter(event => event === 'check:node verify.js').length, 1);
  assert.ok(!events.includes('commit'));
});

test('blocks Red with a missing failure signal, premature implementation, or changed test inputs', async t => {
  const cases = [
    ['missing signal', {
      plan: proposal(redPhase(false)), red: async () => ({ exitCode: 1, stdout: 'Dependency missing', stderr: '' }),
    }, /Red 未觀察/, 0, true],
    ['premature implementation', {
      plan: proposal(redPhase(true)), paths: () => ['src/feature.js', 'test/check.js'],
    }, /超出本次核准/, 1, false],
    ['changed test inputs', {
      plan: proposal(redPhase(false)), fingerprint: candidate => candidate === tree ? 'changed' : 'original',
    }, /Red 的測試輸入/, 1, true],
  ];
  for (const [name, options, message, implementations, ranRed] of cases) {
    await t.test(name, async t => {
      const { manager, context, events } = await fixture(t, { ...options, manual: true });
      const runner = manager();
      const plan = await runner.start(context, card);
      const stopped = await approvePhase(runner, context, plan);
      assert.match(stopped.log.at(-1), message);
      assert.equal(events.filter(event => event === 'implement').length, implementations);
      assert.equal(events.includes('red:node verify.js'), ranRed);
      assert.ok(!events.includes('check:node verify.js') && !events.includes('commit'));
    });
  }
});

test('checks the phase tree again before test preparation, Red commands, and Green turns', async t => {
  for (const gate of ['test preparation', 'Red command', 'Green turn']) {
    await t.test(gate, async t => {
      const options = { manual: true, plan: proposal(redPhase(gate === 'test preparation')) };
      const { manager, context, events, store, remote } = await fixture(t, options);
      const runner = manager();
      const changed = 'd'.repeat(40);
      if (gate === 'test preparation') options.beforePrompt = () => { remote.candidate = changed; };
      if (gate === 'Red command') {
        const issue = context.client.issue;
        context.client.issue = async (...args) => {
          const [run] = await store.list();
          if (run?.phase === 'implement') remote.candidate = changed;
          return issue(...args);
        };
      }
      if (gate === 'Green turn') {
        const save = store.save.bind(store);
        t.mock.method(store, 'save', async run => {
          await save(run);
          if (run.workflow?.red) remote.candidate = changed;
        });
      }
      const plan = await runner.start(context, card);
      const stopped = await approvePhase(runner, context, plan);
      assert.equal(stopped.workflow.state, 'phaseApproval');
      assert.equal(stopped.workflow.preview, changed);
      assert.match(stopped.log.at(-1), /候選已變更/);
      assert.equal(events.includes('red:node verify.js'), gate === 'Green turn');
      assert.ok(!events.includes('implement') && !events.includes('commit'));
    });
  }
});

test('keeps the approved preview across App Server startup before the first GitLab write', async t => {
  const changed = 'd'.repeat(40);
  const options = {
    manual: true,
    openAgent: remote => {
      if (remote.planPrompts.length) remote.candidate = changed;
    },
  };
  const { manager, context, events, remote } = await fixture(t, options);
  const runner = manager();
  const original = await runner.start(context, card);
  let run = await approvePhase(runner, context, original);
  assert.notEqual(original.workflow.preview, changed);
  assert.equal(run.workflow.state, 'phaseApproval');
  assert.equal(run.workflow.preview, changed);
  assert.equal(run.phase, 'enter');
  assert.equal(remote.column, settings.ready);
  assert.deepEqual(events, ['prepare']);
  delete options.openAgent;
  run = await approvePhase(runner, context, run);
  assert.equal(run.workflow.state, 'phaseReview');
  assert.equal(remote.prompts.length, 1);
});

async function savedPhasePreview(store, id, tree) {
  const run = await store.get(id);
  assert.equal(run.status, 'waiting');
  assert.equal(run.workflow.state, 'phaseApproval');
  assert.equal(run.workflow.preview, tree);
  assert.equal(run.workflow.phaseApproval, undefined);
  return run;
}

test('waits for new phase approval when the candidate changes during the last Doing read', async t => {
  const { manager, store, context, remote, events } = await fixture(t, { manual: true });
  const runner = manager();
  const planned = await runner.start(context, card);
  const changed = '8'.repeat(40);
  const read = context.client.readWriteState;
  context.client.readWriteState = async (...args) => {
    const position = await read(...args);
    if (position.ready && (await store.get(planned.id)).pendingMove === 'progress') {
      remote.candidate = changed;
      context.client.readWriteState = read;
    }
    return position;
  };

  await approvePhase(runner, context, planned);
  assert.deepEqual(events, ['prepare']);
  assert.equal(remote.column, settings.ready);
  const reopened = manager();
  await reopened.recover();
  const saved = await savedPhasePreview(store, planned.id, changed);
  assert.equal(saved.phase, 'enter');
  assert.equal(saved.pendingMove, undefined);
  const waiting = await reopened.retry(context, saved.id);
  assert.equal(waiting.workflow.state, 'phaseApproval');
  assert.deepEqual(events, ['prepare']);

  const resumed = await approvePhase(reopened, context, waiting, false);
  assert.equal(resumed.workflow.state, 'phaseReview', resumed.log.join('\n'));
  assert.equal(resumed.pendingMove, undefined);
  assert.equal(remote.column, settings.progress);
  assert.equal(events.filter(event => event === 'move:Doing').length, 1);
  assert.equal(events.filter(event => event === 'create-note').length, 1);
  assert.equal(remote.prompts.length, 1);
});

test('waits for new phase approval when the candidate changes during Workpad creation authorization', async t => {
  const { manager, store, context, remote, events } = await fixture(t, { manual: true });
  const runner = manager();
  const planned = await runner.start(context, card);
  const changed = '8'.repeat(40);
  const loadChecks = context.loadChecks;
  context.loadChecks = async (id, approval) => {
    const checks = await loadChecks(id, approval);
    if ((await store.get(id)).pendingCreate === 'workpad') {
      remote.candidate = changed;
      context.loadChecks = loadChecks;
    }
    return checks;
  };

  await approvePhase(runner, context, planned);
  assert.deepEqual(events, ['prepare', 'move:Doing']);
  assert.equal(remote.column, settings.progress);
  assert.equal(remote.note, undefined);
  const reopened = manager();
  await reopened.recover();
  const saved = await savedPhasePreview(store, planned.id, changed);
  assert.equal(saved.phase, 'workpad');
  assert.equal(saved.pendingCreate, undefined);
  const waiting = await reopened.retry(context, saved.id);
  assert.equal(waiting.workflow.state, 'phaseApproval');
  assert.deepEqual(events, ['prepare', 'move:Doing']);

  const resumed = await approvePhase(reopened, context, waiting, false);
  assert.equal(resumed.workflow.state, 'phaseReview', resumed.log.join('\n'));
  assert.equal(resumed.note, remote.note.id);
  assert.equal(resumed.pendingCreate, undefined);
  assert.equal(events.filter(event => event === 'move:Doing').length, 1);
  assert.equal(events.filter(event => event === 'create-note').length, 1);
  assert.equal(remote.prompts.length, 1);
});

test('waits for new phase approval when the candidate changes during Workpad resend confirmation', async t => {
  for (const found of [false, true]) {
    await t.test(found ? 'the previous Workpad appears on the second lookup' : 'the Workpad is still missing', async t => {
      const { manager, store, context, remote, events } = await fixture(t, { manual: true });
      const runner = manager();
      const create = context.client.createWorkpad;
      let posts = 0;
      context.client.createWorkpad = async (...args) => {
        if (++posts === 1) throw new Error('Workpad response lost');
        return create(...args);
      };
      const pending = await approvePhase(runner, context, await runner.start(context, card));
      assert.equal(pending.status, 'failed');
      assert.equal(pending.pendingCreate, 'workpad');
      assert.equal(posts, 1);
      assert.equal(remote.note, undefined);

      const changed = '8'.repeat(40);
      const previousBody = workpadBody('Human Workpad content');
      let confirmations = 0;
      const changing = { ...context, confirmMissing: async kind => {
        assert.equal(kind, 'workpad');
        confirmations++;
        remote.candidate = changed;
        if (found) remote.note = { id: 51, author: settings.userId, body: previousBody };
        return true;
      } };
      await manager().retry(changing, pending.id);
      assert.equal(confirmations, 1);
      assert.equal(posts, 1);
      assert.deepEqual(events, ['prepare', 'move:Doing']);
      assert.equal(remote.note?.body, found ? previousBody : undefined);

      const reopened = manager();
      await reopened.recover();
      const saved = await savedPhasePreview(store, pending.id, changed);
      assert.equal(saved.phase, 'workpad');
      assert.equal(saved.pendingCreate, found ? undefined : 'workpad');
      assert.equal(saved.note, found ? 51 : undefined);
      const waiting = await reopened.retry(changing, saved.id);
      assert.equal(waiting.workflow.state, 'phaseApproval');
      assert.equal(confirmations, 1);
      assert.equal(posts, 1);
      assert.deepEqual(events, ['prepare', 'move:Doing']);

      let resumed = await approvePhase(reopened, context, waiting, false);
      if (!found) {
        assert.match(resumed.log.at(-1), /結果尚未確認/);
        assert.equal((await store.get(saved.id)).pendingCreate, 'workpad');
        assert.equal(posts, 1);
        assert.deepEqual(events, ['prepare', 'move:Doing']);
        resumed = await reopened.retry({ ...context, confirmMissing: async kind => {
          assert.equal(kind, 'workpad');
          confirmations++;
          return true;
        } }, saved.id);
      }
      assert.equal(resumed.workflow.state, 'phaseReview', resumed.log.join('\n'));
      assert.equal(resumed.pendingCreate, undefined);
      assert.equal(resumed.note, 51);
      assert.equal(confirmations, found ? 1 : 2);
      assert.equal(posts, found ? 1 : 2);
      assert.equal(events.filter(event => event === 'move:Doing').length, 1);
      assert.equal(events.filter(event => event === 'create-note').length, found ? 0 : 1);
      assert.equal(events.filter(event => event === 'update-note').length, found ? 1 : 0);
      assert.match(remote.note.body, /處理中/);
      if (found) assert.ok(remote.note.body.includes(previousBody));
      assert.equal(remote.prompts.length, 1);
    });
  }
});

test('waits for new phase approval when the candidate changes during the first Workpad status read', async t => {
  const { manager, store, context, remote, events } = await fixture(t, { manual: true });
  const runner = manager();
  const planned = await runner.start(context, card);
  const previousBody = workpadBody('Human Workpad content');
  remote.note = { id: 51, author: settings.userId, body: previousBody };
  const changed = '8'.repeat(40);
  const read = context.client.readWriteState;
  context.client.readWriteState = async (...args) => {
    const position = await read(...args);
    if (position.note?.id === 51) {
      remote.candidate = changed;
      context.client.readWriteState = read;
    }
    return position;
  };

  await approvePhase(runner, context, planned);
  assert.deepEqual(events, ['prepare', 'move:Doing']);
  assert.equal(remote.note.body, previousBody);
  const reopened = manager();
  await reopened.recover();
  const saved = await savedPhasePreview(store, planned.id, changed);
  assert.equal(saved.phase, 'workpad');
  assert.equal(saved.note, 51);
  const waiting = await reopened.retry(context, saved.id);
  assert.equal(waiting.workflow.state, 'phaseApproval');
  assert.deepEqual(events, ['prepare', 'move:Doing']);

  const resumed = await approvePhase(reopened, context, waiting, false);
  assert.equal(resumed.workflow.state, 'phaseReview', resumed.log.join('\n'));
  assert.equal(resumed.note, 51);
  assert.equal(events.filter(event => event === 'move:Doing').length, 1);
  assert.equal(events.filter(event => event === 'update-note').length, 1);
  assert.equal(events.filter(event => event === 'create-note').length, 0);
  assert.ok(remote.note.body.includes(previousBody));
  assert.match(remote.note.body, /處理中/);
  assert.equal(remote.prompts.length, 1);
});

test('resumes Red from a persisted test preparation checkpoint', async t => {
  const prepared = 'e'.repeat(40);
  const options = {
    manual: true, manualTrees: true, plan: proposal(redPhase(true)),
    paths: (_from, to) => to === prepared ? ['test/verify.js'] : ['test/verify.js', 'src/feature.js'],
    implement: async (_signal, remote, prompt) => {
      remote.candidate = prompt.includes('Prepare only the approved failing tests') ? prepared : tree;
    },
    red: async () => { throw new Error('fixture stopped before observing Red'); },
  };
  const { manager, context, events } = await fixture(t, options);
  const runner = manager();
  const plan = await runner.start(context, card);
  let run = await approvePhase(runner, context, plan);
  assert.equal(run.status, 'failed');
  assert.equal(run.workflow.phaseApproval.tree, prepared);
  assert.equal(run.workflow.prepared, prepared);
  assert.equal(run.workflow.red, undefined);
  delete options.red;
  run = await manager().retry(context, run.id);
  assert.equal(run.workflow.state, 'phaseReview');
  assert.equal(run.workflow.red.tree, prepared);
  assert.equal(events.filter(event => event === 'implement').length, 2);
});

test('stops before Red when a declared input cannot be reproduced from the candidate', async t => {
  const { manager, context, events } = await fixture(t, {
    manual: true, plan: proposal(redPhase(false)),
    fingerprint: () => { throw new RedInputsError(); },
  });
  const runner = manager();
  const plan = await runner.start(context, card);
  const stopped = await approvePhase(runner, context, plan);
  assert.equal(stopped.workflow.state, 'phaseApproval');
  assert.ok(!events.includes('red:node verify.js') && !events.includes('implement'));
  assert.match(stopped.log.at(-1), /Red 測試輸入/);
});

test('observes Green before refactoring and reruns the same numbered checks afterward', async t => {
  const green = 'c'.repeat(40);
  const stage = { ...redPhase(false), refactor: 'Simplify the fixture after Green',
    checks: [['node', 'verify.js'], ['node', 'lint.js']] };
  const { manager, context, events, remote } = await fixture(t, {
    manual: true, manualTrees: true, plan: proposal(stage),
    implement: async (_signal, remote, prompt) => {
      remote.candidate = prompt.includes('Apply only the approved behavior-preserving refactor') ? tree : green;
    },
  });
  const runner = manager();
  const plan = await runner.start(context, card);
  const run = await approvePhase(runner, context, plan);
  assert.equal(run.workflow.state, 'phaseReview');
  assert.equal(run.workflow.green, green);
  assert.equal(run.workflow.preview, tree);
  assert.equal(remote.prompts.length, 2);
  assert.match(remote.prompts[1], /observed Green/);
  assert.deepEqual(events.filter(event => /^(red:|check:|implement)/.test(event)), [
    'red:node verify.js', 'implement', 'check:node verify.js', 'check:node lint.js',
    'implement', 'check:node verify.js', 'check:node lint.js', 'check:node --test',
  ]);
  const logs = run.workflow.events.filter(event => /(?:Green|重構後) 檢查/.test(event));
  assert.deepEqual(logs.map(event => /階段 (\d+) · 命令 (\d+)/.exec(event)?.slice(1)), [
    ['1', '1'], ['1', '2'], ['1', '1'], ['1', '2'],
  ]);
});

test('requires fresh Green evidence after the candidate changes before refactoring resumes', async t => {
  const { manager, context, store, remote, events } = await fixture(t, {
    manual: true, plan: proposal({ ...phase('Green fixture', ['src/'], [['node', 'verify.js']]),
      refactor: 'Simplify code after Green' }),
  });
  const runner = manager();
  const save = store.save.bind(store);
  let interrupted = false;
  t.mock.method(store, 'save', async run => {
    await save(run);
    if (!interrupted && run.workflow?.green && run.workflow.state === 'runPhase') {
      interrupted = true;
      runner.cancel(run.id);
    }
  });
  let run = await runner.start(context, card);
  run = await approvePhase(runner, context, run);
  assert.equal(run.status, 'interrupted');
  assert.equal(run.workflow.green, tree);
  assert.equal(remote.prompts.length, 1);
  remote.candidate = '8'.repeat(40);
  run = await runner.retry(context, run.id);
  assert.equal(run.workflow.state, 'phaseApproval');
  assert.equal(run.workflow.green, undefined);
  assert.equal(remote.prompts.length, 1);
  assert.match(run.log.at(-1), /重構前的候選已變更/);
  run = await approvePhase(runner, context, run, false);
  assert.equal(run.workflow.state, 'phaseReview');
  assert.equal(run.workflow.green, '8'.repeat(40));
  assert.match(remote.prompts[1], /observed Green on 888/);
  assert.equal(events.filter(event => event === 'check:node verify.js').length, 3);
});

test('records the current App Server session for a failed refactoring turn', async t => {
  const session = 'thread-refactor-turn-failed';
  const options = {
    manual: true, plan: proposal({ ...phase('Green fixture', ['src/']), refactor: 'Simplify code after Green' }),
    implement: async (_signal, _remote, prompt) => {
      if (prompt.includes('Apply only the approved behavior-preserving refactor')) {
        options.sessionId = session;
        throw new Error('Refactor turn failed');
      }
    },
  };
  const { manager, context, events } = await fixture(t, options);
  const runner = manager();
  const plan = await runner.start(context, card);
  const run = await approvePhase(runner, context, plan);
  assert.equal(run.status, 'failed');
  assert.ok(run.workflow.events.some(event => event.includes('session_id=' + session + ' Codex 階段回合未完成')));
  assert.ok(!events.includes('commit') && !events.includes('push'));
});

test('requires new delivery consent after revalidating a committed but absent remote branch', async t => {
  const options = { manual: true, beforePush: async () => { throw new Error('Interrupted before push'); } };
  const { manager, context, events, remote } = await fixture(t, options);
  const runner = manager();
  let run = await runner.start(context, card);
  run = await approvePhase(runner, context, run);
  run = await acceptPhase(runner, context, run);
  run = await deliver(runner, context, run);
  assert.equal(run.phase, 'push');
  assert.equal(run.head, head);
  assert.equal(remote.branch, undefined);
  delete options.beforePush;
  run = await manager().retry(context, run.id);
  assert.equal(run.workflow.state, 'deliveryApproval');
  assert.equal(remote.branch, undefined);
  assert.equal(remote.commandCalls.length, 2);
  run = await deliver(manager(), context, run);
  assert.equal(run.status, 'complete');
  assert.equal(remote.branch, head);
  assert.equal(remote.commandCalls.length, 2);
  assert.equal(events.filter(event => event === 'commit').length, 1);
});

test('recovers an unrecorded legacy commit and revalidates its SHA without a workflow', async t => {
  const options = { manual: true };
  const { manager, context, store, remote, events } = await fixture(t, options);
  const runner = manager();
  let run = await runner.start(context, card);
  run = await approvePhase(runner, context, run);
  run = await acceptPhase(runner, context, run);
  await store.save({ ...run, version: 2, workflow: undefined, revision: undefined, status: 'interrupted' });
  options.recoveredCommit = head;
  options.missingWorkflow = true;
  run = await manager().retry({ ...context, workflowPath: '../invalid.md' }, run.id);
  assert.equal(run.head, head);
  assert.equal(run.workflow.state, 'deliveryApproval');
  assert.equal(remote.branch, undefined);
  run = await deliver(manager(), context, run);
  assert.equal(run.status, 'complete');
  assert.deepEqual(new Set(remote.committedChecks.map(item => item.candidate)), new Set([head]));
  assert.ok(!events.includes('commit'));
});

test('keeps a legacy run readable when the configured workflow path is invalid', async t => {
  const { manager, context, store } = await fixture(t, { manual: true });
  const runner = manager();
  let run = await runner.start(context, card);
  await store.save({ ...run, version: 2, workflow: undefined, revision: undefined, status: 'interrupted' });
  run = await runner.retry({ ...context, workflowPath: '../invalid.md' }, run.id);
  assert.equal(run.version, 2);
  assert.match(run.log.at(-1), /workflow_parse_error/);
  assert.deepEqual((await store.list()).map(record => record.id), [run.id]);
  run = await runner.retry(context, run.id);
  assert.equal(run.version, 3);
  assert.equal(run.workflow.state, 'phaseApproval');
});

test('reconciles a legacy Workpad response read-only before allowing a fresh baseline', async t => {
  const options = { manual: true, lose: new Set(['create-note']) };
  const { manager, context, remote, store, events } = await fixture(t, options);
  const runner = manager();
  let run = await runner.start(context, card);
  run = await approvePhase(runner, context, run);
  assert.equal(run.pendingCreate, 'workpad');
  await store.save({ ...run, version: 2, workflow: undefined, revision: undefined, status: 'interrupted' });
  options.missingWorkflow = true;
  run = await runner.retry(context, run.id);
  assert.equal(run.workflow.state, 'handoff');
  const before = [...events];
  run = await runner.act(context, run.id, run.revision, { kind: 'reconcileHandoff', confirmed: false });
  assert.equal(run.note, remote.note.id);
  assert.equal(run.pendingCreate, undefined);
  assert.deepEqual(events, before);
  await assert.rejects(runner.act(context, run.id, run.revision, { kind: 'restart' }), /待辦欄位/);
  options.missingWorkflow = false;
  remote.column = settings.ready;
  const next = await runner.act(context, run.id, run.revision, { kind: 'restart' });
  assert.equal(next.workflow.state, 'phaseApproval');
  assert.equal((await store.get(run.id)).status, 'superseded');
  assert.equal((await store.get(run.id)).note, remote.note.id);
  assert.deepEqual(events, [...before, 'prepare']);
});

test('stops a retry before revalidation when its remote branch diverges and check settings change', async t => {
  const { manager, context, remote, events } = await fixture(t, { lose: new Set(['create-mr']) });
  const run = await manager().start(context, card);
  assert.equal(run.phase, 'mr');
  remote.branch = '9'.repeat(40);
  remote.workspace = { revision: 'fixture-2', commands: [['node', 'new-check.js']] };
  const before = [...events];
  const stopped = await manager().retry(context, run.id);
  assert.match(stopped.log.at(-1), /遠端功能分支的提交已變更/);
  assert.deepEqual(events, before);
  assert.equal(remote.commandCalls.length, 1);
});

test('hands off one manually selected Open issue after verification, retaining its Bug label', async t => {
  const { store, manager, context, remote, events } = await fixture(t, { backlog: true });
  const run = await manager().start(context, card);
  assert.equal(run.status, 'complete');
  assert.equal(run.head, head);
  assert.deepEqual(remote.labels, ['Bug', 'Review']);
  assert.deepEqual(events.filter(event => !['stage', 'close-agent', 'update-note'].includes(event)), [
    'prepare', 'move:Doing', 'create-note', 'implement', 'check:node --test', 'commit', 'push', 'create-mr', 'update-mr', 'move:Review',
  ]);
  assert.match(remote.note.body, /\[Draft MR !63\]/);
  assert.ok(!JSON.stringify(await store.get(run.id)).includes(token));
});

test('reconciles lost Workpad, push, Draft MR, and review responses across restarts', async t => {
  const { manager, context, remote, events } = await fixture(t, {
    lose: new Set(['create-note', 'push', 'create-mr', 'move:Review']),
  });
  let run = await manager().start(context, card);
  assert.equal(run.phase, 'workpad');
  assert.equal(run.pendingCreate, 'workpad');
  for (const phase of ['push', 'mr', 'review', 'complete']) {
    const fresh = manager();
    await fresh.recover();
    run = await fresh.retry(context, run.id);
    assert.equal(run.phase, phase, run.log.join('\n'));
  }
  assert.equal(run.status, 'complete');
  assert.equal(run.note, 51);
  assert.equal(run.mr, 63);
  assert.deepEqual(remote.labels, ['Bug', 'Review']);
  for (const operation of ['create-note', 'commit', 'push', 'create-mr', 'move:Review']) {
    assert.equal(events.filter(event => event === operation).length, 1, operation);
  }
});

test('retries an ambiguous creation by lookup without sending another POST', async t => {
  const { manager, context, events } = await fixture(t);
  const original = context.client.createWorkpad;
  context.client.createWorkpad = async () => { events.push('unknown-create'); throw new Error('request not confirmed'); };
  const run = await manager().start(context, card);
  context.client.createWorkpad = original;
  const retried = await manager().retry(context, run.id);
  assert.equal(retried.pendingCreate, 'workpad');
  assert.match(retried.log.at(-1), /尚未確認/);
  assert.equal(events.filter(event => event === 'unknown-create').length, 1);
  assert.ok(!events.includes('create-note'));
  const confirmed = await manager().retry({ ...context, confirmMissing: async kind => kind === 'workpad' }, run.id);
  assert.equal(confirmed.status, 'complete');
  assert.equal(events.filter(event => event === 'create-note').length, 1);
});

test('failed local verification leaves the issue in Doing and prevents a commit or push', async t => {
  const { manager, context, remote, events } = await fixture(t, { exitCode: 7 });
  const run = await manager().start(context, card);
  assert.equal(run.status, 'failed');
  assert.equal(run.phase, 'verify');
  assert.deepEqual(remote.labels, ['Bug', 'Doing']);
  assert.match(remote.note.body, /退出碼 7/);
  assert.ok(!events.includes('commit'));
  assert.ok(!events.includes('push'));
});

test('changes to the staged tree during verification prevent publication', async t => {
  const { manager, context, events } = await fixture(t, { changeTree: true });
  const run = await manager().start(context, card);
  assert.equal(run.status, 'failed');
  assert.match(run.log.at(-1), /待提交內容已變更/);
  assert.ok(!events.includes('push'));
});

test('stops before committing when the issue is closed during local verification', async t => {
  const { manager, context, events } = await fixture(t, { afterCheck: remote => { remote.state = 'closed'; } });
  const run = await manager().start(context, card);
  assert.equal(run.phase, 'verify');
  assert.equal(run.head, undefined);
  assert.ok(run.log.some(line => /已關閉/.test(line)));
  assert.ok(!events.includes('commit'));
  assert.ok(!events.includes('push'));
  assert.ok(!events.includes('create-mr'));
});

test('rejects a changed PAT owner before updating the Workpad on retry', async t => {
  const { manager, context, remote, events } = await fixture(t, { exitCode: 4 });
  const run = await manager().start(context, card);
  const before = [...events];
  const savedNote = remote.note.body;
  context.client.userId = async () => settings.userId + 1;
  const retried = await manager().retry(context, run.id);
  assert.match(retried.log.at(-1), /帳號已變更/);
  assert.deepEqual(events, before);
  assert.equal(remote.note.body, savedNote);
});

test('preserves a remote source branch that diverges before a retry', async t => {
  const { manager, context, remote, events } = await fixture(t, { lose: new Set(['push']) });
  const run = await manager().start(context, card);
  assert.equal(run.phase, 'push');
  const otherCommit = '9'.repeat(40);
  remote.branch = otherCommit;
  const retried = await manager().retry(context, run.id);
  assert.equal(retried.phase, 'push');
  assert.match(retried.log.at(-1), /遠端功能分支的提交已變更/);
  assert.equal(remote.branch, otherCommit);
  assert.equal(events.filter(event => event === 'push').length, 1);
  assert.ok(!events.includes('create-mr'));
});

test('combines duplicate clicks and releases the workspace after cancellation', async t => {
  let started;
  const turnStarted = new Promise(resolve => { started = resolve; });
  const { store, manager, context, remote, events } = await fixture(t, {
    implement: async signal => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('turn interrupted')), { once: true });
      started();
    }),
  });
  const active = manager();
  const first = active.start(context, card);
  const second = active.start(context, card);
  assert.equal(first, second);
  await turnStarted;
  const [run] = await store.list();
  await assert.rejects(manager().start(context, { ...card, iid: 43 }), /已有/);
  active.cancel(run.id);
  assert.equal((await first).status, 'interrupted');
  assert.deepEqual(remote.labels, ['Bug', 'Doing']);
  assert.match(remote.note.body, /中斷/);
  assert.ok(!events.includes('push'));
  assert.equal((await store.list()).length, 1);
  await manager().recover();
});

test('reopening a stale active record marks it interrupted without launching a run', async t => {
  const { store, manager, context, events } = await fixture(t, { exitCode: 9 });
  const run = await manager().start(context, card);
  run.status = 'active';
  await store.save(run);
  const before = [...events];
  await manager().recover();
  assert.equal((await store.get(run.id)).status, 'interrupted');
  assert.deepEqual(events, before);
});

test('blocks confidential and unknown Issues from a stale public card', async t => {
  for (const value of [true, undefined]) {
    await t.test(value === true ? 'confidential' : 'unknown', async t => {
      const { manager, context, remote, events } = await fixture(t);
      remote.confidential = value;
      const run = await manager().start(context, card);
      assert.equal(run.status, 'failed');
      assert.match(run.log.at(-1), /機密/);
      assert.equal(remote.agentStarts, 0);
      assert.equal(remote.approvals.length, 0);
      assert.deepEqual(events, []);
    });
  }
});

test('stops all further writes when an Issue becomes confidential during validation', async t => {
  const { manager, context, remote, events } = await fixture(t, {
    afterCheck: current => { current.confidential = true; },
  });
  const run = await manager().start(context, card);
  assert.equal(run.status, 'failed');
  assert.ok(run.log.some(line => /機密 Issue/.test(line)));
  assert.deepEqual(remote.labels, ['Bug', 'Doing']);
  assert.equal(remote.bodies.length, 1);
  assert.ok(!events.includes('push') && !events.includes('create-mr'));
  const before = [...events];
  await manager().retry(context, run.id);
  assert.deepEqual(events, before);
});

test('keeps validation arguments and the local summary out of GitLab payloads', async t => {
  const commands = [['node', '--test', privateArg]];
  const { root, manager, context, remote } = await fixture(t, { commands });
  const run = await manager().start(context, card);
  assert.equal(run.status, 'complete');
  assert.deepEqual(remote.commandCalls, commands);
  assert.equal(run.summary, privateSummary);
  assert.deepEqual(run.checks, [
    { id: 'check-1', status: 'passed', exitCode: 0 },
    { id: 'git-diff', status: 'passed', exitCode: 0 },
  ]);
  assert.ok(remote.prompts.every(prompt => !prompt.includes(privateArg)));
  const raw = await readFile(join(root, 'runs', run.id, 'run.json'), 'utf8');
  assert.ok(!raw.includes(privateArg));
  assert.ok(remote.bodies.every(body => !body.includes(privateArg) && !body.includes(privateSummary)));
  assert.match(remote.note.body, /check-1 · 退出碼 0/);
});

test('records a failed local command without persisting its diagnostic text', async t => {
  const { root, manager, context, remote, events } = await fixture(t, {
    commands: [['node', privateArg]], checkError: new Error('Command aborted: ' + privateArg),
  });
  const run = await manager().start(context, card);
  assert.equal(run.phase, 'verify');
  assert.deepEqual(run.checks, [{ id: 'check-1', status: 'failed' }]);
  const raw = await readFile(join(root, 'runs', run.id, 'run.json'), 'utf8');
  assert.ok(!raw.includes(privateArg));
  assert.ok(remote.bodies.every(body => !body.includes(privateArg)));
  assert.ok(!events.includes('commit') && !events.includes('push'));
});

test('requires a nonempty approved checklist or an explicit Git-only selection', async t => {
  const { manager, context, remote, events } = await fixture(t);
  const selection = mode => ({ ...context, confirmChecks: async () => ({ mode, commands: [] }) });
  const missing = await manager().start(selection('commands'), card);
  assert.equal(missing.status, 'failed');
  assert.match(missing.log.at(-1), /至少一組本機驗證命令/);
  assert.deepEqual(events, ['prepare']);
  const completed = await manager().retry(selection('git-only'), missing.id);
  assert.equal(completed.status, 'complete');
  assert.equal(completed.approval.mode, 'git-only');
  assert.deepEqual(completed.checks, [{ id: 'git-diff', status: 'passed', exitCode: 0 }]);
  assert.deepEqual(remote.commandCalls, []);
});

test('retries failed verification without restarting the implementation turn', async t => {
  const options = { exitCode: 8 };
  const { manager, context, remote, events } = await fixture(t, options);
  let run = await manager().start(context, card);
  assert.equal(run.phase, 'verify');
  assert.equal(run.verifiedFor, undefined);
  options.exitCode = 0;
  run = await manager().retry(context, run.id);
  assert.equal(run.status, 'complete');
  assert.deepEqual(remote.approvals[1].previous, [['node', '--test']]);
  assert.equal(events.filter(event => event === 'implement').length, 1);
  assert.equal(remote.commandCalls.length, 2);
});

test('reconfirms changed acceptance requirements before delivering the original SHA', async t => {
  const options = {};
  const { manager, context, remote, events } = await fixture(t, options);
  options.beforePush = async () => { remote.description = 'Acceptance: run the suite and type-check.'; };
  const run = await manager().start(context, card);
  assert.equal(run.head, head);
  assert.match(run.log.at(-1), /重新確認必跑檢查/);
  assert.ok(!events.includes('push'));
  const delivered = await manager().retry(context, run.id);
  assert.equal(delivered.status, 'complete');
  assert.equal(remote.approvals[1].issue.description, remote.description);
  assert.ok(remote.committedChecks.every(check => check.candidate === head));
  assert.equal(remote.commandCalls.length, 2);
});

test('revalidates the recorded SHA before retrying a push that never arrived', async t => {
  const options = { beforePush: async () => { throw new Error('push interrupted before upload'); } };
  const { manager, context, remote } = await fixture(t, options);
  const run = await manager().start(context, card);
  assert.equal(run.phase, 'push');
  assert.equal(remote.branch, undefined);
  delete options.beforePush;
  const delivered = await manager().retry(context, run.id);
  assert.equal(delivered.status, 'complete');
  assert.equal(remote.branch, head);
  assert.equal(remote.approvals.length, 1);
  assert.equal(remote.commandCalls.length, 2);
  assert.deepEqual(new Set(remote.committedChecks.map(check => check.candidate)), new Set([head]));
});

test('rechecks the SHA and Issue after Draft MR resend confirmation', async t => {
  const variations = [
    ['source branch changes', remote => { remote.branch = '9'.repeat(40); }, /已驗證的提交不符/],
    ['Issue leaves Doing', remote => { remote.column = settings.review; }, /預期的處理中欄位/],
    ['Issue becomes confidential', remote => { remote.confidential = true; }, /機密 Issue/],
  ];
  for (const [name, change, reason] of variations) {
    await t.test(name, async t => {
      const { manager, context, remote, events } = await fixture(t);
      const create = context.client.createMr;
      context.client.createMr = async () => { throw new Error('MR POST result unknown'); };
      const run = await manager().start(context, card);
      assert.equal(run.pendingCreate, 'mr');
      context.client.createMr = create;
      const before = [...events];
      const retried = await manager().retry({ ...context, confirmMissing: async () => { change(remote); return true; } }, run.id);
      assert.equal(retried.pendingCreate, 'mr');
      assert.match(retried.log.at(-1), reason);
      assert.equal(remote.mr, undefined);
      assert.deepEqual(events, before);
    });
  }
});

test('rechecks Issue membership after Workpad resend confirmation', async t => {
  const { manager, context, remote, events } = await fixture(t);
  const create = context.client.createWorkpad;
  context.client.createWorkpad = async () => { throw new Error('note POST result unknown'); };
  const run = await manager().start(context, card);
  assert.equal(run.pendingCreate, 'workpad');
  context.client.createWorkpad = create;
  const retried = await manager().retry({
    ...context, confirmMissing: async () => { remote.column = settings.ready; return true; },
  }, run.id);
  assert.match(retried.log.at(-1), /預期的處理中欄位/);
  assert.equal(remote.note, undefined);
  assert.ok(!events.includes('create-note'));
});

test('reuses a pre-write run after correcting its deleted column mapping', async t => {
  const { manager, store, context, remote, columns, events } = await fixture(t);
  const ready = listId(99);
  columns[0] = { ...columns[0], id: ready };
  remote.column = ready;
  const blocked = await manager().start(context, card);
  assert.equal(blocked.phase, 'prepare');
  assert.deepEqual(events, []);
  const delivered = await manager().retry({ ...context, settings: { ...settings, ready } }, blocked.id);
  assert.equal(delivered.status, 'complete');
  assert.equal(delivered.settings.ready, ready);
  assert.equal((await store.list()).length, 1);
});

test('keeps the original column mapping when reconciling a pending move', async t => {
  const { manager, context, remote, columns, events } = await fixture(t, { lose: new Set(['move:Doing']) });
  const run = await manager().start(context, card);
  assert.equal(run.pendingMove, 'progress');
  const other = listId(99);
  columns.push({ ...columns[1], id: other });
  const retried = await manager().retry({ ...context, settings: { ...settings, progress: other } }, run.id);
  assert.equal(retried.status, 'complete');
  assert.equal(retried.settings.progress, settings.progress);
  assert.equal(events.filter(event => event === 'move:Doing').length, 1);
  assert.equal(remote.column, settings.review);
});

test('retries an interrupted checkout in a fresh directory with the pinned base', async t => {
  for (const mode of ['cancellation', 'timeout']) {
    await t.test(mode, async t => {
      let started;
      const startedCheckout = new Promise(resolve => { started = resolve; });
      const { manager, store, context, remote, events } = await fixture(t, { checkout: async (signal, attempt) => {
        if (attempt !== 1) return;
        started();
        if (mode === 'timeout') throw new Error('Git checkout timed out');
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      } });
      const active = manager();
      const pending = active.start(context, card);
      await startedCheckout;
      if (mode === 'cancellation') active.cancel((await store.list())[0].id);
      const interrupted = await pending;
      assert.equal(interrupted.status, mode === 'cancellation' ? 'interrupted' : 'failed');
      assert.equal(interrupted.phase, 'prepare');
      assert.equal(interrupted.base, base);
      assert.deepEqual(events, ['prepare']);
      const completed = await manager().retry(context, interrupted.id);
      assert.equal(completed.status, 'complete');
      assert.equal(completed.base, base);
      assert.notEqual(remote.pins[0].path, remote.pins[1].path);
      assert.deepEqual(remote.pins[1].pinned, { path: remote.pins[0].path, sha: base });
    });
  }
});

test('revalidates a v1 commit and reconciles its existing Draft MR and Workpad', async t => {
  const { root, store, manager, context, remote, events } = await fixture(t, { lose: new Set(['create-mr']) });
  const run = await manager().start(context, card);
  assert.equal(run.phase, 'mr');
  await store.save({ ...run, version: 1, workflow: undefined, revision: undefined, approval: undefined, verifiedFor: undefined, checkout: undefined,
    baseCheckout: undefined, checks: [privateArg], requiredChecks: [['node', privateArg]], log: [privateArg] });
  const delivered = await manager().retry(context, run.id);
  assert.equal(delivered.version, 3);
  assert.equal(delivered.status, 'complete');
  assert.equal(delivered.note, 51);
  assert.equal(delivered.mr, 63);
  assert.deepEqual(new Set(remote.committedChecks.map(check => check.candidate)), new Set([head]));
  assert.equal(remote.commandCalls.length, 2);
  assert.ok(remote.committedChecks.every(check => check.path === store.repo(run.id)));
  for (const event of ['create-note', 'create-mr', 'push', 'commit']) {
    assert.equal(events.filter(value => value === event).length, 1);
  }
  assert.ok(!(await readFile(join(root, 'runs', run.id, 'run.json'), 'utf8')).includes(privateArg));
  assert.ok(remote.bodies.every(body => !body.includes(privateArg)));
});

test('invalidates a Git-only approval when workspace commands are added before a retry', async t => {
  const options = { openAgent: pauseBeforeImplementation };
  const { manager, context, remote, events } = await fixture(t, options);
  const gitOnly = async () => ({ mode: 'git-only', commands: [] });
  const run = await manager().start({ ...context, confirmChecks: gitOnly }, card);
  assert.equal(run.phase, 'enter');
  assert.equal(run.approval.mode, 'git-only');
  assert.deepEqual(events, ['prepare']);

  delete options.openAgent;
  const required = [['npm.cmd', 'test']];
  remote.workspace = { revision: 'fixture-2', commands: required };
  const rejected = await manager().retry({ ...context, confirmChecks: gitOnly }, run.id);
  assert.match(rejected.log.at(-1), /工作區已設定的必跑命令/);
  assert.ok(!events.includes('push'));
  assert.deepEqual(remote.commandCalls, []);

  const delivered = await manager().retry(context, run.id);
  assert.equal(delivered.status, 'complete');
  assert.equal(delivered.approval.workspaceRevision, 'fixture-2');
  assert.equal(delivered.approval.mode, 'commands');
  assert.deepEqual(remote.approvals[0].required, required);
  assert.deepEqual(remote.commandCalls, [...required, ['node', '--test']]);
});

test('keeps Issue additions when a removed workspace command is replaced', async t => {
  const removed = ['old-tool.exe', 'verify'];
  const addition = ['node', 'issue-check.js'];
  const replacement = ['new-tool.exe', 'verify'];
  const options = { commands: [removed, addition], openAgent: pauseBeforeImplementation };
  const { manager, context, remote } = await fixture(t, options);
  remote.workspace.commands = [removed];
  const run = await manager().start(context, card);
  assert.equal(run.phase, 'enter');
  remote.workspace = { revision: 'fixture-2', commands: [replacement] };
  delete options.openAgent;
  const delivered = await manager().retry({
    ...context, confirmChecks: async (_issue, required, extra) => {
      assert.deepEqual(required, [replacement]);
      assert.deepEqual(extra, [addition]);
      return { mode: 'commands', commands: [...required, ...extra] };
    },
  }, run.id);
  assert.equal(delivered.status, 'complete');
  assert.deepEqual(remote.commandCalls, [replacement, addition]);
});

test('reconfirms a legacy v2 approval without a workspace revision before verifying its SHA', async t => {
  const { store, manager, context, remote } = await fixture(t, { lose: new Set(['create-mr']) });
  const run = await manager().start(context, card);
  delete run.approval.workspaceRevision;
  await store.save({ ...run, version: 2, workflow: undefined, revision: undefined });
  const delivered = await manager().retry(context, run.id);
  assert.equal(delivered.status, 'complete');
  assert.equal(delivered.mr, remote.mr.iid);
  assert.equal(delivered.head, run.head);
  assert.equal(delivered.approval.workspaceRevision, remote.workspace.revision);
  assert.equal(remote.approvals.length, 2);
  assert.deepEqual(new Set(remote.committedChecks.map(check => check.candidate)), new Set([head]));
  assert.equal(remote.commandCalls.length, 2);
});

test('stops a verification retry before touching the candidate when the Issue left Doing', async t => {
  const options = { exitCode: 8 };
  const { manager, context, remote, events } = await fixture(t, options);
  const run = await manager().start(context, card);
  assert.equal(run.phase, 'verify');
  remote.column = settings.ready;
  options.exitCode = 0;
  const before = [...events];
  const retried = await manager().retry(context, run.id);
  assert.equal(retried.status, 'failed');
  assert.equal(retried.phase, 'verify');
  assert.ok(retried.log.some(line => /已離開此執行預期的處理中欄位/.test(line)));
  assert.deepEqual(events, before);
});

test('cancels local revalidation while retaining its delivery checkpoint and artifact IDs', async t => {
  const fixtures = [
    ['mr', { lose: new Set(['create-mr']) }],
    ['finishWorkpad', { beforeNoteWrite: async () => { throw new Error('Workpad PUT interrupted'); } }],
    ['review', { lose: new Set(['move:Review']) }],
  ];
  for (const [phase, options] of fixtures) {
    await t.test(phase, async t => {
      const { store, manager, context, remote, events } = await fixture(t, options);
      const run = await manager().start(context, card);
      assert.equal(run.phase, phase);
      let started;
      const checking = new Promise(resolve => { started = resolve; });
      options.duringCheck = async signal => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        started(signal);
      });
      remote.workspace = { revision: 'fixture-2', commands: [['npm.cmd', 'test']] };
      const active = manager();
      const before = events.filter(event => /^(?:create-|update-|move:|push)/.test(event));
      const pending = active.retry(context, run.id);
      const signal = await checking;
      assert.equal(active.isCancellable(await store.get(run.id)), true);
      active.cancel(run.id);
      const cancelled = await pending;
      assert.equal(signal.aborted, true);
      assert.equal(cancelled.status, 'interrupted');
      assert.equal(cancelled.phase, phase);
      assert.equal(cancelled.note, run.note);
      assert.equal(cancelled.mr, run.mr);
      assert.equal(cancelled.pendingCreate, run.pendingCreate);
      assert.equal(cancelled.pendingMove, run.pendingMove);
      assert.deepEqual(events.filter(event => /^(?:create-|update-|move:|push)/.test(event)), before);
      assert.equal(events.at(-1), 'close-agent');
      const release = await store.lock();
      await release();
    });
  }
});

test('withholds the Issue prompt when it becomes confidential during App Server setup', async t => {
  const { manager, context, remote, events } = await fixture(t, {
    beforePrompt: current => { current.confidential = true; },
  });
  const run = await manager().start(context, card);
  assert.equal(run.phase, 'implement');
  assert.equal(run.status, 'failed');
  assert.ok(run.log.some(line => /機密 Issue/.test(line)));
  assert.deepEqual(remote.prompts, []);
  assert.deepEqual(events, ['prepare', 'move:Doing', 'create-note', 'close-agent']);
});

test('rechecks the source SHA after the final board query finishes on MR resend', async t => {
  const { manager, context, remote, events } = await fixture(t);
  const create = context.client.createMr;
  context.client.createMr = async () => { throw new Error('MR POST result unknown'); };
  const run = await manager().start(context, card);
  assert.equal(run.pendingCreate, 'mr');
  context.client.createMr = create;
  const lists = context.client.lists;
  let resending = false;
  context.client.lists = async (...args) => {
    if (resending) {
      await new Promise(resolve => setImmediate(resolve));
      remote.branch = '9'.repeat(40);
    }
    return lists(...args);
  };
  const retried = await manager().retry({
    ...context, confirmMissing: async () => { resending = true; return true; },
  }, run.id);
  assert.equal(retried.pendingCreate, 'mr');
  assert.match(retried.log.at(-1), /已驗證的提交不符/);
  assert.equal(remote.mr, undefined);
  assert.ok(!events.includes('create-mr'));
});

test('records the observed Draft MR and stops delivery if its response contains another SHA', async t => {
  const { store, manager, context, remote, events } = await fixture(t);
  const create = context.client.createMr;
  context.client.createMr = async (...args) => {
    const made = await create(...args);
    made.sha = '9'.repeat(40);
    return made;
  };
  const run = await manager().start(context, card);
  assert.equal(run.phase, 'mr');
  assert.equal(run.mr, undefined);
  assert.equal((await store.get(run.id)).unverifiedMr, remote.mr.iid);
  assert.equal(remote.mr.description, '');
  assert.match(run.log.at(-1), /merge_requests\/63/);
  assert.ok(!events.includes('update-note') && !events.includes('move:Review'));
  const retried = await manager().retry(context, run.id);
  assert.equal(retried.unverifiedMr, remote.mr.iid);
  assert.equal(events.filter(event => event === 'create-mr').length, 1);
});

test('resumes partial verification sync on the existing MR and Workpad after a Review move', async t => {
  const options = { lose: new Set(['move:Review']) };
  const { manager, context, remote, events } = await fixture(t, options);
  const run = await manager().start(context, card);
  assert.equal(run.phase, 'review');
  assert.equal(run.pendingMove, 'review');
  assert.equal(remote.column, settings.review);
  remote.note.body += '\n\nHuman review note';
  remote.mr.description = 'Human-authored context\n\n' + remote.mr.description;
  remote.workspace = { revision: 'fixture-2', commands: [['npm.cmd', 'test']] };
  options.beforeNoteWrite = async () => { throw new Error('Workpad PUT failed'); };

  const partial = await manager().retry(context, run.id);
  assert.equal(partial.phase, 'review');
  assert.equal(partial.status, 'failed');
  assert.equal(partial.pendingMove, 'review');
  assert.match(remote.mr.description, /check-2 · 退出碼 0/);
  assert.doesNotMatch(remote.note.body, /check-2/);

  delete options.beforeNoteWrite;
  const delivered = await manager().retry(context, run.id);
  assert.equal(delivered.status, 'complete');
  assert.equal(delivered.mr, run.mr);
  assert.equal(delivered.note, run.note);
  assert.equal(delivered.head, run.head);
  assert.match(remote.note.body, /check-2 · 退出碼 0/);
  assert.ok(remote.note.body.endsWith('\n\nHuman review note'));
  assert.ok(remote.mr.description.startsWith('Human-authored context\n\n'));
  for (const operation of ['create-note', 'create-mr', 'move:Review']) {
    assert.equal(events.filter(event => event === operation).length, 1, operation);
  }
  assert.equal(events.filter(event => event === 'update-mr').length, 2);
  assert.equal(remote.approvals.length, 2);
});

test('blocks the MR description PUT if the last read cannot authorize the Issue', async t => {
  const { store, manager, context, remote, events } = await fixture(t);
  const read = context.client.readWriteState;
  let flipped = false;
  context.client.readWriteState = async (...args) => {
    if (!flipped && args[2].mr && (await store.list())[0].phase === 'finishWorkpad') {
      remote.confidential = true;
      flipped = true;
    }
    return read(...args);
  };
  const run = await manager().start(context, card);
  assert.equal(flipped, true);
  assert.equal(run.phase, 'finishWorkpad');
  assert.equal(remote.mr.description, '');
  assert.ok(!events.includes('update-mr') && !events.includes('update-note') && !events.includes('move:Review'));
});

test('uses a matching replacement Draft MR before or during resend confirmation', async t => {
  for (const foundBeforeConfirmation of [true, false]) {
    await t.test(foundBeforeConfirmation ? 'replacement already present' : 'replacement appears during confirmation', async t => {
      const { manager, context, remote, events } = await fixture(t);
      const create = context.client.createMr;
      context.client.createMr = async (...args) => ({ ...await create(...args), sha: base });
      const run = await manager().start(context, card);
      assert.equal(run.unverifiedMr, 63);
      const replacement = { ...remote.mr, iid: 64 };
      remote.mr = foundBeforeConfirmation ? replacement : undefined;
      const show = context.client.mergeRequest;
      context.client.mergeRequest = async (connection, iid, signal) => {
        if (iid === 63) throw new GitLabHttpError(404);
        return show(connection, iid, signal);
      };
      let confirms = 0;
      const finished = await manager().retry({ ...context, confirmMissing: async kind => {
        assert.equal(kind, 'mr');
        confirms++;
        remote.mr = replacement;
        return true;
      } }, run.id);
      assert.equal(confirms, foundBeforeConfirmation ? 0 : 1);
      assert.equal(finished.status, 'complete');
      assert.equal(finished.mr, 64);
      assert.equal(finished.unverifiedMr, undefined);
      assert.equal(events.filter(event => event === 'create-mr').length, 1);
    });
  }
});

test('retains an observed MR on a permissions error without looking for a replacement', async t => {
  const { manager, context, remote, events } = await fixture(t);
  const create = context.client.createMr;
  context.client.createMr = async (...args) => ({ ...await create(...args), sha: base });
  const run = await manager().start(context, card);
  context.client.mergeRequest = async () => { throw new GitLabHttpError(403); };
  let alternatives = 0;
  context.client.findMr = async () => { alternatives++; return undefined; };
  const failed = await manager().retry({ ...context, confirmMissing: async () => {
    alternatives++;
    return true;
  } }, run.id);
  assert.equal(failed.unverifiedMr, remote.mr.iid);
  assert.equal(failed.status, 'failed');
  assert.match(failed.log.at(-1), /HTTP 403/);
  assert.equal(alternatives, 0);
  assert.equal(events.filter(event => event === 'create-mr').length, 1);
});

test('keeps and flags an ambiguous tail already left by partial legacy migration', async t => {
  const { manager, context, remote, events } = await fixture(t, { lose: new Set(['move:Review']) });
  const run = await manager().start(context, card);
  assert.equal(run.pendingMove, 'review');
  const tail = '\n    Possible old text\n    git diff --cached --check\n\nHuman follow-up';
  remote.mr.description += tail;
  const finished = await manager().retry(context, run.id);
  assert.equal(finished.status, 'complete');
  assert.ok(remote.mr.description.endsWith(tail));
  assert.equal((remote.mr.description.match(/verification:start/g) ?? []).length, 1);
  assert.ok(finished.log.some(entry => entry.includes('仍有舊版驗證文字')));
  assert.equal(events.filter(event => event === 'move:Review').length, 1);
});

test('resumes a Workpad containing both an old progress status and existing verification', async t => {
  const { manager, context, remote, events } = await fixture(t, { lose: new Set(['move:Review']) });
  const run = await manager().start(context, card);
  const marker = '<!-- symphony-gitlab-board:verification:start -->';
  remote.note.body = remote.note.body.replace(marker, '處理中\n\n本次執行已中斷。\n\n' + marker);
  remote.note.body += '\n\nHuman note';
  const finished = await manager().retry(context, run.id);
  assert.equal(finished.status, 'complete');
  assert.equal((remote.note.body.match(/verification:start/g) ?? []).length, 1);
  assert.doesNotMatch(remote.note.body, /本次執行已中斷/);
  assert.ok(remote.note.body.endsWith('\n\nHuman note'));
  assert.equal(events.filter(event => event === 'move:Review').length, 1);
});

test('updates the same Workpad across a failed or cancelled rerun and retry', async t => {
  for (const outcome of ['failure', 'cancellation']) {
    await t.test(outcome, async t => {
      const options = {};
      const { manager, store, context, remote, events } = await fixture(t, options);
      const original = await manager().start(context, card);
      assert.equal(original.status, 'complete');
      const humanText = '\n\nReviewer follow-up\n  Keep the original spacing.  ';
      remote.note.body += humanText;
      remote.column = settings.ready;
      remote.labels = ['Ready', 'Bug'];
      remote.branch = undefined;
      remote.mr = undefined;
      options.commitSha = '4'.repeat(40);
      options.mrIid = 64;
      let beforeImplementation;
      options.beforePrompt = remote => { beforeImplementation = remote.note.body; };
      const runner = manager();
      if (outcome === 'failure') options.exitCode = 7;
      else {
        options.duringCheck = async signal => {
          const active = (await store.list()).find(run => run.status === 'active');
          runner.cancel(active.id);
          signal.throwIfAborted();
        };
      }

      const rerun = await runner.start(context, card);
      assert.notEqual(rerun.id, original.id);
      assert.equal(rerun.status, outcome === 'failure' ? 'failed' : 'interrupted');
      assert.equal(rerun.phase, 'verify');
      assert.equal(rerun.note, original.note);
      assert.equal(remote.column, settings.progress);
      assert.ok(beforeImplementation.includes('分支：' + rerun.branch));
      assert.match(remote.note.body, outcome === 'failure' ? /本機驗證 check-1 失敗（退出碼 7）/ : /本次執行已中斷/);
      for (const body of [beforeImplementation, remote.note.body]) {
        assert.doesNotMatch(body, /本機驗證通過/);
        assert.ok(!body.includes(mrUrl(settings, original.mr)));
        assert.ok(body.endsWith(humanText));
      }
      assert.equal(events.filter(event => event === 'push').length, 1);
      assert.equal(events.filter(event => event === 'create-mr').length, 1);

      delete options.exitCode;
      delete options.duringCheck;
      const finished = await manager().retry(context, rerun.id);
      assert.equal(finished.status, 'complete');
      assert.equal(finished.note, original.note);
      assert.equal(events.filter(event => event === 'create-note').length, 1);
      assert.equal((remote.note.body.match(/verification:start/g) ?? []).length, 1);
      assert.equal((remote.note.body.match(/verification:end/g) ?? []).length, 1);
      assert.ok(remote.note.body.includes('提交 \x60' + options.commitSha + '\x60'));
      assert.ok(remote.note.body.includes(mrUrl(settings, options.mrIid)));
      assert.ok(!remote.note.body.includes(mrUrl(settings, original.mr)));
      assert.ok(remote.note.body.endsWith(humanText));
    });
  }
});

test('migrates the legacy Workpad MR line while preserving other text', async t => {
  const oldSha = 'a'.repeat(40);
  const reference = 'Issue [#42](' + issueUrl(settings, 42) + ')';
  const oldMr = '已建立 [Draft MR !11](' + mrUrl(settings, 11) + ')';
  const oldSummary = '實作摘要\n\n    Legacy implementation summary';
  const versions = [
    { version: '0.1.0', newline: '\n', detail: oldSummary,
      proof: '本機驗證通過\n\n    npm test\n    git diff --cached --check' },
    { version: '0.1.1', newline: '\r\n', detail: '',
      proof: '提交 \x60' + oldSha + '\x60\n\n本機驗證通過\n\n- check-1 · 退出碼 0\n- git-diff · 退出碼 0' },
  ];
  for (const { version, newline, detail, proof } of versions) {
    await t.test(version, async t => {
      const { manager, context, remote, events } = await fixture(t, { exitCode: 7 });
      const human = 'Reviewer note' + newline + '  trailing spaces  ';
      const previous = workpadBody([oldMr, reference, detail, proof].filter(Boolean).join('\n\n'));
      remote.note = { id: 55, author: settings.userId,
        body: previous.replace(/\n/g, newline) + newline.repeat(2) + human };

      const run = await manager().start(context, card);
      assert.equal(run.note, 55);
      assert.equal(run.phase, 'verify');
      assert.equal(run.status, 'failed');
      assert.ok(!remote.note.body.includes(oldMr));
      assert.doesNotMatch(remote.note.body, /本機驗證通過|git diff --cached --check|提交 \x60/);
      assert.match(remote.note.body, /本機驗證 check-1 失敗（退出碼 7）/);
      const preservedPrefix = workpadBody([reference, detail].filter(Boolean).join('\n\n')).replace(/\n/g, newline);
      assert.ok(remote.note.body.startsWith(preservedPrefix + newline.repeat(2)));
      assert.ok(remote.note.body.endsWith(newline.repeat(2) + human));
      assert.ok(!events.includes('create-note'));
    });
  }
});

test('preserves MR lines outside the exact legacy Workpad format', async t => {
  const reference = 'Issue [#42](' + issueUrl(settings, 42) + ')';
  const oldMr = '已建立 [Draft MR !11](' + mrUrl(settings, 11) + ')';
  const otherProject = { ...settings, projectPath: 'group/other' };
  const cases = [
    ['other project', '已建立 [Draft MR !11](' + mrUrl(otherProject, 11) + ')\n\n' + reference],
    ['different MR in the URL', '已建立 [Draft MR !11](' + mrUrl(settings, 12) + ')\n\n' + reference],
    ['different Issue', oldMr + '\n\nIssue [#43](' + issueUrl(settings, 43) + ')'],
    ['later paragraph', 'Human preamble\n\n' + oldMr + '\n\n' + reference],
  ];
  for (const [name, text] of cases) {
    await t.test(name, async t => {
      const { manager, context, remote } = await fixture(t, { exitCode: 7 });
      const original = workpadBody(text);
      remote.note = { id: 55, author: settings.userId, body: original };

      const run = await manager().start(context, card);
      assert.equal(run.phase, 'verify');
      assert.equal(run.status, 'failed');
      assert.ok(remote.note.body.startsWith(original + '\n\n'));
      assert.match(remote.note.body, /本機驗證 check-1 失敗（退出碼 7）/);
    });
  }
});

test('keeps the Workpad intact when its verification markers are malformed', async t => {
  const start = '<!-- symphony-gitlab-board:verification:start -->';
  const end = '<!-- symphony-gitlab-board:verification:end -->';
  for (const [name, text] of [
    ['missing end', start + '\nPrior status'],
    ['duplicate block', [start, 'Prior status', end, start, 'Other status', end].join('\n')],
  ]) {
    await t.test(name, async t => {
      const { manager, context, remote, events } = await fixture(t);
      const body = workpadBody(text + '\n\nHuman comment');
      remote.note = { id: 55, author: settings.userId, body };

      const run = await manager().start(context, card);
      assert.equal(run.phase, 'workpad');
      assert.equal(run.status, 'failed');
      assert.ok(run.log.some(line => /驗證區塊/.test(line)));
      assert.equal(remote.note.body, body);
      assert.ok(!events.includes('update-note'));
      assert.ok(!events.includes('implement'));
    });
  }
});
