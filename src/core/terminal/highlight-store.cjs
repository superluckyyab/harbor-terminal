'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const { randomBytes, randomUUID } = require('node:crypto');
const {
  DEFAULT_RULES, LIMITS, validateRule, mergeRules,
} = require('./highlight-engine.cjs');

const USER_MAX_BYTES = 256 * 1024;
const USER_MAX_RULES = 64;
const DSH_MAX_RULES = 48;
const DSH_MAX_BYTES = 512 * 1024;
const PROBE_TIMEOUT_MS = 60;
const PROBE_CACHE_MAX = 512;
const probeCache = new Map();
const MISSING_FILE = Symbol('missing file');

function warning(id, message) {
  return { id, message: String(message).slice(0, 160) };
}

function plainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function repeatToLength(value) {
  if (!value) return '';
  return value.repeat(Math.ceil(2000 / value.length)).slice(0, 2000);
}

function literalSamples(pattern) {
  const runs = new Set();
  let run = '';
  const flush = () => {
    if (run) {
      runs.add(run.slice(0, 8));
      for (const char of run) runs.add(char);
      run = '';
    }
  };
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '\\' && i + 1 < pattern.length) {
      const next = pattern[++i];
      flush();
      if (next === 'd') runs.add('0');
      else if (next === 'D' || next === 'w' || next === 'S') runs.add('a');
      else if (next === 'W' || next === 's') runs.add(' ');
      else if (/[A-Za-z0-9 _./:=+-]/.test(next)) runs.add(next);
    } else if (char === '[') {
      flush();
      while (i + 1 < pattern.length && pattern[i + 1] !== ']') {
        const next = pattern[++i];
        if (next === '\\' && i + 1 < pattern.length) i += 1;
        else if (/[A-Za-z0-9 _./:=+-]/.test(next)) {
          runs.add(next);
          break;
        }
      }
    } else if ('^$.*+?(){}|'.includes(char)) {
      flush();
    } else {
      run += char;
    }
  }
  flush();
  return [...runs].filter(Boolean);
}

function probePattern(pattern, flags) {
  const key = `${flags}\0${pattern}`;
  if (probeCache.has(key)) return probeCache.get(key);
  const seeds = ['a', 'A', '0', ' ', 'a ', '0.', '/', '=', '-', 'a='];
  const literals = literalSamples(pattern);
  const samples = [...seeds, ...literals].flatMap((seed) => {
    const repeated = repeatToLength(seed);
    return [repeated, `${repeated}!`];
  });
  let result = { safe: true, message: '' };
  const probe = () => vm.runInNewContext(`
      const re = new RegExp(pattern, flags);
      for (const text of samples) {
        re.lastIndex = 0;
        let match;
        while (true) {
          const cursor = re.lastIndex;
          match = re.exec(text);
          if (!match) break;
          if (match[0].length === 0) {
            const advance = (index) => {
              if (re.unicode && index < text.length
                  && text.charCodeAt(index) >= 0xD800 && text.charCodeAt(index) <= 0xDBFF
                  && text.charCodeAt(index + 1) >= 0xDC00 && text.charCodeAt(index + 1) <= 0xDFFF) return index + 2;
              return index + 1;
            };
            re.lastIndex = Math.max(advance(cursor), advance(match.index));
          }
        }
      }
    `, { pattern, flags, samples }, { timeout: PROBE_TIMEOUT_MS });
  try {
    try { probe(); } catch (error) {
      if (error?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
      probe();
    }
  } catch (error) {
    result = {
      safe: false,
      message: error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
        ? `regular expression exceeded ${PROBE_TIMEOUT_MS} ms`
        : 'regular expression probe failed',
    };
  }
  probeCache.set(key, result);
  if (probeCache.size > PROBE_CACHE_MAX) probeCache.delete(probeCache.keys().next().value);
  return result;
}

function validDshRows(raw) {
  if (!plainObject(raw) || Object.keys(raw).some((key) => !['version', 'rules'].includes(key))
      || raw.version !== 1 || !Array.isArray(raw.rules) || raw.rules.length > DSH_MAX_RULES) {
    throw new Error('dsh rules file is not recognized');
  }
  const ids = new Set();
  return raw.rules.map((row) => {
    const clean = validateRule(row);
    if (!/^dsh-[0-9a-f]{8}$/.test(clean.id) || clean.priority > 49 || ids.has(clean.id)) {
      throw new Error('dsh rules file is not recognized');
    }
    ids.add(clean.id);
    return clean;
  });
}

function createHighlightStore({ dir, onChanged = () => {} } = {}) {
  if (typeof dir !== 'string' || !dir) throw new Error('Highlight store directory is required');
  const userFile = path.join(dir, 'rules.json');
  const dshFile = path.join(dir, 'dsh-rules.v1.json');
  let userRules = [];
  let dshRules = [];
  let userLoaded = false;
  let dshBroken = false;
  let lastSnapshot = mergeRules({ user: [], dsh: [] });
  let writeChain = Promise.resolve();
  let watcher = null;
  let watchPromise = null;
  let watchGeneration = 0;
  let debounce = null;

  function ownsNow(owns) {
    try { return typeof owns !== 'function' || owns() === true; } catch { return false; }
  }

  async function ensureDir() {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  }

  async function readJson(file, maxBytes) {
    let handle;
    try { handle = await fsp.open(file, 'r'); } catch (error) {
      if (error?.code === 'ENOENT') return MISSING_FILE;
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxBytes) throw new Error('file exceeds size limit');
      const buffer = Buffer.alloc(maxBytes + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const result = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
        if (!result.bytesRead) break;
        bytes += result.bytesRead;
      }
      if (bytes > maxBytes) throw new Error('file exceeds size limit');
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes)); }
      catch { throw new Error('file is not valid UTF-8'); }
      try { return JSON.parse(text); } catch { throw new Error('file is not valid JSON'); }
    } finally { await handle.close(); }
  }

  function createSnapshot(extraWarnings = []) {
    const merged = mergeRules({ user: userRules, dsh: dshRules });
    const warnings = [...extraWarnings, ...merged.warnings];
    const rules = [];
    for (const rule of merged.rules) {
      if (rule.source === 'builtin' && rule.overridden !== true) {
        rules.push(rule);
        continue;
      }
      const base = DEFAULT_RULES.find((item) => item.id === rule.id);
      const canonicalFlags = (flags = '') => [...'gimsu']
        .filter((flag) => flag === 'g' || flags.includes(flag)).join('');
      if (base && base.pattern === rule.pattern
          && canonicalFlags(base.flags) === canonicalFlags(rule.flags)) {
        rules.push(rule);
        continue;
      }
      const probe = probePattern(rule.pattern, rule.flags);
      if (probe.safe) rules.push(rule);
      else warnings.push(warning(rule.id, probe.message));
    }
    lastSnapshot = { rules, warnings };
    return lastSnapshot;
  }

  async function loadInternal() {
    const warnings = [];
    try {
      const parsed = await readJson(userFile, USER_MAX_BYTES);
      if (parsed === MISSING_FILE) {
        userRules = [];
        userLoaded = true;
      } else if (!Array.isArray(parsed)) {
        throw new Error('user rules file is not recognized');
      } else if (parsed.length > USER_MAX_RULES) {
        throw new Error('user rules file exceeds 64 entries');
      } else {
        userRules = parsed;
        userLoaded = true;
      }
    } catch (error) {
      if (!userLoaded) userRules = [];
      warnings.push(warning('rules.json', String(error?.message || error)));
    }

    try {
      const parsed = await readJson(dshFile, DSH_MAX_BYTES);
      dshRules = parsed === MISSING_FILE ? [] : validDshRows(parsed);
      dshBroken = false;
    } catch (error) {
      dshRules = [];
      dshBroken = true;
      warnings.push(warning('dsh-rules.v1.json', String(error?.message || error)));
    }
    const snapshot = createSnapshot(warnings);
    return { rules: snapshot.rules, warnings: snapshot.warnings };
  }

  function load() {
    const job = writeChain.then(() => loadInternal());
    writeChain = job.catch(() => {});
    return job;
  }

  async function ensureUserFile() {
    await ensureDir();
    const template = DEFAULT_RULES.map(({ id }) => ({ id, enabled: true }));
    let handle;
    try {
      handle = await fsp.open(userFile, 'wx', 0o600);
      try { await handle.writeFile(`${JSON.stringify(template, null, 2)}\n`); }
      finally { await handle.close(); }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    return userFile;
  }

  function validateOperation(operation, currentDsh) {
    if (!plainObject(operation)) throw new Error('operation must be one JSON object');
    const op = operation.op;
    if (op === 'rule-add') {
      if (Object.keys(operation).some((key) => !['op', 'rule'].includes(key))
          || !plainObject(operation.rule) || Object.hasOwn(operation.rule, 'id')) {
        throw new Error('invalid rule-add operation');
      }
      if (currentDsh.length >= DSH_MAX_RULES) throw new Error('dsh rule limit reached');
      let id;
      do { id = `dsh-${randomBytes(4).toString('hex')}`; }
      while (currentDsh.some((rule) => rule.id === id));
      const clean = validateRule({ priority: 40, ...operation.rule, id });
      if (clean.priority > 49) throw new Error('dsh priority must be from 0 to 49');
      return { next: [...currentDsh, clean], rule: clean };
    }
    if (op === 'rule-update') {
      if (Object.keys(operation).some((key) => !['op', 'ruleId', 'fields'].includes(key))
          || typeof operation.ruleId !== 'string' || !plainObject(operation.fields)
          || Object.hasOwn(operation.fields, 'id')
          || Object.keys(operation.fields).some((key) => !['enabled', 'priority', 'pattern', 'flags',
            'group', 'fg', 'bg', 'label', 'description', 'valueMap'].includes(key))) {
        throw new Error('invalid rule-update operation');
      }
      const existing = currentDsh.find((rule) => rule.id === operation.ruleId);
      if (!existing) throw new Error(readOnlyError(operation.ruleId));
      const clean = validateRule({ ...existing, ...operation.fields });
      if (clean.priority > 49) throw new Error('dsh priority must be from 0 to 49');
      return {
        next: currentDsh.map((rule) => rule.id === clean.id ? clean : rule),
        rule: clean,
      };
    }
    if (op === 'rule-remove') {
      if (Object.keys(operation).some((key) => !['op', 'ruleId'].includes(key))
          || typeof operation.ruleId !== 'string') {
        throw new Error('invalid rule-remove operation');
      }
      const existing = currentDsh.find((rule) => rule.id === operation.ruleId);
      if (!existing) throw new Error(readOnlyError(operation.ruleId));
      return {
        next: currentDsh.filter((rule) => rule.id !== operation.ruleId),
        rule: existing,
      };
    }
    throw new Error('unsupported highlight rule operation');
  }

  function readOnlyError(id) {
    if (DEFAULT_RULES.some((rule) => rule.id === id)) return 'built-in rules are read-only for dsh';
    if (userRules.some((rule) => rule?.id === id)) return 'user rules are read-only for dsh';
    return 'no such dsh rule';
  }

  async function commit(operation, owns) {
    if (!ownsNow(owns)) throw new Error('Highlight rule ownership lost');
    await loadInternal();
    if (!ownsNow(owns)) throw new Error('Highlight rule ownership lost');
    if (dshBroken) throw new Error('dsh rules file is invalid; edits are refused');
    const { next, rule } = validateOperation(operation, dshRules);
    const probe = probePattern(rule.pattern, rule.flags);
    if (!probe.safe) throw new Error(probe.message);
    if (!ownsNow(owns)) throw new Error('Highlight rule ownership lost');
    await ensureDir();
    const temporary = path.join(dir, `.highlight.${randomUUID()}.tmp`);
    let created = false;
    try {
      const handle = await fsp.open(temporary, 'wx', 0o600);
      created = true;
      const payload = `${JSON.stringify({ version: 1, rules: next }, null, 2)}\n`;
      try { await handle.writeFile(payload); } finally { await handle.close(); }
      if (!ownsNow(owns)) throw new Error('Highlight rule ownership lost');
      await fsp.rename(temporary, dshFile);
      created = false;
      dshRules = next;
      dshBroken = false;
      createSnapshot();
      try { onChanged(); } catch { /* observer */ }
      return { ok: true, rule: { ...rule, source: 'dsh' } };
    } finally {
      if (created) {
        try { await fsp.unlink(temporary); } catch { /* gone */ }
      }
    }
  }

  function edit(operation, owns) {
    const job = writeChain.then(() => commit(operation, owns));
    writeChain = job.catch(() => {});
    return job;
  }

  function list({ ruleId } = {}) {
    const found = ruleId === undefined
      ? lastSnapshot.rules
      : lastSnapshot.rules.filter((rule) => rule.id === ruleId);
    const summaries = ruleId === undefined
      ? found.map((rule) => ({
        id: rule.id, source: rule.source, label: (rule.label || '').slice(0, 24),
        priority: rule.priority, enabled: rule.enabled, overridden: rule.overridden === true,
      }))
      : found.map((rule) => ({ ...rule }));
    let result = { rules: summaries, warnings: lastSnapshot.warnings };
    let truncated = false;
    while (Buffer.byteLength(JSON.stringify(result), 'utf8') > 28 * 1024) {
      const at = summaries.map((rule) => rule.source).lastIndexOf('user');
      if (at < 0) break;
      summaries.splice(at, 1);
      truncated = true;
      result = { rules: summaries, warnings: lastSnapshot.warnings, truncated };
    }
    if (truncated) result.truncated = true;
    return result;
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
            void load().then(() => {
              try { onChanged(); } catch { /* observer */ }
            }).catch(() => {});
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
    userFile,
    dshFile,
    load,
    list,
    edit,
    ensureUserFile,
    watch,
    close,
  };
}

module.exports = {
  createHighlightStore,
  probePattern,
  USER_MAX_BYTES,
  USER_MAX_RULES,
  DSH_MAX_RULES,
};
