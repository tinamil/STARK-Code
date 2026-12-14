const fs = require('fs');
const path = require('path');
const { streamChat } = require('./llm');
const { toolDefs, getTool, truncate, resolvePath } = require('./tools');
const { buildSystemPrompt } = require('./prompt');
const { diffLines } = require('./diff');
const readonly = require('./readonly');
const textfile = require('./textfile');
const psreadonly = require('./psreadonly');
const { resolveShell } = require('./shell');
const { RateLimits, isContextOverflow, sleep, TPM_HEADROOM } = require('./limits');
const { Compaction } = require('./compaction');
const { REWIND_NOTE, REWIND_ACK, DENIED_PREFIX, INTERRUPTED, DISPLAY_OUTPUT_CHARS } = require('./markers');
const { toolDraft } = require('./tooldraft');

// Rewind keeps a copy of each file before the agent first changes it in a turn; larger files are not copied.
const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024;
const DEFAULT_CHARS_PER_TOKEN = 3.5;
// Retrying failed model requests (network errors, 429, 5xx).
const MAX_RETRIES = 5;
const MAX_RETRY_WAIT_S = 120;
// When the model says the request is too large: learn a smaller window and try again, a few times per chat.
const MAX_OVERFLOW_RETRIES = 3;
const MIN_LEARNED_WINDOW = 8000;
const LEARNED_WINDOW_SHARE = 0.8;   // use 80% of the size that was refused
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 20000;
// Added to the user's message in plan mode. The panel shows the message without it.
const PLAN_NOTE = '\n\n[Plan mode: investigate only. You can read files and run commands that change nothing; '
  + 'file edits are not available. When you understand enough, reply with a short numbered plan of the changes you '
  + 'would make, then stop. The user will review it and tell you when to carry it out.]';
const DRAFT_UPDATE_MS = 150;     // tool-call previews update at most this often
const DRAFT_LIVE_CHARS = 3000;    // and show only the latest part of what is being written
// Strip internal fields (prefixed with _) before sending to the API.
// Also drop empty content on tool-call-only assistant messages (chats saved by older versions have "").
const forApi = (msgs) => msgs.map((m) => {
  const o = {};
  for (const k in m) if (k[0] !== '_') o[k] = m[k];
  if (o.role === 'assistant' && o.tool_calls && o.tool_calls.length && !o.content) delete o.content;
  return o;
});

// Commands that always require approval, regardless of mode or "always allow".
const DANGER = [
  /\brm\s+(-\S*[rRf]|--recursive|--force)/, /\bgit\s+push\b.*(\s-f\b|--force)/, /\bgit\s+reset\s+--hard/,
  /\bgit\s+clean\b.*\s-\S*f/, /\bgit\s+(checkout|restore)\s+(--\s+)?\.(\s|$)/, /\bgit\s+branch\s+-D\b/,
  /\bgit\s+(rebase|filter-branch|stash\s+(drop|clear))\b/, /\bdrop\s+(table|database|schema)\b/i, /\btruncate\s+table\b/i,
  /\bdelete\s+from\b/i, /\bmkfs\b/, /\bdd\s+.*\bof=/, /\b(shutdown|reboot|halt)\b/, /\bdel\s+.*\/[sq]\b/i,
  /\b(rmdir|rd)\s+.*\/s\b/i,
  // Any delete: a delete command at the start of a command (also after ; & | ( or cmd /c, or through
  // xargs), whether it removes one file or a whole tree. Plus git rm and find -delete.
  /(^|[;&|({]\s*|\bxargs\s+(-\S+\s+)*|\/c\s+)(rm|unlink|Remove-Item|ri|del|erase|rd|rmdir)(\s|$)/im, /\bgit\s+rm\b/, /\bfind\b.*\s-delete\b/,
  /\bformat\s+[a-z]:/i, /\bch(mod|own)\s+-R\b/, /\bsudo\b/,
  /:\(\)\s*\{/, />\s*\/dev\/sd/, /\bkubectl\s+delete\b/, /\bterraform\s+(destroy|apply)\b/, /\b(npm|yarn|pnpm)\s+publish\b/,
  /\bdocker\s+(system\s+prune|rm|rmi|volume\s+rm)\b/, /\b(curl|wget)\b.*\|\s*(sudo\s+)?(ba|z)?sh\b/,
];
const isDangerous = (cmd) => DANGER.some((re) => re.test(cmd));
const isOutside = (root, p) => { const r = path.relative(root, p); return r === '..' || r.startsWith('..' + path.sep) || path.isAbsolute(r); };

/**
 * ui: { post(msg), approve({id,name,summary,canDiff}) -> Promise<{decision:'yes'|'no'|'always', feedback?}>,
 *       registerProposal(id, {path,newContent}), log(text) }
 */
class Agent {
  /** io: { readText(path), writeText(path, text, encoding) }; defaults to plain file I/O (src/textfile.js). */
  constructor({ getConfig, getApiKey, getRoot, ui, io }) {
    this.getConfig = getConfig; this.getApiKey = getApiKey; this.getRoot = getRoot; this.ui = ui;
    this.io = io || textfile;
    this.charsPerToken = DEFAULT_CHARS_PER_TOKEN;   // calibrated from the gateway's real token counts
    this.limits = null;       // latest gateway rate-limit headers (per key, kept across chats)
    this.limitsAt = 0;
    this.capNoticeShown = false;
    this.reset();
  }

  reset() {
    this.messages = [];
    this.planMode = false;
    this.checkpoints = [];   // {turn, path, before: string|null}
    this.turnCounter = 0;
    this.chatId = `${Date.now()}`;
    this.created = Date.now();
    this.readFiles = new Set();
    this.learnedWindow = 0;    // lower limit discovered from a context-overflow error, for this chat
    this.overflowRetries = 0;  // retries of the current step after a too-large request
    this.pinned = { requests: [], todos: null };   // kept word for word across summaries
    this.title = '';
    this.sessionAllowed = new Set();
    this.busy = false;
    this.abort = null;
    this.streaming = null;
    this.queued = [];          // messages typed while the agent works: {id, text, display}
  }

  /** Add a message while the agent is working; it is delivered after the current step. */
  enqueue(text, display) {
    const id = `q${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    this.queued.push({ id, text, display: display || text });
    return id;
  }
  unqueue(id) { this.queued = this.queued.filter((q) => q.id !== id); }

  /**
   * Deliver everything queued as one new user turn (several messages are joined with a blank line).
   * Only called between steps, when every tool call has its result.
   */
  takeQueued() {
    if (!this.queued.length) return false;
    const batch = this.queued.splice(0);
    const display = batch.map((q) => q.display).join('\n\n');
    this.turn = ++this.turnCounter;
    this.messages.push({ role: 'user', content: batch.map((q) => q.text).join('\n\n'), _turn: this.turn, _display: display });
    this.ui.post({ type: 'user', text: display, turn: this.turn, queuedIds: batch.map((q) => q.id) });
    return true;
  }

  stop() { if (this.abort) this.abort.abort(); }

  toJSON() {
    return { id: this.chatId, created: this.created, updated: Date.now(), root: this.getRoot(),
      title: this.title || '(untitled)', messages: this.messages,
      checkpoints: this.checkpoints, turnCounter: this.turnCounter, pinned: this.pinned, planMode: !!this.planMode };
  }

  load(d) {
    this.reset();
    this.chatId = d.id; this.created = d.created; this.messages = d.messages || [];
    this.checkpoints = d.checkpoints || []; this.turnCounter = d.turnCounter || 0;
    this.pinned = d.pinned || { requests: [], todos: null };
    this.planMode = !!d.planMode;
    this.title = d.title && d.title !== '(untitled)' ? d.title : '';
    this.closeUnfinishedToolCalls();
    // Refresh the system prompt (environment/date/project instructions may have changed).
    if (this.messages[0] && this.messages[0].role === 'system') this.messages[0].content = buildSystemPrompt(this.getRoot(), this.getConfig());
  }

  /**
   * A chat saved mid-run (VS Code closed, or crashed) can end with tool calls that never got a result.
   * The API rejects that, so give each one a result saying it did not finish.
   */
  closeUnfinishedToolCalls() {
    const answered = new Set(this.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role !== 'assistant' || !m.tool_calls) continue;
      const missing = m.tool_calls.filter((tc) => !answered.has(tc.id));
      // Results go right after their assistant message, before anything that followed it.
      this.messages.splice(i + 1, 0, ...missing.map((tc) => ({ role: 'tool', tool_call_id: tc.id, content: 'Did not finish: VS Code was closed while this was running or waiting for approval.' })));
    }
  }

  /** Files changed since (and including) the given user turn. */
  changedSince(turn) {
    return [...new Set(this.checkpoints.filter((c) => c.turn >= turn).map((c) => c.path))];
  }

  /** Restore files to their state before `turn` and rewind the conversation to just before that message. */
  async revertTo(turn) {
    if (this.busy) throw new Error('Stop the agent before rewinding.');
    const cps = this.checkpoints.filter((c) => c.turn >= turn);
    const restored = new Set(), skipped = new Set();
    // Newest first, so each file ends up as it was before its earliest change.
    for (const c of cps.slice().reverse()) {
      if (c.skipped) { skipped.add(c.path); continue; }
      await this.restoreCheckpoint(c);
      restored.add(c.path);
      skipped.delete(c.path);
    }
    this.checkpoints = this.checkpoints.filter((c) => c.turn < turn);
    this.pinned.requests = this.pinned.requests.filter((r) => r.turn < turn);
    const idx = this.messages.findIndex((m) => m.role === 'user' && m._turn === turn);
    let text = '';
    if (idx > 0) {
      text = this.messages[idx]._display || '';
      this.messages = this.messages.slice(0, idx);
    } else {
      // That message was summarized away: keep the conversation and tell the model what happened.
      this.messages.push({ role: 'user', content: REWIND_NOTE }, { role: 'assistant', content: REWIND_ACK });
    }
    this.readFiles.clear();
    return { files: [...restored], skipped: [...skipped].filter((p) => !restored.has(p)), text };
  }

  /** Put one file back as a checkpoint recorded it: deleted (it didn't exist), raw bytes, or text. */
  async restoreCheckpoint(c) {
    if (c.before === null) {
      try { await fs.promises.unlink(c.path); } catch { /* already gone */ }
    } else if (c.bytes) {
      await fs.promises.mkdir(path.dirname(c.path), { recursive: true });
      await fs.promises.writeFile(c.path, Buffer.from(c.bytes, 'base64'));
    } else {
      await this.io.writeText(c.path, c.before, c.encoding || 'utf8');
    }
  }

  /** Resolves once any in-flight run has fully finished. */
  async idle() { if (this.running) await this.running.catch(() => {}); }

  /** opts.plan: plan mode, where the agent only looks and ends with a plan (see PLAN_NOTE). */
  run(userText, displayText, opts = {}) {
    if (this.busy) return Promise.resolve();
    this.planMode = !!opts.plan;
    this.running = this._run(userText, displayText);
    return this.running;
  }

  async _run(userText, displayText) {
    if (this.busy) return;
    this.busy = true;
    this.abort = new AbortController();
    this.ui.post({ type: 'status', busy: true });
    const cfg = this.getConfig();
    const root = this.getRoot();
    try {
      if (!cfg.model) throw new Error('No model configured. Set "starkCode.model" in Settings.');
      if (!this.messages.length) this.messages.push({ role: 'system', content: buildSystemPrompt(root, cfg) });
      this.turn = ++this.turnCounter;
      this.messages.push({ role: 'user', content: userText + (this.planMode ? PLAN_NOTE : ''), _turn: this.turn, _display: displayText || userText });
      if (!this.title) this.title = String(displayText || userText).slice(0, 80);
      this.ui.post({ type: 'user', text: displayText || userText, turn: this.turn });
      await this.loop(cfg, root);
      this.markPlan();
    } catch (e) {
      if (this.abort.signal.aborted) this.ui.post({ type: 'info', text: 'Stopped.' });
      else this.ui.post({ type: 'error', text: String(e.message || e), unlockUrl: e.unlockUrl });
    } finally {
      this.busy = false;
      // Messages still queued (stopped, failed, or step limit): hand them back to the input box.
      const left = this.queued.splice(0);
      if (left.length) this.ui.post({ type: 'queuedLeft', ids: left.map((q) => q.id), text: left.map((q) => q.display).join('\n\n') });
      this.ui.post({ type: 'status', busy: false });
    }
  }

  async callModel(cfg, messages, withTools, onText, onReasoning, onToolCall) {
    const apiKey = await this.getApiKey();
    for (let attempt = 0; ; attempt++) {
      let streamed = false;
      try {
        const sent = forApi(messages);
        const tools = withTools ? this.toolList() : undefined;
        const sentChars = JSON.stringify(sent).length + (tools ? JSON.stringify(tools).length : 0);
        await this.throttle(Math.ceil(sentChars / this.charsPerToken));
        const r = await streamChat({
          baseUrl: cfg.baseUrl, apiKey, model: cfg.model, messages: sent,
          tools,
          signal: this.abort.signal,
          onText: (t) => { streamed = true; onText && onText(t); },
          onReasoning: (t) => { streamed = true; onReasoning && onReasoning(t); },
          onToolCall,
          extraBody: cfg.extraBody, headers: cfg.extraHeaders,
          maxTokens: cfg.maxTokens, temperature: cfg.temperature,
        });
        if (r.meta && Object.keys(r.meta).length) { this.updateLimits(r.meta); this.ui.post({ type: 'meta', meta: r.meta }); }
        if (r.usage) this.calibrate(sentChars, r.usage.prompt_tokens);
        return r;
      } catch (e) {
        if (e.meta) this.updateLimits(e.meta);
        // Larger than the per-minute token limit: retrying can never succeed; the caller compacts instead.
        const tpm = this.limits && this.limits.tokensLimit;
        if (tpm && this.est(messages) > tpm * TPM_HEADROOM && /^HTTP 429\b/.test(e.message || '')) { e.tooLarge = true; throw e; }
        if (this.abort.signal.aborted || streamed || !e.retryable || attempt >= MAX_RETRIES) throw e;
        const waitS = retryDelaySeconds(e, attempt);
        const why = /HTTP 429/.test(e.message) ? 'Rate limited' : e.message.slice(0, 200);
        this.ui.post({ type: 'info', text: `${why}. Retrying in ${Math.round(waitS)}s (${attempt + 1}/${MAX_RETRIES})…` });
        await sleep(waitS * 1000, this.abort.signal);
        if (this.abort.signal.aborted) throw e;
      }
    }
  }

  async loop(cfg, root) {
    const signal = this.abort.signal;
    for (let step = 0; step < (cfg.maxSteps || 100); step++) {
      // Not right after another user message (e.g. the automatic "continue"), so user messages never come two in a row.
      if (step > 0 && this.messages[this.messages.length - 1].role !== 'user') this.takeQueued();
      await this.maybeCompact(cfg);

      let partial = '';
      this.streaming = '';   // reply text so far, so a reloaded panel can show it
      this.ui.post({ type: 'assistantStart' });
      let r;
      try {
        r = await this.callModel(cfg, this.messages, true,
          (t) => { partial += t; this.streaming = partial; this.ui.post({ type: 'delta', text: t }); },
          (t) => this.ui.post({ type: 'reasoning', text: t }),
          this.toolDraftSender());
      } catch (e) {
        if (signal.aborted && partial) this.messages.push({ role: 'assistant', content: partial + '\n[interrupted by user]' });
        // The request was too large. Shrink the history and retry the step (a few times per chat).
        const canRetry = !signal.aborted && !partial && this.overflowRetries < MAX_OVERFLOW_RETRIES;
        if (canRetry && e.tooLarge) {
          // Larger than the per-minute token limit: effectiveWindow() already caps to it, so the next
          // maybeCompact() shrinks the history.
          this.overflowRetries++;
          step--;
          continue;
        }
        if (canRetry && isContextOverflow(e)) {
          // The model's real limit is below the configured window: learn a smaller one for this chat.
          this.overflowRetries++;
          this.learnWindowFromOverflow(cfg);
          step--;
          continue;
        }
        throw e;
      } finally {
        this.streaming = null;
        this.ui.post({ type: 'assistantEnd' });
      }
      this.overflowRetries = 0;
      if (r.usage) this.ui.post({ type: 'usage', usage: r.usage, est: this.est(this.messages), window: this.effectiveWindow(cfg) });

      // Match the gateway's documented shape: a tool-call-only assistant message has no content
      // field (an empty string can reach Gemini as an empty text part, which it rejects).
      const msg = { role: 'assistant' };
      if (r.content || !r.toolCalls.length) msg.content = r.content || '';
      if (r.toolCalls.length) msg.tool_calls = r.toolCalls;
      this.messages.push(msg);

      if (!r.toolCalls.length) {
        if (r.finishReason === 'length') {
          this.messages.push({ role: 'user', content: 'Your response was cut off by the output token limit. Continue exactly where you left off.' });
          continue;
        }
        if (this.takeQueued()) continue;   // the user added instructions while this reply was being written
        return;
      }

      const stopAfter = await this.runToolCalls(r.toolCalls, cfg, root);
      if (signal.aborted) throw new Error('aborted');
      if (stopAfter) {
        if (this.takeQueued()) continue;   // the user already said what to do instead
        this.ui.post({ type: 'info', warn: true, text: 'You denied that action, so the agent stopped. Tell it what to do instead.' });
        return;
      }
    }
    this.ui.post({ type: 'info', text: `Reached max steps (${cfg.maxSteps}). Send "continue" to keep going.` });
  }

  learnWindowFromOverflow(cfg) {
    const refused = Math.min(this.est(this.messages), this.effectiveWindow(cfg));
    this.learnedWindow = Math.max(MIN_LEARNED_WINDOW, Math.floor(refused * LEARNED_WINDOW_SHARE));
    const configured = Math.round((cfg.contextWindow || 0) / 1000);
    this.ui.post({ type: 'info', text: `The model's context limit is smaller than the configured ${configured}k. Using about ${Math.round(this.learnedWindow / 1000)}k for this chat and summarizing earlier messages.` });
  }

  /**
   * Runs one reply's tool calls in order and adds their results to the conversation. Every call
   * gets a result, even when skipped. Returns true when the user denied one without feedback:
   * the remaining calls are skipped and the agent stops.
   */
  /**
   * Shows tool calls in the panel while the model is still writing them: the tool name, then its
   * path or command, then the content being written. Sent a few times a second at most.
   */
  toolDraftSender() {
    const lastSent = [];
    return (index, call) => {
      const name = call.function.name;
      if (!name) return;
      const now = Date.now();
      if (lastSent[index] && now - lastSent[index] < DRAFT_UPDATE_MS) return;
      lastSent[index] = now;
      const { summary, live } = toolDraft(call.function.arguments);
      this.ui.post({ type: 'toolDraft', index, name, summary, live: live.slice(-DRAFT_LIVE_CHARS), chars: call.function.arguments.length });
    };
  }

  /** The tools offered to the model. Plan mode leaves out the ones that change files. */
  toolList() {
    return this.planMode ? toolDefs().filter((d) => getTool(d.function.name).category !== 'edit') : toolDefs();
  }

  /** A plan-mode run that ended with a reply: mark the reply as the plan, so the panel offers to run it. */
  markPlan() {
    const last = this.messages[this.messages.length - 1];
    if (!this.planMode || !last || last.role !== 'assistant' || !last.content) return;
    last._plan = true;
    this.ui.post({ type: 'planReady' });
  }

  async runToolCalls(toolCalls, cfg, root) {
    let stopAfter = false;
    for (const tc of toolCalls) {
      let result;
      if (this.abort.signal.aborted) result = 'Interrupted by user before this tool ran.';
      else if (stopAfter) result = 'Skipped: the user denied a previous action in this turn.';
      else {
        const res = await this.execTool(tc, cfg, root);
        result = res.output;
        if (res.denied && !res.feedback) stopAfter = true;
      }
      const content = truncate(String(result), cfg.maxToolOutputChars || DEFAULT_MAX_TOOL_OUTPUT_CHARS);
      this.messages.push({ role: 'tool', tool_call_id: tc.id, content });
    }
    return stopAfter;
  }

  /** Returns null (no approval needed) or {warning?: string, allowAlways: boolean}. */
  needsApproval(tool, args, cfg, prep, root) {
    if (tool.category === 'meta') return null;
    if (tool.category === 'read') {
      // Reading outside the workspace (e.g. ~/.ssh, other projects) needs approval; inside it never does.
      if (args.path && isOutside(root, resolvePath(root, args.path))) {
        return this.sessionAllowed.has('read_outside') ? null : { warning: 'This reads outside the workspace.', allowAlways: true, allowKey: 'read_outside' };
      }
      return null;
    }
    if (tool.name === 'run_command' && isDangerous(String(args.command || ''))) {
      return { warning: 'Potentially destructive command. This always requires approval.', allowAlways: false };
    }
    if (tool.category === 'edit' && prep.path) {
      if (isOutside(root, prep.path)) return { warning: 'This file is outside the workspace.', allowAlways: false };
    }
    // Plan mode: commands that can't be shown to be read-only always ask, whatever the approval mode.
    if (this.planMode && tool.name === 'run_command' && !(prep.readOnly && cfg.autoApproveReadOnlyCommands !== false)) {
      return { warning: 'Plan mode: this command may change things.', allowAlways: false };
    }
    if (cfg.approvalMode === 'auto') return null;
    if (cfg.approvalMode === 'autoEdit' && tool.category === 'edit') return null;
    if (this.sessionAllowed.has(tool.name)) return null;
    if (tool.name === 'run_command') {
      const cmd = String(args.command || '').trim();
      // Read-only commands inside the workspace (Get-Content, git status, node --check, read-only
      // PowerShell scripts, ...) run without asking. prep.readOnly is computed in execTool.
      if (cfg.autoApproveReadOnlyCommands !== false && prep.readOnly) return null;
      // Only auto-approve simple commands (no chaining/redirection) matching a prefix.
      if (!/[;&|`$<>\r\n]/.test(cmd) && (cfg.autoApproveCommands || []).some((p) => cmd === p || cmd.startsWith(p + ' '))) return null;
    }
    return { allowAlways: true };
  }

  /** What Rewind needs to restore a file: its text and encoding, raw bytes, or a note that it was too large. */
  async snapshot(p) {
    let st;
    try { st = await fs.promises.stat(p); } catch { return { before: null }; }   // new file: Rewind deletes it
    if (st.size > MAX_CHECKPOINT_BYTES) return { skipped: true, size: st.size };
    const f = await this.io.readText(p);
    if (f.binary) return { bytes: (await fs.promises.readFile(p)).toString('base64') };
    return { before: f.text, encoding: f.encoding };
  }

  /** Simple commands are checked by pattern; PowerShell scripts by PowerShell's parser (when available). */
  async isReadOnlyCommand(args, cfg, root) {
    const cmd = String(args.command || '').trim();
    const cwd = resolvePath(root, args.cwd || '.');
    if (readonly.classify(cmd, { root, cwd }).ok) return true;
    if (cfg.autoApproveReadOnlyScripts === false) return false;
    const sh = resolveShell(cfg);
    const script = psreadonly.extractScript(cmd, { shell: sh.kind === 'powershell' ? 'powershell' : sh.kind === 'cmd' ? 'cmd.exe' : '/bin/sh' });
    if (!script) return false;
    try { return (await psreadonly.classifyPowerShell(script, { root, cwd })).ok; } catch { return false; }
  }

  async execTool(tc, cfg, root) {
    const id = tc.id, name = tc.function.name;
    const tool = getTool(name);
    let args;
    try { args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; }
    catch { args = null; }
    this.ui.post({ type: 'tool', id, name, args: displayArgs(args || tc.function.arguments) });
    // Ends the tool call: shows the result in the panel and returns it for the conversation.
    const done = (ok, output, extra = {}) => {
      this.ui.post({ type: 'toolResult', id, ok, output: String(output).slice(0, DISPLAY_OUTPUT_CHARS), denied: !!extra.denied });
      return { output, ...extra };
    };

    if (!tool) return done(false, `Error: unknown tool "${name}".`);
    if (!args || typeof args !== 'object') return done(false, `Error: arguments for ${name} were not valid JSON: ${tc.function.arguments}`);
    if (this.planMode && tool.category === 'edit') return done(false, 'Error: file edits are not available in plan mode. Put this change in the plan instead.');

    const live = this.liveOutput(id);
    const ctx = {
      progress: live.add,
      root, cfg, signal: this.abort.signal, readFiles: this.readFiles, io: this.io,
      post: (m) => this.ui.post(m), log: (t) => this.ui.log && this.ui.log(t),
    };
    try {
      const prep = tool.prepare ? await tool.prepare(args, ctx) : {};
      if (tool.category === 'edit' && prep.path && fs.existsSync(prep.path) && !this.readFiles.has(prep.path)) {
        return done(false, `Error: read ${args.path} with read_file before modifying it.`);
      }
      if (tool.name === 'run_command' && (cfg.autoApproveReadOnlyCommands !== false || this.planMode)) prep.readOnly = await this.isReadOnlyCommand(args, cfg, root);
      // Diff of the proposed change, shown in the approval card and in the tool row.
      const diff = typeof prep.newContent === 'string' ? diffLines(prep.oldContent, prep.newContent) : null;
      if (diff) prep.summary = `${prep.summary} (+${diff.adds} −${diff.dels})`;
      const explanation = typeof args.explanation === 'string' ? args.explanation.slice(0, 500) : '';
      const need = this.needsApproval(tool, args, cfg, prep, root);
      // Stopped while the checks above were running: don't show a prompt nobody will answer.
      if (this.abort.signal.aborted) return done(false, INTERRUPTED);
      if (need) {
        const refusal = await this.askApproval({ id, name, tool, args, ctx, prep, need, diff, explanation });
        if (refusal) return done(false, refusal.output, refusal);
      }
      if (tool.category === 'edit' && prep.path && !this.checkpoints.some((c) => c.turn === this.turn && c.path === prep.path)) {
        this.checkpoints.push({ turn: this.turn, path: prep.path, ...(await this.snapshot(prep.path)) });
      }
      const out = await tool.run(args, ctx, prep);
      if (diff) this.ui.post({ type: 'toolDiff', id, diff, summary: prep.summary, explanation });
      return done(true, out);
    } catch (e) {
      if (this.abort.signal.aborted) return done(false, INTERRUPTED);
      return done(false, `Error: ${e.message || e}`);
    } finally {
      live.stop();
    }
  }

  /**
   * Shows the approval prompt and waits for the answer. Returns null when the action may go ahead,
   * or { output, denied?, feedback? } when it must not.
   */
  async askApproval({ id, name, tool, args, ctx, prep, need, diff, explanation }) {
    const canDiff = typeof prep.newContent === 'string';
    if (canDiff) this.ui.registerProposal(id, { path: prep.path, newContent: prep.newContent });
    const summary = prep.summary || (tool.category === 'read' ? `${name} ${args.path}` : name);
    const alwaysLabel = need.allowKey === 'read_outside' ? 'Always allow outside reads' : `Always allow ${name}`;
    const ans = await this.ui.approve({ id, name, summary, canDiff, warning: need.warning, allowAlways: need.allowAlways, alwaysLabel, explanation, diff });
    if (this.abort.signal.aborted) return { output: INTERRUPTED };
    if (ans.decision === 'always' && need.allowAlways) this.sessionAllowed.add(need.allowKey || name);
    if (ans.decision === 'no') {
      const feedback = (ans.feedback || '').trim();
      return { output: `${DENIED_PREFIX} this action.${feedback ? ` User feedback: ${feedback}` : ''}`, denied: true, feedback };
    }
    // The file may have changed while the approval was pending; never write content the user didn't see.
    if (canDiff && tool.prepare) {
      let again;
      try { again = await tool.prepare(args, ctx); } catch { again = null; }
      if (!again || again.newContent !== prep.newContent) {
        return { output: `Error: ${args.path} changed while waiting for approval. Re-read it and try again.` };
      }
    }
    return null;
  }

  /** Live output from a running command, sent to the panel in small batches. */
  liveOutput(id) {
    let text = '', timer = null;
    const flush = () => { timer = null; if (text) { this.ui.post({ type: 'toolOutput', id, text }); text = ''; } };
    return {
      add: (t) => { text = (text + t).slice(-20000); if (!timer) timer = setTimeout(flush, 150); },
      stop: () => clearTimeout(timer),
    };
  }
}

/** Honor the server's Retry-After (rate limits); otherwise back off exponentially. */
function retryDelaySeconds(e, attempt) {
  const wait = e.retryAfter !== undefined ? Math.max(1, e.retryAfter) : 1.5 * 2 ** attempt;
  return Math.min(wait, MAX_RETRY_WAIT_S);
}

/** Copy a mixin class's methods onto a class. */
function mixin(target, source) {
  for (const k of Object.getOwnPropertyNames(source.prototype)) if (k !== 'constructor') target.prototype[k] = source.prototype[k];
}
// Rate limits (src/limits.js) and compaction (src/compaction.js) are methods of Agent kept in their own files.
mixin(Agent, RateLimits);
mixin(Agent, Compaction);

/** Tool arguments as shown in the panel: long strings (file contents) are shortened; diffs show the change. */
function displayArgs(args, max = 2000) {
  const cut = (s) => (s.length > max ? `${s.slice(0, max)}… [${(s.length - max).toLocaleString('en-US')} more characters not shown]` : s);
  if (typeof args === 'string') return cut(args);
  if (!args || typeof args !== 'object') return args;
  const out = Array.isArray(args) ? [] : {};
  for (const k of Object.keys(args)) out[k] = typeof args[k] === 'string' ? cut(args[k]) : args[k];
  return out;
}

module.exports = { Agent, displayArgs };
