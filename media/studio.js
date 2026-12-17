(() => {
  "use strict";
  const api = acquireVsCodeApi(),
    root = document.getElementById("root"),
    notice = document.getElementById("notice");
  let task,
    settings,
    tab = "general",
    scope = 0,
    report,
    content,
    result,
    input,
    feed,
    meta,
    ops,
    reply,
    sendButton,
    empty,
    timer,
    footer;
  const el = (tag, cls = "", text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const post = (type, data = {}) => api.postMessage({ type, ...data });
  const button = (text, fn, cls = "") => {
    const b = el("button", cls, text);
    b.type = "button";
    b.onclick = fn;
    return b;
  };
  const row = (...children) => {
    const r = el("div", "bar");
    r.append(...children);
    return r;
  };
  const group = (...children) => {
    const g = el("div", "grid");
    g.append(...children);
    return g;
  };
  const label = (name, control) => {
    const l = el("label", "field");
    l.append(el("span", "", name), control);
    return l;
  };
  const field = (name, value, change, kind = "text", rows = 5) => {
    const e = el(kind === "area" ? "textarea" : "input");
    if (kind === "area") {
      e.rows = rows;
      e.className = "code";
      e.spellcheck = false;
    } else e.type = kind;
    e.value = value ?? "";
    e.oninput = () => change(kind === "number" ? Number(e.value) : e.value);
    return label(name, e);
  };
  function select(title, options, value, change) {
    const e = el("select");
    for (const option of options) {
      const [id, text] = Array.isArray(option) ? option : [option, option];
      const o = el("option", "", text);
      o.value = id;
      e.append(o);
    }
    e.value = value ?? "";
    e.onchange = () => change(e.value);
    return label(title, e);
  }
  const check = (name, value, change) => {
    const l = el("label", "check"),
      box = el("input");
    box.type = "checkbox";
    box.checked = value;
    box.onchange = () => change(box.checked);
    l.append(box, document.createTextNode(name));
    return l;
  };
  const msg = (text, error = false) => {
    notice.textContent = text;
    notice.className = error ? "error" : "";
    clearTimeout(timer);
    timer = setTimeout(() => (notice.textContent = ""), error ? 11000 : 5000);
  };
  const part = (title, help) => {
    const s = el("section");
    s.append(el("h2", "", title));
    if (help) s.append(el("p", "", help));
    content.append(s);
    return s;
  };
  const actionNames = {
    dispatch: "啟動 Codex",
    interrupt: "中斷",
    takeOver: "接手編輯",
    capture: "建立審查",
    deleteTask: "刪除本機任務",
    restoreTask: "重建工作目錄",
    history: "歷史版本",
    browse: "檔案總管",
    encoding: "指定編碼開啟",
    changes: "工作目錄變更",
    changeEncoding: "指定編碼比較",
    new: "建立檔案",
    rename: "重新命名",
    terminal: "終端機",
    export: "從範本寫入專案",
    openWorkspace: "新視窗開啟",
    openIssue: "GitLab Issue",
    markReady: "標記待派送",
    unmarkReady: "移除待派送標籤",
    review: "審查變更",
    reviewEncoding: "指定編碼審查",
    publish: "發布摘要",
    openMr: "開啟 MR",
    reconcile: "核對發布",
    mrFields: "編輯 MR 資料",
  };
  const labels = {
    assistant: "Codex",
    delta: "Codex",
    user: "你",
    status: "狀態",
    command: "命令",
    files: "檔案",
    output: "輸出",
    tool: "工具",
  };
  function send() {
    if (!task?.canSend || !input.value.trim() || sendButton.disabled) return;
    sendButton.disabled = true;
    post("send", { text: input.value, revision: task.revision });
  }
  function drawTask(data) {
    const first = !task;
    const scroll = first || document.documentElement.scrollHeight - window.scrollY - window.innerHeight < 90;
    const focused = document.activeElement?.dataset?.action;
    if (first) {
      root.replaceChildren();
      root.id = "conversation";
      meta = el("header");
      ops = el("div");
      feed = el("div", "feed");
      feed.setAttribute("aria-label", "活動紀錄");
      const composer = el("div", "composer");
      reply = el("div");
      input = el("textarea");
      input.setAttribute("aria-label", "輸入給 Codex 的指示");
      input.maxLength = 32000;
      input.rows = 3;
      input.onkeydown = (e) => {
        if (!e.isComposing && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          send();
        }
      };
      sendButton = button("傳送", send, "primary");
      footer = row(sendButton, el("small", "", "Ctrl + Enter 送出"));
      composer.append(reply, input, footer);
      root.append(meta, ops, feed, composer);
    }
    task = data;
    const title = el("div", "end");
    title.append(
      el("strong", "kicker", data.project + "  /  #" + data.key.split(":")[1]),
      el("span", "status", data.status),
    );
    const details = el("div", "meta");
    const elapsed = data.active && data.started ? Math.floor((Date.now() - data.started) / 1000) + " 秒" : "";
    for (const t of [
      data.branch || "尚未建立分支",
      "→ " + (data.target || "預設分支"),
      data.label,
      elapsed,
      data.tokens.toLocaleString() + " tokens",
      data.review?.slice(0, 10),
    ])
      if (t) details.append(el("span", "", t));
    meta.replaceChildren(title, el("h1", "", data.title), details);
    if (data.dir) meta.append(el("code", "muted", data.dir));
    if (data.detail) meta.append(el("div", "banner", data.detail));
    const main = row(),
      more = el("details"),
      others = row();
    const expanded = ops.querySelector("details")?.open;
    more.append(el("summary", "", "更多操作"), others);
    more.open = expanded;
    for (const action of [
      "interrupt",
      "capture",
      "review",
      "publish",
      "reconcile",
      "takeOver",
      "dispatch",
      "browse",
      "changes",
      "terminal",
      "markReady",
      "restoreTask",
      ...Object.keys(actionNames).filter(
        (k) =>
          ![
            "interrupt",
            "capture",
            "review",
            "publish",
            "reconcile",
            "takeOver",
            "dispatch",
            "browse",
            "changes",
            "terminal",
            "markReady",
            "restoreTask",
          ].includes(k),
      ),
    ]) {
      if (!data.actions.includes(action)) continue;
      const b = button(
        actionNames[action],
        () => post("command", { action, revision: task.revision }),
        action === "deleteTask" ? "danger" : main.childElementCount === 0 ? "primary" : "",
      );
      b.dataset.action = action;
      (main.childElementCount < 6 && action !== "deleteTask" ? main : others).append(b);
    }
    ops.replaceChildren(main);
    if (others.childElementCount) ops.append(more);
    if (focused) ops.querySelector('[data-action="' + focused + '"]')?.focus({ preventScroll: true });
    if (first || data.messages.length) {
      if (!data.messages.length) {
        empty = el("div", "empty");
        empty.append(
          el("h2", "", "從這張 Issue 開始"),
          el("p", "", "選擇目標分支或在下方加入指示。執行紀錄與回覆會顯示在這裡。"),
        );
        feed.append(empty);
      } else {
        empty?.remove();
        for (const [i, m] of data.messages.entries()) {
          let node = feed.children[i];
          if (!node || node.dataset.time !== String(m.at) || node.dataset.kind !== m.kind) {
            const box = el("article", "msg " + m.kind);
            box.dataset.time = m.at;
            box.dataset.kind = m.kind;
            box.append(
              el("strong", "", labels[m.kind] || m.kind),
              el("small", "", new Date(m.at).toLocaleTimeString()),
              el("div", "body", m.text),
            );
            if (node) node.replaceWith(box);
            else feed.append(box);
          } else if (node.lastChild.textContent !== m.text) node.lastChild.textContent = m.text;
        }
        while (feed.childElementCount > data.messages.length) feed.lastChild.remove();
      }
    }
    if (reply.dataset.id !== (data.waiting?.id || "")) {
      reply.replaceChildren();
      reply.dataset.id = data.waiting?.id || "";
      if (data.waiting) {
        const b = button(
          "檢閱並回覆",
          () => post("answer", { id: data.waiting.id, revision: task.revision }),
          "primary",
        );
        reply.append(row(el("strong", "", data.waiting.title), b));
      }
    }
    if (data.draft) draft(data.draft);
    input.placeholder = data.active ? "補充執行中的指示…" : "輸入指示以啟動或延續對話…";
    sendButton.disabled = !data.canSend;
    sendButton.textContent = data.active ? "補充指示" : "派工並送出";
    if (scroll) requestAnimationFrame(() => window.scrollTo(0, document.documentElement.scrollHeight));
  }
  function draft(text) {
    input.value += text;
    input.focus();
  }
  function config(type, more = {}) {
    post(type, { revision: settings.revision, prefs: settings.prefs, project: scope, exe: settings.exe, ...more });
  }
  const sections = {
    general: "一般",
    agent: "Codex 執行環境",
    workflow: "工作流程",
    templates: "範本與 Skills",
    rules: "派工規則",
    environment: "環境檢查",
  };
  const set = (obj, key, v) => {
    if (v === undefined || v === "") delete obj[key];
    else obj[key] = v;
  };
  function scopeSelector() {
    const all = [[0, "整個工作區"], ...settings.projects.map((p) => [p.id, p.path])];
    return select("設定範圍", all, scope, (x) => {
      scope = Number(x);
      render();
    });
  }
  function general(p) {
    const s = part("同步與排程", "輪詢設為 0 可停用定時同步。等待回覆或核准的任務仍占用並行名額。新工作區預設自動清理：MR 確認合併並超過保留天數後，僅清理沒有本機變更的 worktree；已儲存的設定不變。");
    s.append(
      group(
        ...[
          ["poll", "同步間隔（秒）"],
          ["max", "全域並行數"],
          ["perProject", "每專案並行數"],
          ["days", "合併後保留天數"],
        ].map(([k, n]) => field(n, p[k], (v) => (p[k] = v), "number")),
      ),
      check("自動清理已確認合併且沒有本機變更的 worktree", p.autoClean, (v) => (p.autoClean = v)),
    );
    const cli = part("Codex CLI", "此路徑套用到目前 VS Code 設定檔。留空時從系統環境偵測。");
    cli.append(
      field("原生執行檔", settings.exe, (v) => (settings.exe = v)),
      row(
        button("瀏覽…", () => post("exe")),
        button("重新偵測", () => {
          settings.exe = "";
          render();
        }),
      ),
    );
    const pr = part(
      "專案派工",
      "全域自動派工開關仍由側欄控制。自動任務要使用技能、腳本或完整開發權限，須另外勾選進階權限。",
    );
    pr.append(scopeSelector());
    if (!scope) {
      pr.append(el("small", "", "請先選取一個專案以變更設定。"));
      return;
    }
    const layer = (p.projects[scope] ??= {});
    pr.append(
      check("參與自動派工", layer.auto === true, (v) => (layer.auto = v)),
      check("允許自動派工使用此專案的進階權限", layer.advancedAuto, (v) => (layer.advancedAuto = v)),
      check("無 BOM 的檔案優先嘗試 Big5（CP950）", layer.big5, (v) => (layer.big5 = v)),
      field("目標分支（留空使用預設分支）", layer.target, (v) => (layer.target = v)),
      button("選擇分支…", () => config("pickBranch")),
    );
  }
  function agent(p, layer) {
    const s = part("執行模式", "未指定的欄位繼承上層。套用模式會替換本層的 Codex 覆寫。");
    const policy = (layer.policy ??= {});
    const actual = { ...settings.presets.restricted, ...p.policy, ...policy };
    const use = (mode) => {
      layer.policy = { ...settings.presets[mode] };
      render();
    };
    s.append(
      row(
        button("受限", () => use("restricted")),
        button("完整開發", () => use("development")),
        button("自訂", () => {
          policy.mode = "custom";
          render();
        }),
        button("清除此層覆寫", () => {
          delete layer.policy;
          render();
        }),
      ),
    );
    s.append(
      el(
        "p",
        "",
        actual.mode === "development"
          ? "完整開發 · 可連網和使用已設定的工具"
          : actual.mode === "restricted"
            ? "受限 · 工作目錄沙箱"
            : "自訂 · 請核對生效權限",
      ),
    );
    const models = report?.models ?? [],
      model = models.find((m) => m.id === actual.model);
    const list = [["", "繼承或跟隨本機 Codex"], ...models.map((m) => m.id), ["__custom", "自訂模型…"]];
    const custom = policy.model && !models.some((m) => m.id === policy.model);
    const onModel = (v) => {
      set(policy, "model", v === "__custom" ? " " : v);
      render();
    };
    const efforts = model?.efforts.length
      ? model.efforts
      : ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    if (policy.effort && !efforts.includes(policy.effort))
      s.append(el("p", "warning", "目前的推理強度與模型不相容，請重新選擇。"));
    s.append(
      group(
        select("模型", list, custom ? "__custom" : policy.model, onModel),
        select("推理強度", [["", "繼承"], ...efforts], policy.effort, (v) => set(policy, "effort", v)),
      ),
      row(button("重新整理模型清單", () => post("diagnose", { project: scope }))),
    );
    if (custom) s.append(field("自訂模型 ID", policy.model.trim(), (v) => set(policy, "model", v.trim())));
    const tools = part(
      "工具、沙箱與核准",
      "完整開發限工作目錄寫入。命令網路、外部服務及額外權限可能影響工作目錄以外的資源。",
    );
    tools.append(
      select(
        "核准策略",
        [
          ["", "繼承"],
          ["on-request", "依要求核准"],
          ["untrusted", "非信任操作逐次核准"],
          ["never", "禁止請求升權"],
        ],
        policy.approval,
        (v) => set(policy, "approval", v),
      ),
    );
    const toggles = {
      write: "工作目錄寫入",
      network: "命令網路",
      search: "網頁搜尋",
      mcp: "MCP",
      apps: "Apps",
      plugins: "Plugins",
      hooks: "Codex Hooks",
      agents: "子 Agent",
      permissions: "額外權限申請",
    };
    tools.append(
      group(
        ...Object.entries(toggles).map(([k, title]) =>
          select(
            title,
            [
              ["", "繼承"],
              ["1", "開啟"],
              ["0", "關閉"],
            ],
            policy[k] === undefined ? "" : policy[k] ? "1" : "0",
            (v) => {
              set(policy, k, v === "" ? undefined : v === "1");
              policy.mode = "custom";
            },
          ),
        ),
      ),
    );
    const advanced = part(
      "進階 TOML",
      "可設定 model_provider、mcp_servers、skills、plugins 等欄位。請使用環境變數名稱，切勿貼入密碼或金鑰。",
    );
    advanced.append(field("本層覆寫", policy.toml, (v) => set(policy, "toml", v), "area", 8));
  }

  const templateNames = {
    "symphony-feature": "功能開發",
    "symphony-bugfix": "錯誤修復",
    "symphony-review": "程式碼審查",
    "symphony-verify": "測試驗證",
    "symphony-blank": "空白",
  };
  const display = (d) => (templateNames[d.name] ?? d.name) + " · v" + d.version;
  let form,
    picked,
    kind = "workflow",
    copyName = "",
    labelsText = "symphony:ready\nbug",
    retry = false,
    repository = false;
  const allDocs = (p) => [...settings.builtins, ...p.templates];
  function templates(p) {
    const docs = allDocs(p).filter((d) => d.kind === kind),
      doc = docs.find((d) => d.name === picked) ?? docs[0];
    const s = part("範本庫", "內建範本為唯讀。輸入新名稱建立副本，修改正文後使用下方「儲存設定」。");
    s.append(
      group(
        select(
          "類別",
          [
            ["workflow", "工作流程"],
            ["skill", "Skills"],
          ],
          kind,
          (v) => {
            kind = v;
            picked = undefined;
            render();
          },
        ),
        select(
          "文件",
          docs.map((d) => [d.name, display(d) + (d.builtin ? " · 內建" : "")]),
          doc.name,
          (v) => {
            picked = v;
            render();
          },
        ),
      ),
    );
    if (form && form.kind === kind && form.name === doc.name && !doc.builtin) {
      const fields = form.content;
      for (const c of s.querySelectorAll("select")) c.disabled = true;
      for (const b of root.querySelectorAll("nav button,.footer button")) b.disabled = true;
      if (kind === "skill") s.append(field("技能說明", fields.description, (v) => (fields.description = v)));
      else {
        s.append(
          group(
            field("回合數上限", fields.turns, (v) => (fields.turns = v), "number"),
            field("腳本逾時（毫秒）", fields.timeout, (v) => (fields.timeout = v), "number"),
          ),
        );
        const hooks = el("details");
        hooks.append(el("summary", "", "PowerShell 腳本"));
        for (const k of ["after_create", "before_run", "after_run", "before_remove"])
          hooks.append(field(k, fields[k], (v) => (fields[k] = v), "area", 3));
        s.append(hooks);
      }
      s.append(
        field("Markdown 正文", fields.body, (v) => (fields.body = v), "area", 12),
        row(
          button(
            "套用到草稿",
            () => post("templateForm", { kind, name: doc.name, text: doc.text, values: fields }),
            "primary",
          ),
          button("取消表單修改", () => {
            form = undefined;
            render();
          }),
        ),
      );
      return;
    }
    const name = field("副本名稱（小寫英數與連字號）", copyName, (v) => (copyName = v));
    function copy() {
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(copyName) || docs.some((d) => d.name === copyName))
        return msg("名稱無效或重複。", true);
      p.templates.push({
        name: copyName,
        kind,
        text: kind === "skill" ? doc.text.replace(/^name:.*$/m, "name: " + copyName) : doc.text,
        version: 1,
      });
      picked = copyName;
      copyName = "";
      render();
    }
    s.append(name, row(button("建立副本", copy)));
    const editor = field(doc.name + " · Markdown / YAML", doc.text, (v) => (doc.text = v), "area", 16);
    editor.lastChild.readOnly = !!doc.builtin;
    s.append(editor);
    if (!doc.builtin) {
      s.append(row(button("以表單編輯", () => post("templateForm", { kind, name: doc.name, text: doc.text }))));
      const remove = button(
        "刪除此範本",
        () => {
          const references = [p.preset, ...Object.values(p.projects).map((x) => x.preset), ...p.rules].filter(Boolean);
          if (
            references.some((x) =>
              kind === "workflow" ? x.workflow === doc.name : x.skills.includes("library:" + doc.name),
            )
          )
            return msg("請先解除預設及規則綁定。", true);
          p.templates = p.templates.filter((x) => x !== doc);
          picked = undefined;
          render();
        },
        "danger",
      );
      if (kind === "workflow") {
        const variables = ["issue.identifier", "issue.title", "issue.description", "issue.labels", "attempt"];
        s.append(
          row(
            ...variables.map((v) =>
              button("＋ " + v, () => {
                const e = editor.lastChild;
                e.setRangeText("{{ " + v + " }}", e.selectionStart, e.selectionEnd, "end");
                doc.text = e.value;
                e.focus();
              }),
            ),
          ),
        );
      }
      s.append(row(remove));
    }
    if (kind === "workflow")
      s.append(
        row(
          button("預覽這份範本", () => {
            const trial = structuredClone(p);
            trial.rules = [];
            trial.preset = { workflow: doc.name, skills: [] };
            trial.projects = {};
            delete trial.workflow;
            config("simulate", { prefs: trial, labels: labelsText, retry });
          }),
        ),
      );
  }
  function binding(p, parent, title, current, assign) {
    const options = allDocs(p)
      .filter((d) => d.kind === "workflow")
      .map((d) => [d.name, display(d)]);
    parent.append(
      select(title, [["", "未指定"], ...options], current?.workflow, (v) => {
        assign(v ? { workflow: v, skills: current?.skills ?? [] } : undefined);
        render();
      }),
    );
    if (!current) return;
    const skills = allDocs(p).filter((d) => d.kind === "skill");
    parent.append(
      el("h3", "", "隨任務載入的 Skills"),
      group(
        ...skills.map((d) =>
          check(display(d), current.skills.includes("library:" + d.name), (enabled) => {
            const n = "library:" + d.name;
            current.skills = enabled ? [...current.skills, n] : current.skills.filter((x) => x !== n);
          }),
        ),
      ),
    );
    parent.append(
      field(
        "專案或已安裝的技能（每行 project:名稱 或 installed:名稱）",
        current.skills.filter((x) => !x.startsWith("library:")).join("\n"),
        (v) =>
          (current.skills = [
            ...current.skills.filter((x) => x.startsWith("library:")),
            ...v
              .split(/\r?\n/)
              .map((x) => x.trim())
              .filter(Boolean),
          ]),
        "area",
        2,
      ),
    );
  }
  function simulation() {
    const s = part("模擬派工", "依標籤與範本產生提示，預覽不會執行腳本或啟動模型回合。");
    s.append(
      field("模擬標籤", labelsText, (v) => (labelsText = v), "area", 3),
      check("模擬第一次重試", retry, (v) => (retry = v)),
      check("參考目前專案的工作目錄", repository, (v) => (repository = v)),
      button("預覽提示與腳本", () => config("simulate", { labels: labelsText, retry, repository })),
    );
  }
  function rules(p, layer) {
    const s = part("預設範本", "以第一條符合的專案規則為優先，其次使用專案預設，最後使用工作區預設。");
    binding(p, s, "工作流程", layer.preset, (b) => (layer.preset = b));
    if (scope) {
      const list = part("專案標籤規則", "依清單順序精確比對原始標籤，區分大小寫。");
      for (const rule of p.rules.filter((r) => r.project === scope)) {
        const box = el("div", "rule"),
          i = p.rules.indexOf(rule);
        const move = (delta) => {
          let j = i + delta;
          while (p.rules[j] && p.rules[j].project !== scope) j += delta;
          if (j < 0 || j >= p.rules.length) return;
          p.rules.splice(i, 1);
          p.rules.splice(j, 0, rule);
          render();
        };
        box.append(
          field("符合標籤", rule.label, (v) => (rule.label = v)),
          check("啟用", rule.enabled, (v) => (rule.enabled = v)),
        );
        binding(p, box, "工作流程", rule, (b) => Object.assign(rule, b ?? { workflow: "", skills: [] }));
        box.append(
          row(
            button("上移", () => move(-1)),
            button("下移", () => move(1)),
            button("移除規則", () => {
              p.rules.splice(i, 1);
              render();
            }),
          ),
        );
        list.append(box);
      }
      list.append(
        button("新增規則", () => {
          p.rules.push({ project: scope, label: "bug", enabled: true, workflow: "symphony-bugfix", skills: [] });
          render();
        }),
      );
    } else s.append(el("p", "", "選擇專案後可新增標籤規則。"));
    simulation();
  }
  function environment() {
    const s = part("本機 Codex", "讀取 CLI 帳號、模型、技能、沙箱與額度。此操作不會執行模型回合。");
    s.append(
      row(
        button("讀取本機環境", () => post("diagnose", { project: scope }), "primary"),
        button("只檢查語系與編碼", () => post("locale")),
      ),
    );
    const details = report ?? settings;
    if (details.proposed)
      s.append(
        row(
          el("strong", "warning", "偵測到新帳號 " + details.proposed),
          button("確認新帳號", () => post("confirmAccount", { project: scope })),
        ),
      );
    const u = details.usage;
    const values = [
      ["帳號", details.identity],
      ["CLI", details.version],
      ["沙箱", details.sandbox],
      ["用量", u ? u.percent + "%" + (u.exhausted ? " · 已暫停" : "") : "未取得"],
      ["重置時間", u?.reset ? new Date(u.reset).toLocaleString() : "未知"],
      ["可用模型", details.models?.map((m) => m.id).join("、")],
    ];
    for (const [title, value] of values) {
      if (value) s.append(row(el("strong", "", title), el("span", "", value)));
    }
    if (report) s.append(el("pre", "", report.tools.join("\n")));
  }
  function render() {
    const p = settings.prefs,
      layer = scope ? (p.projects[scope] ??= {}) : p;
    const nav = el("nav");
    nav.setAttribute("aria-label", "設定分頁");
    for (const [k, title] of Object.entries(sections)) {
      const b = button(title, () => {
        tab = k;
        render();
        root.querySelector("nav [aria-pressed=true]")?.focus();
      });
      b.setAttribute("aria-pressed", String(k === tab));
      nav.append(b);
    }
    content = el("div");
    result = el("aside");
    result.setAttribute("aria-live", "polite");
    const foot = el("div", "footer");
    foot.append(
      row(
        button("儲存設定", () => config("save"), "primary"),
        button("預覽差異", () => config("diff")),
        button("檢查設定", () => config("validate")),
        button("放棄草稿並重讀", () => post("reload")),
      ),
    );
    root.replaceChildren(
      el("div", "kicker", "SYMPHONY   /   " + settings.group),
      el("h1", "", "工作區設定"),
      nav,
      content,
      result,
      foot,
    );
    if (["agent", "workflow", "rules"].includes(tab)) content.append(scopeSelector());
    if (tab === "general") general(p);
    if (tab === "agent") agent(p, layer);
    if (tab === "templates") templates(p);
    if (tab === "rules") rules(p, layer);
    if (tab === "environment") environment();
    if (tab === "workflow") {
      const s = part(
        "本機工作流程覆寫",
        "支援 YAML 的 prompt_mode（inherit、append、replace）、agent.max_turns、hooks.timeout_ms 及四個生命週期腳本。",
      );
      s.append(
        field("Markdown / YAML", layer.workflow, (v) => set(layer, "workflow", v), "area", 14),
        row(
          button("插入範例", () => {
            layer.workflow =
              "---\nprompt_mode: append\nagent:\n  max_turns: 20\nhooks:\n  timeout_ms: 60000\n  # after_create: ''\n  # before_run: ''\n  # after_run: ''\n  # before_remove: ''\n---\n請驗證 {{ issue.identifier }} 的變更。";
            render();
          }),
          button("清除覆寫", () => {
            delete layer.workflow;
            render();
          }),
        ),
      );
      simulation();
    }
  }
  window.addEventListener("message", (e) => {
    const { type, data } = e.data;
    if (type === "task") drawTask(data);
    if (type === "draft" && input) draft(data);
    if (type === "templateForm") {
      const doc = settings.prefs.templates.find((d) => d.name === data.name && d.kind === data.kind);
      if (!doc || doc.text !== data.original || kind !== data.kind || picked !== data.name)
        return msg("文件已變更，請重試。", true);
      if (typeof data.content === "string") {
        doc.text = data.content;
        form = undefined;
      } else form = data;
      render();
    }
    if (type === "settings") {
      form = undefined;
      report = undefined;
      settings = data;
      if (data.tab) tab = data.tab;
      render();
    }
    if (type === "tab" && sections[data] && !form) {
      tab = data;
      render();
    }
    if (type === "branch") {
      (settings.prefs.projects[data.project] ??= {}).target = data.name;
      render();
    }
    if (type === "exe") {
      settings.exe = data;
      render();
    }
    if (type === "report") {
      report = data;
      settings.revision = data.revision;
      render();
      msg("已更新本機環境。");
    }
    if (type === "result") {
      result.replaceChildren(el("pre", "", data));
      result.scrollIntoView({ block: "center" });
    }
    if (type === "error") {
      msg(data, true);
      if (sendButton) sendButton.disabled = !task?.canSend;
    }
    if (type === "done" && data === "send") {
      input.value = "";
      sendButton.disabled = !task.canSend;
    }
  });
  post("ready");
})();
