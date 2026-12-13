const { performance } = require("node:perf_hooks");
const { GitLab } = require("../dist/gitlab");

async function measure(count, rateLimit = false) {
  const origin = "https://gitlab.example.test/";
  const projects = Array.from({ length: count }, (_, i) => ({
    id: i + 1, path_with_namespace: "group/repo" + i, default_branch: "main", namespace: { full_path: "group" },
    http_url_to_repo: origin + "group/repo" + i + ".git",
  }));
  let requests = 0, active = 0, peak = 0, throttled = 0;
  const start = performance.now();
  const initial = process.memoryUsage().heapUsed;
  let maxHeap = initial;
  const client = new GitLab(origin, "fixture-token", undefined, async (url) => {
    requests++;
    peak = Math.max(peak, ++active);
    maxHeap = Math.max(maxHeap, process.memoryUsage().heapUsed);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    const project = /projects\/(\d+)\/issues$/.exec(url.pathname);
    const limited = rateLimit && project?.[1] === "1";
    if (limited) { throttled++; }
    const data = project ? [] : url.pathname.endsWith("/projects") ? projects : { id: 1, full_path: "group" };
    return { status: limited ? 429 : 200, headers: { "x-next-page": "", "retry-after": "3" }, body: JSON.stringify(data) };
  });
  try {
    const snapshot = await client.snapshot(1, 3, AbortSignal.timeout(30_000));
    if (rateLimit || snapshot.projects.size !== count) { throw new Error("Unexpected sync result"); }
  } catch (error) {
    if (!rateLimit || error.status !== 429 || error.retryAfter !== 3000) { throw error; }
  }
  return { projects: count, ms: Math.round(performance.now() - start), requests, peak, throttled,
    sampledHeapGrowthKiB: Math.round((maxHeap - initial) / 1024) };
}

if (require.main === module) {
  (async () => {
    for (const count of [10, 50, 100]) { console.log(await measure(count)); }
    console.log(await measure(100, true));
  })().catch((error) => { console.error(error); process.exitCode = 1; });
}
module.exports = { measure };
