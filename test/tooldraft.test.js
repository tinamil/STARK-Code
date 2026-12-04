const test = require('node:test');
const assert = require('node:assert');
const { toolDraft } = require('../src/tooldraft');

test('tool draft: reads the path once it is complete and the value being written', () => {
  assert.deepStrictEqual(toolDraft(''), { summary: {}, live: '' });
  assert.deepStrictEqual(toolDraft('{"path": "src/a'), { summary: {}, live: 'src/a' });
  assert.deepStrictEqual(toolDraft('{"path": "src/a.js", "content": "line 1\\nsays \\"hi\\"\\'), { summary: { path: 'src/a.js' }, live: 'line 1\nsays "hi"' });
  assert.deepStrictEqual(toolDraft('{"command":"npm test","timeout_ms":5000'), { summary: { command: 'npm test' }, live: 'npm test' });
  assert.strictEqual(toolDraft('{"path":"x","content":"caf\\u00e').live, 'caf', 'a partial \\u escape is left off');
});
