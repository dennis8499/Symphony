import { execFile } from 'node:child_process';
import { readdir, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { spawnSupervised } from './appServer';

export interface Connection {
  baseUrl: string;
  projectId: number;
  projectPath: string;
  userId: number;
}

export interface MergeRequest {
  iid: number;
  title: string;
  sourceBranch: string;
  targetBranch: string;
  webUrl: string;
}

export interface Snapshot {
  baseSha: string;
  headSha: string;
  targetBranch: string;
  sourceProjectId: number;
}

interface Project {
  id: number;
  path: string;
  cloneUrl: string;
}

const execGit = promisify(execFile);
const baseRef = 'refs/heads/symphony-base';
const headRef = 'refs/heads/symphony-head';
const apiTimeout = 15_000;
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

async function requireSupportedGit(signal?: AbortSignal): Promise<string> {
  const file = await resolveGit();
  const { stdout } = await execGit(file, ['--version'], {
    cwd: dirname(file), windowsHide: true, timeout: 10_000, maxBuffer: 32_768, signal,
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

export async function validateGit(): Promise<void> {
  await requireSupportedGit();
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

async function gitTlsOptions(file: string, repo: string, url: string, env: NodeJS.ProcessEnv,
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

async function fetchRefs(file: string, args: string[], repo: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  cloneUrl: string): Promise<void> {
  signal.throwIfAborted();
  const failed = '無法下載 MR 或目標分支，請確認 Token 有 read_repository 權限及 MR 仍可讀取。';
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
  if (status === 'timeout') throw new Error('下載 MR 或目標分支逾時，請稍後再試。');
  if (status === 'tls') throw new Error(gitTlsError);
  if (status !== 'complete') throw new Error(failed);
}

export function normalizeBaseUrl(raw: string): string {
  try {
    const url = new URL(raw.trim());
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) {
      return url.origin + url.pathname.replace(/\/+$/, '');
    }
  } catch {
    // Give URL parsing and scheme errors the same setup guidance.
  }
  throw new Error('請輸入 GitLab 的 HTTPS 站台網址，例如 https://gitlab.example.com。');
}

function requiredObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('GitLab 回傳的資料格式不符合預期。');
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('GitLab 回傳的資料缺少必要欄位。');
  }
  return value;
}

function requiredId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('GitLab 回傳的 ID 格式不符合預期。');
  }
  return value;
}

function requiredSha(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/i.test(value)) {
    throw new Error('GitLab 尚未提供完整的 MR 提交版本，請重新整理後再試。');
  }
  return value.toLowerCase();
}

async function getJson(baseUrl: string, token: string, path: string, signal?: AbortSignal): Promise<{
  data: unknown;
  headers: Headers;
}> {
  const timeout = AbortSignal.timeout(apiTimeout);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/v4${path}`, {
      headers: { Accept: 'application/json', 'PRIVATE-TOKEN': token },
      redirect: 'manual',
      signal: requestSignal,
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error(timeout.aborted ? 'GitLab 連線逾時，請稍後再試。' : '無法連線到 GitLab，請確認站台網址和網路。');
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(`GitLab 拒絕存取（HTTP ${response.status}），請確認 Token 有效及專案讀取權限。`);
    }
    if (response.status === 404) {
      throw new Error('GitLab 找不到資料，請確認專案、MR 或分支仍存在且有讀取權限。');
    }
    if (response.status >= 300 && response.status < 400) {
      throw new Error('GitLab 回傳重新導向，請確認站台或專案使用目前的正式網址。');
    }
    throw new Error(`GitLab 請求失敗（HTTP ${response.status}），請稍後再試。`);
  }
  try {
    return { data: await response.json(), headers: response.headers };
  } catch {
    signal?.throwIfAborted();
    throw new Error(timeout.aborted ? 'GitLab 連線逾時，請稍後再試。' : 'GitLab 回傳的資料格式不符合預期。');
  }
}

async function readUserId(baseUrl: string, token: string, signal?: AbortSignal): Promise<number> {
  const { data } = await getJson(baseUrl, token, '/user', signal);
  return requiredId(requiredObject(data).id);
}

async function readProject(baseUrl: string, project: string, token: string, signal?: AbortSignal): Promise<Project> {
  const { data } = await getJson(baseUrl, token, `/projects/${encodeURIComponent(project)}`, signal);
  const fields = requiredObject(data);
  return {
    id: requiredId(fields.id),
    path: requiredString(fields.path_with_namespace),
    cloneUrl: requiredString(fields.http_url_to_repo),
  };
}

export async function connect(baseUrl: string, project: string, token: string): Promise<Connection> {
  baseUrl = normalizeBaseUrl(baseUrl);
  project = project.trim();
  if (!project || project === '.' || project === '..') {
    throw new Error('請輸入 GitLab 專案 ID 或完整路徑，例如 group/project。');
  }
  if (!token.trim()) {
    throw new Error('請輸入 GitLab Access Token。');
  }
  const [userId, resolvedProject] = await Promise.all([
    readUserId(baseUrl, token),
    readProject(baseUrl, project, token),
  ]);
  return { baseUrl, projectId: resolvedProject.id, projectPath: resolvedProject.path, userId };
}

export async function listMergeRequests(connection: Connection, token: string, page: number, signal?: AbortSignal): Promise<{
  items: MergeRequest[];
  nextPage?: number;
}> {
  const path = `/projects/${connection.projectId}/merge_requests`;
  const query = new URLSearchParams({ state: 'opened', scope: 'all', order_by: 'updated_at', sort: 'desc', per_page: '50', page: String(page) });
  const { data, headers } = await getJson(connection.baseUrl, token, `${path}?${query}`, signal);
  if (!Array.isArray(data)) {
    throw new Error('GitLab 回傳的 MR 清單格式不符合預期。');
  }
  const items = data.map((item: unknown) => {
    const fields = requiredObject(item);
    const webUrl = new URL(requiredString(fields.web_url));
    const baseUrl = new URL(connection.baseUrl);
    const sitePath = baseUrl.pathname.replace(/\/+$/, '');
    if (webUrl.origin !== baseUrl.origin || !webUrl.pathname.startsWith(`${sitePath}/`) || webUrl.username || webUrl.password) {
      throw new Error('GitLab 回傳的 MR 網址不屬於設定的站台。');
    }
    return {
      iid: requiredId(fields.iid),
      title: requiredString(fields.title),
      sourceBranch: requiredString(fields.source_branch),
      targetBranch: requiredString(fields.target_branch),
      webUrl: webUrl.href,
    };
  });
  const next = headers.get('x-next-page');
  const nextPage = next && /^\d+$/.test(next) ? Number(next) : undefined;
  return { items, nextPage: nextPage === page + 1 ? nextPage : undefined };
}

export async function readSnapshot(connection: Connection, token: string, iid: number, signal?: AbortSignal): Promise<Snapshot> {
  const projectPath = `/projects/${connection.projectId}`;
  const { data } = await getJson(connection.baseUrl, token, `${projectPath}/merge_requests/${requiredId(iid)}`, signal);
  const mr = requiredObject(data);
  if (mr.state !== 'opened' || mr.iid !== iid || mr.target_project_id !== connection.projectId) {
    throw new Error('MR 狀態或目標專案已變更，請重新整理清單後再試。');
  }
  const targetBranch = requiredString(mr.target_branch);
  const diffRefs = mr.diff_refs == null ? undefined : requiredObject(mr.diff_refs);
  const headSha = requiredSha(diffRefs?.head_sha ?? mr.sha);
  const sourceProjectId = requiredId(mr.source_project_id);
  const { data: branchData } = await getJson(
    connection.baseUrl, token, `${projectPath}/repository/branches/${encodeURIComponent(targetBranch)}`, signal,
  );
  const baseSha = requiredSha(requiredObject(requiredObject(branchData).commit).id);
  return { baseSha, headSha, targetBranch, sourceProjectId };
}

function getCloneUrl(connection: Connection, project: Project): string {
  const url = new URL(project.cloneUrl);
  const path = project.path.split('/').map(encodeURIComponent).join('/');
  const expectedUrl = new URL(`${connection.baseUrl}/${path}.git`);
  if (project.id !== connection.projectId || project.path !== connection.projectPath || url.href !== expectedUrl.href) {
    throw new Error('GitLab 專案或下載網址已變更，請重新設定連線後再試。');
  }
  return url.href;
}

export async function prepareRepository(
  connection: Connection, token: string, iid: number, expected: Snapshot, repo: string, signal: AbortSignal,
): Promise<{ base: string; head: string }> {
  signal.throwIfAborted();
  if ((await readdir(repo)).length !== 0) {
    throw new Error('審查目錄已有內容，請重新啟動審查以建立新的目錄。');
  }
  const gitPath = await requireSupportedGit(signal);
  const [userId, project] = await Promise.all([
    readUserId(connection.baseUrl, token, signal),
    readProject(connection.baseUrl, String(connection.projectId), token, signal),
  ]);
  if (userId !== connection.userId) {
    throw new Error('GitLab Token 的帳號已變更，請重新設定連線後再試。');
  }
  const cloneUrl = getCloneUrl(connection, project);
  const targetRef = `refs/heads/${expected.targetBranch}`;
  const remoteHeadRef = `refs/merge-requests/${requiredId(iid)}/head`;
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|GCM_|SSLKEYLOGFILE$)/i.test(key)));
  const env: NodeJS.ProcessEnv = {
    ...cleanEnv,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: resolve(repo, '.git', 'symphony-global-config'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.longpaths',
    GIT_CONFIG_VALUE_0: 'true',
  };

  const git = async (args: string[], errorMessage: string): Promise<string> => {
    try {
      const { stdout } = await execGit(gitPath, args, {
        cwd: repo, env, signal, timeout: 15_000, windowsHide: true,
      });
      return stdout.trim();
    } catch {
      signal.throwIfAborted();
      throw new Error(errorMessage);
    }
  };

  await git(['check-ref-format', targetRef], 'MR 的目標分支名稱無效，請重新整理後再試。');
  await git(['init', '--initial-branch=symphony-job', '--template='], '無法初始化審查目錄，請確認已安裝 Git。');
  const tlsOptions = await gitTlsOptions(gitPath, repo, cloneUrl, cleanEnv, signal);
  const basic = Buffer.from(`oauth2:${token}`, 'utf8').toString('base64');
  const fetchOptions = [['core.longpaths', 'true'], ...tlsOptions, [`http.${cloneUrl}.extraHeader`, `Authorization: Basic ${basic}`]];
  const fetchEnv: NodeJS.ProcessEnv = { ...env, LC_ALL: 'C', GIT_CONFIG_COUNT: String(fetchOptions.length) };
  for (const [index, [key, value]] of fetchOptions.entries()) {
    fetchEnv[`GIT_CONFIG_KEY_${index}`] = key;
    fetchEnv[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  await fetchRefs(gitPath, [
    '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true', '-c', 'credential.helper=',
    '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
    'fetch', '--atomic', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--no-auto-maintenance',
    '--', cloneUrl, `${targetRef}:${baseRef}`, `${remoteHeadRef}:${headRef}`,
  ], repo, fetchEnv, signal, cloneUrl);

  const stale = 'MR 或目標分支已更新，請重新整理清單後再試。';
  const [baseSha, headSha, current] = await Promise.all([
    git(['rev-parse', '--verify', `${baseRef}^{commit}`], stale),
    git(['rev-parse', '--verify', `${headRef}^{commit}`], stale),
    readSnapshot(connection, token, iid, signal),
  ]);
  if (baseSha !== expected.baseSha || headSha !== expected.headSha
    || current.baseSha !== baseSha || current.headSha !== headSha
    || current.targetBranch !== expected.targetBranch || current.sourceProjectId !== expected.sourceProjectId) {
    throw new Error(stale);
  }
  await git(['symbolic-ref', 'HEAD', headRef], '無法設定審查版本，請重新啟動審查。');
  return { base: baseRef, head: headRef };
}
