'use strict';

// Session/Recent metadata store — userData/sessions.v1.json. This file is
// deliberately separate from onekeys.v1.json: it stores endpoint metadata
// and OneKey *references only*, never passwords, private keys, challenge
// responses, terminal output, or credential material.
//
// Shape:
//   {version:1, profiles:{name:{protocol,...endpoint,label?,group?,description?}},
//    recent:[{title,prof:{protocol,...endpoint},entryId?}]}
//
// Writes are serialized, size-bounded, sanitized before serialization, and
// committed by writing a 0600 temporary file followed by rename(2). A file
// that does not strictly have the v1 shape is never overwritten.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const SESSION_STORE_VERSION = 1;
const SESSION_STORE_MAX_BYTES = 256 * 1024;
const MAX_PROFILES = 50;
const MAX_RECENT = 16;

const PROFILE_FIELDS_BY_PROTOCOL = Object.freeze({
  local: ['shell', 'terminalType', 'encoding', 'system'],
  ssh: ['host', 'user', 'port', 'jumpHost', 'jumpUser', 'jumpPort', 'sshClient', 'terminalType', 'encoding', 'system'],
  sftp: ['host', 'user', 'port', 'terminalType', 'encoding', 'system'],
  tcp: ['host', 'port', 'encoding', 'system'],
  telnet: ['host', 'port', 'terminalType', 'encoding', 'system'],
  serial: ['path', 'baudRate', 'dataBits', 'stopBits', 'parity', 'flow', 'encoding', 'system'],
  tmux: ['tmuxName', 'tmuxAction', 'terminalType', 'encoding', 'system'],
});

const PROFILE_FIELD_MAX = Object.freeze({
  host: 253, user: 64, port: 5, path: 128, baudRate: 6, jumpHost: 253,
  jumpUser: 64, jumpPort: 5, tmuxName: 64, tmuxAction: 20, dataBits: 2,
  stopBits: 2, parity: 5, flow: 9, terminalType: 14, encoding: 12,
  system: 12, shell: 12, sshClient: 7,
});

const PROTOCOLS = new Set(Object.keys(PROFILE_FIELDS_BY_PROTOCOL));
const LINE_CTRL = /[\x00-\x1f\x7f]/;
const DESC_CTRL = /[\x00-\x09\x0b-\x1f\x7f]/;
const GROUP_SEP = /[/\\]/;
const ENTRY_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function storeError() { return new Error('Session store file is not recognized'); }

function cleanLine(v, max) {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  if (!t || t.length > max || LINE_CTRL.test(t)) return undefined;
  return t;
}

function cleanGroup(v) {
  const t = cleanLine(v, 64);
  return t && !GROUP_SEP.test(t) ? t : undefined;
}

function cleanDescription(v) {
  if (typeof v !== 'string') return undefined;
  const t = v.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!t || t.length > 512 || DESC_CTRL.test(t)) return undefined;
  return t;
}

function cleanProfileName(name) {
  if (typeof name !== 'string') return null;
  const t = name.trim();
  if (!t || t.length > 64 || LINE_CTRL.test(t)) return null;
  return t;
}

// Tolerant row cleaner: invalid endpoint rows are dropped; malformed optional
// metadata is omitted field-by-field. The output object is null-prototype so
// even a saved profile literally named __proto__ cannot mutate a prototype.
function cleanProfile(raw) {
  if (!isObj(raw)) return null;
  const protocol = PROTOCOLS.has(raw.protocol) ? raw.protocol : 'local';
  const out = Object.assign(Object.create(null), { protocol });
  for (const field of PROFILE_FIELDS_BY_PROTOCOL[protocol]) {
    const value = raw[field];
    if (value !== undefined && (typeof value === 'string' || typeof value === 'number')) {
      out[field] = String(value).slice(0, PROFILE_FIELD_MAX[field] || 256);
    }
  }
  const label = cleanLine(raw.label, 64);
  const group = cleanGroup(raw.group);
  const description = cleanDescription(raw.description);
  if (label !== undefined) out.label = label;
  if (group !== undefined) out.group = group;
  if (description !== undefined) out.description = description;
  return out;
}

function cleanProfiles(raw) {
  const out = Object.create(null);
  for (const [rawName, rawProfile] of Object.entries(raw)) {
    if (Object.keys(out).length >= MAX_PROFILES) break;
    const name = cleanProfileName(rawName);
    if (!name) continue;
    const profile = cleanProfile(rawProfile);
    if (profile) out[name] = profile;
  }
  return out;
}

function cleanRecent(raw) {
  const out = [];
  for (const item of raw) {
    if (out.length >= MAX_RECENT) break;
    if (!isObj(item)) continue;
    const prof = cleanProfile(item.prof);
    if (!prof) continue;
    const title = cleanLine(item.title, 64) || 'session';
    const row = { title, prof };
    if (typeof item.entryId === 'string' && ENTRY_ID_RE.test(item.entryId)) {
      row.entryId = item.entryId;
    }
    out.push(row);
  }
  return out;
}

function validateShape(raw) {
  if (!isObj(raw) || raw.version !== SESSION_STORE_VERSION
      || !isObj(raw.profiles) || !Array.isArray(raw.recent)) {
    throw storeError();
  }
  return {
    profiles: cleanProfiles(raw.profiles),
    recent: cleanRecent(raw.recent),
  };
}

function createSessionStore(file) {
  let chain = Promise.resolve();

  async function readRaw() {
    let text;
    try {
      const st = await fs.promises.stat(file);
      if (!st.isFile() || st.size > SESSION_STORE_MAX_BYTES) throw storeError();
      text = await fs.promises.readFile(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { exists: false, profiles: Object.create(null), recent: [] };
      }
      throw err;
    }
    if (text.length > SESSION_STORE_MAX_BYTES) throw storeError();
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw storeError(); }
    const clean = validateShape(parsed);
    return { exists: true, ...clean };
  }

  async function read() {
    return readRaw();
  }

  async function commit(clean, owns) {
    // Never repair or replace an unreadable/corrupt file implicitly. Reading
    // the current file first also keeps an externally corrupted store safe
    // from a later renderer write clobbering it with in-memory state.
    await readRaw();
    const payload = JSON.stringify({
      version: SESSION_STORE_VERSION,
      profiles: clean.profiles,
      recent: clean.recent,
    });
    if (Buffer.byteLength(payload, 'utf8') > SESSION_STORE_MAX_BYTES) {
      throw new Error('Session store exceeds the file size limit');
    }
    if (owns && !owns()) throw new Error('Session store ownership lost');
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = path.join(path.dirname(file), `.sessions.${randomUUID()}.tmp`);
    let created = false;
    try {
      const handle = await fs.promises.open(tmp, 'wx', 0o600);
      created = true; // even a partial/failed write leaves debris to clean
      try { await handle.writeFile(payload); } finally { await handle.close(); }
      if (owns && !owns()) throw new Error('Session store ownership lost');
      fs.renameSync(tmp, file); // atomic commit — no await between check and rename
      created = false; // renamed — the temp no longer exists
      return { exists: true, profiles: clean.profiles, recent: clean.recent };
    } finally {
      if (created) {
        try { await fs.promises.unlink(tmp); } catch { /* gone */ }
      }
    }
  }

  function write(raw, owns) {
    let clean;
    try { clean = validateShape(raw); } catch (err) { return Promise.reject(err); }
    const job = chain.then(() => commit(clean, owns));
    chain = job.catch(() => {}); // serialize retries after a failed write too
    return job;
  }

  return { read, write };
}

module.exports = {
  createSessionStore,
  validateSessionStoreShape: validateShape,
  SESSION_STORE_FILE: 'sessions.v1.json',
  SESSION_STORE_VERSION,
  SESSION_STORE_MAX_BYTES,
  SESSION_STORE_MAX_PROFILES: MAX_PROFILES,
  SESSION_STORE_MAX_RECENT: MAX_RECENT,
};
