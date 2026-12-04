// A preview of a tool call while the model is still writing it. The arguments arrive as a JSON text
// a piece at a time, so they can't be parsed until the call is complete; this reads what it can.

const SUMMARY_KEYS = ['path', 'command', 'pattern', 'url'];   // shown next to the tool name

/** Reads a JSON string whose opening quote is just before `start`. Returns {raw, closed}. */
function readString(s, start) {
  let i = start;
  while (i < s.length) {
    if (s[i] === '\\') i += 2;
    else if (s[i] === '"') return { raw: s.slice(start, i), closed: true };
    else i++;
  }
  return { raw: s.slice(start), closed: false };
}

/** Decodes a JSON string body, which may end partway through an escape. */
function decode(raw) {
  const whole = raw.replace(/\\(u[0-9a-fA-F]{0,3})?$/, '');
  try { return JSON.parse(`"${whole}"`); } catch { return whole; }
}

/**
 * From partial arguments: `summary`, the short fields known so far (e.g. {path}), and `live`, the
 * string value being written now or most recently (file content, an edit, a command).
 */
function toolDraft(args) {
  const summary = {};
  for (const key of SUMMARY_KEYS) {
    const m = new RegExp(`"${key}"\\s*:\\s*"`).exec(args);
    if (!m) continue;
    const { raw, closed } = readString(args, m.index + m[0].length);
    if (closed) summary[key] = decode(raw);
  }
  let live = '';
  const values = [...args.matchAll(/"\s*:\s*"/g)];
  if (values.length) {
    const last = values[values.length - 1];
    live = decode(readString(args, last.index + last[0].length).raw);
  }
  return { summary, live };
}

module.exports = { toolDraft };
