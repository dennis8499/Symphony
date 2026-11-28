const assert = require('node:assert/strict');
const { readFile, realpath, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const test = require('node:test');
const { GitLabHttpError, issueUrl, mrUrl, workpadBody } = require('../out/gitlab');
const { RunManager } = require('../out/runner');
const { RunStore } = require('../out/runStore');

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
  const options = { commands: [workspaceOnly, supplemental], checkout: async () => { throw new Error('Pause before checkout'); } };
  const { manager, context, remote } = await fixture(t, options);
  remote.workspace.commands = [workspaceOnly];
  const initial = await manager().start(context, card);
  assert.equal(initial.phase, 'prepare');
  delete options.checkout;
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
  };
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
      return {
        implement: async (loadPrompt, signal) => {
          await options.beforePrompt?.(remote);
          const prompt = await loadPrompt();
          events.push('implement');
          remote.prompts.push(prompt);
          assert.match(prompt, /Acceptance: run the suite/);
          assert.ok(!prompt.includes(token));
          await options.implement?.(signal);
          return { outcome: 'ready', summary: privateSummary, checks: [['unapproved-model-command']] };
        },
        check: async (command, signal) => {
          events.push('check:' + command.join(' '));
          remote.commandCalls.push(command);
          options.afterCheck?.(remote);
          await options.duringCheck?.(signal);
          if (options.checkError) throw options.checkError;
          return options.exitCode ?? 0;
        },
        close: async () => { events.push('close-agent'); },
      };
    },
    git: async path => ({
      pinnedBase: async () => undefined,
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
        return ++stages === 2 && options.changeTree ? '4'.repeat(40) : tree;
      },
      commit: async (parent, _branch, candidate) => {
        assert.equal(parent, base);
        assert.equal(candidate, tree);
        assert.equal((await store.list())[0].phase, 'commit');
        events.push('commit');
        return options.commitSha ?? head;
      },
      recoverCommit: async () => undefined,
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
  const context = {
    settings, token, client, codex: async () => 'C:/tools/codex.exe',
    workspaceChecks: async () => remote.workspace,
    loadChecks: async (id, approvalId) => {
      const saved = snapshots.get(id);
      return saved?.approvalId === approvalId ? saved.checks : undefined;
    },
    saveChecks: async (id, approvalId, checks) => snapshots.set(id, { approvalId, checks }),
    confirmChecks: async (issue, required, previous) => {
      remote.approvals.push({ issue, required, previous });
      return { mode: 'commands', commands: options.commands ?? [...required, ['node', '--test']] };
    },
  };
  const manager = () => new RunManager(store, undefined, undefined, services);
  return { root, store, manager, context, remote, events, columns };
}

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
  assert.equal(run.phase, 'commit');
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
  assert.deepEqual(events, []);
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
  assert.equal(remote.committedChecks.length, 2);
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
  assert.deepEqual(remote.committedChecks.map(check => check.candidate), [head, head]);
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
  await store.save({ ...run, version: 1, approval: undefined, verifiedFor: undefined, checkout: undefined,
    baseCheckout: undefined, checks: [privateArg], requiredChecks: [['node', privateArg]], log: [privateArg] });
  const delivered = await manager().retry(context, run.id);
  assert.equal(delivered.version, 2);
  assert.equal(delivered.status, 'complete');
  assert.equal(delivered.note, 51);
  assert.equal(delivered.mr, 63);
  assert.deepEqual(remote.committedChecks.map(check => check.candidate), [head, head]);
  assert.ok(remote.committedChecks.every(check => check.path === store.repo(run.id)));
  for (const event of ['create-note', 'create-mr', 'push', 'commit']) {
    assert.equal(events.filter(value => value === event).length, 1);
  }
  assert.ok(!(await readFile(join(root, 'runs', run.id, 'run.json'), 'utf8')).includes(privateArg));
  assert.ok(remote.bodies.every(body => !body.includes(privateArg)));
});

test('invalidates a Git-only approval when workspace commands are added before a retry', async t => {
  const options = { checkout: async () => { throw new Error('pause before checkout'); } };
  const { manager, context, remote, events } = await fixture(t, options);
  const gitOnly = async () => ({ mode: 'git-only', commands: [] });
  const run = await manager().start({ ...context, confirmChecks: gitOnly }, card);
  assert.equal(run.phase, 'prepare');
  assert.equal(run.approval.mode, 'git-only');
  assert.deepEqual(events, ['prepare']);

  delete options.checkout;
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
  const options = { commands: [removed, addition], checkout: async () => { throw new Error('pause before checkout'); } };
  const { manager, context, remote } = await fixture(t, options);
  remote.workspace.commands = [removed];
  const run = await manager().start(context, card);
  assert.equal(run.phase, 'prepare');
  remote.workspace = { revision: 'fixture-2', commands: [replacement] };
  delete options.checkout;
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
  await store.save(run);
  const delivered = await manager().retry(context, run.id);
  assert.equal(delivered.status, 'complete');
  assert.equal(delivered.mr, remote.mr.iid);
  assert.equal(delivered.head, run.head);
  assert.equal(delivered.approval.workspaceRevision, remote.workspace.revision);
  assert.equal(remote.approvals.length, 2);
  assert.deepEqual(remote.committedChecks.map(check => check.candidate), [head, head]);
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
