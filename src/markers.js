// Fixed texts the agent writes into the conversation and later recognizes again: rebuilding the
// panel from a saved chat (extension.js replay) depends on them. Saved chats contain these exact
// strings, so changing one breaks how older chats are shown.
module.exports = {
  SUMMARY_PREFIX: '[Summary of earlier conversation in this session]',
  SUMMARY_ACK: 'Understood. Continuing from the summary.',
  REWIND_NOTE: '[The user reverted all file changes made since an earlier point (now summarized). Re-read files before editing.]',
  REWIND_ACK: 'Noted.',
  DENIED_PREFIX: 'The user denied',
  INTERRUPTED: 'Interrupted by user.',
  // Tool output shown in the panel is cut to this length (the model gets more; see maxToolOutputChars).
  DISPLAY_OUTPUT_CHARS: 8000,
};
