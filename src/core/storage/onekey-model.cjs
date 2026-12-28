// OneKeys — pure data model, storage sanitize, protocol matching, and the
// literal incremental account matcher. No DOM, no storage of secrets:
// entries carry only names, an optional SSH username, an optional identity
// *file path* (never key bytes), and literal match patterns. Responses are
// supplied at connect time and never persisted.

const ONEKEYS_STORAGE_KEY = 'harbor.onekeys.v1';
const ONEKEYS_VERSION = 1;
const MAX_ENTRIES = 40;
const MAX_RULES = 8;
const MAX_NAME = 64;
const MAX_PATTERN = 128;
const SCAN_BOUND = 8192;
const ARM_TIMEOUT_MS = 45_000;

const SSH_PROTOCOLS = new Set(['ssh']);
const ACCOUNT_PROTOCOLS = new Set(['tcp', 'telnet', 'serial']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function hasControls(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function cleanEntryName(v, what = 'OneKey name') {
  if (typeof v !== 'string') throw new Error(`${what} must be text`);
  const s = v.trim();
  if (s.length < 1 || s.length > MAX_NAME || hasControls(s)) {
    throw new Error(`${what} must be 1–${MAX_NAME} printable characters`);
  }
  return s;
}

// Optional username for an SSH preset — empty means "form value wins".
// Same shape as the session-option username so a preset can never carry a
// user the normal field would reject.
const ONEKEY_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
function cleanOneKeyUser(v) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new Error('Username must be text');
  const s = v.trim();
  if (s === '') return '';
  if (s.length > MAX_NAME || !ONEKEY_USER_RE.test(s)) {
    throw new Error(`Username must be 1–${MAX_NAME} chars of [A-Za-z0-9_.-], starting alphanumeric or _`);
  }
  return s;
}

// Identity file is stored as a path string only; the authoritative path
// syntax check lives in src/core/storage/options.cjs (platform-aware) at connect time.
function cleanIdentityFile(v) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new Error('Identity file must be a path');
  const s = v;
  if (s.length > 1024 || hasControls(s)) {
    throw new Error('Identity file path is malformed');
  }
  return s;
}

// Per-OS identity file paths — the built-in transport picks the row matching
// the client's system at connect time; only paths are stored, never keys.
const IDENTITY_SYSTEMS = ['linux', 'macos', 'windows'];
function cleanIdentityFiles(v) {
  const result = {};
  for (const os of IDENTITY_SYSTEMS) {
    const p = cleanIdentityFile(isPlainObject(v) ? v[os] : undefined);
    if (p) result[os] = p;
  }
  return result;
}

function identityFor(entry, system) {
  return (entry && entry.identityFiles && entry.identityFiles[system])
    || (entry && entry.identityFile) || '';
}

// Literal match pattern: printable, case-sensitive, never a regex.
function cleanPattern(v) {
  if (typeof v !== 'string') throw new Error('Pattern must be text');
  if (v.length < 1 || v.length > MAX_PATTERN || hasControls(v)) {
    throw new Error(`Pattern must be 1–${MAX_PATTERN} printable characters`);
  }
  return v;
}

function sshIdentityFiles(fields) {
  const files = cleanIdentityFiles(fields.identityFiles);
  return Object.keys(files).length > 0 ? { identityFiles: files } : {};
}

function makeSshEntry(fields) {
  return {
    id: crypto.randomUUID(),
    kind: 'ssh',
    name: cleanEntryName(fields.name),
    user: cleanOneKeyUser(fields.user),
    identityFile: cleanIdentityFile(fields.identityFile),
    ...sshIdentityFiles(fields),
  };
}

function makeAccountEntry(fields) {
  const rules = Array.isArray(fields.rules) ? fields.rules : [];
  if (rules.length < 1 || rules.length > MAX_RULES) {
    throw new Error(`Account needs 1–${MAX_RULES} sequential rules`);
  }
  return {
    id: crypto.randomUUID(),
    kind: 'account',
    name: cleanEntryName(fields.name),
    rules: rules.map((r) => ({
      pattern: cleanPattern(r && r.pattern),
      appendEnter: r && r.appendEnter === true,
    })),
  };
}

function entryKindFor(protocol) {
  if (SSH_PROTOCOLS.has(protocol)) return 'ssh';
  if (ACCOUNT_PROTOCOLS.has(protocol)) return 'account';
  return null;
}

function entryCompatible(entry, protocol) {
  if (!entry) return false;
  if (entry.kind === 'ssh') return SSH_PROTOCOLS.has(protocol) || protocol === 'serial';
  if (entry.kind === 'account') return ACCOUNT_PROTOCOLS.has(protocol);
  return false;
}

// ---------- storage ----------

function sanitizeEntry(raw, usedIds, usedNames) {
  if (!isPlainObject(raw)) return null;
  const kind = raw.kind;
  if (kind !== 'ssh' && kind !== 'account') return null;
  try {
    const name = cleanEntryName(raw.name);
    if (usedNames.has(`${kind}:${name.toLowerCase()}`)) return null;
    // A present-but-malformed id is corruption — drop the entry rather than
    // silently re-keying it (dangling bindings are sanitized away anyway).
    if (raw.id !== undefined
        && !(typeof raw.id === 'string' && /^[0-9a-f-]{1,64}$/i.test(raw.id))) {
      return null;
    }
    const id = raw.id || crypto.randomUUID();
    if (usedIds.has(id)) return null;
    if (kind === 'ssh') {
      const entry = { id, kind, name,
        user: cleanOneKeyUser(raw.user),
        identityFile: cleanIdentityFile(raw.identityFile),
        ...sshIdentityFiles(raw) };
      usedIds.add(id); usedNames.add(`${kind}:${name.toLowerCase()}`);
      return entry;
    }
    const rules = Array.isArray(raw.rules) ? raw.rules : [];
    if (rules.length < 1 || rules.length > MAX_RULES) return null;
    const entry = { id, kind, name, rules: rules.map((r) => ({
      pattern: cleanPattern(isPlainObject(r) ? r.pattern : undefined),
      appendEnter: isPlainObject(r) && r.appendEnter === true,
    })) };
    usedIds.add(id); usedNames.add(`${kind}:${name.toLowerCase()}`);
    return entry;
  } catch {
    return null;
  }
}

// Exact key fingerprint:
// [profileName, protocol, host, port, path, jumpHost, jumpPort].
// Only fields relevant to the protocol participate: `path` is serial-only,
// `jumpHost`/`jumpPort` are the SSH jump endpoint and '' for everything else.
// Reject overlong fields rather than truncating two endpoints to one key.
function bindingFingerprint(profileName, protocol, fields = {}) {
  const proto = typeof protocol === 'string' ? protocol : '';
  if (!SSH_PROTOCOLS.has(proto) && !ACCOUNT_PROTOCOLS.has(proto)) return null;
  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  const serial = proto === 'serial';
  const ssh = proto === 'ssh';
  return sanitizeFingerprint([
    clean(profileName), proto,
    serial ? '' : clean(fields.host),
    serial ? '' : clean(fields.port),
    serial ? clean(fields.path) : '',
    ssh ? clean(fields.jumpHost) : '',
    ssh ? clean(fields.jumpPort) : '',
  ]);
}

const FP_LIMITS = [255, 64, 253, 5, 128, 253, 5];
function sanitizeFingerprint(fp) {
  if (!Array.isArray(fp) || fp.length !== 7) return null;
  for (let i = 0; i < 7; i++) {
    if (i === 1) continue;
    const v = fp[i];
    if (typeof v !== 'string' || v.length > FP_LIMITS[i] || hasControls(v)) return null;
  }
  const [name, proto, host, port, path, jumpHost, jumpPort] = fp;
  if (!SSH_PROTOCOLS.has(proto) && !ACCOUNT_PROTOCOLS.has(proto)) return null;
  return [name, proto, host, port, path, jumpHost, jumpPort];
}

// Never trust parsed JSON — rebuild a whitelist store; corrupted fields and
// prototype-polluting keys are dropped, never merged.
function sanitizeStore(raw) {
  const store = { version: ONEKEYS_VERSION, entries: [], bindings: [] };
  if (!isPlainObject(raw) || raw.version !== ONEKEYS_VERSION) return store;
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  const usedIds = new Set();
  const usedNames = new Set();
  for (const e of entries) {
    if (store.entries.length >= MAX_ENTRIES) break;
    const entry = sanitizeEntry(e, usedIds, usedNames);
    if (entry) store.entries.push(entry);
  }
  const byId = new Map(store.entries.map((e) => [e.id, e]));
  const bindings = Array.isArray(raw.bindings) ? raw.bindings : [];
  const seenFp = new Set();
  for (const b of bindings) {
    if (store.bindings.length >= 256) break;
    if (!isPlainObject(b)) continue;
    const fp = sanitizeFingerprint(b.fp);
    const entry = typeof b.entryId === 'string' ? byId.get(b.entryId) : null;
    if (!fp || !entry || !entryCompatible(entry, fp[1])) continue;
    const key = JSON.stringify(fp);
    if (seenFp.has(key)) continue;
    seenFp.add(key);
    store.bindings.push({ fp, entryId: entry.id });
  }
  return store;
}

function emptyStore() {
  return { version: ONEKEYS_VERSION, entries: [], bindings: [] };
}

function loadOneKeys(storage) {
  const st = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!st) return emptyStore();
  try {
    const raw = st.getItem(ONEKEYS_STORAGE_KEY);
    if (!raw || raw.length > 64 * 1024) return emptyStore();
    return sanitizeStore(JSON.parse(raw));
  } catch {
    return emptyStore();
  }
}

function saveOneKeys(store, storage) {
  const st = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!st) return false;
  const clean = sanitizeStore(store); // re-sanitize the draft before persisting
  let serialized;
  try {
    serialized = JSON.stringify(clean);
  } catch {
    return false;
  }
  // Refuse to write a payload loadOneKeys would reject as oversized — a
  // "successful" save that reloads empty is silent data loss.
  if (serialized.length > 64 * 1024) return false;
  try {
    st.setItem(ONEKEYS_STORAGE_KEY, serialized);
    return true;
  } catch {
    return false;
  }
}

function findBinding(store, fp) {
  if (!fp) return null;
  const key = JSON.stringify(fp);
  for (const b of store.bindings) {
    if (JSON.stringify(b.fp) === key) return b.entryId;
  }
  return null;
}

// entryId === null clears. Throws on incompatible kind so callers can't
// assign an Account preset to an SSH endpoint (or vice versa).
function setBinding(store, fp, entryId) {
  if (!fp) throw new Error('No compatible endpoint for a OneKey binding');
  const key = JSON.stringify(fp);
  const idx = store.bindings.findIndex((b) => JSON.stringify(b.fp) === key);
  if (entryId === null || entryId === undefined) {
    if (idx >= 0) store.bindings.splice(idx, 1);
    return;
  }
  const entry = store.entries.find((e) => e.id === entryId);
  if (!entry) throw new Error('Unknown OneKey');
  if (!entryCompatible(entry, fp[1])) {
    throw new Error(`"${entry.name}" is a ${entry.kind} OneKey and cannot bind to a ${fp[1]} endpoint`);
  }
  if (idx >= 0) store.bindings[idx].entryId = entry.id;
  else store.bindings.push({ fp, entryId: entry.id });
}

// ---------- literal incremental matcher ----------

// Once-through matcher over an output stream: each chunk is scanned for the
// *current* rule only; on a match the remainder of that chunk is discarded
// (so a stale prompt copy can't fire the next response). Keeps only a
// pattern-length-minus-one tail across chunks. Returns matched rule indices.
function createMatcher(rules) {
  const list = rules.map((r) => ({ pattern: r.pattern, appendEnter: r.appendEnter === true }));
  let index = 0;
  let tail = '';
  const maxLen = list.reduce((m, r) => Math.max(m, r.pattern.length), 1);
  const self = {
    get index() { return index; },
    get done() { return index >= list.length; },
    feed(chunk) {
      if (self.done || typeof chunk !== 'string' || chunk === '') return [];
      let hay = tail + chunk;
      if (hay.length > SCAN_BOUND) hay = hay.slice(-SCAN_BOUND);
      const at = hay.indexOf(list[index].pattern);
      if (at < 0) {
        tail = maxLen > 1 ? hay.slice(-(maxLen - 1)) : '';
        return [];
      }
      const matched = index;
      index += 1;
      tail = ''; // discard the matching chunk's tail entirely
      return [matched];
    },
  };
  return self;
}

module.exports = {
  ONEKEYS_STORAGE_KEY,
  ONEKEYS_VERSION,
  MAX_ENTRIES,
  MAX_RULES,
  MAX_NAME,
  MAX_PATTERN,
  SCAN_BOUND,
  ARM_TIMEOUT_MS,
  cleanEntryName,
  cleanOneKeyUser,
  cleanIdentityFile,
  IDENTITY_SYSTEMS,
  cleanIdentityFiles,
  identityFor,
  cleanPattern,
  makeSshEntry,
  makeAccountEntry,
  entryKindFor,
  entryCompatible,
  bindingFingerprint,
  sanitizeStore,
  emptyStore,
  loadOneKeys,
  saveOneKeys,
  findBinding,
  setBinding,
  createMatcher
};
