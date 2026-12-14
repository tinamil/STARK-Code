const vscode = require('vscode');
const os = require('os');
const path = require('path');
const { Agent, displayArgs } = require('./agent');
const { pickerModels, listModels, testConnection } = require('./llm');
const { createEditorIo } = require('./editorio');
const { ChatStore } = require('./chatstore');
const { panelBody } = require('./panelhtml');
const { SUMMARY_ACK, REWIND_ACK, DENIED_PREFIX, DISPLAY_OUTPUT_CHARS } = require('./markers');

// The extension ID, command IDs and the secret's name still say oai-agent / oaiAgent: they predate
// the STARK Code name, and changing them would make VS Code treat upgrades as a new extension
// (losing the saved key and chats) or break users' keybindings.
const EXTENSION_ID = 'local.oai-agent';
const SECRET_KEY = 'oaiAgent.apiKey';
const PROPOSED_SCHEME = 'stark-code-proposed';   // documents shown on the right of "Open in diff editor"
const APPROVAL_MODES = ['ask', 'autoEdit', 'auto'];

// Settings live under "starkCode". They were "oaiAgent" before 0.14.0.
const CONFIG = 'starkCode';
const OLD_CONFIG = 'oaiAgent';
const CONFIG_KEYS = ['baseUrl', 'model', 'models', 'contextWindow', 'compactAt', 'compactTo', 'maxTokens', 'temperature', 'maxSteps', 'approvalMode',
    'autoApproveCommands', 'autoApproveReadOnlyCommands', 'autoApproveReadOnlyScripts', 'shell', 'commandTimeoutMs', 'maxToolOutputChars', 'extraHeaders', 'extraBody', 'customInstructions'];

function getConfig() {
  const c = vscode.workspace.getConfiguration(CONFIG);
  const o = {};
  for (const k of CONFIG_KEYS) o[k] = c.get(k);
  return o;
}

/** Moves settings saved under the old "oaiAgent" prefix to "starkCode", at the scope they were set. */
async function migrateSettings() {
  const T = vscode.ConfigurationTarget;
  const scopes = [['globalValue', T.Global], ['workspaceValue', T.Workspace], ['workspaceFolderValue', T.WorkspaceFolder]];
  for (const k of CONFIG_KEYS) {
    const old = vscode.workspace.getConfiguration(OLD_CONFIG).inspect(k);
    if (!old) continue;
    for (const [field, target] of scopes) {
      if (old[field] === undefined) continue;
      try {
        const cur = vscode.workspace.getConfiguration(CONFIG);
        if (cur.inspect(k)[field] === undefined) await cur.update(k, old[field], target);
        await vscode.workspace.getConfiguration(OLD_CONFIG).update(k, undefined, target);
      } catch { /* read-only or unavailable settings file: leave it */ }
    }
  }
}
function getRoot() {
  const f = vscode.workspace.workspaceFolders;
  return f && f.length ? f[0].uri.fsPath : os.homedir();
}
const stripContext = (t) => String(t || '').replace(/\n*<context>[\s\S]*<\/context>\s*$/, '');

class ChatViewProvider {
  constructor(context) {
    this.context = context;
    this.view = null;
    this.pending = new Map();     // approval id -> resolve
    this.pendingReqs = new Map(); // approval id -> request, so a reloaded panel can show it again
    this.proposals = new Map();   // id -> {path, newContent}
    this.serverModels = [];
    this.output = vscode.window.createOutputChannel('STARK Code');
    this.chats = new ChatStore(vscode.Uri.joinPath(context.globalStorageUri, 'chats').fsPath);
    this.proposedProvider = {
      provideTextDocumentContent: (uri) => {
        const p = this.proposals.get(new URLSearchParams(uri.query).get('id'));
        return p ? p.newContent : '';
      },
    };
    this.agent = new Agent({
      getConfig, getRoot,
      io: createEditorIo(vscode),
      getApiKey: () => this.getKey(),
      ui: {
        post: (m) => this.post(m),
        log: (t) => this.output.append(t),
        registerProposal: (id, p) => this.proposals.set(id, p),
        approve: (req) => new Promise((resolve) => {
          if (this.agent.abort && this.agent.abort.signal.aborted) { resolve({ decision: 'no' }); return; }
          this.pending.set(req.id, resolve);
          this.pendingReqs.set(req.id, req);
          this.updateApprovalContext();
          this.post({ type: 'approval', ...req });
          const onAbort = () => this.resolveApproval(req.id, { decision: 'no' });
          this.agent.abort && this.agent.abort.signal.addEventListener('abort', onAbort, { once: true });
        }),
      },
    });
  }

  async getKey() { return (await this.context.secrets.get(SECRET_KEY)) || ''; }
  post(m) {
    if (this.view) this.view.webview.postMessage(m);
    // Save as the conversation grows, not only when a request finishes, so a run that never
    // finishes (VS Code closed, a stuck command) is still in History.
    if (m.type === 'user' || m.type === 'assistantEnd' || m.type === 'toolResult' || m.type === 'approval') this.saveChatSoon();
  }

  // At most one save every 2 s while the agent works: a save writes the whole chat, including
  // Rewind's file copies, and steady activity must not keep postponing it.
  saveChatSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.saveChat(), 2000);
  }

  updateApprovalContext() {
    vscode.commands.executeCommand('setContext', 'oaiAgent.awaitingApproval', this.pending.size > 0);
  }
  resolveApproval(id, answer) {
    const r = this.pending.get(id);
    if (!r) return;
    this.pending.delete(id);
    this.pendingReqs.delete(id);
    this.updateApprovalContext();
    this.post({ type: 'approvalDone', id });
    r(answer);
  }
  /** Used by keyboard commands: answer the oldest pending approval. */
  answerOldest(decision) {
    const id = this.pending.keys().next().value;
    if (id) this.resolveApproval(id, { decision });
  }

  sendConfig() {
    const c = getConfig();
    const models = pickerModels(this.serverModels, c.models, c.model);
    this.post({ type: 'config', model: c.model, baseUrl: c.baseUrl, models, approvalMode: c.approvalMode });
  }
  async refreshServerModels() {
    try { this.serverModels = await listModels({ baseUrl: getConfig().baseUrl, apiKey: await this.getKey(), headers: getConfig().extraHeaders }); }
    catch { this.serverModels = []; }
    this.sendConfig();
  }

  resolveWebviewView(view) {
    this.view = view;
    this.render();
    view.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => this.post({ type: 'error', text: String(e.message || e) })));
  }

  /** (Re)loads the panel's page. On load it sends "ready" and is rebuilt from the agent's state. */
  render() {
    const view = this.view;
    if (!view) return;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    const js = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.js'));
    const css = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
    view.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${css}"></head><body>
${panelBody()}
<script nonce="${nonce}" src="${js}"></script></body></html>`;
  }

  /** Throws away the panel's page and rebuilds it, for when the display gets out of step. */
  refresh(draft) {
    this.draft = typeof draft === 'string' ? draft : '';
    this.render();
  }

  /** Messages from the panel (media/main.js). */
  async onMessage(m) {
    switch (m.type) {
      case 'ready': await this.onReady(); break;
      case 'refresh': this.refresh(m.draft); break;
      // ----- conversation -----
      case 'send': await this.sendMessage(m.text, m.includeContext, m.plan); break;
      case 'queue': await this.queueMessage(m.text, m.includeContext, m.plan); break;
      case 'unqueue': this.agent.unqueue(m.id); break;
      case 'stop': this.agent.stop(); break;
      case 'compact': if (await this.agent.compactNow((m.focus || '').trim())) await this.saveChat(); break;
      case 'new': await this.newChat(); break;
      case 'setModel': await vscode.workspace.getConfiguration(CONFIG).update('model', m.model, vscode.ConfigurationTarget.Global); break;
      // ----- approvals -----
      case 'approve': this.resolveApproval(m.id, { decision: m.decision, feedback: m.feedback }); break;
      case 'diff': this.showDiff(m.id); break;
      // ----- settings -----
      case 'getSetup': this.post({ type: 'setup', ...(await this.setupState()) }); break;
      case 'testSetup': await this.testSetup(m); break;
      case 'fetchModels': await this.fetchModels(m); break;
      case 'saveSetup': await this.saveSetup(m); break;
      case 'openUnlock': await this.openUnlock(m.url); break;
      case 'openSettings': vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${EXTENSION_ID}`); break;
      // ----- history -----
      case 'history': this.post({ type: 'history', items: await this.listChats() }); break;
      case 'loadChat': await this.loadChat(m.id); break;
      case 'deleteChat':
        await this.chats.remove(m.id);
        this.post({ type: 'history', items: await this.listChats() });
        break;
      // ----- rewind -----
      case 'revert': await this.revert(m.turn); break;
    }
  }

  /**
   * The panel (re)loaded: VS Code recreates it when the view is moved or reloaded, and Redraw reloads
   * it. Rebuild it from the agent's state so a running task and any waiting prompt stay reachable.
   */
  async onReady() {
    if (this.agent.messages.length) {
      this.replay();
      this.post({ type: 'status', busy: this.agent.busy });
      // A reply that is being written right now: show what has arrived; later text keeps appending.
      if (typeof this.agent.streaming === 'string') {
        this.post({ type: 'assistantStart' });
        if (this.agent.streaming) this.post({ type: 'delta', text: this.agent.streaming });
      }
      for (const req of this.pendingReqs.values()) this.post({ type: 'approval', ...req });
      for (const q of this.agent.queued) this.post({ type: 'queued', id: q.id, text: q.display });
    }
    if (this.draft) { this.post({ type: 'restoreInput', text: this.draft }); this.draft = ''; }
    this.sendConfig();
    this.refreshServerModels();
    if (!getConfig().model) this.post({ type: 'setup', ...(await this.setupState()), first: true });
  }

  async sendMessage(text, includeContext, plan) {
    await this.agent.run(text + (includeContext ? this.editorContext() : ''), text, { plan: !!plan });
    await this.saveChat();
  }

  /** Typed while the agent works: delivered after the current step. If it just finished, send normally. */
  async queueMessage(text, includeContext, plan) {
    if (!this.agent.busy) { await this.sendMessage(text, includeContext, plan); return; }
    const id = this.agent.enqueue(text + (includeContext ? this.editorContext() : ''), text);
    this.post({ type: 'queued', id, text });
  }

  async testSetup(m) {
    this.post({ type: 'testResult', running: true });
    const apiKey = m.apiKey ? m.apiKey : await this.getKey();
    const { extraHeaders, extraBody } = getConfig();
    const r = await testConnection({ baseUrl: m.baseUrl, model: m.model, apiKey, headers: extraHeaders, extraBody });
    this.post({ type: 'testResult', ...r });
  }

  async fetchModels(m) {
    const apiKey = m.apiKey ? m.apiKey : await this.getKey();
    try {
      const models = await listModels({ baseUrl: m.baseUrl, apiKey, headers: getConfig().extraHeaders });
      this.post({ type: 'setupModels', models });
    } catch (e) {
      this.post({ type: 'setupModels', models: [], error: e.cause?.message || e.message });
    }
  }

  async saveSetup(m) {
    const c = vscode.workspace.getConfiguration(CONFIG);
    const save = (key, value) => c.update(key, value, vscode.ConfigurationTarget.Global);
    await save('baseUrl', m.baseUrl);
    await save('model', m.model);
    if (APPROVAL_MODES.includes(m.approvalMode) && m.approvalMode !== c.get('approvalMode')) await save('approvalMode', m.approvalMode);
    // A memory preset sets both compaction sizes. "Custom" sends neither and leaves them alone.
    const at = Number(m.compactAt), to = Number(m.compactTo);
    const validPreset = at > 0 && to > 0 && to < at;
    if (validPreset && (at !== c.get('compactAt') || to !== c.get('compactTo'))) {
      await save('compactAt', at);
      await save('compactTo', to);
    }
    // null clears the key; an empty string keeps the saved one.
    if (m.apiKey === null) await this.context.secrets.delete(SECRET_KEY);
    else if (m.apiKey) await this.context.secrets.store(SECRET_KEY, m.apiKey);
    this.post({ type: 'panelClose' });
    this.refreshServerModels();
  }

  /** Opens the gateway's key-unlock page: only https URLs, and only on the user's click. */
  async openUnlock(url) {
    if (typeof url === 'string' && /^https:\/\//i.test(url)) await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  async setupState() {
    const c = getConfig();
    return { baseUrl: c.baseUrl, model: c.model, compactAt: c.compactAt, compactTo: c.compactTo, approvalMode: c.approvalMode, hasKey: !!(await this.getKey()), version: this.context.extension.packageJSON.version };
  }

  editorContext() {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.uri.scheme !== 'file') return '';
    const file = vscode.workspace.asRelativePath(ed.document.uri);
    const sel = ed.selection;
    if (sel.isEmpty) return `\n\n<context>Active file in editor: ${file} (cursor at line ${sel.active.line + 1})</context>`;
    const text = ed.document.getText(sel).slice(0, 20000);
    return `\n\n<context>Selected text in ${file} (lines ${sel.start.line + 1}-${sel.end.line + 1}):\n\`\`\`\n${text}\n\`\`\`</context>`;
  }

  async showDiff(id) {
    const p = this.proposals.get(id);
    if (!p) return;
    const exists = await vscode.workspace.fs.stat(vscode.Uri.file(p.path)).then(() => true, () => false);
    const left = exists ? vscode.Uri.file(p.path) : vscode.Uri.parse(`${PROPOSED_SCHEME}:/empty?id=__none__`);
    const right = vscode.Uri.parse(`${PROPOSED_SCHEME}:/${path.basename(p.path)}?id=${encodeURIComponent(id)}`);
    vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(p.path)} (proposed)`);
  }

  clearPending() {
    for (const id of [...this.pending.keys()]) this.resolveApproval(id, { decision: 'no' });
    this.proposals.clear();
  }

  async newChat() {
    this.agent.stop();
    this.clearPending();
    // Let the stopped run finish writing to the old chat before starting a new one.
    await this.agent.idle();
    await this.saveChat();
    this.agent.reset();
    this.post({ type: 'clear' });
  }

  // ----- persistence -----
  /** Saves the current chat. Saves run one at a time, each with the latest state. */
  saveChat() {
    clearTimeout(this.saveTimer); this.saveTimer = null;
    this.saving = (this.saving || Promise.resolve()).then(async () => {
      if (!this.agent.messages.some((m) => m.role === 'user')) return;
      try { await this.chats.save(this.agent.toJSON()); }
      catch (e) { this.post({ type: 'error', text: `Could not save this chat: ${e.message}` }); }
    });
    return this.saving;
  }

  async listChats() {
    const items = await this.chats.list(getRoot());
    return items.map((c) => ({ ...c, current: c.id === this.agent.chatId }));
  }

  async loadChat(id) {
    if (this.agent.busy) { this.post({ type: 'info', text: 'Stop the agent before switching chats.' }); return; }
    await this.saveChat();
    const d = await this.chats.load(id);
    this.clearPending();
    this.agent.load(d);
    this.replay();
    this.post({ type: 'panelClose' });
  }

  /** Rebuild the webview transcript from agent.messages. */
  replay() {
    this.post({ type: 'clear' });
    const msgs = this.agent.messages;
    const results = new Map(msgs.filter((m) => m.role === 'tool').map((m) => [m.tool_call_id, m.content]));
    let todos = null;
    for (const m of msgs) {
      if (m.role === 'user') {
        // Messages the user typed have a turn number; the rest were written by the agent.
        if (m._turn) this.post({ type: 'user', text: m._display || stripContext(m.content), turn: m._turn });
        else if (String(m.content).startsWith('[Summary')) this.post({ type: 'info', text: 'Earlier conversation was summarized.' });
      } else if (m.role === 'assistant') {
        // The agent's own acknowledgements after a summary or a rewind are not shown.
        if (m.content && m.content !== SUMMARY_ACK && m.content !== REWIND_ACK) {
          this.post({ type: 'assistantStart' });
          this.post({ type: 'delta', text: m.content });
          this.post({ type: 'assistantEnd' });
        }
        for (const tc of m.tool_calls || []) {
          let args;
          try { args = JSON.parse(tc.function.arguments); } catch { args = tc.function.arguments; }
          if (tc.function.name === 'todo_write' && args && args.todos) todos = args.todos;
          this.post({ type: 'tool', id: tc.id, name: tc.function.name, args: displayArgs(args) });
          const result = results.get(tc.id);
          if (result !== undefined) {
            const text = String(result);
            const denied = text.startsWith(DENIED_PREFIX);
            const ok = !denied && !text.startsWith('Error:');
            this.post({ type: 'toolResult', id: tc.id, ok, output: text.slice(0, DISPLAY_OUTPUT_CHARS), denied });
          }
        }
      }
    }
    if (todos) this.post({ type: 'todos', todos });
    this.post({ type: 'planMode', on: !!this.agent.planMode });
    const last = msgs[msgs.length - 1];
    if (last && last._plan) this.post({ type: 'planReady' });
  }

  async revert(turn) {
    if (this.agent.busy) { this.post({ type: 'info', text: 'Stop the agent before rewinding.' }); return; }
    const files = this.agent.changedSince(turn).map((p) => vscode.workspace.asRelativePath(p));
    const ok = await vscode.window.showWarningMessage('Rewind the conversation to this message?', { modal: true, detail: rewindDetail(files) }, 'Rewind');
    if (ok !== 'Rewind') return;
    const r = await this.agent.revertTo(turn);
    this.replay();
    this.post({ type: 'info', text: `Rewound${r.files.length ? `, restored ${r.files.length} file(s)` : ''}.` });
    if (r.skipped && r.skipped.length) this.post({ type: 'error', text: `Not restored (too large to keep a copy, over 2 MB): ${r.skipped.map((p) => vscode.workspace.asRelativePath(p)).join(', ')}` });
    if (r.text) this.post({ type: 'restoreInput', text: r.text });
    await this.saveChat();
  }
}

async function activate(context) {
  await migrateSettings();
  const provider = new ChatViewProvider(context);
  activeProvider = provider;
  // Always-visible way back to the panel, wherever it is docked or hidden.
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.text = '$(comment-discussion) STARK Code';
  status.tooltip = `Open the STARK Code chat (Ctrl+Alt+S). Version ${context.extension.packageJSON.version}`;
  status.command = 'oaiAgent.open';
  status.show();
  context.subscriptions.push(
    status,
    vscode.commands.registerCommand('oaiAgent.open', () => vscode.commands.executeCommand('oaiAgent.chat.focus')),
    vscode.window.registerWebviewViewProvider('oaiAgent.chat', provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.registerTextDocumentContentProvider(PROPOSED_SCHEME, provider.proposedProvider),
    vscode.commands.registerCommand('oaiAgent.setApiKey', async () => {
      const v = await vscode.window.showInputBox({ prompt: 'API key for the OpenAI-compatible endpoint (leave empty to clear)', password: true, ignoreFocusOut: true });
      if (v === undefined) return;
      if (v) await context.secrets.store(SECRET_KEY, v); else await context.secrets.delete(SECRET_KEY);
      vscode.window.showInformationMessage(v ? 'STARK Code: API key saved.' : 'STARK Code: API key cleared.');
    }),
    vscode.commands.registerCommand('oaiAgent.newChat', () => provider.newChat()),
    vscode.commands.registerCommand('oaiAgent.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('oaiAgent.stop', () => provider.agent.stop()),
    vscode.commands.registerCommand('oaiAgent.approve', () => provider.answerOldest('yes')),
    vscode.commands.registerCommand('oaiAgent.deny', () => provider.answerOldest('no')),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(CONFIG)) provider.sendConfig();
    }),
  );
  // Returned for the tests that run inside VS Code (test/vscode).
  return { provider };
}

/** The rewind confirmation's details: which files go back (the first few), and what isn't tracked. */
function rewindDetail(files) {
  if (!files.length) return 'No files were changed by the agent since that message.';
  const MAX_FILES_LISTED = 15;
  const more = files.length > MAX_FILES_LISTED ? `\n…and ${files.length - MAX_FILES_LISTED} more` : '';
  return `These files will be restored to their state before that message:\n${files.slice(0, MAX_FILES_LISTED).join('\n')}${more}\n\nChanges made by shell commands are not tracked.`;
}

let activeProvider = null;
// VS Code is closing: save the chat, even mid-run.
function deactivate() { return activeProvider ? activeProvider.saveChat() : undefined; }

module.exports = { activate, deactivate };
