import { interpretEscapes } from './terminal-text.mjs';
// Quick Commands — pure data model and bounded storage sanitize for the
// Quick Bar. No DOM. Commands carry authored text, optional editable fields,
// append-Enter and system-scope metadata; nothing is recorded from terminals
// and no secret is ever auto-saved or auto-sent.

export const QUICKBAR_STORAGE_KEY = 'harbor.quickbar.v1';
export const QUICKBAR_VERSION = 1;
export const MAX_GROUPS = 12;
export const MAX_COMMANDS = 80;      // total across all groups
export const MAX_GROUP_NAME = 64;
export const MAX_LABEL = 64;
export const MAX_TEXT = 4096;        // serialized authored text per command
export const MAX_TEMPLATE_FIELDS = 32;
export const MAX_TEMPLATE_VALUE = 1024;
export const MAX_COMMAND_HISTORY = 5;
export const MAX_STORE_CHARS = 128 * 1024; // aggregate serialized cap

// Fixed set of original safe glyphs; '' means no icon.
export const ICONS = Object.freeze(['', '▶', '★', '⚙', '⏎', '↻', '⌘', '⚡', '✎', '☰']);

// Command system scope: 'any' applies to every endpoint; otherwise the
// command matches only sessions whose effective system equals this value.
export const COMMAND_SCOPES = Object.freeze(
  ['any', 'linux', 'macos', 'cmd', 'powershell', 'generic']);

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

export function cleanGroupName(v) {
  if (typeof v !== 'string') throw new Error('Group name must be text');
  const s = v.trim();
  if (s.length < 1 || s.length > MAX_GROUP_NAME || hasControls(s)) {
    throw new Error(`Group name must be 1–${MAX_GROUP_NAME} printable characters`);
  }
  return s;
}

export function cleanLabel(v) {
  if (typeof v !== 'string') throw new Error('Label must be text');
  const s = v.trim();
  if (s.length < 1 || s.length > MAX_LABEL || hasControls(s)) {
    throw new Error(`Label must be 1–${MAX_LABEL} printable characters`);
  }
  return s;
}

// Authored command text: allows backslash escapes and newlines the user
// typed deliberately; disallows only NUL (use \0) and overlength.
export function cleanText(v) {
  if (typeof v !== 'string') throw new Error('Command text must be text');
  if (v.length > MAX_TEXT || v.includes('\x00')) {
    throw new Error(`Command text must be at most ${MAX_TEXT} characters without NUL`);
  }
  return v;
}

const TEMPLATE_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const TEMPLATE_FIELD_SOURCE = String.raw`\{\{((?:(?!\{\{|\}\})[\s\S])*)\}\}`;

export function parseQuickBarTemplate(text) {
  if (typeof text !== 'string') throw new Error('Template text must be text');
  const fields = new Map();
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf('{{', pos);
    const strayClose = text.indexOf('}}', pos);
    if (start < 0) {
      if (strayClose >= 0) throw new Error('Unmatched }} in command template');
      break;
    }
    if (strayClose >= 0 && strayClose < start) {
      throw new Error('Unmatched }} in command template');
    }
    const end = text.indexOf('}}', start + 2);
    if (end < 0 || text.indexOf('{{', start + 2) >= 0
        && text.indexOf('{{', start + 2) < end) {
      throw new Error('Unclosed or nested command field');
    }
    const content = text.slice(start + 2, end);
    const split = content.indexOf('=');
    const name = split < 0 ? content : content.slice(0, split);
    if (!TEMPLATE_NAME.test(name)) throw new Error(`Invalid field name "${name}"`);
    const hasDefault = split >= 0;
    const defaultValue = hasDefault ? content.slice(split + 1) : '';
    if (defaultValue.includes('\r') || defaultValue.includes('\n')) {
      throw new Error(`Field "${name}" default must be one line`);
    }
    if (defaultValue.length > MAX_TEMPLATE_VALUE || defaultValue.includes('\x00')) {
      throw new Error(`Field "${name}" default must be at most ${MAX_TEMPLATE_VALUE} characters without NUL`);
    }
    if (!fields.has(name)) {
      fields.set(name, { name, hasDefault, defaultValue });
      if (fields.size > MAX_TEMPLATE_FIELDS) {
        throw new Error(`At most ${MAX_TEMPLATE_FIELDS} distinct command fields`);
      }
    } else if (hasDefault) {
      const field = fields.get(name);
      if (field.hasDefault && field.defaultValue !== defaultValue) {
        throw new Error(`Field "${name}" has conflicting defaults`);
      }
      field.hasDefault = true;
      field.defaultValue = defaultValue;
    }
    pos = end + 2;
  }
  return [...fields.values()].map((field) => ({
    ...field,
    required: !field.hasDefault,
  }));
}

export function detectQuickBarTemplate(text) {
  if (typeof text !== 'string' || !text.includes('{{')) return false;
  try { return parseQuickBarTemplate(text).length > 0; } catch { return true; }
}

export function validateQuickBarTemplate(text, escapes = false) {
  const fields = parseQuickBarTemplate(text);
  if (escapes) {
    let pos = 0;
    const fieldPattern = new RegExp(TEMPLATE_FIELD_SOURCE, 'g');
    let match;
    while ((match = fieldPattern.exec(text))) {
      interpretEscapes(text.slice(pos, match.index));
      pos = match.index + match[0].length;
    }
    interpretEscapes(text.slice(pos));
  }
  return fields;
}

export function resolveQuickBarTemplate(text, values = {}, escapes = false) {
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('Template values must be an object');
  }
  const fields = validateQuickBarTemplate(text, escapes);
  const resolvedValues = new Map();
  for (const field of fields) {
    const value = Object.hasOwn(values, field.name) ? values[field.name] : field.defaultValue;
    if (typeof value !== 'string' || value.length > MAX_TEMPLATE_VALUE || value.includes('\x00')) {
      throw new Error(`Field "${field.name}" must be at most ${MAX_TEMPLATE_VALUE} characters without NUL`);
    }
    if (field.required && !value.trim()) throw new Error(`Field "${field.name}" is required`);
    resolvedValues.set(field.name, value);
  }

  let output = '';
  let pos = 0;
  const fieldPattern = new RegExp(TEMPLATE_FIELD_SOURCE, 'g');
  let match;
  while ((match = fieldPattern.exec(text))) {
    const literal = text.slice(pos, match.index);
    output += escapes ? interpretEscapes(literal) : literal;
    const content = match[1];
    const split = content.indexOf('=');
    const name = split < 0 ? content : content.slice(0, split);
    output += resolvedValues.get(name);
    pos = match.index + match[0].length;
  }
  const tail = text.slice(pos);
  output += escapes ? interpretEscapes(tail) : tail;
  if (output.length > MAX_TEXT) {
    throw new Error(`Resolved command must be at most ${MAX_TEXT} characters`);
  }
  return output;
}

export function cleanIcon(v) {
  if (v === undefined || v === null || v === '') return '';
  if (!ICONS.includes(v)) throw new Error('Unknown icon');
  return v;
}

export function cleanScope(v) {
  if (v === undefined || v === null || v === '') return 'any';
  if (!COMMAND_SCOPES.includes(v)) throw new Error('Unknown system scope');
  return v;
}

function cleanId(v) {
  return typeof v === 'string' && /^[0-9a-zA-Z_-]{1,64}$/.test(v) ? v : null;
}

function cleanCurrentValues(raw, fieldNames, strict) {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    if (strict) throw new Error('Saved Quick Command values must be an object');
    return {};
  }
  const values = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!fieldNames.has(name) || typeof value !== 'string'
        || value.length > MAX_TEMPLATE_VALUE || /[\x00\r\n]/.test(value)) {
      if (strict) throw new Error(`Invalid saved value for Quick Command field "${name}"`);
      continue;
    }
    values[name] = value;
  }
  return values;
}

function cleanCommandEditState(command, source, strict) {
  const raw = { currentValues: source.currentValues, history: source.history };
  delete command.currentValues;
  delete command.history;
  let fields = [];
  if (command.template) fields = parseQuickBarTemplate(command.text);
  const hasFields = command.template && fields.length > 0;
  const fieldNames = new Set(fields.map((field) => field.name));
  const currentValues = hasFields
    ? cleanCurrentValues(raw.currentValues, fieldNames, strict)
    : {};
  if (!hasFields && raw.currentValues !== undefined
      && isPlainObject(raw.currentValues) && Object.keys(raw.currentValues).length > 0 && strict) {
    throw new Error('Saved field values require template fields');
  }

  let entries = raw.history;
  if (entries === undefined) entries = [];
  if (!Array.isArray(entries)) {
    if (strict) throw new Error('Quick Command history must be a list');
    entries = [];
  }
  if (entries.length > MAX_COMMAND_HISTORY && strict) {
    throw new Error(`At most ${MAX_COMMAND_HISTORY} recent edits per command`);
  }
  const history = [];
  const seen = new Set();
  for (const entry of entries.slice(0, MAX_COMMAND_HISTORY)) {
    try {
      if (!isPlainObject(entry)) throw new Error('History entry must be an object');
      let clean;
      if (hasFields) {
        if (Object.keys(entry).length !== 1 || !Object.hasOwn(entry, 'values')) {
          throw new Error('Template history entry must contain only values');
        }
        const values = cleanCurrentValues(entry.values, fieldNames, true);
        resolveQuickBarTemplate(command.text, values, command.escapes);
        const normalized = {};
        for (const field of fields) {
          normalized[field.name] = Object.hasOwn(values, field.name) ? values[field.name] : field.defaultValue;
        }
        clean = { values: normalized };
      } else {
        if (Object.keys(entry).length !== 1 || !Object.hasOwn(entry, 'text')) {
          throw new Error('Literal history entry must contain only text');
        }
        const text = cleanText(entry.text);
        if (!command.appendEnter && text.trim() === '') {
          throw new Error('History command text cannot be empty');
        }
        if (command.template) validateQuickBarTemplate(text, command.escapes);
        else if (command.escapes) interpretEscapes(text);
        clean = { text };
      }
      const key = JSON.stringify(clean);
      if (seen.has(key)) continue;
      seen.add(key);
      history.push(clean);
    } catch (error) {
      if (strict) throw error;
    }
  }
  if (Object.keys(currentValues).length) command.currentValues = currentValues;
  if (history.length) command.history = history;
  return command;
}

export function effectiveCommandValues(command) {
  if (!isPlainObject(command) || !command.template) return {};
  const fields = parseQuickBarTemplate(command.text);
  const raw = isPlainObject(command.currentValues) ? command.currentValues : {};
  const out = {};
  for (const field of fields) {
    out[field.name] = Object.hasOwn(raw, field.name) && typeof raw[field.name] === 'string'
      ? raw[field.name]
      : field.defaultValue;
  }
  return out;
}

export function resolveQuickBarCommandText(command) {
  if (!isPlainObject(command)) throw new Error('Command must be an object');
  if (command.template) {
    return resolveQuickBarTemplate(command.text, effectiveCommandValues(command), command.escapes);
  }
  return command.escapes ? interpretEscapes(command.text) : command.text;
}

function snapshotCommandState(command, fields) {
  if (command.template && fields.length > 0) {
    return { values: effectiveCommandValues(command) };
  }
  return { text: command.text };
}

export function isActiveCommandHistoryEntry(command, entry) {
  if (!isPlainObject(command) || !isPlainObject(entry)) return false;
  const fields = command.template ? parseQuickBarTemplate(command.text) : [];
  if (command.template && fields.length > 0) {
    if (!isPlainObject(entry.values)) return false;
    const current = effectiveCommandValues(command);
    return fields.every((field) => {
      const candidate = Object.hasOwn(entry.values, field.name) ? entry.values[field.name] : field.defaultValue;
      return current[field.name] === candidate;
    });
  }
  return typeof entry.text === 'string' && entry.text === command.text;
}

export function formatCommandHistoryLabel(command, entry, maxChars = 48) {
  const fields = command.template ? parseQuickBarTemplate(command.text) : [];
  let raw;
  if (command.template && fields.length > 0 && isPlainObject(entry?.values)) {
    const history = Array.isArray(command.history) ? command.history : [];
    const rows = history
      .filter((item) => isPlainObject(item?.values))
      .map((item) => item.values);
    rows.push(effectiveCommandValues(command));
    const varying = fields.filter((field) => new Set(rows.map((values) => (
      Object.hasOwn(values, field.name) ? values[field.name] : field.defaultValue
    ))).size > 1);
    const shownFields = varying.length ? varying : fields;
    raw = shownFields.map((field) => {
      const val = Object.hasOwn(entry.values, field.name) ? entry.values[field.name] : field.defaultValue;
      return `${field.name}=${val}`;
    }).join(', ');
  } else {
    raw = String(entry?.text ?? '').replace(/\r\n|\r|\n/g, ' ↵ ');
  }
  const chars = Array.from(raw);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : raw;
}

export function applyQuickBarCommandEdit(command, edit) {
  if (!isPlainObject(command) || !isPlainObject(edit)) {
    throw new Error('Command edit requires a command and edit payload');
  }
  const next = JSON.parse(JSON.stringify(command));
  const fields = next.template ? parseQuickBarTemplate(next.text) : [];
  const hasFields = next.template && fields.length > 0;
  const fieldNames = new Set(fields.map((field) => field.name));
  const previous = snapshotCommandState(next, fields);
  let targetEntry;
  if (hasFields) {
    const cleaned = cleanCurrentValues(edit.values, fieldNames, true);
    const normalized = {};
    for (const field of fields) {
      normalized[field.name] = Object.hasOwn(cleaned, field.name) ? cleaned[field.name] : field.defaultValue;
    }
    resolveQuickBarTemplate(next.text, normalized, next.escapes);
    const storedOverrides = {};
    for (const field of fields) {
      if (normalized[field.name] !== field.defaultValue) {
        storedOverrides[field.name] = normalized[field.name];
      }
    }
    if (Object.keys(storedOverrides).length > 0) next.currentValues = storedOverrides;
    else delete next.currentValues;
    targetEntry = { values: normalized };
  } else {
    const text = cleanText(edit.text);
    if (!next.appendEnter && text.trim() === '') {
      throw new Error(`Command "${next.label}" needs text or Append Enter`);
    }
    if (next.template) validateQuickBarTemplate(text, next.escapes);
    else if (next.escapes) interpretEscapes(text);
    next.text = text;
    delete next.currentValues;
    if (next.template && parseQuickBarTemplate(text).length > 0) {
      // Fields were just introduced: earlier whole-text versions no longer fit.
      delete next.history;
      return cleanCommandEditState(next, next, true);
    }
    targetEntry = { text };
  }

  const existingHistory = Array.isArray(next.history) ? next.history : [];
  const changed = JSON.stringify(targetEntry) !== JSON.stringify(previous);
  if (changed || existingHistory.length > 0) {
    const candidates = existingHistory.length > 0
      ? [targetEntry, ...existingHistory]
      : [targetEntry, previous];
    const deduped = [];
    const seen = new Set();
    for (const item of candidates) {
      const key = JSON.stringify(item);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(item);
      if (deduped.length >= MAX_COMMAND_HISTORY) break;
    }
    next.history = deduped;
  }
  return cleanCommandEditState(next, next, true);
}

export function makeGroup(name) {
  return { id: crypto.randomUUID(), name: cleanGroupName(name), commands: [] };
}

export function makeCommand(fields = {}) {
  const command = {
    id: fields.id && cleanId(fields.id) ? fields.id : crypto.randomUUID(),
    label: cleanLabel(fields.label || 'command'),
    icon: cleanIcon(fields.icon),
    text: cleanText(fields.text || ''),
    appendEnter: fields.appendEnter === true,
    escapes: fields.escapes === true,
    scope: cleanScope(fields.scope),
    template: fields.template === true,
  };
  if (Object.hasOwn(fields, 'currentValues')) command.currentValues = fields.currentValues;
  if (Object.hasOwn(fields, 'history')) command.history = fields.history;
  return command;
}

export function commandCount(store) {
  let n = 0;
  for (const g of store.groups) n += g.commands.length;
  return n;
}

// Throws on invalid draft; returns a clean store (new object).
export function validateQuickBar(draft) {
  if (!isPlainObject(draft) || !Array.isArray(draft.groups)) {
    throw new Error('Quick Commands data must contain groups');
  }
  if (draft.groups.length > MAX_GROUPS) {
    throw new Error(`At most ${MAX_GROUPS} groups`);
  }
  const groups = [];
  const names = new Set();
  const ids = new Set();
  const prefs = cleanPrefs(draft.prefs);
  let total = 0;
  for (const g of draft.groups) {
    const name = cleanGroupName(isPlainObject(g) ? g.name : '');
    if (names.has(name)) throw new Error(`Duplicate group name: ${name}`);
    names.add(name);
    if (!Array.isArray(g.commands)) throw new Error('Group must contain commands');
    total += g.commands.length;
    if (total > MAX_COMMANDS) throw new Error(`At most ${MAX_COMMANDS} commands total`);
    const commands = [];
    for (const c of g.commands) {
      const raw = isPlainObject(c) ? c : {};
      const cmd = makeCommand(raw);
      if (ids.has(cmd.id)) cmd.id = crypto.randomUUID();
      ids.add(cmd.id);
      // Draft validation catches unusable commands at OK time (the draft
      // stays open on error — nothing is silently dropped or saved).
      if (!cmd.appendEnter && cmd.text.trim() === '') {
        throw new Error(`Command "${cmd.label}" needs text or Append Enter`);
      }
      if (cmd.template) {
        try { validateQuickBarTemplate(cmd.text, cmd.escapes); } catch (e) {
          throw new Error(`Command "${cmd.label}": ${e.message}`);
        }
      } else if (cmd.escapes) {
        try { interpretEscapes(cmd.text); } catch (e) {
          throw new Error(`Command "${cmd.label}": ${e.message}`);
        }
      }
      cleanCommandEditState(cmd, raw, true);
      commands.push(cmd);
    }
    groups.push({ id: cleanId(g.id) || crypto.randomUUID(), name, commands });
  }
  return { version: QUICKBAR_VERSION, groups, prefs };
}

// Bar/manager display prefs — strict booleans with documented defaults.
export function cleanPrefs(v) {
  const p = isPlainObject(v) ? v : {};
  return {
    multi: p.multi === true,
    groupTitle: p.groupTitle !== false,
    alpha: p.alpha === true,
  };
}

// Lenient load: malformed fields are dropped/defaulted, never thrown.
export function sanitizeQuickBar(raw) {
  const store = { version: QUICKBAR_VERSION, groups: [], prefs: cleanPrefs(null) };
  if (!isPlainObject(raw) || raw.version !== QUICKBAR_VERSION
    || !Array.isArray(raw.groups)) return store;
  store.prefs = cleanPrefs(raw.prefs);
  const ids = new Set();
  let total = 0;
  const names = new Set();
  for (const g of raw.groups) {
    if (store.groups.length >= MAX_GROUPS) break;
    if (!isPlainObject(g)) continue;
    let name;
    try { name = cleanGroupName(g.name); } catch { continue; }
    // Duplicate stored group names are renamed deterministically — a
    // corrupt file should never merge or drop groups silently.
    if (names.has(name)) {
      let suffix = 2;
      while (names.has(`${name.slice(0, MAX_GROUP_NAME - 4)} (${suffix})`)) suffix += 1;
      name = `${name.slice(0, MAX_GROUP_NAME - 4)} (${suffix})`;
    }
    names.add(name);
    const commands = [];
    if (Array.isArray(g.commands)) {
      for (const c of g.commands) {
        if (total >= MAX_COMMANDS) break;
        if (!isPlainObject(c)) continue;
        try {
          // Field-tolerant: a bad icon/scope defaults rather than dropping
          // an otherwise valid command; label/text stay required.
          const cmd = {
            id: cleanId(c.id) || crypto.randomUUID(),
            label: cleanLabel(c.label),
            icon: ICONS.includes(c.icon) ? c.icon : '',
            text: cleanText(c.text),
            appendEnter: c.appendEnter === true,
            escapes: c.escapes === true,
            scope: COMMAND_SCOPES.includes(c.scope) ? c.scope : 'any',
            template: c.template === true,
          };
          if (cmd.template) validateQuickBarTemplate(cmd.text, cmd.escapes);
          cleanCommandEditState(cmd, c, false);
          if (ids.has(cmd.id)) cmd.id = crypto.randomUUID();
          ids.add(cmd.id);
          commands.push(cmd);
          total += 1;
        } catch { /* drop malformed command */ }
      }
    }
    store.groups.push({ id: cleanId(g.id) || crypto.randomUUID(), name, commands });
  }
  return store;
}

export function emptyQuickBar() {
  return { version: QUICKBAR_VERSION, groups: [], prefs: cleanPrefs(null) };
}

const STORE_FIELDS = ['version', 'groups', 'prefs'];
const PREF_FIELDS = ['multi', 'groupTitle', 'alpha'];

export function validateStoredQuickBar(raw) {
  if (!isPlainObject(raw) || raw.version !== QUICKBAR_VERSION || !Array.isArray(raw.groups)
      || !isPlainObject(raw.prefs)
      || STORE_FIELDS.some((key) => !Object.hasOwn(raw, key))
      || Object.keys(raw).some((key) => !STORE_FIELDS.includes(key))
      || PREF_FIELDS.some((key) => typeof raw.prefs[key] !== 'boolean')
      || Object.keys(raw.prefs).some((key) => !PREF_FIELDS.includes(key))) {
    throw new Error('Quick Commands data is not recognized');
  }
  const clean = validateQuickBar(raw);
  if (JSON.stringify(clean).length > MAX_STORE_CHARS) {
    throw new Error('Quick Commands data exceeds the size limit');
  }
  return clean;
}

export function loadQuickBar(storage) {
  const st = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!st) return emptyQuickBar();
  try {
    const raw = st.getItem(QUICKBAR_STORAGE_KEY);
    if (!raw || raw.length > MAX_STORE_CHARS) return emptyQuickBar();
    return sanitizeQuickBar(JSON.parse(raw));
  } catch {
    return emptyQuickBar();
  }
}

// Returns true only when the previous value was fully replaced. A refused
// write (oversized payload, quota error) leaves the old data intact.
export function saveQuickBar(draft, storage) {
  const st = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!st) return false;
  let serialized;
  try {
    serialized = JSON.stringify(validateQuickBar(draft));
  } catch {
    return false;
  }
  if (serialized.length > MAX_STORE_CHARS) return false;
  try {
    st.setItem(QUICKBAR_STORAGE_KEY, serialized);
    return true;
  } catch {
    return false;
  }
}

// Commands visible for a session's effective system, in group order;
// alphabetical presentation is a UI choice handled by the caller.
export function commandsForSystem(store, system) {
  const out = [];
  for (const g of store.groups) {
    for (const c of g.commands) {
      if (c.scope === 'any' || c.scope === system) out.push({ group: g.name, command: c });
    }
  }
  return out;
}
