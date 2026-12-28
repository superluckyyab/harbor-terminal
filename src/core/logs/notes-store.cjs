'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { validateLogNote, NOTE_FIELDS, EDITABLE_FIELDS } = require('./notes.cjs');
const { probePattern } = require('../terminal/highlight-store.cjs');

const MAX_SETS = 32;
const MAX_RULES = 200;
const MAX_BYTES = 256 * 1024;
const SET_NAME_RE = /^[\p{L}\p{N}_-]{1,48}$/u;
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const RESERVED_OVERLAY_NAME = /^overlay-[a-f0-9]{32}$/i;
const MISSING = Symbol('missing');

function validSetName(name) {
  return typeof name === 'string' && SET_NAME_RE.test(name) && !RESERVED_NAMES.test(name)
    && !RESERVED_OVERLAY_NAME.test(name);
}

function setNameKey(name) {
  return name.normalize('NFKC').toLowerCase();
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function warning(name, message) {
  return { name, message: String(message).slice(0, 160) };
}

function validateSet(value) {
  if (!plainObject(value) || Object.keys(value).some((key) => !['version', 'rules'].includes(key))
      || value.version !== 1 || !Array.isArray(value.rules) || value.rules.length > MAX_RULES) {
    throw new Error('notes file is not recognized');
  }
  const ids = new Set();
  const rules = value.rules.map((raw) => {
    const rule = validateLogNote(raw);
    const probe = probePattern(rule.pattern, rule.flags);
    if (!probe.safe) throw new Error(`unsafe pattern in ${rule.id}: ${probe.message}`);
    if (ids.has(rule.id)) throw new Error('duplicate note rule id');
    ids.add(rule.id);
    return rule;
  });
  return { version: 1, rules };
}

function validateSafeRule(raw) {
  const rule = validateLogNote(raw);
  const probe = probePattern(rule.pattern, rule.flags);
  if (!probe.safe) throw new Error(`unsafe pattern: ${probe.message}`);
  return rule;
}

function createLogNotesStore({ dir, onChanged = () => {} } = {}) {
  if (typeof dir !== 'string' || !dir) throw new Error('Log notes directory is required');
  const indexFile = path.join(dir, 'index.v1.json');
  let sets = new Map();
  let broken = new Set();
  let warnings = [];
  let index = { version: 1, hosts: Object.create(null) };
  let indexBroken = false;
  let writeChain = Promise.resolve();
  let watcher = null;
  let watchPromise = null;
  let watchGeneration = 0;
  let debounce = null;
  let loading = null;

  const setFile = (name) => path.join(dir, `${name}.json`);
  const endpointKey = (endpoint) => crypto.createHash('sha256').update(String(endpoint)).digest('hex');

  async function ensureDir() {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    try { await fsp.chmod(dir, 0o700); } catch { /* platform may not support modes */ }
  }

  async function readJson(file) {
    let handle;
    try { handle = await fsp.open(file, 'r'); } catch (error) {
      if (error?.code === 'ENOENT') return MISSING;
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('file exceeds 256 KiB');
      const bytes = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const result = await handle.read(bytes, length, bytes.length - length, length);
        if (!result.bytesRead) break;
        length += result.bytesRead;
      }
      if (length > MAX_BYTES) throw new Error('file exceeds 256 KiB');
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)); }
      catch { throw new Error('file is not valid UTF-8'); }
      try { return JSON.parse(text); } catch { throw new Error('file is not valid JSON'); }
    } finally { await handle.close(); }
  }

  function assertOwns(owns) {
    try {
      if (owns() === true) return;
    } catch { /* revoked */ }
    throw new Error('Log notes edit was revoked');
  }

  async function atomicWrite(file, value, owns = () => true) {
    await ensureDir();
    const temporary = path.join(dir, `.tmp-${crypto.randomUUID()}`);
    const handle = await fsp.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      assertOwns(owns);
      await fsp.rename(temporary, file);
      try { await fsp.chmod(file, 0o600); } catch { /* platform may not support modes */ }
    } catch (error) {
      await fsp.unlink(temporary).catch(() => {});
      throw error;
    }
  }

  function enqueue(task) {
    const next = writeChain.then(task, task);
    writeChain = next.catch(() => {});
    return next;
  }

  async function loadIndex() {
    const raw = await readJson(indexFile);
    if (raw === MISSING) {
      index = { version: 1, hosts: Object.create(null) };
      indexBroken = false;
      return;
    }
    if (!plainObject(raw) || Object.keys(raw).some((key) => !['version', 'hosts'].includes(key))
        || raw.version !== 1 || !plainObject(raw.hosts) || Object.keys(raw.hosts).length > 256) {
      throw new Error('notes index is not recognized');
    }
    const hosts = Object.create(null);
    for (const [key, row] of Object.entries(raw.hosts)) {
      if (!/^[0-9a-f]{64}$/.test(key) || !plainObject(row)
          || Object.keys(row).some((field) => !['set', 'builtin'].includes(field))
          || (row.set !== null && !validSetName(row.set)) || typeof row.builtin !== 'boolean') {
        throw new Error('notes index is not recognized');
      }
      hosts[key] = { set: row.set, builtin: row.builtin };
    }
    index = { version: 1, hosts };
    indexBroken = false;
  }

  async function loadInternal() {
    await ensureDir();
    warnings = [];
    sets = new Map();
    broken = new Set();
    try { await loadIndex(); }
    catch (error) {
      indexBroken = true;
      index = { version: 1, hosts: Object.create(null) };
      warnings.push(warning('index.v1', error.message));
    }
    let files = [];
    try { files = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (error) {
      warnings.push(warning('directory', error.message));
      return snapshot();
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json') || file.name === 'index.v1.json') continue;
      const name = file.name.slice(0, -5);
      if (!validSetName(name)) continue;
      try {
        const raw = await readJson(path.join(dir, file.name));
        const set = validateSet(raw);
        sets.set(name, set);
      } catch (error) {
        broken.add(name);
        warnings.push(warning(name, error.message));
      }
    }
    if (sets.size + broken.size > MAX_SETS) {
      warnings.push(warning('sets', `more than ${MAX_SETS} note sets found`));
    }
    return snapshot();
  }

  function snapshot() {
    return {
      sets: [...sets.entries()].map(([name, set]) => ({ name, count: set.rules.length, broken: false }))
        .concat([...broken].map((name) => ({ name, count: null, broken: true })))
        .sort((a, b) => a.name.localeCompare(b.name)),
      warnings: warnings.map((item) => ({ ...item })),
    };
  }

  async function load() {
    if (loading) return loading;
    loading = loadInternal().finally(() => { loading = null; });
    return loading;
  }

  function getHost(endpoint) {
    const key = endpointKey(endpoint);
    return index.hosts[key] || { set: null, builtin: true };
  }

  async function getState(endpoint) {
    await load();
    return { ...getHost(endpoint), ...snapshot() };
  }

  async function readSet(name) {
    await load();
    if (!validSetName(name)) throw new Error('invalid note set name');
    if (broken.has(name)) throw new Error('note set is corrupt; refusing edits');
    return sets.get(name) ? { version: 1, rules: sets.get(name).rules.map((rule) => ({ ...rule })) } : null;
  }

  async function ensureSetFile(endpoint = '') {
    return enqueue(async () => {
      await load();
      if (indexBroken) throw new Error('notes index is corrupt; refusing edits');
      let name = getHost(endpoint).set;
      if (name === null) {
        name = 'default';
        if (broken.has(name)) throw new Error('default note set is corrupt; refusing edits');
        if (!sets.has(name)) await writeSet(name, []);
        await saveHost(endpoint, { set: name });
      } else if (broken.has(name)) {
        throw new Error('active note set is corrupt; refusing edits');
      } else if (!sets.has(name)) {
        await writeSet(name, []);
      }
      return { name, path: setFile(name) };
    });
  }

  async function writeSet(name, rules, owns = () => true) {
    if (broken.has(name)) throw new Error('note set is corrupt; refusing edits');
    const validated = validateSet({ version: 1, rules });
    const encoded = Buffer.byteLength(JSON.stringify(validated, null, 2), 'utf8');
    if (encoded > MAX_BYTES) throw new Error('note set exceeds 256 KiB');
    if (!sets.has(name) && sets.size + broken.size >= MAX_SETS) throw new Error(`maximum of ${MAX_SETS} note sets reached`);
    await atomicWrite(setFile(name), validated, owns);
    sets.set(name, validated);
    broken.delete(name);
    return validated;
  }

  async function writeIndex(next, owns = () => true) {
    if (indexBroken) throw new Error('notes index is corrupt; refusing edits');
    await atomicWrite(indexFile, next, owns);
    index = next;
  }

  async function saveHost(endpoint, patch, owns = () => true) {
    const key = endpointKey(endpoint);
    const current = getHost(endpoint);
    const nextRow = { ...current, ...patch };
    if (nextRow.set !== null && !validSetName(nextRow.set)) throw new Error('invalid active note set');
    if (nextRow.set !== null && !sets.has(nextRow.set)) throw new Error('active note set does not exist');
    const nextIndex = { version: 1, hosts: { ...index.hosts, [key]: nextRow } };
    if (Object.keys(nextIndex.hosts).length > 256) throw new Error('too many saved log hosts');
    await writeIndex(nextIndex, owns);
  }

  async function createSetNow(name, { use = false, endpoint = '', owns = () => true } = {}) {
    if (!validSetName(name)) throw new Error('invalid note set name');
    const key = setNameKey(name);
    if ([...sets.keys(), ...broken].some((existing) => setNameKey(existing) === key)) {
      throw new Error('note set already exists or is corrupt');
    }
    await writeSet(name, [], owns);
    if (use) await saveHost(endpoint, { set: name }, owns);
    try { onChanged(); } catch { /* observer */ }
    return { name, count: 0 };
  }

  async function createSet(name, options = {}) {
    return enqueue(async () => {
      await load();
      return createSetNow(name, options);
    });
  }

  async function removeSet(name, endpoint = '') {
    return enqueue(async () => {
      await load();
      if (!validSetName(name) || (!sets.has(name) && !broken.has(name))) return { ok: false, error: 'unknown note set' };
      if (broken.has(name)) throw new Error('note set is corrupt; refusing edits');
      if (indexBroken) throw new Error('notes index is corrupt; refusing edits');
      await fsp.unlink(setFile(name));
      sets.delete(name);
      const hosts = Object.create(null);
      for (const [key, row] of Object.entries(index.hosts)) {
        hosts[key] = row.set === name ? { ...row, set: null } : { ...row };
      }
      await writeIndex({ version: 1, hosts });
      try { onChanged(); } catch { /* observer */ }
      return { ok: true, name };
    });
  }

  async function renameSet(endpoint, name, newName, owns = () => true) {
    return enqueue(async () => {
      await load();
      if (!validSetName(name) || !validSetName(newName)) throw new Error('invalid note set name');
      if (indexBroken) throw new Error('notes index is corrupt; refusing edits');
      if (broken.has(name)) throw new Error('note set is corrupt; refusing edits');
      if (!sets.has(name)) throw new Error('unknown note set');
      if (getHost(endpoint).set !== name) throw new Error('note set is no longer active');
      if (name === newName) return { ok: true, name: newName };
      const destination = setNameKey(newName);
      if ([...sets.keys(), ...broken].some((existing) =>
        setNameKey(existing) === destination)) {
        throw new Error('note set already exists or is corrupt');
      }

      const sourceFile = setFile(name);
      const destinationFile = setFile(newName);
      const sourceStat = await fsp.stat(sourceFile);
      const renamed = sets.get(name);
      const previousIndex = index;
      const nextIndex = {
        version: 1,
        hosts: Object.fromEntries(Object.entries(index.hosts).map(([key, row]) => [
          key, row.set === name ? { ...row, set: newName } : { ...row },
        ])),
      };
      let staged = false;
      let indexCommitted = false;
      try {
        assertOwns(owns);
        await fsp.copyFile(sourceFile, destinationFile, fs.constants.COPYFILE_EXCL);
        staged = true;
        try { await fsp.chmod(destinationFile, 0o600); } catch { /* platform may not support modes */ }
        await writeIndex(nextIndex, owns);
        indexCommitted = true;
        try {
          const currentStat = await fsp.stat(sourceFile);
          if (currentStat.dev !== sourceStat.dev || currentStat.ino !== sourceStat.ino
              || currentStat.size !== sourceStat.size || currentStat.mtimeMs !== sourceStat.mtimeMs
              || currentStat.ctimeMs !== sourceStat.ctimeMs) {
            throw new Error('note set changed during rename; refusing to remove the original');
          }
          await fsp.unlink(sourceFile);
        } catch (unlinkError) {
          try {
            await writeIndex(previousIndex, () => true);
            indexCommitted = false;
          } catch (rollbackError) {
            throw new Error(`Could not remove old note set: ${unlinkError.message}; could not restore index: ${rollbackError.message}`);
          }
          throw unlinkError;
        }
        sets.delete(name);
        sets.set(newName, renamed);
        try { onChanged(); } catch { /* observer */ }
        return { ok: true, name: newName };
      } catch (error) {
        if (staged && !indexCommitted) await fsp.unlink(destinationFile).catch(() => {});
        throw error;
      }
    });
  }

  async function edit(endpoint, operation, owns = () => true) {
    return enqueue(async () => {
      await load();
      if (!plainObject(operation) || typeof operation.op !== 'string') throw new Error('invalid notes operation');
      const keys = {
        'set-create': ['op', 'name'],
        'set-use': ['op', 'name'],
        builtin: ['op', 'enabled'],
        'note-add': ['op', 'rule'],
        'note-update': ['op', 'ruleId', 'fields'],
        'note-remove': ['op', 'ruleId'],
      }[operation.op];
      if (!keys || Object.keys(operation).some((key) => !keys.includes(key))) throw new Error('unsupported notes operation');
      if (operation.op === 'set-create') {
        return createSetNow(operation.name, { owns });
      }
      if (operation.op === 'set-use') {
        if (operation.name !== null && !validSetName(operation.name)) throw new Error('invalid note set name');
        await saveHost(endpoint, { set: operation.name }, owns);
        try { onChanged(); } catch { /* observer */ }
        return { ok: true, set: operation.name };
      }
      if (operation.op === 'builtin') {
        if (typeof operation.enabled !== 'boolean') throw new Error('enabled must be a boolean');
        await saveHost(endpoint, { builtin: operation.enabled }, owns);
        try { onChanged(); } catch { /* observer */ }
        return { ok: true, builtin: operation.enabled };
      }
      let addedRule = null;
      if (operation.op === 'note-add') {
        const supplied = operation.rule;
        if (!plainObject(supplied) || Object.keys(supplied).some((key) => !NOTE_FIELDS.includes(key) || key === 'id')) {
          throw new Error('invalid note rule');
        }
        addedRule = validateSafeRule({ ...supplied, id: `note-${crypto.randomBytes(10).toString('hex')}` });
      }
      let host = getHost(endpoint);
      let active = host.set;
      if (operation.op === 'note-add' && active === null) {
        if (broken.has('default')) throw new Error('default note set is corrupt; refusing edits');
        const createdDefault = !sets.has('default');
        if (createdDefault) await writeSet('default', [], owns);
        active = 'default';
        try {
          await saveHost(endpoint, { set: active }, owns);
        } catch (error) {
          if (createdDefault) {
            await fsp.unlink(setFile('default')).catch(() => {});
            sets.delete('default');
          }
          throw error;
        }
      }
      if (!active || !sets.has(active)) throw new Error('choose an active note set first');
      if (broken.has(active)) throw new Error('note set is corrupt; refusing edits');
      const rules = sets.get(active).rules.map((rule) => ({ ...rule }));
      if (operation.op === 'note-add') {
        if (rules.length >= MAX_RULES) throw new Error(`maximum of ${MAX_RULES} rules reached`);
        rules.push(addedRule);
        await writeSet(active, rules, owns);
        try { onChanged(); } catch { /* observer */ }
        return { ok: true, rule: addedRule };
      }
      if (typeof operation.ruleId !== 'string') throw new Error('invalid note rule id');
      const at = rules.findIndex((rule) => rule.id === operation.ruleId);
      if (at < 0) throw new Error('unknown note rule');
      if (operation.op === 'note-remove') {
        const [rule] = rules.splice(at, 1);
        await writeSet(active, rules, owns);
        try { onChanged(); } catch { /* observer */ }
        return { ok: true, ruleId: rule.id };
      }
      if (!plainObject(operation.fields)
          || Object.keys(operation.fields).some((key) => !EDITABLE_FIELDS.has(key))) {
        throw new Error('invalid note update fields');
      }
      rules[at] = validateSafeRule({ ...rules[at], ...operation.fields, id: rules[at].id });
      await writeSet(active, rules, owns);
      try { onChanged(); } catch { /* observer */ }
      return { ok: true, rule: { ...rules[at] } };
    });
  }

  function watch() {
    if (watcher) return Promise.resolve();
    if (watchPromise) return watchPromise;
    const generation = ++watchGeneration;
    watchPromise = ensureDir().then(() => {
      if (generation !== watchGeneration || watcher) return;
      try {
        watcher = fs.watch(dir, () => {
          clearTimeout(debounce);
          debounce = setTimeout(() => {
            debounce = null;
            void load().then(() => { try { onChanged(); } catch { /* observer */ } });
          }, 150);
          debounce.unref?.();
        });
        watcher.on('error', () => {
          try { watcher?.close(); } catch { /* gone */ }
          watcher = null;
        });
      } catch { watcher = null; }
    }).catch(() => {}).finally(() => {
      if (generation === watchGeneration) watchPromise = null;
    });
    return watchPromise;
  }

  function close() {
    watchGeneration += 1;
    watchPromise = null;
    clearTimeout(debounce);
    debounce = null;
    try { watcher?.close(); } catch { /* gone */ }
    watcher = null;
  }

  return {
    dir,
    indexFile,
    load,
    list: async () => { await load(); return snapshot(); },
    getState,
    readSet,
    ensureSetFile,
    filePath: async (name) => {
      await load();
      if (!validSetName(name)) throw new Error('invalid note set name');
      return setFile(name);
    },
    createSet,
    removeSet,
    renameSet,
    edit,
    watch,
    close,
  };
}

module.exports = {
  createLogNotesStore,
  validSetName,
  validateSet,
  MAX_SETS,
  MAX_RULES,
  MAX_BYTES,
};
