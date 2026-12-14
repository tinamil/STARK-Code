// The chat panel (a VS Code webview). It only displays what the extension sends and posts back what
// the user does; the agent itself runs in the extension (src/extension.js, src/agent.js).
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const log = $('log'), input = $('input'), send = $('send'), panel = $('panel'), modelSel = $('model');
  const IDLE_PLACEHOLDER = input.placeholder;
  const PLAN_PLACEHOLDER = 'Describe what you want planned… (the agent looks around, then proposes a plan)';
  const sendOpts = document.getElementById('sendOpts');
  const isMac = navigator.platform.toUpperCase().includes('MAC');

  // ---------- state ----------
  let busy = false;                 // the agent is working
  let planMode = false;             // the next message asks for a plan (Send menu: Plan first)
  // The assistant reply being streamed in.
  let replyEl = null, replyText = '', reasoningEl = null, renderPending = false;
  // The status line under the input: context size and daily credits.
  let ctxText = '', creditText = '';
  // One-time warnings, shown at most once per panel.
  let expiryWarned = false, budgetWarned = false;
  const toolEls = new Map();        // tool call id -> its row in the log
  let drafts = [];                  // rows for tool calls the model is still writing, by index
  let waitEl = null, waitTimer = null, waitStart = 0;   // "Thinking… 12s" until the reply starts

  const LIVE_OUTPUT_TAIL_CHARS = 3000;   // live command output keeps only its latest part
  const ANSI_ESCAPE = /\x1b\[[0-9;?]*[A-Za-z]/g;
  const LOW_CREDIT_SHARE = 0.1;          // warn when less than 10% of today's credits are left
  const TODO_ICON = { completed: '☑', in_progress: '▶', pending: '☐' };

  // ---------- small helpers ----------
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const kTokens = (n) => `${Math.round(n / 1000)}k`;
  const fmt = (n) => Number(n).toLocaleString();
  function formatDuration(s) {
    if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
    if (s >= 60) return `${Math.round(s / 60)}m`;
    return `${Math.round(s)}s`;
  }
  const multiline = (text) => esc(text).replace(/\n/g, '<br>');

  // ---------- markdown (a small, safe subset: everything is escaped first) ----------
  function inline(s) {
    return s.replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>');
  }
  function md(src) {
    const parts = src.split('```');
    let html = '';
    parts.forEach((p, i) => {
      if (i % 2 === 1) {   // inside a code fence; its first line is the language
        const nl = p.indexOf('\n');
        html += `<pre><code>${esc(nl >= 0 ? p.slice(nl + 1) : p)}</code></pre>`;
        return;
      }
      let inList = null;
      const closeList = () => { if (inList) { html += `</${inList}>`; inList = null; } };
      const openList = (tag) => { if (inList !== tag) { closeList(); html += `<${tag}>`; inList = tag; } };
      for (const raw of esc(p).split('\n')) {
        let m;
        if ((m = raw.match(/^(#{1,6})\s+(.*)/))) { closeList(); html += `<div class="h">${inline(m[2])}</div>`; }
        else if ((m = raw.match(/^\s*[-*]\s+(.*)/))) { openList('ul'); html += `<li>${inline(m[1])}</li>`; }
        else if ((m = raw.match(/^\s*\d+[.)]\s+(.*)/))) { openList('ol'); html += `<li>${inline(m[1])}</li>`; }
        else if (raw.trim() === '') { closeList(); html += '<div class="gap"></div>'; }
        else { closeList(); html += `<div>${inline(raw)}</div>`; }
      }
      closeList();
    });
    return html;
  }

  // ---------- the log ----------
  // Follow new output only while the user is at the bottom; never yank the view while they read above.
  const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 200;
  const scroll = () => { if (nearBottom()) log.scrollTop = log.scrollHeight; };
  function add(cls, html) {
    const follow = nearBottom();
    const d = document.createElement('div');
    d.className = 'msg ' + cls;
    d.innerHTML = html;
    log.appendChild(d);
    if (follow) log.scrollTop = log.scrollHeight;
    return d;
  }
  function renderReply() {
    renderPending = false;
    if (replyEl) { replyEl.querySelector('.body').innerHTML = md(replyText); scroll(); }
  }
  function setBusy(b) {
    busy = b;
    send.textContent = b ? 'Stop' : planMode ? 'Plan' : 'Send';
    send.classList.toggle('stop', b);
    document.body.classList.toggle('busy', b);
    if (!b) { stopWaiting(); dropDrafts(); }
    input.placeholder = b ? 'Add instructions while the agent works… (Enter to queue; sent after the current step)' : planMode ? PLAN_PLACEHOLDER : IDLE_PLACEHOLDER;
    if (b) showSendMenu(false);
  }
  function setPlanMode(on) {
    planMode = !!on;
    document.querySelector('.split').classList.toggle('plan', planMode);
    for (const item of sendOpts.children) item.setAttribute('aria-checked', String((item.dataset.plan === '1') === planMode));
    setBusy(busy);
  }
  function showSendMenu(show) {
    sendOpts.hidden = !show;
    if (show) sendOpts.querySelector('[aria-checked="true"]').focus();
  }
  function updateUsageText() {
    $('usage').textContent = [ctxText, creditText].filter(Boolean).join(' · ');
  }
  function removeQueued(ids) {
    for (const id of ids || []) {
      const q = log.querySelector(`.queued[data-qid="${CSS.escape(id)}"]`);
      if (q) q.remove();
    }
  }

  // ---------- input ----------
  function submit() {
    const text = input.value.trim();
    if (!text) return;
    const cmd = text.match(/^\/compact(?:\s+([\s\S]*))?$/i);
    if (busy) {
      // While the agent works, a message is queued and delivered after the current step.
      if (cmd) return;
      input.value = '';
      vscode.postMessage({ type: 'queue', text, includeContext: $('ctx').checked });
      return;
    }
    input.value = '';
    if (cmd) { vscode.postMessage({ type: 'compact', focus: cmd[1] || '' }); return; }
    vscode.postMessage({ type: 'send', text, includeContext: $('ctx').checked, plan: planMode });
  }
  // The button is Stop while the agent works; Enter in the box queues a message instead.
  send.onclick = () => (busy ? vscode.postMessage({ type: 'stop' }) : submit());
  // The ▾ next to Send: choose between sending and asking for a plan first.
  for (const item of sendOpts.children) item.tabIndex = -1;
  $('sendMenu').onclick = (e) => { e.stopPropagation(); showSendMenu(sendOpts.hidden); };
  sendOpts.onclick = (e) => {
    const item = e.target.closest('[data-plan]');
    if (!item) return;
    setPlanMode(item.dataset.plan === '1');
    showSendMenu(false);
    input.focus();
  };
  sendOpts.onkeydown = (e) => {
    const items = [...sendOpts.children], i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus(); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (items[i]) items[i].click(); }
    else if (e.key === 'Escape') { showSendMenu(false); $('sendMenu').focus(); }
  };
  document.addEventListener('click', (e) => { if (!sendOpts.hidden && !sendOpts.contains(e.target)) showSendMenu(false); });
  let lastTyped = 0;
  // True while the user is writing a message: a prompt that appears now must not take the keyboard.
  const composing = () => document.activeElement === input && (input.value.trim() !== '' || Date.now() - lastTyped < 2000);
  input.addEventListener('keydown', (e) => {
    lastTyped = Date.now();
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  });
  const isOpen = (kind) => panel.dataset.kind === kind && !panel.hidden;
  $('btnNew').onclick = () => vscode.postMessage({ type: 'new' });
  // Rebuilds the panel from the conversation, for when the display gets out of step. Keeps the draft.
  $('btnRefresh').onclick = () => vscode.postMessage({ type: 'refresh', draft: input.value });
  $('btnCompact').onclick = () => { if (!busy) vscode.postMessage({ type: 'compact', focus: '' }); };
  $('btnSetup').onclick = () => (isOpen('setup') ? closePanel() : vscode.postMessage({ type: 'getSetup' }));
  $('btnHistory').onclick = () => (isOpen('history') ? closePanel() : vscode.postMessage({ type: 'history' }));
  modelSel.onchange = () => vscode.postMessage({ type: 'setModel', model: modelSel.value });

  // ---------- approvals ----------
  const pendingCards = () => [...document.querySelectorAll('.approval')];
  // A card that takes focus ignores Enter/Space on Allow for a moment, in case a key was already on its way.
  const FOCUS_GRACE_MS = 500;
  function focusCard(box) {
    box.dataset.focusedAt = Date.now();
    box.querySelector('[data-a="yes"]').focus({ preventScroll: true });
  }
  function answer(box, decision) {
    if (decision === 'diff') { vscode.postMessage({ type: 'diff', id: box.dataset.id }); return; }
    vscode.postMessage({ type: 'approve', id: box.dataset.id, decision, feedback: box.querySelector('.fb').value });
    box.remove();
    const next = pendingCards()[0];
    if (next && document.hasFocus()) focusCard(next);
    else if (document.hasFocus()) input.focus();
    updatePendingBar();
  }
  // Keys answer a prompt only while focus is inside its card. (Elsewhere, Esc or Enter while reading
  // a tool call must not silently deny or allow something.)
  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const box = e.target.closest ? e.target.closest('.approval') : null;
    if (!box) return;
    const inFeedback = e.target.classList.contains('fb');
    const canDiff = !!box.querySelector('[data-a="diff"]');
    if (e.key === 'Escape') { e.preventDefault(); answer(box, 'no'); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && canDiff) { e.preventDefault(); answer(box, 'diff'); }
    else if (e.key === 'Enter' && inFeedback) { e.preventDefault(); answer(box, e.target.value.trim() ? 'no' : 'yes'); }
  });

  function approvalTitle(m) {
    if (m.name === 'run_command') return 'Run this command?';
    if (m.name === 'web_fetch') return 'Fetch this URL?';
    if (m.diff) return `${esc(m.summary)}?`;
    return `Allow <b>${esc(m.name)}</b>?`;
  }
  function approvalButtons(m) {
    let html = '<button data-a="yes" class="primary">Allow</button>';
    if (m.canDiff) html += '<button data-a="diff">Open in diff editor</button>';
    if (m.allowAlways) html += `<button data-a="always">${esc(m.alwaysLabel || `Always allow ${m.name}`)}</button>`;
    return html + '<button data-a="no" class="deny">Deny</button>';
  }
  function keyHint(m) {
    const mod = isMac ? '⌘' : 'Ctrl';
    return `Enter allow · Esc deny${m.canDiff ? ` · ${mod}+Enter diff` : ''} · from anywhere: ${mod}+Alt+Y / ${mod}+Alt+N`;
  }
  function approvalCard(m) {
    const box = document.createElement('div');
    box.className = 'approval' + (m.warning ? ' danger' : '');
    box.dataset.id = m.id;
    box.innerHTML = `<div class="q">${approvalTitle(m)}</div>`
      + (m.explanation ? `<div class="why">${esc(m.explanation)}</div>` : '')
      + (m.warning ? `<div class="warn">⚠ ${esc(m.warning)}</div>` : '')
      + (m.diff ? renderDiff(m.diff) : `<pre>${esc(m.summary)}</pre>`)
      + '<input class="fb" placeholder="Feedback (Enter denies with this message)">'
      + `<div class="btns">${approvalButtons(m)}</div>`
      + `<div class="keys">${keyHint(m)}</div>`;
    box.addEventListener('click', (e) => {
      const a = e.target.dataset && e.target.dataset.a;
      if (!a) return;
      // e.detail is 0 for a click made with Enter or Space.
      const byKey = e.detail === 0;
      const justFocused = Date.now() - Number(box.dataset.focusedAt || 0) < FOCUS_GRACE_MS;
      if (byKey && justFocused && a !== 'no' && a !== 'diff') return;
      answer(box, a);
    });
    return box;
  }

  // A bar above the input whenever a prompt is waiting but scrolled out of view.
  const pendingBar = $('pendingBar');
  function showCard(box) {
    box.scrollIntoView({ block: 'center' });
    box.querySelector('[data-a="yes"]').focus({ preventScroll: true });   // asked for by the user: no grace period
    updatePendingBar();
  }
  function updatePendingBar() {
    const box = pendingCards()[0];
    let hidden = true;
    if (box) {
      const r = box.getBoundingClientRect(), l = log.getBoundingClientRect();
      hidden = r.bottom > l.top + 20 && r.top < l.bottom - 20;   // any real part of the card is visible
    }
    pendingBar.hidden = hidden;
  }
  pendingBar.onclick = () => { const box = pendingCards()[0]; if (box) showCard(box); };
  log.addEventListener('scroll', updatePendingBar, { passive: true });
  log.addEventListener('toggle', updatePendingBar, true);   // <details> opened or closed
  window.addEventListener('resize', updatePendingBar);

  // ---------- tool rows ----------
  function argSummary(name, a) {
    if (!a || typeof a !== 'object') return String(a || '').slice(0, 80);
    if (name === 'run_command') return a.command;
    if (name === 'todo_write') return `${(a.todos || []).length} items`;
    return a.path || a.pattern || a.url || '';
  }
  function toolRowHtml(m) {
    const args = typeof m.args === 'string' ? m.args : JSON.stringify(m.args, null, 2);
    return `<details><summary><span class="st">…</span> <b>${esc(m.name)}</b> <span class="arg">${esc(argSummary(m.name, m.args))}</span></summary>`
      + `<pre class="args">${esc(args)}</pre><pre class="out"></pre></details>`;
  }
  function addDeniedBadge(row) {
    const sum = row.querySelector('summary');
    if (!sum || sum.querySelector('.badge')) return;
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = 'Denied by you';
    const arg = sum.querySelector('.arg');
    sum.insertBefore(badge, arg);
    sum.insertBefore(document.createTextNode(' '), arg);
  }

  /** Unified diff from src/diff.js: {adds, dels, hunks:[{oldStart,newStart,lines:[[op,text]]}], truncated}. */
  function renderDiff(d) {
    if (!d.hunks.length) return '<div class="diff"><div class="hunk">No changes</div></div>';
    const SIGN = { '+': '+', '-': '−', ' ': ' ' };
    const CLS = { '+': 'add', '-': 'del', ' ': 'ctx' };
    const rows = d.hunks.map((h) => {
      let o = h.oldStart, n = h.newStart;
      const lines = h.lines.map(([op, t]) => {
        const num = op === '+' ? n++ : op === '-' ? o++ : (o++, n++);
        return `<div class="dl ${CLS[op]}"><span class="ln">${num}</span><span class="sig">${SIGN[op]}</span><span class="tx">${esc(t) || ' '}</span></div>`;
      }).join('');
      return `<div class="hunk">Line ${h.newStart}</div>${lines}`;
    }).join('');
    return `<div class="diff">${rows}${d.truncated ? '<div class="hunk">More changes not shown. Open the full diff.</div>' : ''}</div>`;
  }

  /** An "Unlock API key" button (opens the gateway's unlock page in the browser) next to the URL. */
  function unlockRow(url) {
    const row = document.createElement('div');
    row.className = 'unlock';
    row.innerHTML = `<button class="primary">Unlock API key</button><span class="uurl">${esc(url)}</span>`;
    row.querySelector('button').onclick = () => vscode.postMessage({ type: 'openUnlock', url });
    return row;
  }

  // ---------- side panel (settings / history) ----------
  function closePanel() { panel.hidden = true; panel.innerHTML = ''; delete panel.dataset.kind; }
  // How much of the conversation is kept before older steps are summarized (compactAt -> compactTo).
  // Maximum asks for more than any context window; the agent then uses 70% of the largest request
  // the model and gateway allow, and keeps a quarter of that (see compactionMarks in src/compaction.js).
  const AS_LARGE_AS_ALLOWED = 100000000;
  const MEMORY_PRESETS = [
    { id: 'small', at: 25000, to: 5000, label: 'Small: fewest tokens' },
    { id: 'standard', at: 50000, to: 10000, label: 'Standard' },
    { id: 'large', at: 150000, to: 30000, label: 'Large: remembers more, costs more' },
    { id: 'max', at: AS_LARGE_AS_ALLOWED, to: AS_LARGE_AS_ALLOWED / 4, label: 'Maximum: as much as the model and gateway allow. Uses the daily budget fast' },
  ];
  const APPROVAL_MODES = [['ask', 'Ask before edits and commands'], ['autoEdit', 'Allow edits, ask before commands'], ['auto', 'Never ask (dangerous)']];
  const option = (value, text, selected) => `<option value="${esc(value)}"${selected ? ' selected' : ''}>${text}</option>`;
  // Fixed-size presets show their sizes; Maximum's depend on the model and gateway.
  const presetText = (p) => (p.at === AS_LARGE_AS_ALLOWED ? p.label : `${p.label} (summarize at ${kTokens(p.at)} tokens, down to ${kTokens(p.to)})`);
  function memoryOptions(m) {
    const current = MEMORY_PRESETS.find((p) => p.at === m.compactAt && p.to === m.compactTo);
    const opts = MEMORY_PRESETS.map((p) => option(p.id, presetText(p), p === current));
    // Values set by hand in Settings stay as they are unless a preset is picked.
    if (!current && m.compactAt) opts.push(option('custom', `Custom (${kTokens(m.compactAt)} down to ${kTokens(m.compactTo)}, from Settings)`, true));
    return opts.join('');
  }
  const approvalOptions = (mode) => APPROVAL_MODES.map(([v, t]) => option(v, t, v === (mode || 'ask'))).join('');

  function settingsHtml(m) {
    const title = m.first ? 'Welcome. Connect a model to get started.' : 'Settings';
    const version = m.version ? `<span class="ver">STARK Code v${esc(m.version)}</span>` : '';
    const keyPlaceholder = m.hasKey ? '•••••• (saved, leave blank to keep)' : 'optional for local servers';
    return `<div class="ptitle">${title}${version}</div>
      <label>Base URL<input id="sBase" value="${esc(m.baseUrl || '')}" placeholder="https://api.genai.mil/v1"></label>
      <label>API key<input id="sKey" type="password" placeholder="${keyPlaceholder}"></label>
      <div class="field"><label for="sModel">Model</label>
        <div class="hrow"><input id="sModel" autocomplete="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-controls="sList" aria-expanded="false" value="${esc(m.model || '')}" placeholder="Type to filter, or pick from the list">
        <button id="sToggle" title="Show all models" aria-label="Show all models">▾</button><button id="sFetch" title="Reload models from the server" aria-label="Reload models">↻</button></div>
        <div id="sList" class="clist" role="listbox" hidden></div>
        <div id="sHint" class="hint"></div></div>
      <label>Conversation memory<select id="sMem">${memoryOptions(m)}</select></label>
      <label>Approvals<select id="sMode">${approvalOptions(m.approvalMode)}</select></label>
      <div class="btns"><button id="sTest">Test connection</button><button id="sSave" class="primary">Save</button><span class="sp"></span>${m.hasKey ? '<button id="sClear" title="Delete saved key">Clear key</button>' : ''}<button id="sMore">All settings</button></div>
      <pre id="sOut" hidden></pre>`;
  }
  function settingsValues() {
    const mem = MEMORY_PRESETS.find((p) => p.id === $('sMem').value);
    return {
      baseUrl: $('sBase').value.trim(), model: $('sModel').value.trim(), apiKey: $('sKey').value,
      approvalMode: $('sMode').value, ...(mem ? { compactAt: mem.at, compactTo: mem.to } : {}),
    };
  }
  function showSettings(m) {
    panel.dataset.kind = 'setup'; panel.hidden = false;
    panel.innerHTML = settingsHtml(m);
    combo.models = []; combo.state = 'loading'; combo.error = '';
    const loadModels = () => { combo.state = 'loading'; updateHint(); vscode.postMessage({ type: 'fetchModels', ...settingsValues() }); };
    $('sFetch').onclick = loadModels;
    // Reload the list when the endpoint or key changes.
    $('sBase').addEventListener('change', loadModels);
    $('sKey').addEventListener('change', loadModels);
    wireModelCombo();
    $('sTest').onclick = () => vscode.postMessage({ type: 'testSetup', ...settingsValues() });
    $('sSave').onclick = () => vscode.postMessage({ type: 'saveSetup', ...settingsValues() });
    if ($('sClear')) $('sClear').onclick = () => vscode.postMessage({ type: 'saveSetup', ...settingsValues(), apiKey: null });
    $('sMore').onclick = () => vscode.postMessage({ type: 'openSettings' });
    loadModels();
  }

  // ---------- model picker (in-panel list; native <datalist> popups are mispositioned in webviews) ----------
  const combo = { models: [], shown: [], active: -1, all: true, state: 'idle', error: '' };
  function wireModelCombo() {
    const inp = $('sModel');
    inp.addEventListener('focus', () => openList(true));
    inp.addEventListener('click', () => openList(true));
    inp.addEventListener('input', () => { combo.all = false; openList(false); updateHint(); });
    // Close when focus leaves the model field (the list and its buttons keep focus on the input).
    inp.addEventListener('blur', (e) => {
      const stillInField = e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('.field');
      if (!stillInField) closeList();
    });
    ['sToggle', 'sFetch'].forEach((id) => $(id).addEventListener('mousedown', (e) => e.preventDefault()));
    inp.addEventListener('keydown', (e) => {
      const open = !$('sList').hidden;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!open) { openList(true); return; }
        const n = combo.shown.length; if (!n) return;
        combo.active = (combo.active + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
        renderList();
      } else if (e.key === 'Enter' && open && combo.active >= 0 && combo.shown[combo.active]) {
        e.preventDefault(); pick(combo.shown[combo.active].id);
      } else if (e.key === 'Escape' && open) {
        e.preventDefault(); e.stopPropagation(); closeList();
      }
    });
    $('sToggle').onclick = () => { if ($('sList').hidden) { inp.focus(); openList(true); } else closeList(); };
    // Keep the list open while it re-renders after a reload.
    $('sFetch').addEventListener('click', () => inp.focus());
  }
  function sortedModels() {
    // Models the server says can't call tools are left out: the agent can't work with them.
    return combo.models.filter((m) => m.tools !== false).sort((a, b) => a.id.localeCompare(b.id));
  }
  function openList(showAll) {
    if (!$('sModel')) return;
    if (showAll) combo.all = true;
    combo.active = -1;
    renderList();
  }
  function closeList() {
    const l = $('sList'); if (!l) return;
    l.hidden = true; $('sModel').setAttribute('aria-expanded', 'false');
  }
  function pick(id) {
    $('sModel').value = id; closeList(); updateHint();
  }
  function emptyListText() {
    if (combo.state === 'loading') return 'Loading models…';
    if (combo.error) return 'Could not load models. Type the name instead.';
    if (combo.models.length) return 'No matching models. The name you type will be used as-is.';
    return 'The server listed no models. Type the name instead.';
  }
  function modelOptionHtml(m, i, typed) {
    const cls = `copt${i === combo.active ? ' active' : ''}${m.id === typed ? ' current' : ''}`;
    const tag = m.tools === false ? '<span class="ctag">no tools</span>' : '';
    return `<div class="${cls}" role="option" id="sOpt${i}" data-id="${esc(m.id)}" aria-selected="${i === combo.active}"><span class="cname">${esc(m.id)}</span>${tag}</div>`;
  }
  function renderList() {
    const l = $('sList'), inp = $('sModel'); if (!l) return;
    const q = inp.value.trim().toLowerCase();
    const all = sortedModels();
    combo.shown = combo.all || !q ? all : all.filter((m) => m.id.toLowerCase().includes(q));
    if (combo.active >= combo.shown.length) combo.active = combo.shown.length - 1;
    if (!combo.shown.length) {
      l.innerHTML = `<div class="cempty">${emptyListText()}</div>`;
    } else {
      const typed = inp.value.trim();
      l.innerHTML = combo.shown.map((m, i) => modelOptionHtml(m, i, typed)).join('');
      l.querySelectorAll('.copt').forEach((el) => el.addEventListener('mousedown', (e) => { e.preventDefault(); pick(el.dataset.id); }));
      const act = l.querySelector('.copt.active'); if (act) act.scrollIntoView({ block: 'nearest' });
    }
    l.hidden = false;
    inp.setAttribute('aria-expanded', 'true');
    inp.setAttribute('aria-activedescendant', combo.active >= 0 ? `sOpt${combo.active}` : '');
  }
  function updateHint() {
    const h = $('sHint'); if (!h) return;
    const id = $('sModel').value.trim();
    const m = combo.models.find((x) => x.id === id);
    const set = (cls, text) => { h.className = cls ? `hint ${cls}` : 'hint'; h.textContent = text; };
    if (combo.state === 'loading') return set('', 'Loading models from the server…');
    if (combo.error) return set('bad', `Could not load models: ${combo.error}`);
    if (m && m.tools === false) return set('bad', 'The server says this model does not support tool calling. The agent needs it.');
    if (id && combo.models.length && !m) return set('warn', 'Not in the server\'s model list.');
    if (!combo.models.length) return set('', '');
    const hidden = combo.models.filter((x) => x.tools === false).length;
    set('', `${combo.models.length - hidden} models available${hidden ? ` (${hidden} without tool support hidden)` : ''}`);
  }

  function showHistory(items) {
    panel.dataset.kind = 'history'; panel.hidden = false;
    const row = (it) => `<div class="hitem${it.current ? ' current' : ''}" data-id="${esc(it.id)}">`
      + `<span class="ht">${esc(it.title)}</span><span class="hd">${new Date(it.updated).toLocaleString()}</span>`
      + '<button class="hdel" title="Delete">✕</button></div>';
    panel.innerHTML = '<div class="ptitle">Chats in this workspace</div>'
      + (items.length ? items.map(row).join('') : '<div class="muted">No saved chats yet.</div>');
    panel.querySelectorAll('.hitem').forEach((el) => {
      el.onclick = (e) => {
        if (e.target.classList.contains('hdel')) vscode.postMessage({ type: 'deleteChat', id: el.dataset.id });
        else vscode.postMessage({ type: 'loadChat', id: el.dataset.id });
      };
    });
  }

  // ---------- messages from the extension ----------
  // One handler per message type. Each is small; the larger ones are named functions below.
  const handlers = {
    config: onConfig,
    status: (m) => setBusy(m.busy),
    clear: onClear,
    queued: onQueued,
    queuedLeft: onQueuedLeft,
    user: onUser,
    restoreInput: (m) => { input.value = m.text; input.focus(); },
    assistantStart: onAssistantStart,
    delta: onDelta,
    reasoning: onReasoning,
    assistantEnd: onAssistantEnd,
    tool: onTool,
    planMode: (m) => setPlanMode(m.on),
    planReady: onPlanReady,
    toolDraft: onToolDraft,
    toolOutput: onToolOutput,
    toolResult: onToolResult,
    toolDiff: onToolDiff,
    approval: onApproval,
    approvalDone: (m) => { const box = document.querySelector(`.approval[data-id="${CSS.escape(m.id)}"]`); if (box) box.remove(); },
    todos: onTodos,
    usage: onUsage,
    meta: onMeta,
    setup: showSettings,
    setupModels: onSetupModels,
    testResult: onTestResult,
    history: (m) => showHistory(m.items),
    panelClose: closePanel,
    compacted: onCompacted,
    info: (m) => add(m.warn ? 'info warn' : 'info', esc(m.text)),
    error: (m) => { const d = add('error', esc(m.text)); if (m.unlockUrl) d.appendChild(unlockRow(m.unlockUrl)); },
  };
  window.addEventListener('message', (ev) => {
    const m = ev.data;
    try { const h = m && handlers[m.type]; if (h) h(m); }
    catch (e) { add('error', esc(`Display problem (${m && m.type}): ${e.message}. If the chat looks wrong, click Redraw.`)); }
    updatePendingBar();
  });

  function onConfig(m) {
    const models = m.models.length ? m.models : [{ id: '' }];
    modelSel.innerHTML = models.map((x) => option(x.id, esc(x.id || '(no model set)') + (x.noTools ? ' (no tools)' : ''), x.id === m.model)).join('');
    modelSel.title = `${m.model} @ ${m.baseUrl} (approval: ${m.approvalMode})`;
  }
  function onClear() {
    log.innerHTML = '';
    $('todos').hidden = true;
    $('usage').textContent = '';
    toolEls.clear();
    stopWaiting(); drafts = [];
    replyEl = null; replyText = ''; reasoningEl = null;
  }
  function onQueued(m) {
    const d = add('user queued', `<div class="ut">${multiline(m.text)}</div>`
      + '<div class="qnote">Queued. Sent after the current step. <button class="qx" title="Remove this message">Remove</button></div>');
    d.dataset.qid = m.id;
    d.querySelector('.qx').onclick = () => { vscode.postMessage({ type: 'unqueue', id: m.id }); d.remove(); };
  }
  function onQueuedLeft(m) {
    removeQueued(m.ids);
    input.value = [input.value.trim(), m.text].filter(Boolean).join('\n\n');
    add('info', 'Your queued message was not sent. It is back in the input box.');
  }
  function onUser(m) {
    removeQueued(m.queuedIds);
    for (const bar of document.querySelectorAll('.planbar')) bar.remove();
    const d = add('user', `<div class="ut">${multiline(m.text)}</div>`
      + '<button class="rewind" title="Rewind: restore files the agent changed since this message and edit it">↶ Rewind</button>');
    d.querySelector('.rewind').onclick = () => vscode.postMessage({ type: 'revert', turn: m.turn });
  }
  function onAssistantStart() {
    replyText = ''; reasoningEl = null;
    dropDrafts();
    replyEl = add('assistant', '<div class="body"></div>');
    startWaiting();
  }

  /** Under the plan: Run plan carries it out with the normal tools; Keep planning goes back to the input. */
  function onPlanReady() {
    const reply = [...document.querySelectorAll('.msg.assistant')].pop();
    if (!reply || reply.querySelector('.planbar')) return;
    const bar = document.createElement('div');
    bar.className = 'planbar';
    bar.innerHTML = '<button class="primary" data-a="run">▶ Run plan</button><button data-a="keep">Keep planning</button>';
    bar.onclick = (e) => {
      const a = e.target.dataset && e.target.dataset.a;
      if (a === 'run' && !busy) {
        setPlanMode(false);
        vscode.postMessage({ type: 'send', text: 'Carry out the plan above.', includeContext: false, plan: false });
      } else if (a === 'keep') input.focus();
    };
    reply.appendChild(bar);
    scroll();
  }

  // ---------- waiting for the model ----------
  function startWaiting() {
    stopWaiting();
    waitStart = Date.now();
    waitEl = document.createElement('div');
    waitEl.className = 'wait';
    waitEl.textContent = 'Thinking…';
    replyEl.appendChild(waitEl);
    waitTimer = setInterval(() => {
      const secs = Math.round((Date.now() - waitStart) / 1000);
      waitEl.textContent = `Thinking… ${secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`}`;
    }, 1000);
  }
  function stopWaiting() {
    clearInterval(waitTimer); waitTimer = null;
    if (waitEl) { waitEl.remove(); waitEl = null; }
  }

  // ---------- tool calls the model is still writing ----------
  function onToolDraft(m) {
    stopWaiting();
    let row = drafts[m.index];
    if (!row) {
      row = drafts[m.index] = add('tool draft', toolRowHtml({ name: m.name, args: m.summary }));
      row.appendChild(Object.assign(document.createElement('pre'), { className: 'live' }));
    }
    row.querySelector('b').textContent = m.name;
    const what = argSummary(m.name, m.summary);
    row.querySelector('.arg').textContent = `${what ? `${what} · ` : ''}writing… ${fmt(m.chars)} chars`;
    const live = row.querySelector('.live');
    const follow = nearBottom();
    live.textContent = m.live.slice(-LIVE_OUTPUT_TAIL_CHARS);
    live.scrollTop = live.scrollHeight;
    if (follow) log.scrollTop = log.scrollHeight;
  }
  function dropDrafts() {
    for (const row of drafts) if (row) row.remove();
    drafts = [];
  }
  /** The real tool row takes the place of the first draft still showing (calls run in order). */
  function onTool(m) {
    const i = drafts.findIndex(Boolean);
    const row = add('tool', toolRowHtml(m));
    if (i >= 0) { drafts[i].replaceWith(row); drafts[i] = undefined; }
    toolEls.set(m.id, row);
  }

  function onDelta(m) {
    stopWaiting();
    replyText += m.text;
    // Re-render at most once per frame while text streams in.
    if (!renderPending) { renderPending = true; requestAnimationFrame(renderReply); }
  }
  function onReasoning(m) {
    stopWaiting();
    if (!replyEl) return;
    if (!reasoningEl) {
      const d = document.createElement('details');
      d.className = 'reasoning';
      d.innerHTML = '<summary>Thinking…</summary><pre></pre>';
      replyEl.insertBefore(d, replyEl.firstChild);
      reasoningEl = d.querySelector('pre');
    }
    reasoningEl.textContent += m.text;
  }
  function onAssistantEnd() {
    stopWaiting();
    renderReply();
    if (replyEl && !replyText.trim() && !reasoningEl) replyEl.remove();   // a tool-call-only reply
    replyEl = null;
  }
  function onToolOutput(m) {
    const d = toolEls.get(m.id);
    if (!d) return;
    let live = d.querySelector('.live');
    if (!live) { live = document.createElement('pre'); live.className = 'live'; d.appendChild(live); }
    const follow = nearBottom();
    live.textContent = (live.textContent + m.text.replace(ANSI_ESCAPE, '')).slice(-LIVE_OUTPUT_TAIL_CHARS);
    live.scrollTop = live.scrollHeight;
    if (follow) log.scrollTop = log.scrollHeight;
  }
  function onToolResult(m) {
    const d = toolEls.get(m.id);
    if (!d) return;
    d.classList.add(m.ok ? 'ok' : 'fail');
    const live = d.querySelector('.live'); if (live) live.remove();
    const st = d.querySelector('.st');
    if (st) st.textContent = m.denied ? '⊘' : m.ok ? '✓' : '✗';
    if (m.denied) { d.classList.add('denied'); addDeniedBadge(d); }
    const out = d.querySelector('.out'); if (out) out.textContent = m.output;
    const ap = d.querySelector('.approval'); if (ap) ap.remove();
  }
  function onToolDiff(m) {
    const d = toolEls.get(m.id);
    const det = d && d.querySelector('details');
    if (!det) return;
    d.querySelector('.arg').textContent = m.summary.replace(/^(Edit|Create|Overwrite) /, '');
    const args = det.querySelector('.args'); if (args) args.remove();
    const box = document.createElement('div');
    box.innerHTML = (m.explanation ? `<div class="why">${esc(m.explanation)}</div>` : '') + renderDiff(m.diff);
    det.insertBefore(box, det.querySelector('.out'));
  }
  function onApproval(m) {
    const row = toolEls.get(m.id) || add('tool', '');
    const box = approvalCard(m);
    const old = row.querySelector('.approval'); if (old) old.remove();   // re-sent after the panel reloaded
    const follow = nearBottom();
    row.appendChild(box);
    if (follow) log.scrollTop = log.scrollHeight;
    // Only take focus if the panel already has it — never steal focus from the editor, or from a message being typed.
    if (document.hasFocus() && follow && pendingCards()[0] === box && !composing()) focusCard(box);
  }
  function onTodos(m) {
    const t = $('todos');
    t.hidden = !m.todos.length;
    t.innerHTML = m.todos.map((x) => `<div class="todo ${x.status}">${TODO_ICON[x.status] || TODO_ICON.pending} ${esc(x.content)}</div>`).join('');
  }
  function onUsage(m) {
    const used = (m.usage && m.usage.prompt_tokens) || m.est;
    ctxText = used ? `${kTokens(used)} / ${kTokens(m.window)} ctx` : '';
    updateUsageText();
  }
  /** "Tokens this minute: 1,200 of 500,000 left, resets in 30s", leaving out parts the gateway didn't send. */
  function limitLine(label, remaining, limit, resetS) {
    if (remaining === undefined) return '';
    return `${label}: ${fmt(remaining)}${limit !== undefined ? ` of ${fmt(limit)}` : ''} left${resetS !== undefined ? `, resets in ${formatDuration(resetS)}` : ''}`;
  }
  // Rate-limit and key-expiry headers from the gateway.
  function onMeta(m) {
    const x = m.meta;
    if (x.creditsRemaining !== undefined) {
      creditText = `${fmt(x.creditsRemaining)}${x.creditsLimit !== undefined ? ` / ${fmt(x.creditsLimit)}` : ''} credits`;
      updateUsageText();
      if (x.creditsLimit && x.creditsRemaining < x.creditsLimit * LOW_CREDIT_SHARE && !budgetWarned) {
        budgetWarned = true;
        const reset = x.creditsResetS !== undefined ? `; they reset in ${formatDuration(x.creditsResetS)}` : '';
        add('info warn', esc(`⚠ Less than 10% of today's credits left (${fmt(x.creditsRemaining)} of ${fmt(x.creditsLimit)})${reset}. Long conversations use the most; /compact or a new chat uses less.`));
      }
    }
    const tip = [
      limitLine('Daily credits', x.creditsRemaining, x.creditsLimit, x.creditsResetS),
      limitLine('Tokens this minute', x.tokensRemaining, x.tokensLimit),
      limitLine('Requests this minute', x.requestsRemaining, x.requestsLimit),
    ].filter(Boolean).join('\n');
    if (tip) $('usage').title = tip;
    if (x.keyExpiringSoon && !expiryWarned) {
      expiryWarned = true;
      const when = x.keyExpiresAt ? new Date(x.keyExpiresAt).toLocaleString() : 'within 7 days';
      add('info warn', esc(`⚠ Your API key expires ${when}. Renew it, then update it under Settings.`));
    }
  }
  function onSetupModels(m) {
    if (!$('sModel')) return;
    combo.models = (m.models || []).map((x) => (typeof x === 'string' ? { id: x } : x)).filter((x) => x && x.id);
    combo.state = 'idle'; combo.error = m.error || '';
    if (!$('sList').hidden) renderList();
    updateHint();
  }
  function onTestResult(m) {
    const o = $('sOut'); if (!o) return;
    o.hidden = false;
    o.className = m.running ? '' : m.ok ? 'good' : 'bad';
    o.textContent = m.running ? 'Testing… (sends two small requests)' : m.lines.join('\n');
    const oldUnlock = o.parentNode.querySelector('.unlock'); if (oldUnlock) oldUnlock.remove();
    if (m.unlockUrl) o.after(unlockRow(m.unlockUrl));
  }
  function onCompacted(m) {
    const d = add('info compacted', `Conversation compacted: about ${kTokens(m.before)} → ${kTokens(m.after)} tokens. Files and Rewind for earlier edits are unaffected. `
      + '<details><summary>Summary the agent kept</summary><pre></pre></details>');
    d.querySelector('pre').textContent = m.summary;
    $('usage').textContent = '';
  }

  vscode.postMessage({ type: 'ready' });
})();
