(() => {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById("app");
  const announcer = document.getElementById("announcer");
  const pending = new Map();
  let current;
  let revisions = new Map();
  let nextId = 0;
  let receivedState = false;
  let lastEvent = "";
  let searchTimer;
  let composing = false;
  let draftQuery;

  const labels = {
    connect: "連線 GitLab", disconnect: "中斷連線", start: "開始派送", stop: "停止派送", refresh: "重新整理",
    logs: "查看輸出", settings: "設定", markReady: "標記待派送", unmarkReady: "移除待派送標籤", retry: "重試任務",
    task:"開啟任務",dispatch:"啟動 Codex",workspaceSettings:"工作區設定",filterReady:"切換待派送篩選",
    reconcile: "核對發布結果",
    rebuild: "重建審查", review: "審查變更", publish: "檢視發布摘要", openIssue: "在 GitLab 開啟 Issue",
    openWorkspace: "開啟工作目錄", openMr: "開啟合併請求",
    selectExecutionRoot: "選擇目錄", resetExecutionRoot: "恢復預設",
    claimManagement: "在此視窗取得管理權", checkManagement: "查看交接進度", releaseManagement: "釋放管理權", confirmRecovery: "確認舊任務已停止",
  };

  function el(tag, className, text) {
    const element = document.createElement(tag);
    if (className) { element.className = className; }
    if (text !== undefined) { element.textContent = text; }
    return element;
  }

  function button(action, key, options = {}) {
    const item = el("button", options.primary ? "button button-primary" : "button button-secondary", labels[action]);
    item.type = "button";
    item.dataset.action = action;
    item.dataset.revision = key ? revisions.get(key) ?? "" : current.revision ?? "";
    if (key) { item.dataset.key = key; }
    item.dataset.focusKey = options.focusKey || `${action}:${key || ""}`;
    item.disabled = Boolean(options.disabled);
    if ([...pending.values()].some((entry) => entry === item.dataset.focusKey)) { item.setAttribute("aria-disabled", "true"); }
    const hints = {
      markReady: "標記後若派送已啟用，任務可能立即開始。",
      unmarkReady: "移除後會停止此 Issue 的執行，並使其失去後續發布資格。",
      stop: "停止派送會中止正在執行的任務。",
    };
    const hint = options.reason || hints[action];
    if (hint) { item.title = hint; }
    if (options.issue || hint) { item.setAttribute("aria-label", [labels[action], options.issue, hint].filter(Boolean).join("：")); }
    return item;
  }

  function statusFor(state) {
    if (state.connecting) { return ["連線處理中", "working"]; }
    if (!state.connection) { return ["尚未連線", "muted"]; }
    if (!state.hasSession) { return ["需要重新連線", "error"]; }
    if (state.status) { return ["同步需要注意", "error"]; }
    if (state.refreshing) { return ["同步中", "working"]; }
    if (!state.hasSnapshot) { return ["等待首次同步", "muted"]; }
    return ["已連線", "good"];
  }

  function metric(value, label) {
    const card = el("div", "metric");
    card.append(el("span", "metric-value", String(value)), el("span", "metric-label", label));
    return card;
  }

  function section(title, description) {
    const block = el("section", "section");
    const header = el("div", "section-heading");
    const heading = el("div");
    heading.append(el("h2", "section-title", title));
    if (description) { heading.append(el("p", "section-description", description)); }
    header.append(heading);
    block.append(header);
    return block;
  }

  function executionRoot(root) {
    const block = el("section", "execution-root");
    const info = el("div", "root-info");
    const label = { workspace: "目前工作區", custom: "自訂", internal: "預設" };
    info.append(el("h2", "section-title", "任務執行目錄"),
      el("span", "root-source", label[root.source]),
      el("code", "directory-path", root.path || "Symphony 內部儲存區"),
      el("p", "section-description", "每張 Issue 建立獨立副本。更改位置只影響新副本。"));
    const actions = el("div", "root-actions");
    actions.append(button("selectExecutionRoot", undefined, { reason: "選擇此工作區存放新副本的資料夾" }),
      button("resetExecutionRoot", undefined, { disabled: root.source !== "custom", reason: "恢復此工作區的預設位置" }));
    block.append(info, actions);
    return block;
  }

  function issueCard(issue) {
    const card = el("article", "issue-card");
    const top = el("div", "issue-top");
    const identity = el("div", "issue-identity");
    identity.append(el("span", "project-name", issue.project), el("h3", "issue-title", `#${issue.iid} ${issue.title}`));
    top.append(identity, el("span", `issue-status ${issue.phase === "blocked" ? "is-error" : ""}`, issue.status));
    card.append(top);
    if (issue.detail) { card.append(el("p", "issue-detail", issue.detail)); }
    const actions = el("div", "issue-actions");
    const primary = ["dispatch","review", "reconcile", "rebuild", "publish", "retry", "task", issue.ready ? "unmarkReady" : "markReady"]
      .filter((action) => issue.actions.includes(action)).slice(0, 3);
    for (const action of primary) { actions.append(button(action, issue.key, { issue: `#${issue.iid} ${issue.title}` })); }
    const other = issue.actions.filter((action) => !primary.includes(action));
    if (other.length) {
      const details = el("details", "more");
      details.dataset.issueKey = issue.key;
      const summary = el("summary", "more-summary", "更多操作");
      summary.dataset.focusKey = `more:${issue.key}`;
      details.append(summary);
      const menu = el("div", "more-menu");
      for (const action of other) { menu.append(button(action, issue.key, { issue: `#${issue.iid} ${issue.title}` })); }
      details.append(menu);
      actions.append(details);
    }
    if (issue.busy) { actions.append(el("span", "busy-note", "操作進行中…")); }
    card.append(actions);
    return card;
  }

  function sendFilter(page, pendingPage) {
    clearTimeout(searchTimer);
    vscode.postMessage({ type: "filter", revision: current.revision, query: draftQuery ?? current.query, page, pendingPage });
  }

  function searchBox(state) {
    const group = el("div", "issue-search");
    const label = el("label", "search-label", "搜尋 Issue");
    label.htmlFor = "issue-search";
    const input = el("input", "text-input");
    input.type = "search";
    input.id = label.htmlFor;
    input.dataset.focusKey = "search";
    input.placeholder = "專案路徑、標題或編號";
    input.maxLength = 256;
    input.value = draftQuery ?? state.query;
    function changed() {
      clearTimeout(searchTimer);
      draftQuery = input.value;
      if (!composing) { searchTimer = setTimeout(() => sendFilter(1, current.pendingPage), 200); }
    }
    input.addEventListener("compositionstart", () => { composing = true; clearTimeout(searchTimer); });
    input.addEventListener("compositionend", () => { composing = false; changed(); });
    input.addEventListener("input", changed);
    input.addEventListener("keydown", event => {
      if (composing || event.isComposing) { return; }
      if (event.key === "Enter") { sendFilter(1, current.pendingPage); }
      if (event.key === "Escape") { event.preventDefault(); input.value = ""; changed(); }
    });
    group.append(label, input);
    return group;
  }

  function pagination(state, isPending) {
    const [page, pages, total, name, id] = isPending
      ? [state.pendingPage, state.pendingPages, state.pendingTotal, "待核對的發布", "pending"]
      : [state.page, state.pages, state.total, "我的 Issue", "issues"];
    const nav = el("nav", "pager");
    nav.setAttribute("aria-label", name + "分頁");
    nav.append(el("span", "section-meta", `共 ${total} 筆 · 第 ${page} / ${pages} 頁`));
    if (pages === 1) { return nav; }
    function go(to) {
      if (!Number.isSafeInteger(to) || to < 1 || to > pages || to === page) { return; }
      if (isPending) { sendFilter(current.page, to); }
      else { sendFilter(to, current.pendingPage); }
    }
    function control(text, target, disabled = false) {
      const item = el("button", "button button-secondary", text);
      item.type = "button";
      item.setAttribute("aria-label", name + " " + text);
      item.dataset.focusKey = id + "-" + text;
      item.disabled = disabled;
      item.addEventListener("click", () => go(target()));
      return item;
    }
    const input = el("input", "text-input page-number");
    input.type = "number";
    input.min = "1";
    input.max = String(pages);
    input.value = String(page);
    input.dataset.focusKey = id + "-page";
    input.setAttribute("aria-label", name + "頁碼");
    input.addEventListener("keydown", event => {
      if (event.key === "Enter") { go(input.valueAsNumber); }
    });
    nav.append(control("上一頁", () => page - 1, page === 1), control("下一頁", () => page + 1, page === pages),
      input, control("跳頁", () => input.valueAsNumber));
    return nav;
  }

  function eventSection(state) {
    const events = section("即時事件", "顯示此視窗目前帳戶與群組的最近 200 筆事件。");
    if (!state.events.length) { events.append(el("p", "empty-compact", "目前沒有事件。")); }
    else {
      const list = el("ol", "event-list");
      for (const entry of [...state.events].reverse()) {
        const line = el("li", "event");
        const time = el("time", "event-time", new Date(entry.at).toLocaleTimeString("zh-TW"));
        time.dateTime = entry.at;
        line.append(time, el("span", "event-text", entry.text));
        list.append(line);
      }
      events.append(list);
    }
    events.id = "events";
    return events;
  }

  function announceEvent() {
    const latest = current.events.at(-1);
    const eventId = latest ? `${latest.at}\0${latest.text}` : "";
    if (receivedState && eventId && eventId !== lastEvent && announcer) { announcer.textContent = `新事件：${latest.text}`; }
    lastEvent = eventId;
    receivedState = true;
  }

  function render(state) {
    if (!app) { return; }
    const focused = document.activeElement?.dataset?.focusKey;
    const selection = focused === "search" ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : undefined;
    const expanded = [...app.querySelectorAll("details[open]")].map((item) => item.dataset.issueKey).filter(Boolean);
    const content = document.createDocumentFragment();
    const header = el("header", "hero");
    const heroText = el("div", "hero-copy");
    heroText.append(el("p", "eyebrow", "GITLAB × CODEX"), el("h1", "hero-title", "Symphony 工作台"),
      el("p", "hero-description", "掌握派送進度，審查變更後再發布。"));
    const [status, tone] = statusFor(state);
    const statusBox = el("div", "connection-box");
    const chip = el("span", `connection-status ${tone}`, status);
    chip.prepend(el("span", "status-dot"));
    statusBox.append(chip);
    if (state.connection) { statusBox.append(el("p", "account", `${state.connection.group} · @${state.connection.user}`)); }
    header.append(heroText, statusBox);
    content.append(header);

    if (state.status) {
      const alert = el("div", "notice notice-error");
      alert.setAttribute("role", "status");
      alert.append(el("strong", "notice-title", "需要注意"), el("span", "notice-text", state.status));
      content.append(alert);
    }
    const managementText = {
      initializing: "正在確認 Symphony 管理權。",
      available: "目前沒有管理視窗。請在要使用的視窗取得管理權。",
      owner: "此視窗正在管理 Symphony。",
      other: "另一個視窗正在管理 Symphony。若沒有執行中的任務，可在此視窗直接取得管理權。",
      waiting: "正在等待目前任務或發布完成後釋放管理權。釋放後請在此視窗再次取得。",
      unknown: "無法確認目前的管理視窗。可以嘗試取得管理權；若無法聯絡，請重新載入或關閉其他視窗。",
    };
    const management = el("div", "notice");
    management.setAttribute("role", "status");
    management.append(el("p", "notice-text", managementText[state.management] || (state.owner ? managementText.owner : managementText.unknown)));
    if (!state.owner && state.connection?.enabled) {
      management.append(el("p", "notice-text", "自動派送已啟用，取得管理權後可能立即開始。"));
    }
    content.append(management);
    if (state.recovering) {
      const recovery = el("div", "notice notice-error");
      recovery.setAttribute("role", "status");
      recovery.append(el("strong", "notice-title", "上次任務需要確認"),
        el("span", "notice-text", `請先確認 ${state.recovering} 的舊 Codex 任務已停止，才能恢復派送。`));
      content.append(recovery);
    }
    if (state.connection && !state.trusted) {
      content.append(el("p", "notice", "信任此工作區後，才能開始派送、重試或發布。"));
    }

    const controls = el("div", "controls");
    if (!state.owner) {
      const claim = button(state.management === "waiting" ? "checkManagement" : "claimManagement", undefined,
        { primary: true, disabled: state.management === "initializing",
        reason: state.management === "waiting" ? "查看目前任務，可選擇繼續等待或停止任務。" : "若自動派送已啟用，取得管理權後可能立即開始。" });
      if (state.management === "waiting") {
        claim.textContent = "查看交接進度";
        claim.setAttribute("aria-label", "查看交接進度：可繼續等待或停止執行中的任務。");
      }
      controls.append(claim);
    } else {
      controls.append(button("releaseManagement", undefined, { disabled: state.draining }));
      if (state.recovering) { controls.append(button("confirmRecovery", undefined, { primary: true, disabled: state.draining })); }
    }
    if (!state.connection || !state.hasSession) {
      controls.append(button("connect", undefined, { primary: state.owner, disabled: !state.owner || state.connecting || state.draining || Boolean(state.recovering) }));
    } else {
      const action = state.connection.enabled ? "stop" : "start";
      controls.append(button(action, undefined, { primary: true,
        disabled: !state.owner || state.connecting || state.draining || (action === "start" && (!state.trusted || Boolean(state.recovering))) }));
      controls.append(button("refresh", undefined, { disabled: state.connecting || state.refreshing }));
    }
    controls.append(button("logs"), button("settings"));
    if (state.connection && state.owner) {
      const more = el("details", "more connection-more");
      more.dataset.issueKey = "connection";
      const summary = el("summary", "more-summary", "連線選項");
      summary.dataset.focusKey = "more:connection";
      more.append(summary);
      const menu = el("div", "more-menu");
      menu.append(button("connect", undefined, { disabled: state.connecting || state.draining || Boolean(state.recovering) }), button("disconnect", undefined, { disabled: state.connecting || state.draining || Boolean(state.recovering) }));
      more.append(menu);
      controls.append(more);
    }
    if(state.hasSession) controls.append(button("filterReady"));
    if(state.hasSession&&state.owner&&state.trusted) controls.append(button("workspaceSettings"));
    content.append(controls, executionRoot(state.executionRoot));

    const counts = state.counts;
    const metrics = el("div", "metrics");
    metrics.setAttribute("role", "group");
    metrics.setAttribute("aria-label", "任務狀態總覽");
    const count = (value) => state.hasSnapshot ? value : "—";
    metrics.append(metric(count(counts.queued), "待派送／重試"), metric(count(counts.running), "執行中"),
      metric(count(counts.review), "待審查"), metric(count(counts.attention), "需要處理"));
    content.append(metrics);

    const running = section("目前任務", "任務會依派送狀態自動更新。");
    const active = state.activeTask;
    if(state.activeTasks?.length){
      for(const row of state.activeTasks){
        revisions.set(row.key,row.revision);
        const task=el("div","current-task");
        task.append(el("span","current-indicator",row.status),el("strong","current-title","#"+row.iid+" "+row.title),el("span","current-project",row.project));
        if(row.actions.includes("task")) task.append(button("task",row.key,{focusKey:"running-"+row.key}));
        running.append(task);
      }
    } else if (active) {
      const currentTask = el("div", "current-task");
      currentTask.append(el("span", "current-indicator", "執行中"), el("strong", "current-title", `#${active.iid} ${active.title}`),
        el("span", "current-project", active.project));
      if (active.checkoutPath) {
        const location = el("div", "task-directory");
        location.append(el("code", "directory-path", active.checkoutPath),
          button("openWorkspace", active.key, { issue: `#${active.iid} ${active.title}`, focusKey: "active-copy:" + active.key }));
        currentTask.append(location);
      } else { currentTask.append(el("span", "section-description", "正在準備工作目錄…")); }
      running.append(currentTask);
    } else { running.append(el("p", "empty-compact", "目前沒有執行中的任務。")); }
    content.append(running);

    if (state.pending?.length) {
      const pending = section("待核對的發布", "只查詢原分支及草稿 MR，不會推送或重送建立請求。");
      const list = el("div", "issue-list");
      for (const row of state.pending) { list.append(issueCard(row)); }
      pending.append(pagination(state, true), list);
      content.append(pending);
    }

    const tasks = section("我的 Issue", "顯示目前群組與子群組中指派給你的未結 Issue。");
    const sync = state.lastSync ? `上次同步：${new Date(state.lastSync).toLocaleString("zh-TW")}` : "尚未完成同步";
    tasks.querySelector(".section-heading").append(el("span", "section-meta", sync));
    if (state.hasSnapshot) { tasks.append(searchBox(state), pagination(state, false)); }
    if (!state.connection) { tasks.append(el("p", "empty", "連線 GitLab 後，這裡會顯示可派送的 Issue。")); }
    else if (!state.hasSnapshot) { tasks.append(el("p", "empty", state.status ? "無法載入 Issue，請檢查上方訊息後重新整理。" : "正在等待 GitLab 資料。")); }
    else if (!state.issues.length) { tasks.append(el("p", "empty", state.query ? "沒有符合搜尋條件的 Issue。" : "此群組目前沒有指派給你的未結 Issue。")); }
    else {
      const list = el("div", "issue-list");
      for (const issue of state.issues) { list.append(issueCard(issue)); }
      tasks.append(list);
      tasks.append(el("p", "help", "標記待派送後可能立即開始；移除標籤會停止執行中的任務，並使尚未開始的發布失去資格。若標籤不存在，GitLab 可能建立專案標籤。"));
    }
    content.append(tasks);

    content.append(eventSection(state));
    app.replaceChildren(content);
    for (const item of app.querySelectorAll("details[data-issue-key]")) { if (expanded.includes(item.dataset.issueKey)) { item.open = true; } }
    if (focused) {
      const alternatives = { start: "stop", stop: "start", markReady: "unmarkReady", unmarkReady: "markReady",
        claimManagement: "checkManagement", checkManagement: "claimManagement", resetExecutionRoot: "selectExecutionRoot" };
      const [action, ...identity] = focused.split(":");
      const alternate = alternatives[action] ? `${alternatives[action]}:${identity.join(":")}` : "";
      const candidates = [...app.querySelectorAll("[data-focus-key]")];
      const replacement = candidates.find((item) => item.dataset.focusKey === focused && !item.disabled)
        || candidates.find((item) => item.dataset.focusKey === alternate && !item.disabled)
        || candidates.find(item => item.dataset.focusKey === focused.split("-")[0] + "-page")
        || app.querySelector(".controls button:not([disabled])");
      replacement?.focus({ preventScroll: true });
      if (selection && replacement?.type === "search") { replacement.setSelectionRange(...selection); }
    }
  }

  app?.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("button[data-action]") : undefined;
    if (!target || target.disabled || target.getAttribute("aria-disabled") === "true") { return; }
    const requestId = String(++nextId);
    pending.set(requestId, target.dataset.focusKey);
    target.setAttribute("aria-disabled", "true");
    vscode.postMessage({ type: "action", action: target.dataset.action, key: target.dataset.key, revision: target.dataset.revision, requestId });
  });

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message?.type === "state") {
      const previous = current;
      current = message.state;
      if (previous?.scope !== current.scope) {
        clearTimeout(searchTimer);
        draftQuery = undefined;
        composing = false;
        pending.clear();
      }
      if (!composing && draftQuery === current.query) { draftQuery = undefined; }
      revisions = new Map([...current.issues, ...(current.pending ?? [])].map((issue) => [issue.key, issue.revision]));
      if (current.activeTask) { revisions.set(current.activeTask.key, current.activeTask.revision); }
      announceEvent();
      if (!composing) { render(current); }
      if (previous && announcer) {
        if (previous.executionRoot?.path !== current.executionRoot.path || previous.executionRoot?.source !== current.executionRoot.source) {
          announcer.textContent = `任務執行目錄已更新為 ${current.executionRoot.path || "Symphony 內部儲存區"}`;
        } else if (previous.page !== current.page || previous.query !== current.query) {
          announcer.textContent = `共 ${current.total} 筆 Issue，第 ${current.page} 頁`;
        } else if (previous.pendingPage !== current.pendingPage) {
          announcer.textContent = `待核對的發布，第 ${current.pendingPage} 頁`;
        }
      }
    }
    else if (message?.type === "events" && current && current.revision === message.revision) {
      current.events = message.events;
      announceEvent();
      document.getElementById("events")?.replaceWith(eventSection(current));
    }
    else if (message?.type === "result") {
      const focusKey = pending.get(message.requestId);
      if (!focusKey) { return; }
      pending.delete(message.requestId);
      for (const item of app.querySelectorAll("button[aria-disabled]")) {
        if (item.dataset.focusKey === focusKey) { item.removeAttribute("aria-disabled"); }
      }
      if (!message.ok && announcer) { announcer.textContent = "目前狀態不允許此操作，請重新確認。"; }
    }
  });
  vscode.postMessage({ type: "ready" });
})();
