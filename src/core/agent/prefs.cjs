'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const AGENT_PREFS_VERSION = 1;
const MAX_AGENT_PREFS_BYTES = 1024;

function defaultAgentPrefs() {
  return { quickBarAccess: false };
}

function readAgentPrefs(file) {
  if (typeof file !== 'string' || !file) return defaultAgentPrefs();
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_AGENT_PREFS_BYTES) return defaultAgentPrefs();
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || parsed.version !== AGENT_PREFS_VERSION) {
      return defaultAgentPrefs();
    }
    return { quickBarAccess: parsed.quickBarAccess === true };
  } catch {
    return defaultAgentPrefs();
  }
}

function saveAgentPrefs(file, prefs) {
  if (typeof file !== 'string' || !file) throw new Error('Agent preferences path is required');
  const clean = {
    version: AGENT_PREFS_VERSION,
    quickBarAccess: Boolean(prefs && prefs.quickBarAccess === true),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(file), `.agent-prefs.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, JSON.stringify(clean), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
    return { quickBarAccess: clean.quickBarAccess };
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch { /* gone */ }
  }
}

module.exports = {
  AGENT_PREFS_VERSION,
  defaultAgentPrefs,
  readAgentPrefs,
  saveAgentPrefs,
};
