import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, writeFile, link, unlink, readdir } from "node:fs/promises";
import path from "node:path";
import type { Controller } from "./controller";
import { within, type Checkout } from "./git";
import { decode, encode, maxText, preview, type CodePage, type Decoded } from "./encoding";
import { shellPath, utf8Setup } from "./agent";
import { library } from "./workflow";
import { ids } from "./tasks";

export async function safePath(root: string, relative: string, createParents = false) {
  const parts = relative.split("/");
  if (
    parts.some(
      (s) =>
        !s ||
        s === "." ||
        s === ".." ||
        /[\\:\0<>|"?*]|[. ]$/.test(s) ||
        /^\.git$/i.test(s) ||
        /^(aux|prn|nul|con|com\d|lpt\d)(\.|$)/i.test(s),
    )
  )
    throw new Error("請使用工作目錄內的相對路徑。");
  if (path.relative(root, await realpath(root))) throw new Error("工作目錄已變動。");
  let p = root;
  for (const [i, part] of parts.entries()) {
    p = path.join(p, part);
    if (!within(root, p)) throw new Error("超出工作目錄。");
    if (createParents && i < parts.length - 1)
      await mkdir(p).catch((e) => {
        if (e.code !== "EEXIST") throw e;
      });
    const stat = await lstat(p).catch((e) => {
      if (e.code !== "ENOENT") throw e;
      return undefined;
    });
    if (!stat && i === parts.length - 1) return p;
    if (!stat || stat.isSymbolicLink() || !within(root, await realpath(p)) || (stat.isFile() && stat.nlink > 1))
      throw new Error("無法開啟連結、缺少的資料夾或外部檔案。");
  }
  return p;
}
interface OpenFile {
  key: string;
  session: string;
  work: Checkout;
  file: string;
  source: Buffer;
  format: Decoded;
  mtime: number;
  confirm: boolean;
}
const scheme = "symphony-edit";
export const encodings: CodePage[] = ["utf8", "utf16le", "utf16be", "cp950"];
export async function chooseEncoding(title: string) {
  return vscode.window.showQuickPick(encodings, { title }) as Thenable<CodePage | undefined>;
}
export class TaskEditor implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly files = new Map<string, OpenFile>();
  private readonly snapshots = new Map<string, string>();
  private readonly updates = new vscode.EventEmitter<vscode.Uri>();
  private readonly watches = new Map<string, NodeJS.Timeout>();
  private readonly writing = new Set<string>();
  private readonly terminals = new Map<vscode.Terminal, string>();
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;
  private readonly subscriptions: vscode.Disposable[] = [];
  constructor(private readonly app: Controller) {
    this.subscriptions.push(
      vscode.workspace.registerFileSystemProvider(scheme, this, { isCaseSensitive: true }),
      vscode.workspace.registerTextDocumentContentProvider("symphony-file", {
        onDidChange: this.updates.event,
        provideTextDocumentContent: (u) => this.snapshots.get(u.authority) ?? "",
      }),
      vscode.window.onDidCloseTerminal((t) => this.terminals.delete(t)),
      vscode.workspace.onDidCloseTextDocument((d) => {
        if (d.uri.scheme === "symphony-file") {
          const id = d.uri.authority;
          this.snapshots.delete(id);
          clearInterval(this.watches.get(id));
          this.watches.delete(id);
        }
        if (d.uri.scheme === scheme) this.files.delete(d.uri.authority);
      }),
    );
    app.tasks.inUse = (cwd) =>
      this.writing.has(cwd) ||
      [...this.terminals.values()].includes(cwd) ||
      vscode.workspace.textDocuments.some(
        (d) =>
          d.isDirty &&
          ((d.uri.scheme === "file" && within(cwd, d.uri.fsPath)) ||
            (d.uri.scheme === scheme && this.files.get(d.uri.authority)?.work.path === cwd)),
      );
  }
  dispose() {
    for (const s of this.subscriptions) s.dispose();
    for (const timer of this.watches.values()) clearInterval(timer);
    this.updates.dispose();
    this.changed.dispose();
  }
  watch() {
    return new vscode.Disposable(() => {});
  }
  readDirectory(): never {
    throw vscode.FileSystemError.NoPermissions();
  }
  createDirectory(): never {
    throw vscode.FileSystemError.NoPermissions();
  }
  delete(): never {
    throw vscode.FileSystemError.NoPermissions();
  }
  rename(): never {
    throw vscode.FileSystemError.NoPermissions();
  }
  private file(uri: vscode.Uri) {
    const e = this.files.get(uri.authority);
    if (!e || uri.path !== "/" + e.file || uri.scheme !== scheme) throw vscode.FileSystemError.FileNotFound();
    return e;
  }
  stat(uri: vscode.Uri) {
    const e = this.file(uri);
    return { type: vscode.FileType.File, ctime: 0, mtime: e.mtime, size: e.source.length };
  }
  readFile(uri: vscode.Uri) {
    return Buffer.from(this.file(uri).format.text, "utf8");
  }
  async writeFile(uri: vscode.Uri, bytes: Uint8Array) {
    const entry = this.file(uri);
    const text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
    await this.persist(entry, text, entry.format.encoding, entry.format.bom);
    this.changed.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }
  private async bound(key: string, edit = false, id?: string) {
    const s = this.app.workspace(),
      r = s.records[key];
    if (
      (id && s.id !== id) ||
      !r?.checkout ||
      r.cleaned ||
      r.deleting ||
      (edit && (r.job.phase !== "editing" || !s.snapshot?.issues.get(key)?.ready || s.busyIssues.has(key)))
    )
      throw new Error("請先接手目前任務。");
    const work = await s.git.existing(ids(key), r.checkout);
    if (!work || this.app.workspace() !== s || s.records[key] !== r) throw new Error("任務已變更，請重新選擇。");
    return { s, work };
  }
  private async persist(entry: OpenFile, text: string, page: CodePage, bom: boolean) {
    if (entry.format.eol === "CR") text = text.replace(/\r\n|\n/g, "\r");
    const data = encode(text, page, bom);
    if (entry.confirm || entry.format.eol === "混合") {
      const ok = await vscode.window.showWarningMessage(
        entry.confirm ? "確認舊檔的 Big5 編碼與文字？" : "儲存將統一混合換行，確定繼續？",
        { modal: true, detail: entry.file + " · " + page + " · " + entry.format.eol },
        "確認並儲存",
      );
      if (!ok) throw new Error("已取消儲存。");
    }
    const { work } = await this.bound(entry.key, true, entry.session);
    const file = await safePath(work.path, entry.file);
    if (entry.work.id !== work.id || !entry.source.equals(await readFile(file)))
      throw new Error("檔案或工作目錄已變更，請先核對磁碟中的版本。");
    const next = decode(data, false, page);
    if (!next) throw new Error("檔案過大或編碼不符。");
    if (this.writing.has(work.path)) throw new Error("檔案正在儲存，請稍後再試。");
    this.writing.add(work.path);
    try {
      await this.bound(entry.key, true, entry.session);
      if ((await safePath(work.path, entry.file)) !== file || !entry.source.equals(await readFile(file)))
        throw new Error("儲存期間檔案已改變。");
      await writeFile(file, data);
    } finally {
      this.writing.delete(work.path);
    }
    Object.assign(entry, { format: next, source: data, mtime: Date.now(), confirm: false });
  }
  async convert() {
    const doc = vscode.window.activeTextEditor?.document;
    if (!doc || doc.uri.scheme !== scheme) throw new Error("請由 Symphony 檔案清單開啟文字檔。");
    const entry = this.file(doc.uri);
    const encoding = await vscode.window.showQuickPick(["UTF-8", "UTF-8 BOM"], { title: "另以 UTF-8 儲存目前內容" });
    if (
      !encoding ||
      (await vscode.window.showWarningMessage("確定轉換 " + entry.file + " 的編碼？", { modal: true }, "轉檔")) !==
        "轉檔"
    )
      return;
    await this.persist(entry, doc.getText(), "utf8", encoding.endsWith("BOM"));
    if (doc.isDirty) await doc.save();
    this.changed.fire([{ type: vscode.FileChangeType.Changed, uri: doc.uri }]);
  }
  async open(key: string, filename?: string, choose = false) {
    const { s, work } = await this.bound(key);
    let name = filename;
    let prefix = "";
    while (!name) {
      const files = await readdir(prefix ? await safePath(work.path, prefix) : work.path, { withFileTypes: true });
      const items = files
        .filter((f) => !f.isSymbolicLink() && f.name.toLowerCase() !== ".git")
        .map((f) => ({
          name: f.name,
          folder: f.isDirectory(),
          label: (f.isDirectory() ? "$(folder) " : "$(file) ") + f.name,
        }))
        .sort((a, b) => Number(b.folder) - Number(a.folder) || a.label.localeCompare(b.label));
      if (prefix) items.unshift({ name: "..", folder: true, label: "$(arrow-up) 上一層" });
      const pick = await vscode.window.showQuickPick(items, { title: key + " · " + (prefix || "檔案總管") });
      if (!pick) return;
      if (pick.name === "..") prefix = prefix.split("/").slice(0, -1).join("/");
      else {
        const next = prefix ? prefix + "/" + pick.name : pick.name;
        if (pick.folder) prefix = next;
        else name = next;
      }
    }
    const file = await safePath(work.path, name);
    const info = await lstat(file);
    if (!info.isFile() || info.size > maxText) throw new Error("僅支援 4 MiB 以下的文字檔。");
    const bytes = await readFile(file);
    const page = choose ? await chooseEncoding("選擇檔案編碼") : undefined;
    if (choose && !page) return;
    const format = decode(bytes, s.prefs.projects[ids(key).projectId]?.big5, page);
    if (!format) throw new Error("無法解碼，請嘗試「指定編碼開啟」。");
    const edit = s.records[key]?.job.phase === "editing";
    await this.bound(key, edit, s.id);
    if (!edit)
      return vscode.window.showTextDocument(await vscode.workspace.openTextDocument(this.virtual(name, format.text)));
    const authority = randomUUID();
    this.files.set(authority, {
      key,
      session: s.id,
      file: name,
      work,
      source: bytes,
      format,
      mtime: info.mtimeMs,
      confirm: format.encoding === "cp950",
    });
    await vscode.window.showTextDocument(
      await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme, authority, path: "/" + name }), {
        encoding: "utf8",
      }),
      { preview: false },
    );
    vscode.window.setStatusBarMessage(`Symphony · ${format.encoding} ${format.bom ? "BOM" : ""} · ${format.eol}`, 8000);
  }
  async newFile(key: string, move = false) {
    const { s, work } = await this.bound(key, true);
    const old = move ? await vscode.window.showInputBox({ title: "原檔案相對路徑" }) : undefined;
    if (move && !old) return;
    const name = await vscode.window.showInputBox({ title: "新檔案相對路徑", placeHolder: "src/example.ts" });
    if (!name) return;
    await this.bound(key, true, s.id);
    const file = await safePath(work.path, name, true);
    if (old) {
      if (this.app.tasks.inUse(work.path)) throw new Error("請先儲存並關閉任務終端機。");
      const source = await safePath(work.path, old);
      if (!(await lstat(source)).isFile()) throw new Error("僅可重新命名檔案。");
      await link(source, file);
      await unlink(source);
    } else await writeFile(file, "", { flag: "wx" });
    await this.open(key, name);
  }
  async terminal(key: string) {
    const { work } = await this.bound(key, true);
    const shell = await shellPath();
    const t = vscode.window.createTerminal({
      name: "Symphony " + key,
      cwd: work.path,
      shellPath: shell,
      shellArgs: ["-NoLogo", "-NoProfile", "-NoExit", "-Command", utf8Setup],
      isTransient: true,
    });
    this.terminals.set(t, work.path);
    t.show();
  }
  virtual(name: string, content: string) {
    const authority = randomUUID();
    this.snapshots.set(authority, content);
    return vscode.Uri.from({ scheme: "symphony-file", authority, path: "/" + name });
  }
  async changes(key: string, choose = false) {
    const { s, work } = await this.bound(key);
    const signal = s.lifetime.signal;
    const list = async () =>
      (await s.git.run(work.path, ["status", "--porcelain=v1", "--no-renames", "-z", "--untracked-files=all"], signal))
        .toString()
        .split("\0")
        .filter(Boolean)
        .map((line) => ({ label: line.slice(3), description: line.slice(0, 2) }));
    const picker = vscode.window.createQuickPick<{ label: string; description: string }>();
    picker.title = key + " · 工作目錄變更（每 5 秒更新）";
    let loading = false;
    const update = async () => {
      if (loading) return;
      loading = true;
      try {
        await this.bound(key, false, s.id);
        const rows = await list();
        picker.items = rows;
        picker.placeholder = rows.length ? "選擇檔案，比對 HEAD 與磁碟內容" : "沒有變更";
      } finally {
        loading = false;
      }
    };
    await update();
    const timer = setInterval(() => void update().catch(() => picker.hide()), 5000);
    const item = await new Promise<(typeof picker.items)[number] | undefined>((resolve) => {
      picker.onDidAccept(() => resolve(picker.activeItems[0]));
      picker.onDidHide(() => resolve(undefined));
      picker.show();
    }).finally(() => {
      clearInterval(timer);
      picker.dispose();
    });
    if (!item) return;
    const left = choose ? await chooseEncoding("左側編碼") : undefined,
      right = choose ? await chooseEncoding("右側編碼") : undefined;
    if (choose && (!left || !right)) return;
    const big = s.prefs.projects[ids(key).projectId]?.big5;
    const read = async () => {
      const current = await this.bound(key, false, s.id);
      if (current.work.id !== work.id) throw new Error("工作目錄已更換。");
      const head = (await s.git.run(work.path, ["rev-parse", "HEAD"], signal)).toString().trim();
      const before = /A|\?/.test(item.description) ? Buffer.alloc(0) : await s.git.blob(work, head, item.label, signal);
      const content = async () => {
        if (item.description.includes("D") && !item.description.startsWith("D")) return "";
        const f = await safePath(work.path, item.label);
        const stat = await lstat(f).catch((e) => {
          if (e.code === "ENOENT") return undefined;
          throw e;
        });
        if (!stat) return "";
        if (!stat.isFile() || stat.size > maxText) return "無法顯示此項目或超過 4 MiB。";
        return preview(await readFile(f), big, right);
      };
      return [preview(before, big, left), await content()] as const;
    };
    const [a, b] = await read();
    const from = this.virtual(item.label, a),
      to = this.virtual(item.label, b);
    const updateSide = (uri: vscode.Uri, text: string) => {
      const id = uri.authority;
      if (this.snapshots.has(id) && this.snapshots.get(id) !== text) {
        this.snapshots.set(id, text);
        this.updates.fire(uri);
      }
    };
    await vscode.commands.executeCommand("vscode.diff", from, to, item.label + " · 工作目錄（非審查）");
    const tick = async () => {
      if (loading || !vscode.window.visibleTextEditors.some((e) => e.document.uri.toString() === to.toString())) return;
      loading = true;
      try {
        const pair = await read();
        updateSide(from, pair[0]);
        updateSide(to, pair[1]);
      } catch {
        updateSide(to, "無法更新工作目錄，請重新開啟差異。");
        clearInterval(this.watches.get(to.authority));
        this.watches.delete(to.authority);
      } finally {
        loading = false;
      }
    };
    if (this.snapshots.has(to.authority))
      this.watches.set(
        to.authority,
        setInterval(() => void tick(), 5000),
      );
  }
  async history(key: string) {
    const { s, work } = await this.bound(key);
    const revisions = s.records[key]?.history ?? [];
    const chosen = await vscode.window.showQuickPick(
      revisions.map((review) => ({ label: review.sha, description: review.target, review })),
      { title: "歷史審查版本" },
    );
    if (!chosen) return;
    const signal = s.lifetime.signal,
      review = chosen.review;
    const files = await s.git.changes(work, review, signal);
    const file = await vscode.window.showQuickPick(
      files.map((f) => ({ label: f.path, description: f.status })),
      { title: "歷史變更" },
    );
    if (!file) return;
    const read = async (sha: string, missing: boolean) =>
      this.virtual(
        file.label,
        missing
          ? ""
          : preview(await s.git.blob(work, sha, file.label, signal), s.prefs.projects[ids(key).projectId]?.big5),
      );
    await vscode.commands.executeCommand(
      "vscode.diff",
      await read(review.baseSha, file.description === "A"),
      await read(review.sha, file.description === "D"),
      file.label + " · 歷史版",
    );
  }
  async exportTemplate(key: string) {
    const { s, work } = await this.bound(key, true),
      rev = s.settingsRevision;
    const picked = await vscode.window.showQuickPick(
      library(s.prefs).map((doc) => ({ label: doc.name, description: doc.kind, doc })),
      { title: "從範本寫入專案" },
    );
    if (!picked) return;
    const { doc } = picked;
    const relative = doc.kind === "workflow" ? "WORKFLOW.md" : ".agents/skills/" + doc.name + "/SKILL.md";
    const read = async () => {
      let p = work.path;
      for (const part of relative.split("/")) {
        p = path.join(p, part);
        if (
          !(await lstat(p).then(
            () => true,
            (e) => {
              if (e.code === "ENOENT") return false;
              throw e;
            },
          ))
        )
          return null;
        await safePath(work.path, path.relative(work.path, p).split(path.sep).join("/"));
      }
      return readFile(p);
    };
    const original = await read();
    await vscode.commands.executeCommand(
      "vscode.diff",
      this.virtual(relative, original ? preview(original) : ""),
      this.virtual(relative, doc.text),
      relative + " · 寫入預覽",
    );
    if (
      (await vscode.window.showWarningMessage("確認寫入 " + relative + "？", { modal: true }, "確認寫入專案")) !==
      "確認寫入專案"
    )
      return;
    await this.bound(key, true, s.id);
    if (
      rev !== s.settingsRevision ||
      this.app.tasks.inUse(work.path) ||
      Buffer.compare(original ?? Buffer.alloc(0), (await read()) ?? Buffer.alloc(0))
    )
      throw new Error("設定或內容已改變，請重新預覽。");
    const target = await safePath(work.path, relative, true);
    if (!original) await writeFile(target, doc.text, { flag: "wx" });
    else {
      const temp = target + "." + randomUUID() + ".tmp";
      await writeFile(temp, doc.text, { flag: "wx" });
      try {
        await this.bound(key, true, s.id);
        if (!original.equals((await read()) ?? Buffer.alloc(0)) || s.settingsRevision !== rev)
          throw new Error("檔案或範本已更新。");
        await rename(temp, target);
      } finally {
        await unlink(temp).catch(() => {});
      }
    }
  }
}
