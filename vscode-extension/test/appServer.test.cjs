const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { createInterface } = require('node:readline');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { CodexSession, parseChecks, workerEnvironment } = require('../out/appServer');

const directory = 'C:/test/isolated-repo';
const threadId = 'thread-test';
const turnId = 'turn-test';

function mockTransport(t, handle, threadStarted = () => {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const events = new EventEmitter();
  const requests = [];
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    child.stdout.end();
    child.stderr.end();
    child.emit('close', 0);
  }
  const send = (message, split = false) => {
    const line = JSON.stringify(message) + '\n';
    if (split) {
      child.stdout.write(line.slice(0, 9));
      child.stdout.write(line.slice(9));
    } else child.stdout.write(line);
  };
  child.kill = close;
  child.stdin.on('end', close);
  const lines = createInterface({ input: child.stdin });
  lines.on('line', line => {
    const message = JSON.parse(line);
    requests.push(message);
    const reply = result => send({ id: message.id, result }, true);
    switch (message.method) {
      case 'initialize': reply({}); break;
      case 'initialized': break;
      case 'windowsSandbox/readiness': reply({ status: 'ready' }); break;
      case 'account/read': reply({ account: { type: 'chatgpt' }, requiresOpenaiAuth: true }); break;
      case 'config/read': reply({ config: { mcp_servers: { source: { enabled: true } } } }); break;
      case 'thread/start': threadStarted(); reply({ thread: { id: threadId } }); break;
      default: handle(message, reply, send, events);
    }
  });
  const session = new CodexSession(child, directory);
  t.after(() => session.close());
  return { session, requests, send, events };
}

test('runs an isolated turn and obtains actual command exit codes over JSONL', async t => {
  const controller = new AbortController();
  const check = ['node', 'LOCAL-CHECK-ARGUMENT-FIXTURE'];
  const { session, requests } = mockTransport(t, (message, reply, send) => {
    if (message.method === 'turn/start') {
      reply({ turn: { id: turnId, status: 'inProgress' } });
      send({ method: 'item/completed', params: { threadId: 'stale-thread', turnId,
        item: { type: 'agentMessage', text: 'ignored' } } });
      send({ method: 'item/completed', params: { threadId, turnId,
        item: { type: 'agentMessage', phase: 'final_answer', text: JSON.stringify({
          outcome: 'ready', summary: 'Updated fixture',
        }) } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    }
    if (message.method === 'command/exec') reply({ exitCode: 7, stdout: 'LOCAL-CHECK-OUTPUT-FIXTURE' });
  });
  await session.initialize(controller.signal);
  const report = await session.implement(async () => {
    assert.equal(requests.at(-1).method, 'thread/start');
    return 'Implement #42';
  }, controller.signal, () => {});
  assert.deepEqual(report, { outcome: 'ready', summary: 'Updated fixture' });
  assert.equal(await session.check(check, controller.signal), 7);
  assert.deepEqual(requests.slice(0, 4).map(message => message.method),
    ['initialize', 'initialized', 'windowsSandbox/readiness', 'account/read']);
  const thread = requests.find(message => message.method === 'thread/start').params;
  assert.deepEqual(thread.config.mcp_servers, { source: { enabled: false } });
  for (const method of ['turn/start', 'command/exec']) {
    const params = requests.find(message => message.method === method).params;
    assert.equal(params.cwd, directory);
    assert.deepEqual(params.sandboxPolicy.writableRoots, [directory]);
    assert.equal(params.sandboxPolicy.networkAccess, false);
  }
  const turn = requests.find(message => message.method === 'turn/start').params;
  assert.deepEqual(turn.outputSchema.required, ['outcome', 'summary']);
  assert.ok(!JSON.stringify(turn).includes(check[1]));
  assert.deepEqual(requests.find(message => message.method === 'command/exec').params.command, check);
});

test('requires a structured result from a completed turn', async t => {
  const { session } = mockTransport(t, (_message, reply, send) => {
    reply({ turn: { id: turnId } });
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
  });
  const signal = new AbortController().signal;
  await session.initialize(signal);
  await assert.rejects(session.implement(async () => 'Implement #42', signal, () => {}), /結構化/);
});

test('uses a read-only planning thread and reuses one implementation thread for continuation turns', async t => {
  const { session, requests } = mockTransport(t, (message, reply, send) => {
    assert.equal(message.method, 'turn/start');
    const id = 'turn-' + message.id;
    reply({ turn: { id } });
    send({ method: 'item/completed', params: { threadId, turnId: id, item: {
      type: 'agentMessage', text: JSON.stringify({ outcome: 'ready', summary: 'Fixture result' }),
    } } });
    send({ method: 'turn/completed', params: { threadId, turn: { id, status: 'completed' } } });
  });
  const signal = new AbortController().signal;
  await session.initialize(signal);
  await session.plan(async () => 'Plan a phase', { type: 'object' }, signal, () => {});
  assert.match(session.lastSessionId, /^thread-test-turn-/);
  await session.implement(async () => 'Prepare Red', signal, () => {});
  await session.implement(async () => 'Continue from observed Red', signal, () => {});
  const threads = requests.filter(message => message.method === 'thread/start');
  assert.deepEqual(threads.map(thread => thread.params.sandbox), ['read-only', 'workspace-write']);
  const turns = requests.filter(message => message.method === 'turn/start');
  assert.deepEqual(turns[0].params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(turns[1].params.threadId, turns[2].params.threadId);
  assert.equal(turns[2].params.input[0].text, 'Continue from observed Red');
});

test('late turn acknowledgement still triggers cancellation of the correct turn', async t => {
  const controller = new AbortController();
  const { session, requests, events } = mockTransport(t, (message, reply, send, received) => {
    if (message.method === 'turn/start') received.emit('ready', reply);
    if (message.method === 'turn/interrupt') {
      reply({});
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
    }
  });
  await session.initialize(controller.signal);
  const ready = once(events, 'ready');
  const pending = session.implement(async () => 'Implement #42', controller.signal, () => {});
  const [reply] = await ready;
  controller.abort();
  reply({ turn: { id: turnId } });
  await assert.rejects(pending, /已取消/);
  assert.deepEqual(requests.find(message => message.method === 'turn/interrupt').params, { threadId, turnId });
});

test('loads the authorized prompt after thread setup and stops before turn start when denied', async t => {
  let confidential = false;
  const { session, requests } = mockTransport(t, () => {
    assert.fail('Unexpected turn request');
  }, () => { confidential = true; });
  const signal = new AbortController().signal;
  await session.initialize(signal);
  await assert.rejects(session.implement(async () => {
    assert.equal(confidential, true);
    throw new Error('Issue became confidential');
  }, signal, () => {}), /confidential/);
  assert.deepEqual(requests.slice(-2).map(request => request.method), ['config/read', 'thread/start']);
});

test('keeps GitLab credentials and inherited Git auth away from the worker', () => {
  const childEnv = workerEnvironment({
    PATH: 'C:/tools', gitlab_access_token: 'synthetic', GIT_CONFIG_VALUE_9: 'authorization', GLAB_TOKEN: 'synthetic',
    SSLKEYLOGFILE: 'file', GCM_INTERACTIVE: '1',
  });
  assert.deepEqual(childEnv, {
    PATH: 'C:/tools', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.longpaths', GIT_CONFIG_VALUE_0: 'true',
  });
  assert.deepEqual(parseChecks([['node', '--test']]), [['node', '--test']]);
  assert.throws(() => parseChecks(['node --test']), /個別參數/);
});
