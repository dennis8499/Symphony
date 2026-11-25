const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { promisify } = require('node:util');
const appServer = require('../out/appServer');

const gitDirectory = 'C:\\Symphony Git Tests\\bin';
const gitFile = join(gitDirectory, 'git.exe');
const repo = 'C:\\Symphony Git Tests\\checkout';
const configCa = 'C:\\Symphony Git Tests\\git-ca.pem';
const schannelCa = "C:\\Symphony Git Tests\\team's CA.pem";
const longSchannelCa = `C:\\Symphony Git Tests\\team's CA\\${'x'.repeat(210)}.pem`;
const environmentCa = 'C:\\Symphony Git Tests\\env-ca.pem';
const caDirectory = 'C:\\Symphony Git Tests\\ca directory';
const token = 'synthetic-symphony-fixture';
const connection = { baseUrl: 'https://gitlab.example.test', userId: 9, projectPath: 'group/project', projectId: 77 };
const cloneUrl = `${connection.baseUrl}/${connection.projectPath}.git`;
const baseRef = 'refs/heads/symphony-base';
const headRef = 'refs/heads/symphony-head';
const snapshot = { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), targetBranch: 'main', sourceProjectId: 77 };

function windowsTest(name, run) {
  test(name, { skip: process.platform !== 'win32' }, run);
}

function configValues(env) {
  return Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT ?? 0) }, (_, index) => [
    env[`GIT_CONFIG_KEY_${index}`], env[`GIT_CONFIG_VALUE_${index}`],
  ]));
}

function createFixture(t, { version = '2.32.0.windows.1', tls = {}, variables = {}, fetchStderr = '',
  baseUrl = connection.baseUrl, projectPath = connection.projectPath } = {}) {
  const activeConnection = { ...connection, baseUrl, projectPath };
  const activeCloneUrl = `${baseUrl}/${projectPath}.git`;
  const apiPrefix = `${new URL(baseUrl).pathname.replace(/\/$/, '')}/api/v4`;
  const overridden = { PATH: gitDirectory, GIT_SSL_CAINFO: undefined, GIT_SSL_CAPATH: undefined, ...variables };
  const previous = Object.fromEntries(Object.keys(overridden).map(key => [key, process.env[key]]));
  const setEnv = values => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  setEnv(overridden);
  t.after(() => setEnv(previous));

  const files = [gitFile, configCa, schannelCa, longSchannelCa, environmentCa];
  t.mock.method(fs, 'readdir', async file => {
    assert.equal(file, repo);
    return [];
  });
  t.mock.method(fs, 'realpath', async file => {
    if (files.includes(file) || file === caDirectory) return file;
    throw Object.assign(new Error('fixture path missing'), { code: 'ENOENT' });
  });
  t.mock.method(fs, 'stat', async file => ({ isFile: () => files.includes(file), isDirectory: () => file === caDirectory }));

  const nativeCalls = [];
  const fakeExec = () => { throw new Error('Expected the promisified Git API'); };
  fakeExec[promisify.custom] = async (file, args, options) => {
    assert.equal(file, gitFile);
    nativeCalls.push({ args, options });
    const [command] = args;
    if (command === '--version') return { stdout: `git version ${version}\n` };
    if (command === 'config') {
      assert.equal(args.at(-1), activeCloneUrl);
      assert.equal(options.cwd, repo);
      assert.equal(options.env.GIT_CONFIG_GLOBAL, undefined);
      assert.equal(options.env.GIT_CONFIG_NOSYSTEM, undefined);
      assert.ok(!Object.values(options.env).includes(`Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString('base64')}`));
      const key = args.at(-2);
      if (!Object.hasOwn(tls, key)) throw Object.assign(new Error('fixture setting absent'), { code: 1 });
      return { stdout: `${tls[key]}\0` };
    }
    if (command === 'rev-parse') {
      return { stdout: args.at(-1) === `${baseRef}^{commit}` ? snapshot.baseSha : snapshot.headSha };
    }
    assert.ok(['check-ref-format', 'init', 'symbolic-ref'].includes(command), `Unexpected fixture Git command ${command}`);
    return { stdout: '' };
  };
  const specifier = require.resolve('../out/gitlab');
  const originalExec = childProcess.execFile;
  childProcess.execFile = fakeExec;
  let gitlab;
  try {
    delete require.cache[specifier];
    gitlab = require(specifier);
  } finally {
    childProcess.execFile = originalExec;
  }

  const api = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers['PRIVATE-TOKEN'], token);
    const path = new URL(url).pathname;
    const responses = {
      [`${apiPrefix}/user`]: { id: connection.userId },
      [`${apiPrefix}/projects/77`]: { id: 77, path_with_namespace: projectPath, http_url_to_repo: activeCloneUrl },
      [`${apiPrefix}/projects/77/merge_requests/1`]: { state: 'opened', iid: 1, target_project_id: 77, target_branch: 'main', source_project_id: 77, sha: snapshot.headSha },
      [`${apiPrefix}/projects/77/repository/branches/main`]: { commit: { id: snapshot.baseSha } },
    };
    assert.ok(responses[path], `Unexpected fixture API route ${path}`);
    return Response.json(responses[path]);
  });
  const fetchGit = t.mock.method(appServer, 'spawnSupervised', (file, args, cwd, env) => {
    assert.equal(file, gitFile);
    assert.equal(cwd, repo);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => child.emit('close', null);
    queueMicrotask(() => {
      const chunks = Array.isArray(fetchStderr) ? fetchStderr : [fetchStderr];
      for (const chunk of chunks) child.stderr.write(chunk);
      child.stderr.end();
      child.stdout.end();
      child.emit('close', chunks.some(Boolean) ? 1 : 0);
    });
    return child;
  });
  return {
    run: () => gitlab.prepareRepository(activeConnection, token, 1, snapshot, repo, new AbortController().signal),
    validate: gitlab.validateGit,
    options: () => configValues(fetchGit.mock.calls[0].arguments[3]),
    nativeCalls, api, fetchGit,
  };
}

windowsTest('rejects Git 2.31 at setup and before any authenticated repository request', async t => {
  const fixture = createFixture(t, { version: '2.31.1.windows.1' });
  await assert.rejects(fixture.validate(), /2\.32/);
  await assert.rejects(fixture.run(), /2\.32/);
  assert.deepEqual(fixture.nativeCalls.map(call => call.args), [['--version'], ['--version']]);
  assert.equal(fixture.api.mock.callCount(), 0);
  assert.equal(fixture.fetchGit.mock.callCount(), 0);
});

windowsTest('supports Git 2.32 and preserves Schannel with isolated fetch settings', async t => {
  const fixture = createFixture(t, {
    tls: { 'http.sslBackend': 'schannel', 'http.sslCAInfo': configCa, 'http.sslVerify': 'false' },
    variables: { GIT_SSL_NO_VERIFY: '1', GIT_ASKPASS: 'fixture-helper.exe', SSLKEYLOGFILE: 'fixture-ssl.log' },
  });
  await fixture.validate();
  assert.deepEqual(await fixture.run(), { base: baseRef, head: headRef });
  const [, args, , env] = fixture.fetchGit.mock.calls[0].arguments;
  assert.ok(args.includes('http.sslVerify=true'));
  assert.ok(args.includes('http.followRedirects=false'));
  assert.ok(args.includes('credential.helper='));
  assert.ok(args.includes('protocol.allow=never'));
  assert.ok(args.includes('protocol.https.allow=always'));
  assert.ok(args.includes(`refs/heads/${snapshot.targetBranch}:${baseRef}`));
  assert.ok(args.includes(`refs/merge-requests/1/head:${headRef}`));
  assert.doesNotMatch(JSON.stringify(args), new RegExp(token));
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_CONFIG_GLOBAL, join(repo, '.git', 'symphony-global-config'));
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  for (const key of ['GIT_SSL_NO_VERIFY', 'GIT_ASKPASS', 'SSLKEYLOGFILE']) assert.equal(env[key], undefined);
  assert.deepEqual(fixture.options(), {
    'core.longpaths': 'true',
    'http.sslBackend': 'schannel',
    'http.schannelUseSSLCAInfo': 'false',
    'http.schannelCheckRevoke': 'true',
    [`http.${cloneUrl}.extraHeader`]: `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString('base64')}`,
  });
  assert.deepEqual(fixture.nativeCalls.filter(call => call.args[0] === 'config').map(call => call.args.at(-2)), [
    'http.sslBackend', 'http.schannelUseSSLCAInfo',
  ]);
});

windowsTest('defaults to Schannel when neither a TLS backend nor custom CA is configured', async t => {
  const fixture = createFixture(t);
  await fixture.run();
  assert.equal(fixture.options()['http.sslBackend'], 'schannel');
  assert.equal(fixture.options()['http.schannelUseSSLCAInfo'], 'false');
});

windowsTest('defaults to OpenSSL for a CA file without a configured TLS backend', async t => {
  const fixture = createFixture(t, { tls: { 'http.sslCAInfo': configCa } });
  await fixture.run();
  assert.equal(fixture.options()['http.sslBackend'], 'openssl');
  assert.equal(fixture.options()['http.sslCAInfo'], configCa);
});

windowsTest('defaults to OpenSSL for a CA directory without a configured TLS backend', async t => {
  const fixture = createFixture(t, { tls: { 'http.sslCAPath': caDirectory } });
  await fixture.run();
  assert.equal(fixture.options()['http.sslBackend'], 'openssl');
  assert.equal(fixture.options()['http.sslCAPath'], caDirectory);
});

windowsTest('preserves configured OpenSSL CA directory and explicit CA file precedence', async t => {
  const fixture = createFixture(t, {
    tls: { 'http.sslBackend': 'openssl', 'http.sslCAInfo': configCa, 'http.sslCAPath': caDirectory },
    variables: { GIT_SSL_CAINFO: environmentCa },
  });
  await fixture.run();
  assert.equal(fixture.options()['http.sslBackend'], 'openssl');
  assert.equal(fixture.options()['http.sslCAInfo'], environmentCa);
  assert.equal(fixture.options()['http.sslCAPath'], caDirectory);
  assert.equal(fixture.fetchGit.mock.calls[0].arguments[3].GIT_SSL_CAINFO, undefined);
});

windowsTest('preserves a CA bundle when Schannel explicitly uses one', async t => {
  const fixture = createFixture(t, { tls: {
    'http.sslBackend': 'schannel', 'http.schannelUseSSLCAInfo': 'true', 'http.sslCAInfo': configCa,
  } });
  await fixture.run();
  assert.equal(fixture.options()['http.sslBackend'], 'schannel');
  assert.equal(fixture.options()['http.schannelUseSSLCAInfo'], 'true');
  assert.equal(fixture.options()['http.schannelCheckRevoke'], 'true');
  assert.equal(fixture.options()['http.sslCAInfo'], configCa);
});

windowsTest('blocks authenticated Git fetch when the configured CA file cannot be read', async t => {
  const fixture = createFixture(t, { tls: { 'http.sslCAInfo': 'C:\\missing ca.pem' } });
  await assert.rejects(fixture.run(), /CA 憑證檔案/);
  assert.equal(fixture.fetchGit.mock.callCount(), 0);
});

const accessFailure = (url, reason) => `fatal: unable to access '${url}': ${reason}`;
const tlsGuidance = /無法驗證 GitLab 的 HTTPS 連線/;
const fetchGuidance = /read_repository/;

async function assertSafeDiagnostic(fixture, expected, excludedDetails = []) {
  await assert.rejects(fixture.run(), error => {
    assert.match(error.message, expected);
    assert.doesNotMatch(error.message, new RegExp(token));
    assert.doesNotMatch(error.message, /https:\/\//);
    for (const detail of excludedDetails) {
      assert.ok(!error.message.includes(detail), 'Diagnostic excludes raw Git details');
    }
    return true;
  });
  assert.equal(fixture.fetchGit.mock.callCount(), 1);
  assert.equal(fixture.api.mock.callCount(), 2);
}

windowsTest('reports native OpenSSL certificate rejection without exposing Git stderr', async t => {
  const fixture = createFixture(t, { fetchStderr: `${accessFailure(`${cloneUrl}/`, 'SSL certificate problem: unable to get local issuer certificate')} ${token}\r\n` });
  await assertSafeDiagnostic(fixture, tlsGuidance);
});

windowsTest('reports native Schannel revocation failure without requiring a trailing URL slash', async t => {
  const fixture = createFixture(t, { fetchStderr: `${accessFailure(cloneUrl, 'schannel: next InitializeSecurityContext failed: CRYPT_E_NO_REVOCATION_CHECK (0x80092012)')} ${token}` });
  await assertSafeDiagnostic(fixture, tlsGuidance);
});

windowsTest('reports a Schannel trust-chain failure with the legacy curl wording', async t => {
  const reason = 'schannel: the certificate or certificate chain is based on an untrusted root';
  const fixture = createFixture(t, { fetchStderr: accessFailure(`${cloneUrl}/`, reason) });
  await assertSafeDiagnostic(fixture, tlsGuidance);
});

const schannelCustomCa = {
  'http.sslBackend': 'schannel',
  'http.schannelUseSSLCAInfo': 'true',
  'http.sslCAInfo': schannelCa,
};

for (const [name, reason] of [
  ['Schannel custom CA hostname mismatch', 'schannel: CertGetNameString() failed to match connection hostname (gitlab.example.test) against server certificate names'],
  ['Schannel malformed CA file with an apostrophe in its path', `schannel: CA file '${schannelCa}' is not correctly formatted`],
  ['Schannel CA certificate extraction failure', `schannel: failed to extract certificate from CA file '${schannelCa}': Cannot find the requested object.`],
  ['Schannel unexpected CA certificate content type', `schannel: unexpected content type '8' when extracting certificate from CA file '${schannelCa}'`],
  ['Schannel CA certificate store insertion failure', `schannel: failed to add certificate from CA file '${schannelCa}' to certificate store: Access is denied.`],
]) {
  windowsTest(`recognizes ${name} without exposing raw Git details`, async t => {
    const fetchStderr = `remote: ${token}\r\n${accessFailure(`${cloneUrl}/`, reason)}\r\n`;
    const fixture = createFixture(t, { tls: schannelCustomCa, fetchStderr });
    await assertSafeDiagnostic(fixture, tlsGuidance, [schannelCa, cloneUrl, reason]);
  });
}

const curlErrorBytes = 255;
const clipCurlReason = reason => Buffer.from(reason, 'utf8').subarray(0, curlErrorBytes).toString('utf8');
const longSchannelCustomCa = { ...schannelCustomCa, 'http.sslCAInfo': longSchannelCa };

for (const [name, action, details] of [
  ['certificate extraction', 'extract', ': Cannot find the requested object.'],
  ['certificate store insertion', 'add', ' to certificate store: Access is denied.'],
]) {
  const start = `schannel: failed to ${action} certificate from CA file `;
  const reason = clipCurlReason(`${start}'${longSchannelCa}'${details}`);
  const retainedPath = reason.slice(start.length + 1);

  windowsTest(`recognizes a clipped Schannel CA ${name} error`, async t => {
    assert.ok(longSchannelCa.length < 260);
    assert.equal(Buffer.byteLength(reason, 'utf8'), curlErrorBytes);
    assert.ok(retainedPath.length > 0 && retainedPath.length < longSchannelCa.length);
    assert.ok(longSchannelCa.startsWith(retainedPath));

    const fetchStderr = `remote: ${token}\r\n${accessFailure(`${cloneUrl}/`, reason)}\r\n`;
    const fixture = createFixture(t, { tls: longSchannelCustomCa, fetchStderr });
    await assertSafeDiagnostic(fixture, tlsGuidance, [cloneUrl, reason, retainedPath]);
  });

  windowsTest(`keeps a clipped Schannel CA ${name} message without an opening quote generic`, async t => {
    const unquoted = clipCurlReason(`${start}${longSchannelCa}'${details}`);
    const fetchStderr = accessFailure(`${cloneUrl}/`, unquoted);
    const fixture = createFixture(t, { tls: longSchannelCustomCa, fetchStderr });
    await assertSafeDiagnostic(fixture, fetchGuidance, [cloneUrl, unquoted, unquoted.slice(start.length)]);
  });

  windowsTest(`ignores a clipped Schannel CA ${name} error outside the expected Git error envelope`, async t => {
    const wrongUrl = `${connection.baseUrl}/another/project.git/`;
    const fetchStderr = [
      `remote: ${accessFailure(`${cloneUrl}/`, reason)}\r\n`,
      `${accessFailure(wrongUrl, reason)}\r\n`,
      `${accessFailure(`${cloneUrl}/`, 'The requested URL returned error: 403')}\r\n`,
    ];
    const fixture = createFixture(t, { tls: longSchannelCustomCa, fetchStderr });
    await assertSafeDiagnostic(fixture, fetchGuidance, [cloneUrl, wrongUrl, reason, retainedPath]);
  });
}

windowsTest('keeps an unrecognized Schannel CA file message generic', async t => {
  const reason = `schannel: CA file '${schannelCa}'`;
  const fixture = createFixture(t, { tls: schannelCustomCa, fetchStderr: accessFailure(cloneUrl, reason) });
  await assertSafeDiagnostic(fixture, fetchGuidance, [schannelCa, cloneUrl, reason]);
});

windowsTest('ignores Schannel custom CA failures outside the expected Git error envelope', async t => {
  const reason = `schannel: CA file '${schannelCa}' is not correctly formatted`;
  const fetchStderr = [
    `remote: ${accessFailure(`${cloneUrl}/`, reason)}\r\n`,
    `${accessFailure(`${connection.baseUrl}/another/project.git/`, reason)}\r\n`,
    `${accessFailure(`${cloneUrl}/`, 'The requested URL returned error: 403')}\r\n`,
  ];
  const fixture = createFixture(t, { tls: schannelCustomCa, fetchStderr });
  await assertSafeDiagnostic(fixture, fetchGuidance, [schannelCa, cloneUrl, reason]);
});

for (const [phase, code] of [['initial', 'SEC_E_INSUFFICIENT_MEMORY'], ['next', 'SEC_E_ILLEGAL_MESSAGE']]) {
  windowsTest(`keeps the ${phase} Schannel handshake failure generic without a certificate error code`, async t => {
    const reason = `schannel: ${phase} InitializeSecurityContext failed: ${code}`;
    const fixture = createFixture(t, { fetchStderr: accessFailure(`${cloneUrl}/`, reason) });
    await assertSafeDiagnostic(fixture, fetchGuidance);
  });
}

windowsTest('requires a complete Schannel status code before the diagnostic details', async t => {
  const reason = 'schannel: next InitializeSecurityContext failed: SEC_E_UNTRUSTED_ROOT-extra';
  const fixture = createFixture(t, { fetchStderr: accessFailure(`${cloneUrl}/`, reason) });
  await assertSafeDiagnostic(fixture, fetchGuidance);
});

for (const [name, reason] of [
  ['classic certificate location error', 'error setting certificate verify locations: CAfile: fixture CApath: none'],
  ['classic certificate file error', 'error setting certificate file: fixture'],
  ['classic certificate path error', 'error setting certificate path: fixture'],
  ['current trust anchor error', 'error adding trust anchors from file: fixture'],
]) {
  windowsTest(`recognizes the ${name} reported by curl`, async t => {
    const fixture = createFixture(t, { fetchStderr: `${accessFailure(`${cloneUrl}/`, reason)} ${token}\n` });
    await assertSafeDiagnostic(fixture, tlsGuidance);
  });
}

windowsTest('matches the literal clone URL when the site path contains an apostrophe', async t => {
  const baseUrl = `${connection.baseUrl}/team's-gitlab`;
  const fixture = createFixture(t, { baseUrl, fetchStderr: accessFailure(`${baseUrl}/${connection.projectPath}.git/`, 'SSL certificate verification failed') });
  await assertSafeDiagnostic(fixture, tlsGuidance);
});

for (const status of [401, 403]) {
  windowsTest(`keeps HTTP ${status} generic when the clone URL contains TLS terminology`, async t => {
    const projectPath = 'tls/certificate';
    const url = `${connection.baseUrl}/${projectPath}.git/`;
    const failure = status === 401 ? `fatal: Authentication failed for '${url}'` : accessFailure(url, 'The requested URL returned error: 403');
    await assertSafeDiagnostic(createFixture(t, { projectPath, fetchStderr: `${failure} ${token}\r\n` }), fetchGuidance);
  });
}

windowsTest('ignores remote TLS-looking messages before a Git HTTP failure', async t => {
  const fixture = createFixture(t, { fetchStderr: [
    `remote: ${accessFailure(`${cloneUrl}/`, 'SSL certificate problem: untrusted fixture')} ${token}\r\n`,
    `remote: error: RPC failed; curl 60 server fixture\r\n${accessFailure(`${cloneUrl}/`, 'The requested URL returned error: 403')}\r\n`,
  ] });
  await assertSafeDiagnostic(fixture, fetchGuidance);
});

windowsTest('ignores a fake TLS prefix at the start of a truncated remote line', async t => {
  const fake = accessFailure(`${cloneUrl}/`, 'SSL certificate problem: remote fixture');
  const finalLine = `\r\n${accessFailure(`${cloneUrl}/`, 'The requested URL returned error: 403')}\r\n`;
  const tail = `${fake}${'x'.repeat(4096 - fake.length - finalLine.length)}${finalLine}`;
  const fixture = createFixture(t, { fetchStderr: [`remote: ${tail.slice(0, 100)}`, tail.slice(100)] });
  await assertSafeDiagnostic(fixture, fetchGuidance);
});

windowsTest('recognizes a genuine TLS diagnostic after a truncated line and across chunks', async t => {
  const fixture = createFixture(t, { fetchStderr: [
    `remote: ${'x'.repeat(5000)}\r`,
    `\n${accessFailure(`${cloneUrl}/`, 'schannel: SEC_E_UNTRUSTED_ROOT (0x80090325)')}`,
    ` ${token}\r\n`,
  ] });
  await assertSafeDiagnostic(fixture, tlsGuidance);
});

for (const code of [60, 77]) {
  windowsTest(`recognizes certificate error ${code} in the Git RPC envelope`, async t => {
    const fixture = createFixture(t, { fetchStderr: `error: RPC failed; curl ${code} synthetic failure ${token}\r\nfatal: expected flush after ref listing\r\n` });
    await assertSafeDiagnostic(fixture, tlsGuidance);
  });
}

windowsTest('keeps HTTP RPC failures generic despite certificate words in their diagnostics', async t => {
  const fixture = createFixture(t, { fetchStderr: `error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403 certificate ${token}\r\n` });
  await assertSafeDiagnostic(fixture, fetchGuidance);
});
