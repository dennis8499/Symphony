const { execFileSync } = require("node:child_process");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const assert = require("node:assert/strict");

async function main() {
  const chrome = process.env.SYMPHONY_CHROME_EXE || (process.platform === "win32"
    ? path.join(process.env.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe") : "chromium");
  const page = pathToFileURL(path.resolve(__dirname, "../test/dashboard.fixture.html"));
  for (const [width, theme, extra] of [[1024, "light", ""], [320, "dark", "&retry"], [240, "contrast", "&retry&highContrast"], [640, "zoom", "&zoom"]]) {
    const dir = await mkdtemp(path.join(tmpdir(), "symphony-dashboard-"));
    try {
      const args = ["--headless", "--disable-background-networking", "--disable-sync", "--no-first-run", "--no-default-browser-check", "--timeout=10000",
        "--user-data-dir=" + dir, "--window-size=" + width + ",900", "--virtual-time-budget=3000", "--dump-dom"];
      if (theme === "dark") { args.push("--force-dark-mode"); }
      const html = execFileSync(chrome, [...args, page.href + "?probe&xss" + extra],
        { encoding: "utf8", windowsHide: true, timeout: 45_000, stdio: ["ignore", "pipe", "pipe"] });
      const body = html.match(/<body[^>]*>/)?.[0] ?? "";
      console.log(width, theme, body);
      assert.match(body, /data-probed="true"/);
      assert.match(body, /data-paging="true"/);
      assert.match(body, /data-root="true"/);
      assert.match(body, /data-overflow="false"/);
      assert.match(body, /data-xss="clean"/);
      if (extra.includes("retry")) {
        assert.ok(html.includes('class="current-indicator">執行中<'));
        assert.match(body, /data-retry="true"/);
      }
      const studio = pathToFileURL(path.resolve(__dirname, "../test/studio.fixture.html"));
      const ui=execFileSync(chrome,[...args,studio.href+"?probe"+extra],
        {encoding:"utf8",windowsHide:true,timeout:45000,stdio:["ignore","pipe","pipe"]});
      const result=ui.match(/<body[^>]*>/)?.[0]??"";
      console.log(width,theme,result);
      assert.doesNotMatch(result,/data-error/);
      assert.match(result,/data-studio="passed"/);
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 4 }); }
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
