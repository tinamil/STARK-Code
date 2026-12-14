// The panel's static markup, shared by the extension and the panel tests (test/ui).

// 16px line icons drawn in the button's text color.
const svg = (body) => `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICONS = {
  add: svg('<path d="M8 3v10M3 8h10"/>'),
  refresh: svg('<path d="M13 8a5 5 0 1 1-1.5-3.55"/><path d="M13 2.5v3h-3"/>'),
  history: svg('<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3l2 1.5"/>'),
  gear: svg('<circle cx="8" cy="8" r="4.3"/><circle cx="8" cy="8" r="1.6"/><path stroke-width="2.4" stroke-linecap="butt" d="M12.30 8.00L14.20 8.00 M11.04 11.04L12.38 12.38 M8.00 12.30L8.00 14.20 M4.96 11.04L3.62 12.38 M3.70 8.00L1.80 8.00 M4.96 4.96L3.62 3.62 M8.00 3.70L8.00 1.80 M11.04 4.96L12.38 3.62"/>'),
};

function panelBody() {
  return `<div id="top"><select id="model" title="Model"></select><span class="sp"></span>
<button id="btnNew" class="icon" title="New chat" aria-label="New chat">${ICONS.add}</button><button id="btnRefresh" class="icon" title="Redraw the panel (keeps the conversation)" aria-label="Redraw the panel">${ICONS.refresh}</button><button id="btnHistory" class="icon" title="Past chats" aria-label="Past chats">${ICONS.history}</button><button id="btnSetup" class="icon" title="Settings" aria-label="Settings">${ICONS.gear}</button></div>
<div id="panel" hidden></div>
<div id="log"></div>
<button id="pendingBar" hidden>Waiting for your approval. Show the prompt ↓</button>
<div id="todos" hidden></div>
<div id="bottom">
<textarea id="input" rows="3" placeholder="Ask the agent… (Enter to send, Shift+Enter for newline, /compact to summarize)"></textarea>
<div id="row"><label><input type="checkbox" id="ctx" checked> Include file/selection</label><span class="sp"></span><span id="usage"></span><button id="btnCompact" title="Summarize the conversation to free up context. Tip: type /compact followed by what to keep.">Compact</button><span class="split"><button id="send">Send</button><button id="sendMenu" title="Send options" aria-label="Send options" aria-haspopup="menu">▾</button></span></div>
<div id="sendOpts" role="menu" hidden><div role="menuitemradio" data-plan="0" aria-checked="true"><span class="check">✓</span><span>Send</span></div><div role="menuitemradio" data-plan="1" aria-checked="false"><span class="check">✓</span><span>Plan first<small>Look around, then propose a plan</small></span></div></div>
</div>`;
}

module.exports = { panelBody };
