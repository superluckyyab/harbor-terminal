'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readAgentPrefs, saveAgentPrefs } = require('../../src/core/agent/prefs.cjs');

test('Quick Commands access persists and fails closed on missing or invalid data', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-agent-prefs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'agent-prefs.v1.json');
  assert.deepEqual(readAgentPrefs(file), { quickBarAccess: false });
  saveAgentPrefs(file, { quickBarAccess: true });
  assert.deepEqual(readAgentPrefs(file), { quickBarAccess: true });
  assert.deepEqual(fs.readdirSync(dir), ['agent-prefs.v1.json']);
  saveAgentPrefs(file, { quickBarAccess: false });
  assert.deepEqual(readAgentPrefs(file), { quickBarAccess: false });
  for (const bad of ['nope', '[]', '{"version":2,"quickBarAccess":true}', '{"version":1,"quickBarAccess":"true"}']) {
    fs.writeFileSync(file, bad);
    assert.deepEqual(readAgentPrefs(file), { quickBarAccess: false });
  }
});
