(() => {
  const vscode = acquireVsCodeApi();
  const root = document.getElementById('workbench');
  const narrow = window.matchMedia('(max-width: 720px)');
  let state;
  let showDetail = false;
  let focusDetail = false;
  let searchDraft;
  let searchTimeout;
  let composing = false;
  let detailScrollReset = false;
  const positions = { issue: 0, mr: 0 };

  function element(tag, className = '', text = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = text;
    return node;
  }

  function send(type, payload = {}) {
    vscode.postMessage({ type, revision: state.revision, groupRevision: state.groupRevision, ...payload });
  }

  function button(text, action, key = text, primary = false) {
    const control = element('button', primary ? 'primary' : '', text);
    control.type = 'button';
    control.dataset.focus = key;
    control.addEventListener('click', action);
    return control;
  }

  function status(text, alert = false) {
    const node = element('p', alert ? 'status error' : 'status', text);
    node.setAttribute('role', alert ? 'alert' : 'status');
    return node;
  }

  function ref(item) { return (item.kind === 'issue' ? '#' : '!') + item.iid; }
  function key(item) { return item.kind + '/' + item.projectId + '/' + item.iid; }

  const shell = element('div', 'shell');
  const header = element('header', 'masthead');
  const heading = element('h1', '', 'GitLab 工作台');
  const tools = element('div', 'toolbar');
  header.append(heading, tools);
  const tabs = element('div', 'tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', '工作項目');
  const workspace = element('div', 'workspace');
  workspace.id = 'work-area';
  workspace.setAttribute('role', 'tabpanel');
  const list = element('section', 'list-pane');
  list.setAttribute('aria-label', '工作項目清單');
  const listControls = element('div', 'list-controls');
  const search = element('input');
  search.type = 'search';
  search.maxLength = 200;
  search.dataset.focus = 'search';
  search.placeholder = '搜尋標題、專案或編號';
  search.addEventListener('input', event => { if (!event.isComposing && !composing) queueSearch(); });
  search.addEventListener('compositionstart', () => {
    composing = true;
    window.clearTimeout(searchTimeout);
  });
  search.addEventListener('compositionend', () => {
    composing = false;
    queueSearch();
  });
  const filters = element('div', 'filters');
  listControls.append(search, filters);
  const rows = element('ul', 'rows');
  const listStatus = element('div', 'list-status');
  list.append(listControls, rows, listStatus);
  const detail = element('section', 'detail-pane');
  detail.tabIndex = -1;
  detail.setAttribute('aria-label', '工作項目詳情');
  workspace.append(list, detail);
  const empty = element('div', 'welcome');
  shell.append(header, tabs, workspace, empty);
  root.replaceChildren(shell);

  function settingsButton(text, action, key, primary = false) {
    return button(text, () => send(action), key, primary);
  }

  function drawHeader() {
    tools.replaceChildren();
    if (state.connected) {
      const group = settingsButton(state.group || '選擇 Group', 'selectGroup', 'select-group', !state.group);
      group.setAttribute('aria-label', state.group ? '切換 Group，目前為 ' + state.group : '選擇 Group');
      group.title = state.group || '選擇 Group';
      tools.append(group);
    }
    if (state.group) tools.append(button('重新整理', () => send('page', { action: 'refresh' }), 'refresh'));
    tools.append(settingsButton(state.connected ? '連線設定' : '連線 GitLab', 'connect', 'connect', !state.connected));
  }

  function drawTabs() {
    tabs.replaceChildren();
    for (const [kind, label] of [['issue', 'Issue'], ['mr', 'Merge Request']]) {
      const control = button(label, () => changeTab(kind), 'tab-' + kind);
      control.id = 'tab-' + kind;
      control.setAttribute('role', 'tab');
      control.setAttribute('aria-controls', workspace.id);
      control.setAttribute('aria-selected', String(kind === state.kind));
      control.tabIndex = kind === state.kind ? 0 : -1;
      control.addEventListener('keydown', event => {
        const target = event.key === 'Home' ? 'issue' : event.key === 'End' ? 'mr'
          : ['ArrowLeft', 'ArrowRight'].includes(event.key) ? (kind === 'issue' ? 'mr' : 'issue') : undefined;
        if (!target) return;
        event.preventDefault();
        document.getElementById('tab-' + target)?.focus();
        changeTab(target);
      });
      tabs.append(control);
    }
    workspace.setAttribute('aria-labelledby', 'tab-' + state.kind);
  }

  function changeTab(kind) {
    if (kind === state.kind) return;
    if (!showDetail || !narrow.matches) positions[state.kind] = rows.scrollTop;
    showDetail = false;
    flushSearch();
    send('tab', { kind });
  }

  function flushSearch() {
    window.clearTimeout(searchTimeout);
    if (searchDraft && searchDraft.sentAt === undefined && !composing) {
      searchDraft.sentAt = state.revision;
      send('filter', { name: searchDraft.field, value: searchDraft.value });
    }
  }

  function queueSearch() {
    if (!state?.group) return;
    const field = state.kind === 'issue' ? 'issueSearch' : 'mrSearch';
    window.clearTimeout(searchTimeout);
    if (!searchDraft && search.value === state.preferences[field]) return;
    searchDraft = { field, value: search.value };
    searchTimeout = window.setTimeout(flushSearch, 140);
  }

  function selectFilter(label, name, value, entries, numeric = false) {
    const wrapper = element('label', 'filter');
    const control = element('select');
    wrapper.append(element('span', '', label), control);
    control.dataset.focus = name;
    const options = [...entries];
    if (value !== undefined && !options.some(([id]) => String(id) === String(value))) {
      options.push([value, typeof value === 'number' ? '已選取 #' + value : value]);
    }
    for (const [id, title] of options) {
      const option = element('option', '', title);
      option.value = String(id);
      control.append(option);
    }
    control.value = value === undefined ? '' : String(value);
    control.addEventListener('change', () => {
      const current = control.value;
      send('filter', { name, value: current === '' ? null : numeric ? Number(current) : current });
    });
    return wrapper;
  }

  function facet(name, caption, field) {
    const facetState = state[name];
    const group = element('div', 'facet');
    group.append(selectFilter(caption, field, state.preferences[field],
      [['', '全部'], ...facetState.items.map(item => [item.id, item.title])], true));
    if (!facetState.loaded || facetState.error || facetState.next) {
      const action = facetState.error ? 'retry' : facetState.next ? 'next' : 'first';
      const title = action === 'retry' ? '重試' : action === 'next' ? '更多' : '載入';
      const control = button(title, () => send('facet', { name, action }), name + '-load');
      control.disabled = facetState.pending;
      control.setAttribute('aria-label', title + caption);
      if (facetState.error) control.title = facetState.error;
      group.append(control);
    }
    return group;
  }

  function drawControls() {
    const prefs = state.preferences;
    const isIssue = state.kind === 'issue';
    const field = isIssue ? 'issueSearch' : 'mrSearch';
    search.setAttribute('aria-label', '搜尋' + (isIssue ? ' Issue' : ' MR'));
    const value = searchDraft?.field === field ? searchDraft.value : prefs[field];
    if (!composing && search.value !== value) search.value = value;
    filters.replaceChildren();
    const states = [['opened', '未結案'], ['closed', '已關閉'], ['all', '全部']];
    if (isIssue) {
      filters.append(
        selectFilter('指派', 'issueScope', prefs.issueScope, [['assigned_to_me', '指派給我'], ['all', 'Group 全部']]),
        selectFilter('狀態', 'issueState', prefs.issueState, states),
        selectFilter('專案', 'project', prefs.project, [['', '全部'], ...state.projects.map(item => [item.id, item.title])], true),
        selectFilter('標籤', 'label', prefs.label, [['', '全部'], ...state.labels.map(label => [label, label])]),
        facet('milestones', '里程碑', 'milestone'), facet('boards', 'Group Board', 'board'),
      );
    } else {
      filters.append(
        selectFilter('角色', 'mrRole', prefs.mrRole,
          [['all', '全部'], ['reviewer', '指定我為 Reviewer'], ['assigned', '指派給我']]),
        selectFilter('狀態', 'mrState', prefs.mrState, [...states, ['merged', '已合併']]),
      );
    }
  }

  function pick(item, preview = false) {
    positions[state.kind] = rows.scrollTop;
    showDetail = true;
    focusDetail = true;
    detailScrollReset = true;
    workspace.classList.add('show-detail');
    send('select', { key: key(item), preview });
  }

  function drawList() {
    const data = state[state.kind];
    const last = state.preferences[state.kind === 'issue' ? 'lastIssue' : 'lastMr'];
    const items = document.createDocumentFragment();
    for (const item of data.items) {
      const row = element('li', 'row');
      const selected = state.selection?.key === key(item);
      if (selected) row.classList.add('selected');
      const title = button(ref(item) + ' ' + item.title, () => pick(item), 'row-' + key(item));
      title.classList.add('row-title');
      if (selected) title.setAttribute('aria-current', 'true');
      const identity = element('span', 'project', item.projectPath);
      const meta = [item.kind === 'issue' && item.confidential ? '機密' : '', key(item) === last && !selected ? '上次選取' : '']
        .filter(Boolean).join(' · ');
      row.append(title, identity);
      if (meta) row.append(element('span', 'row-meta', meta));
      if (item.kind === 'issue') {
        const preview = button('快速預覽', () => pick(item, true), 'preview-' + key(item));
        preview.classList.add('preview');
        preview.setAttribute('aria-label', '快速預覽 ' + ref(item) + ' ' + item.title);
        row.append(preview);
      }
      items.append(row);
    }
    rows.replaceChildren(items);
    rows.scrollTop = positions[state.kind];
    const partial = data.next || (state.kind === 'issue' && state.preferences.board && !state.membership.complete);
    listStatus.replaceChildren();
    if (data.error) listStatus.append(status(data.error, true));
    else if (data.pending) listStatus.append(status('正在載入…'));
    else if (!data.items.length) listStatus.append(status(partial ? '已載入的資料中沒有符合條件的項目。' : '沒有符合條件的項目。'));
    else listStatus.append(status('已載入 ' + data.loaded + ' 筆 · 顯示 ' + data.items.length + ' 筆' + (partial ? ' · 部分結果' : '')));
    const pagination = element('div', 'toolbar');
    if (data.error || data.next) {
      const control = button(data.error ? '重試' : '載入更多',
        () => send('page', { action: data.error ? 'retry' : 'next' }), 'page');
      control.disabled = data.pending;
      pagination.append(control);
    }
    if (state.kind === 'issue' && state.preferences.board && !state.membership.complete) {
      const board = state.membership;
      if (board.error) listStatus.append(status(board.error, true));
      const control = button(board.error ? '重試看板' : '繼續載入看板', () => send('moreBoard'), 'more-board');
      control.disabled = board.pending;
      pagination.append(control);
    }
    listStatus.append(pagination);
  }

  function displayStatus(value) {
    return ({ opened: '開啟中', closed: '已關閉', merged: '已合併', locked: '已鎖定' })[value] ?? value;
  }

  function selectionButton(label, action, selection, primary = false) {
    return button(label, () => send(action, { selection: selection.revision }), action, primary);
  }

  function backToList(selection) {
    showDetail = false;
    workspace.classList.remove('show-detail');
    rows.scrollTop = positions[state.kind];
    [...rows.querySelectorAll('button')].find(node => node.dataset.focus === 'row-' + selection?.key)?.focus();
  }

  function drawDetail() {
    const scroll = detailScrollReset ? 0 : detail.scrollTop;
    detailScrollReset = false;
    const selection = state.selection?.kind === state.kind ? state.selection : undefined;
    detail.replaceChildren();
    const back = button('返回清單', () => backToList(selection), 'back');
    back.classList.add('back');
    detail.append(back);
    if (!selection) {
      detail.append(status('選取工作項目以開啟詳情。'));
    } else if (selection.error) {
      detail.append(status(selection.error, true), selectionButton('重試詳情', 'retryDetail', selection));
    } else if (!selection.detail) {
      detail.append(status('正在載入詳情…'));
    } else {
      const item = selection.detail;
      const info = element('div', 'detail-info');
      info.append(element('div', 'project', item.projectPath + ' ' + ref(item)),
        element('h2', '', item.title));
      const fields = element('dl');
      function field(name, text) { fields.append(element('dt', '', name), element('dd', '', text)); }
      field('狀態', displayStatus(item.state) + (item.draft ? ' · Draft' : '') + (item.confidential ? ' · 機密' : ''));
      if (item.kind === 'issue') {
        field('指派', item.assignees.join('、') || '—');
        field('標籤', item.labels.join('、') || '—');
        field('里程碑', item.milestone?.title || '—');
      } else {
        field('分支', (item.source || '—') + ' → ' + (item.target || '—'));
      }
      const actions = element('div', 'toolbar actions');
      if (item.kind === 'issue') {
        if (selection.preview) actions.append(selectionButton('開啟 Issue 詳情', 'detail', selection, true));
        else {
          const run = selectionButton('執行 Symphony', 'run', selection, true);
          run.disabled = item.state !== 'opened' || item.confidential !== false;
          actions.append(run, selectionButton('設定專案執行看板', 'configureBoard', selection));
        }
      }
      actions.append(selectionButton('在 GitLab 開啟', 'external', selection));
      detail.append(info, fields, element('div', 'description', item.description || '沒有描述。'), actions);
    }
    detail.scrollTop = scroll;
  }

  window.addEventListener('message', event => {
    const next = event.data;
    if (next?.type !== 'state') return;
    const focused = root.contains(document.activeElement) ? document.activeElement : undefined;
    const focusKey = focused?.dataset.focus;
    if (state && (!showDetail || !narrow.matches)) positions[state.kind] = rows.scrollTop;
    if (state?.groupRevision !== next.groupRevision) {
      positions.issue = positions.mr = 0;
      searchDraft = undefined;
      window.clearTimeout(searchTimeout);
      composing = false;
      showDetail = focusDetail = false;
    } else if (searchDraft?.sentAt !== undefined && next.revision > searchDraft.sentAt
      && next.preferences[searchDraft.field] === searchDraft.value) {
      searchDraft = undefined;
    }
    if (next.selection?.revision !== state?.selection?.revision && next.selection?.kind === next.kind) showDetail = true;
    state = next;
    drawHeader();
    tabs.hidden = workspace.hidden = !state.group;
    empty.hidden = Boolean(state.group);
    if (!state.group) {
      empty.replaceChildren(status(state.connected ? '選擇 GitLab Group 以瀏覽工作項目。' : '連線 GitLab 以開啟工作台。'));
    } else {
      drawTabs();
      drawControls();
      drawList();
      drawDetail();
      workspace.classList.toggle('show-detail', showDetail);
    }
    if (focusDetail && state.selection?.kind === state.kind) {
      detail.focus();
      focusDetail = false;
    } else if (focusKey) {
      const replacement = [...root.querySelectorAll('[data-focus]')].find(node => node.dataset.focus === focusKey);
      if (replacement && replacement !== focused) replacement.focus({ preventScroll: true });
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
