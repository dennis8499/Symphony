const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { realpath, mkdir, mkdtemp, readFile, rm, symlink, writeFile } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const test = require('node:test');
const { GitRepository } = require('../out/git');
const transport = require('../out/gitTransport');
const { RunStore } = require('../out/runStore');

const executable = process.platform === 'win32' ? 'git.exe' : 'git';
const url = 'https://gitlab.example.test/group/project.git';
const branch = 'symphony/issue-42-test';
const signal = new AbortController().signal;

function git(cwd, ...args) {
  return execFileSync(executable, ['-c', 'core.longpaths=true', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

async function repos(t, { deep = false, remoteUrl = url } = {}) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'symphony-git-test-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), temp);
    await rm(root, { recursive: true, force: true });
  });
  const origin = join(root, 'origin');
  const isolated = join(root, deep ? 'i'.repeat(Math.max(8, 242 - root.length)) : 'isolated');
  for (const path of [origin, isolated]) {
    await mkdir(path);
    git(path, 'init', '--template=', '--initial-branch=main');
    git(path, 'config', 'user.name', 'Symphony fixture');
    git(path, 'config', 'user.email', 'fixture@example.test');
  }
  await writeFile(join(origin, 'sample.txt'), 'base\n');
  git(origin, 'add', '--all');
  git(origin, 'commit', '--no-gpg-sign', '-m', 'Seed fixture');
  const input = join(root, 'base.bundle');
  git(origin, 'bundle', 'create', input, 'refs/heads/main');
  const caFile = join(root, 'fixture-ca.pem');
  t.mock.method(transport, 'gitTlsOptions', async () => [['http.sslCAInfo', caFile]]);
  const operations = [];
  t.mock.method(transport, 'runRemoteGit', async (_executable, args, cwd, env, _signal, remote, operation) => {
    assert.equal(remote, remoteUrl);
    const config = Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, index) =>
      [env['GIT_CONFIG_KEY_' + index], env['GIT_CONFIG_VALUE_' + index]]));
    assert.equal(config['http.' + remoteUrl + '.extraHeader'],
      'Authorization: Basic ' + Buffer.from('oauth2:synthetic-pat').toString('base64'));
    assert.ok(args.includes('credential.helper='));
    assert.ok(args.includes('http.followRedirects=false'));
    assert.ok(args.every(arg => !arg.includes('synthetic-pat')));
    operations.push(operation);
    const refspec = args.at(-1);
    if (operation === 'fetch') {
      git(cwd, 'fetch', '--', input, refspec);
    } else {
      const [sent, destination] = refspec.split(':');
      assert.ok(args.includes('--force-with-lease=' + destination + ':'));
      const ref = 'refs/symphony/fixture-publish';
      const output = join(root, 'published.bundle');
      git(cwd, 'update-ref', ref, sent);
      git(cwd, 'bundle', 'create', output, ref);
      git(origin, 'fetch', '--', output, ref + ':' + destination);
    }
  });
  const repo = new GitRepository(isolated, executable);
  const base = await repo.pin(remoteUrl, 'main', branch, 'synthetic-pat', signal);
  await repo.checkout(base, branch, signal);
  assert.equal(base, git(origin, 'rev-parse', 'HEAD'));
  return { root, origin, isolated, repo, base, caFile, operations };
}

for (const [protocol, remoteUrl] of [
  ['https', url],
  ['http', 'http://gitlab.example.test:8929/git=lab/group/project.git'],
]) {
  test('fetches and pushes over ' + protocol.toUpperCase() + ' with URL-scoped authentication', async t => {
    const { origin, isolated, repo, base, caFile, operations } = await repos(t, { remoteUrl });
    const configKey = 'http.' + remoteUrl + '.';
    git(isolated, 'config', configKey + 'followRedirects', 'true');
    if (protocol === 'https') git(isolated, 'config', configKey + 'sslVerify', 'false');

    await repo.push(remoteUrl, branch, base, 'synthetic-pat', signal);
    assert.deepEqual(operations, ['fetch', 'push']);
    assert.equal(git(origin, 'rev-parse', 'refs/heads/' + branch), base);
    assert.equal(transport.gitTlsOptions.mock.callCount(), protocol === 'https' ? 2 : 0);

    for (const call of transport.runRemoteGit.mock.calls) {
      const [file, args, cwd, env, , remote, operation] = call.arguments;
      assert.equal(env.GIT_ALLOW_PROTOCOL, protocol);
      const encodedToken = Buffer.from('oauth2:synthetic-pat').toString('base64');
      assert.ok(args.every(arg => !arg.includes(encodedToken)));
      const configArgs = args.slice(0, args.indexOf(operation));
      const option = key => execFileSync(file, [...configArgs, 'config', '--get-urlmatch', key, remote], {
        cwd, env, encoding: 'utf8', windowsHide: true,
      }).trimEnd();
      assert.equal(option('http.followRedirects'), 'false');
      if (protocol === 'https') {
        assert.equal(option('http.sslVerify'), 'true');
        assert.equal(option('http.sslCAInfo'), caFile);
      }
    }
  });
}

test('fixes the base, commits the verified tree, and pushes only the recorded SHA', async t => {
  const { origin, isolated, repo, base, operations } = await repos(t);
  await writeFile(join(isolated, 'new.txt'), 'implementation\n');
  const tree = await repo.stage(base, branch, signal);
  const head = await repo.commit(base, branch, tree, 'run-42', 42, signal);
  assert.equal(git(isolated, 'rev-parse', 'HEAD^{tree}'), tree);
  assert.equal(await repo.committedTree(base, branch, head, signal), tree);
  assert.equal(await repo.commit(base, branch, tree, 'run-42', 42, signal), head);
  await writeFile(join(isolated, 'new.txt'), 'unverified edit\n');
  await assert.rejects(repo.committedTree(base, branch, head, signal), /乾淨工作目錄/);
  await repo.push(url, branch, head, 'synthetic-pat', signal);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/' + branch), head);
  assert.equal(git(origin, 'rev-parse', 'main'), base);
  assert.equal(git(origin, 'show', head + ':new.txt'), 'implementation');
  assert.match(await repo.diff(base, head, signal), /\+implementation/);
  assert.deepEqual(operations, ['fetch', 'push']);
});

test('rejects empty, whitespace-invalid, and changed-after-validation trees', async t => {
  const { isolated, repo, base } = await repos(t);
  await assert.rejects(repo.stage(base, branch, signal), /沒有產生可提交/);
  await writeFile(join(isolated, 'new.txt'), 'trailing spaces  \n');
  await assert.rejects(repo.stage(base, branch, signal), /diff --check/);
  await writeFile(join(isolated, 'new.txt'), 'candidate\n');
  const tree = await repo.stage(base, branch, signal);
  await writeFile(join(isolated, 'new.txt'), 'changed\n');
  await assert.rejects(repo.commit(base, branch, tree, 'run-42', 42, signal), /驗證後內容已變更/);
  assert.equal(git(isolated, 'rev-parse', 'HEAD'), base);
});

test('publishes the verified tree after a late index update', async t => {
  const { origin, isolated, repo, base } = await repos(t);
  const file = join(isolated, 'new.txt');
  await writeFile(file, 'verified\n');
  const tree = await repo.stage(base, branch, signal);
  const stage = repo.stage.bind(repo);
  t.mock.method(repo, 'stage', async (...args) => {
    const candidate = await stage(...args);
    await writeFile(file, 'late edit\n');
    git(isolated, 'add', '--', 'new.txt');
    return candidate;
  });

  const head = await repo.commit(base, branch, tree, 'run-42', 42, signal);
  assert.equal(git(isolated, 'rev-parse', 'HEAD^{tree}'), tree);
  assert.equal(git(isolated, 'rev-parse', 'HEAD^'), base);
  assert.equal(git(isolated, 'show', ':new.txt'), 'late edit');
  assert.equal(await readFile(file, 'utf8'), 'late edit\n');

  await repo.push(url, branch, head, 'synthetic-pat', signal);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/' + branch), head);
  assert.equal(git(origin, 'show', head + ':new.txt'), 'verified');
});

test('reads workflow blobs from the pinned tree and retains unchanged and changed stage snapshots', async t => {
  const { origin, isolated, base, repo } = await repos(t);
  const unchanged = await repo.snapshot(base, branch, signal);
  assert.equal(unchanged, await repo.baseTree(base, signal));
  const originalInput = await repo.testFingerprint(unchanged, ['sample.txt'], signal);
  assert.equal(await repo.readWorkflow(base, 'sample.txt', signal), 'base');
  assert.equal(await repo.readWorkflow(base, 'missing.md', signal), undefined);
  await repo.keepTree(unchanged, signal);
  await writeFile(join(isolated, 'sample.txt'), 'user-staged content\n');
  git(isolated, 'add', '--', 'sample.txt');
  await writeFile(join(isolated, 'sample.txt'), 'unapproved checkout edit\n');
  await mkdir(join(isolated, 'tests'));
  await writeFile(join(isolated, 'tests', 'example.js'), 'approved test\n');
  const staged = await repo.snapshot(base, branch, signal);
  await repo.keepTree(staged, signal);
  assert.equal(git(isolated, 'show', ':sample.txt'), 'user-staged content');
  assert.equal(await repo.readWorkflow(base, 'sample.txt', signal), 'base');
  assert.equal(await repo.hasTree(unchanged, signal), true);
  assert.equal(await repo.hasTree(staged, signal), true);
  assert.deepEqual(await repo.changedPaths(unchanged, staged, signal), ['sample.txt', 'tests/example.js']);
  assert.notEqual(originalInput, await repo.testFingerprint(staged, ['sample.txt'], signal));
  assert.match(await repo.treeDiff(unchanged, staged, signal), /\+approved test/);
  assert.equal(git(origin, 'rev-parse', 'HEAD'), base);
});

test('rejects missing and ignored Red inputs even when the candidate Git tree is unchanged', async t => {
  const { isolated, repo, base } = await repos(t);
  await mkdir(join(isolated, '.git', 'info'), { recursive: true });
  await writeFile(join(isolated, '.git', 'info', 'exclude'), 'ignored-test.txt\ntests/cache.txt\n');
  const original = await repo.snapshot(base, branch, signal);
  const ignored = join(isolated, 'ignored-test.txt');
  await writeFile(ignored, 'initial test input\n');
  await assert.rejects(repo.testFingerprint(original, ['sample.txt', 'ignored-test.txt'], signal),
    { name: 'RedInputsError' });
  await writeFile(ignored, 'changed test input\n');
  assert.equal(await repo.snapshot(base, branch, signal), original);
  await assert.rejects(repo.testFingerprint(original, ['sample.txt', 'ignored-test.txt'], signal),
    { name: 'RedInputsError' });
  await assert.rejects(repo.testFingerprint(original, ['sample.txt', 'missing.test'], signal), { name: 'RedInputsError' });
  await mkdir(join(isolated, 'tests'));
  await writeFile(join(isolated, 'tests', 'case.js'), 'candidate test\n');
  const testTree = await repo.snapshot(base, branch, signal);
  assert.match(await repo.testFingerprint(testTree, ['tests/'], signal), /^[a-f0-9]{64}$/);
  await writeFile(join(isolated, 'tests', 'cache.txt'), 'ignored input in approved directory\n');
  assert.equal(await repo.snapshot(base, branch, signal), testTree);
  await assert.rejects(repo.testFingerprint(testTree, ['tests/'], signal), { name: 'RedInputsError' });
});

test('detects changed Red input bytes even when Git normalizes them to the same tree', async t => {
  const { isolated, repo, base } = await repos(t);
  git(isolated, 'config', 'core.autocrlf', 'true');
  const file = join(isolated, 'sample.txt');
  await writeFile(file, 'base\r\n');
  const original = await repo.snapshot(base, branch, signal);
  const fingerprint = await repo.testFingerprint(original, ['sample.txt'], signal);
  await writeFile(file, 'base\n');
  assert.equal(await repo.snapshot(base, branch, signal), original);
  assert.notEqual(await repo.testFingerprint(original, ['sample.txt'], signal), fingerprint);
});

test('rejects a workspace ancestor that redirects the isolated checkout', async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'symphony-junction-test-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), temp);
    await rm(root, { recursive: true, force: true });
  });
  const storage = join(root, 'local-storage');
  const other = join(root, 'outside');
  await mkdir(storage);
  await mkdir(other);
  await symlink(other, join(storage, 'runs'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(new RunStore(storage).checkedRepo(randomUUID(), randomUUID()), /實際路徑超出/);
});

test('preserves a branch that moves after final staging', async t => {
  const { isolated, repo, base, operations } = await repos(t);
  await writeFile(join(isolated, 'new.txt'), 'verified\n');
  const tree = await repo.stage(base, branch, signal);
  const baseTree = git(isolated, 'rev-parse', base + '^{tree}');
  const competing = git(isolated, 'commit-tree', baseTree, '-p', base, '-m', 'Concurrent update');
  const ref = 'refs/heads/' + branch;
  const stage = repo.stage.bind(repo);
  t.mock.method(repo, 'stage', async (...args) => {
    const candidate = await stage(...args);
    git(isolated, 'update-ref', ref, competing, base);
    return candidate;
  });

  await assert.rejects(repo.commit(base, branch, tree, 'run-42', 42, signal), /無法更新隔離分支/);
  assert.equal(git(isolated, 'rev-parse', ref), competing);
  assert.equal(git(isolated, 'show', ':new.txt'), 'verified');
  assert.deepEqual(operations, ['fetch']);
});

test('recovers the same SHA after interruption and revalidates it once late edits are handled', async t => {
  const { origin, isolated, repo, base, operations } = await repos(t);
  const file = join(isolated, 'new.txt');
  await writeFile(file, 'verified\n');
  const tree = await repo.stage(base, branch, signal);
  const cancellation = new AbortController();
  const runGit = repo.git.bind(repo);
  t.mock.method(repo, 'git', async (args, ...options) => {
    if (args[0] !== 'update-ref') return runGit(args, ...options);
    await writeFile(file, 'late edit\n');
    git(isolated, 'add', '--', 'new.txt');
    const output = await runGit(args, ...options);
    cancellation.abort();
    return output;
  });

  await assert.rejects(repo.commit(base, branch, tree, 'run-42', 42, cancellation.signal), { name: 'AbortError' });
  const head = git(isolated, 'rev-parse', 'HEAD');
  const retry = new GitRepository(isolated, executable);
  assert.equal(await retry.recoverCommit(base, branch, tree, 'run-42', signal), head);
  assert.equal(await retry.commit(base, branch, tree, 'run-42', 42, signal), head);
  await assert.rejects(retry.committedTree(base, branch, head, signal), /乾淨工作目錄/);
  assert.equal(git(isolated, 'show', ':new.txt'), 'late edit');
  assert.equal(await readFile(file, 'utf8'), 'late edit\n');
  assert.deepEqual(operations, ['fetch']);

  await writeFile(file, 'verified\n');
  git(isolated, 'add', '--', 'new.txt');
  assert.equal(await retry.committedTree(base, branch, head, signal), tree);
  await retry.push(url, branch, head, 'synthetic-pat', signal);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/' + branch), head);
  assert.deepEqual(operations, ['fetch', 'push']);
});

test('copies the original base to a fresh repo when the prior checkout index is locked', async t => {
  const { root, origin, isolated, repo, base, operations } = await repos(t);
  const lock = join(isolated, '.git', 'index.lock');
  await writeFile(lock, 'interrupted checkout', { flag: 'wx' });
  await writeFile(join(origin, 'sample.txt'), 'new default tip\n');
  git(origin, 'add', '--all');
  git(origin, 'commit', '--no-gpg-sign', '-m', 'Advance default branch');
  assert.notEqual(git(origin, 'rev-parse', 'HEAD'), base);

  const fresh = join(root, 'fresh');
  await mkdir(fresh);
  git(fresh, 'init', '--template=', '--initial-branch=main');
  git(fresh, 'config', 'user.name', 'Symphony fixture');
  git(fresh, 'config', 'user.email', 'fixture@example.test');
  const retry = new GitRepository(fresh, executable);
  assert.equal(await repo.pinnedBase(signal), base);
  assert.equal(await retry.pin(url, 'main', branch, 'synthetic-pat', signal, { path: isolated, sha: base }), base);
  await retry.checkout(base, branch, signal);
  assert.equal(git(fresh, 'rev-parse', 'HEAD'), base);
  assert.equal(await readFile(join(fresh, 'sample.txt'), 'utf8'), 'base\n');
  assert.equal(await readFile(lock, 'utf8'), 'interrupted checkout');
  assert.deepEqual(operations, ['fetch']);
});

test('prepares and commits in Windows workspaces with a long isolated Git config path',
  { skip: process.platform !== 'win32' }, async t => {
    const { isolated, repo, base } = await repos(t, { deep: true });
    assert.ok(join(isolated, '.git', 'symphony-global-config').length > 260);
    assert.equal(await repo.pinnedBase(signal), base);
    await writeFile(join(isolated, 'new.txt'), 'verified change\n');
    const tree = await repo.stage(base, branch, signal);
    const head = await repo.commit(base, branch, tree, 'run-42', 42, signal);
    assert.equal(git(isolated, 'rev-parse', 'HEAD'), head);
  });
