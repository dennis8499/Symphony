// Optional, disposable local GitLab CE fixture. Never connect this harness to a shared server.
const { execFileSync, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { mkdtemp, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { createServer } = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");

function docker(...args) {
  return execFileSync("docker", args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000 }).trim();
}

async function loopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function main() {
  const host = process.env.DOCKER_HOST || docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}");
  if (!/^(npipe|unix):/.test(host)) { throw new Error("Use a local Docker engine."); }
  const name = "symphony-test-" + randomUUID();
  const port = await loopbackPort();
  const url = "https://127.0.0.1:" + port;
  const config = [
    "external_url '" + url + "'", "letsencrypt['enable'] = false",
    "nginx['ssl_certificate'] = '/etc/gitlab/fixture.crt'", "nginx['ssl_certificate_key'] = '/etc/gitlab/fixture.key'",
    "prometheus_monitoring['enable'] = false", "gitlab_rails['usage_ping_enabled'] = false",
    "puma['worker_processes'] = 2", "sidekiq['concurrency'] = 5",
  ].join("; ");
  const dir = await mkdtemp(path.join(tmpdir(), "symphony-disposable-"));
  let id;
  try {
    id = docker("run", "--detach", "--pull=never", "--name", name, "--hostname", "symphony.test",
      "--shm-size", "256m", "--publish", "127.0.0.1:" + port + ":" + port, "--env", "GITLAB_OMNIBUS_CONFIG=" + config,
      "gitlab/gitlab-ce:16.11.10-ce.0");
    if (!/^[a-f0-9]{64}$/.test(id)) { throw new Error("Unexpected Docker response."); }
    console.log("Preparing disposable GitLab CE fixture on loopback.");
    docker("exec", id, "/opt/gitlab/embedded/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", "/etc/gitlab/fixture.key", "-out", "/etc/gitlab/fixture.crt");
    const ca = path.join(dir, "fixture.crt");
    const admin = path.join(dir, "admin");
    await writeFile(ca, docker("exec", id, "cat", "/etc/gitlab/fixture.crt") + "\n", { flag: "wx" });
    for (let attempt = 0; ; attempt++) {
      if (attempt >= 120) { throw new Error("GitLab readiness timed out."); }
      try {
        docker("exec", id, "curl", "--cacert", "/etc/gitlab/fixture.crt", "--max-time", "5", "-fsS", url + "/-/readiness");
        break;
      } catch {
        if (docker("inspect", "--format", "{{.State.Running}}", id) !== "true") { throw new Error("GitLab stopped during startup."); }
        await delay(5000);
      }
    }
    console.log("GitLab is ready. Running isolated developer and reporter scenarios.");
    const provision = "u=User.find_by_username!('root'); t=u.personal_access_tokens.create!(name:'fixture',scopes:[:api],expires_at:Date.tomorrow); puts t.token";
    const token = docker("exec", id, "gitlab-rails", "runner", provision).split(/\r?\n/).at(-1);
    if (!/^glpat-[\w-]+$/.test(token)) { throw new Error("Unable to initialize the temporary test user."); }
    await writeFile(admin, token, { flag: "wx", mode: 0o600 });
    const result = spawnSync(process.execPath, ["--test", "test/gitlab.live.test.cjs"], { windowsHide: true, stdio: "inherit",
      timeout: 270_000, env: { ...process.env, SYMPHONY_GITLAB_TEST_URL: url + "/", SYMPHONY_GITLAB_TEST_CA_FILE: ca,
        SYMPHONY_GITLAB_TEST_ADMIN_FILE: admin } });
    if (result.status !== 0) { process.exitCode = 1; }
  } finally {
    try {
      if (id && /^[a-f0-9]{64}$/.test(id)) {
        try {
          if (docker("inspect", "--format", "{{.State.Running}}", id) === "true") docker("stop", "--time", "15", id);
          else {
            const failures=docker("logs", "--tail", "160", id).split(/\r?\n/).filter(line=>/ERROR|FATAL|Exception|failed|timed out/i.test(line)&&!/key|pass|token|secret|credential|private/i.test(line));
            console.error(failures.slice(-10).map(line=>line.slice(0,240)).join("\n"));
          }
        } finally {
          if (docker("inspect","--format","{{.Name}}",id) === "/"+name) docker("rm","--volumes",id);
        }
        console.log("Stopped disposable GitLab fixture.");
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
