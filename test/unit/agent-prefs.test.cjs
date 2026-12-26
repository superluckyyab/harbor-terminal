'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readAgentPrefs, saveAgentPrefs } = require('../../src/core/agent/prefs.cjs');

test('agent accesses default and fail closed independently when data is invalid', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-agent-prefs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'agent-prefs.v1.json');
  assert.deepEqual(readAgentPrefs(file), { quickBarAccess: false, highlightAccess: true });
  saveAgentPrefs(file, { quickBarAccess: true });
  assert.deepEqual(readAgentPrefs(file), { quickBarAccess: true, highlightAccess: true });
  assert.deepEqual(fs.readdirSync(dir), ['agent-prefs.v1.json']);
  saveAgentPrefs(file, { highlightAccess: false });
  assert.deepEqual(readAgentPrefs(file), { quickBarAccess: true, highlightAccess: false });
  fs.writeFileSync(file, '{"version":1,"quickBarAccess":true}');
  assert.deepEqual(readAgentPrefs(file), { quickBarAccess: true, highlightAccess: true });
  for (const bad of ['nope', '[]', '{"version":2,"quickBarAccess":true}',
    '{"version":1,"highlightAccess":"true"}']) {
    fs.writeFileSync(file, bad);
    assert.deepEqual(readAgentPrefs(file), { quickBarAccess: false, highlightAccess: false });
  }
  fs.writeFileSync(file, '{"version":1,"quickBarAccess":"true"}');
  assert.deepEqual(readAgentPrefs(file), { quickBarAccess: false, highlightAccess: true });
});
