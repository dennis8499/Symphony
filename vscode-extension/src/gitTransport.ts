import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { spawnSupervised } from './process';

const execGit = promisify(execFile);
const fetchTimeout = 300_000;
const gitStderrLimit = 4096;
const gitTlsError = 'Git 無法驗證 GitLab 的 HTTPS 連線。請確認 Windows 信任庫或此站台的 Git CA 設定。';
const tlsReasonPrefixes = [
  'SSL certificate problem:',
  'SSL certificate verification failed',
  'SSL certificate OpenSSL verify result:',
  'SSL: no alternative certificate subject name matches ',
  'SSL: certificate subject name ',
  'SSL: unable to obtain common name from peer certificate',
  'error setting certificate verify locations:',
  'error setting certificate file:',
  'error setting certificate path:',
  'error adding trust anchors from ',
  'schannel: SNI or certificate check failed:',
  'schannel: failed to get the certificate chain:',
  'schannel: the certificate chain is incomplete',
  'schannel: the certificate or certificate chain is based on an untrusted root',
  'schannel: this certificate or one of the certificates in the certificate chain is not time valid',
  'schannel: trust for this certificate or one of the certificates in the certificate chain has been revoked',
  'schannel: the revocation status is unknown',
  "schannel: failed to extract certificate from CA file '",
  "schannel: failed to add certificate from CA file '",
];
const schannelCustomCaReasons = [
  /^schannel: CertGetNameString\(\) failed to match connection hostname \([^\r\n]+\) against server certificate names$/,
  /^schannel: CA file '[^\r\n]+' is not correctly formatted$/,
  /^schannel: unexpected content type '\d+' when extracting certificate from CA file '[^\r\n]+'$/,
];
const schannelCertificateCodes = /^(?:CERT_E_[A-Z_]+|CRYPT_E_(?:NO_REVOCATION_CHECK|REVOCATION_OFFLINE|REVOKED)|SEC_E_(?:CERT_EXPIRED|CERT_UNKNOWN|UNTRUSTED_ROOT|WRONG_PRINCIPAL))(?=[ (]|$)/;

async function resolveGit(): Promise<string> {
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(directory) || !/^(?:[a-z]:[\\/]|\\\\)/i.test(directory)) continue;
    try {
      const file = await realpath(join(directory, 'git.exe'));
      if (extname(file).toLowerCase() === '.exe' && (await stat(file)).isFile()) return file;
    } catch { /* Continue through PATH after an absent or inaccessible entry. */ }
  }
  throw new Error('在 PATH 找不到 Windows 原生 Git。請安裝 Git for Windows 並重新開啟 VS Code。');
}

export async function requireSupportedGit(signal?: AbortSignal): Promise<string> {
  const file = await resolveGit();
  const { stdout } = await execGit(file, ['--version'], {
    windowsHide: true, timeout: 10_000, maxBuffer: 32_768, signal,
  }).catch(() => {
    signal?.throwIfAborted();
    throw new Error('無法執行 Git 版本檢查，請確認 Git for Windows 已安裝。');
  });
  const version = /^git version (\d+)\.(\d+)(?:\.\d+)?\b/.exec(stdout);
  if (!version || Number(version[1]) < 2 || (Number(version[1]) === 2 && Number(version[2]) < 32)) {
    throw new Error('請安裝 Git for Windows 2.32 或更新版本。');
  }
  return file;
}

async function readGitTlsOption(file: string, repo: string, url: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  name: string, type?: 'path' | 'bool'): Promise<string | undefined> {
  const args = ['config', '--null', ...(type ? [`--type=${type}`] : []), '--get-urlmatch', name, url];
  try {
    const { stdout } = await execGit(file, args, {
      cwd: repo, env, signal, timeout: 10_000, maxBuffer: 32_768, windowsHide: true,
    });
    if (stdout.endsWith('\0') && !/[\r\n\0]/.test(stdout.slice(0, -1))) return stdout.slice(0, -1);
  } catch (error) {
    signal.throwIfAborted();
    const result = error as { code?: number | string; stderr?: string };
    if (result.code === 1 && !result.stderr?.trim()) return undefined;
  }
  throw new Error(`無法讀取 Git HTTPS 設定（${name}）。請檢查此站台的 Git TLS 設定。`);
}

async function requireCaPath(value: string, kind: 'file' | 'directory'): Promise<string> {
  if (isAbsolute(value) && !/[\r\n\0]/.test(value)) {
    try {
      const file = await realpath(value);
      const info = await stat(file);
      if (kind === 'file' ? info.isFile() : info.isDirectory()) return file;
    } catch { /* Use the actionable trust configuration error below. */ }
  }
  throw new Error(kind === 'file' ? '找不到設定的 Git CA 憑證檔案。請檢查此站台的 CA 設定。' : '找不到設定的 Git CA 憑證目錄。請檢查此站台的 CA 設定。');
}

export async function gitTlsOptions(file: string, repo: string, url: string, env: NodeJS.ProcessEnv,
  signal: AbortSignal): Promise<[string, string][]> {
  // The lookup uses the Git installation's trust configuration without supplying credentials.
  // Fetch applies the selected TLS values to a separate process with isolated configuration.
  const readOption = (name: string, type?: 'path' | 'bool') => readGitTlsOption(file, repo, url, env, signal, name, type);
  const configuredBackend = (await readOption('http.sslBackend'))?.toLowerCase();
  if (configuredBackend !== undefined && configuredBackend !== 'schannel' && configuredBackend !== 'openssl') {
    throw new Error('Git 的 HTTPS 後端必須為 Schannel 或 OpenSSL。請檢查此站台的 Git TLS 設定。');
  }
  const useSchannelCaFile = configuredBackend === 'schannel'
    && (await readOption('http.schannelUseSSLCAInfo', 'bool')) === 'true';
  const caFile = configuredBackend !== 'schannel' || useSchannelCaFile
    ? process.env.GIT_SSL_CAINFO ?? await readOption('http.sslCAInfo', 'path') : undefined;
  const caDirectory = configuredBackend !== 'schannel'
    ? process.env.GIT_SSL_CAPATH ?? await readOption('http.sslCAPath', 'path') : undefined;
  const backend = configuredBackend ?? (caFile !== undefined || caDirectory !== undefined ? 'openssl' : 'schannel');
  const options: [string, string][] = [['http.sslBackend', backend]];
  if (backend === 'schannel') {
    options.push(['http.schannelUseSSLCAInfo', String(useSchannelCaFile)], ['http.schannelCheckRevoke', 'true']);
  }
  if (caFile !== undefined) options.push(['http.sslCAInfo', await requireCaPath(caFile, 'file')]);
  if (caDirectory !== undefined) options.push(['http.sslCAPath', await requireCaPath(caDirectory, 'directory')]);
  return options;
}

function isGitTlsFailure(stderr: string, cloneUrl: string, partialFirstLine: boolean): boolean {
  // Git may display the URL with a trailing slash. Use the literal URL to avoid
  // splitting quoted paths that contain an apostrophe.
  const fatalPrefixes = [`fatal: unable to access '${cloneUrl}': `, `fatal: unable to access '${cloneUrl}/': `];
  const lines = stderr.split(/\r?\n/);
  for (let index = partialFirstLine ? 1 : 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^error: RPC failed; curl (?:60|77)(?: |$)/.test(line)) return true;
    const prefix = fatalPrefixes.find(value => line.startsWith(value));
    if (!prefix) continue;
    const reason = line.slice(prefix.length);
    if (tlsReasonPrefixes.some(known => reason.startsWith(known))) return true;
    if (schannelCustomCaReasons.some(pattern => pattern.test(reason))) return true;
    const securityStatus = /^schannel: (?:(?:initial|next) InitializeSecurityContext failed: )?/.exec(reason);
    if (securityStatus && schannelCertificateCodes.test(reason.slice(securityStatus[0].length))) return true;
  }
  return false;
}

export async function runRemoteGit(file: string, args: string[], repo: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  cloneUrl: string, operation: 'fetch' | 'push'): Promise<void> {
  signal.throwIfAborted();
  const action = operation === 'fetch' ? '擷取預設分支' : '推送功能分支';
  const failed = 'Git 無法' + action + '，請確認 GitLab 專案權限與分支規則。';
  const status = await new Promise<'complete' | 'timeout' | 'tls' | 'failed'>((done) => {
    const child = spawnSupervised(file, args, repo, env);
    let timedOut = false;
    let stderr = '';
    let partialFirstLine = false;
    const stop = () => { child.kill(); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, fetchTimeout);
    child.stdout.resume();
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      const combined = stderr + chunk;
      const discarded = combined.length - gitStderrLimit;
      if (discarded > 0) partialFirstLine = combined[discarded - 1] !== '\n';
      stderr = combined.slice(-gitStderrLimit);
    });
    child.stdin.on('error', () => { /* Git receives no input from the extension. */ });
    child.on('error', () => { /* Completion and cleanup use the close event. */ });
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (timedOut) done('timeout');
      else if (code === 0) done('complete');
      else if (isGitTlsFailure(stderr, cloneUrl, partialFirstLine)) done('tls');
      else done('failed');
    });
    signal.addEventListener('abort', stop, { once: true });
    child.stdin.end();
    if (signal.aborted) stop();
  }).catch(() => 'failed');
  signal.throwIfAborted();
  if (status === 'timeout') throw new Error(action + '逾時，請重新查詢 GitLab 狀態後重試。');
  if (status === 'tls') throw new Error(gitTlsError);
  if (status !== 'complete') throw new Error(failed);
}
