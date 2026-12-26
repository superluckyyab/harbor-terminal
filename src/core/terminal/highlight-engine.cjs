'use strict';

const DEFAULT_RULES = deepFreeze(require('./default-highlight-rules.json'));

const LIMITS = Object.freeze({
  id: 64,
  pattern: 512,
  label: 64,
  description: 256,
  valueMapEntries: 64,
  valueMapText: 128,
  line: 2000,
  matches: 64,
});

const RULE_FIELDS = new Set([
  'id', 'enabled', 'priority', 'pattern', 'flags', 'group',
  'fg', 'bg', 'label', 'description', 'valueMap',
]);
const ANSI_TOKENS = new Set([
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow',
  'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
]);
const ALLOWED_FLAGS = new Set(['g', 'i', 'm', 's', 'u']);
const FLAGS_ORDER = 'gimsu';
let defaultCompiled = null;

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function plainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ruleId(value) {
  return typeof value === 'string' && value.length <= LIMITS.id
    && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function colorToken(value, field) {
  if (typeof value !== 'string') throw new Error(`${field} must be a color`);
  if (/^#[0-9A-Fa-f]{6}$/.test(value)) return value;
  if (field === 'fg' && ANSI_TOKENS.has(value)) return value;
  throw new Error(`invalid ${field} color`);
}

function validateBackground(value) {
  if (typeof value !== 'string') throw new Error('bg must be rgba()');
  const match = /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d+(?:\.\d+)?)\s*\)$/.exec(value);
  if (!match || Number(match[1]) > 255 || Number(match[2]) > 255 || Number(match[3]) > 255
      || !(Number(match[4]) > 0 && Number(match[4]) <= 0.4)) {
    throw new Error('invalid bg color');
  }
  return value;
}

function validateRule(rule) {
  if (!plainObject(rule)) throw new Error('rule must be an object');
  for (const key of Object.keys(rule)) {
    if (!RULE_FIELDS.has(key)) throw new Error(`unknown field: ${key}`);
  }
  if (!ruleId(rule.id)) throw new Error('invalid rule id');
  if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') {
    throw new Error('enabled must be boolean');
  }
  const priority = rule.priority === undefined ? 50 : rule.priority;
  if (!Number.isInteger(priority) || priority < 0 || priority > 1000) {
    throw new Error('priority must be an integer from 0 to 1000');
  }
  if (typeof rule.pattern !== 'string' || rule.pattern.length < 1
      || rule.pattern.length > LIMITS.pattern) {
    throw new Error('pattern must be 1 to 512 characters');
  }
  const givenFlags = rule.flags === undefined ? '' : rule.flags;
  if (typeof givenFlags !== 'string' || [...givenFlags].some((flag) => !ALLOWED_FLAGS.has(flag))
      || new Set(givenFlags).size !== givenFlags.length) {
    throw new Error('flags may contain only g, i, m, s, u');
  }
  const flags = FLAGS_ORDER.split('').filter((flag) => flag === 'g' || givenFlags.includes(flag)).join('');
  let captureCount;
  try {
    captureCount = new RegExp(`${rule.pattern}|`).exec('').length - 1;
    new RegExp(rule.pattern, flags);
  } catch {
    throw new Error('invalid regular expression');
  }
  const group = rule.group === undefined ? 0 : rule.group;
  if (!Number.isInteger(group) || group < 0 || group > captureCount) {
    throw new Error('group must identify an existing capture');
  }
  const clean = {
    id: rule.id,
    enabled: rule.enabled === undefined ? true : rule.enabled,
    priority,
    pattern: rule.pattern,
    flags,
    group,
  };
  if (rule.fg !== undefined) clean.fg = colorToken(rule.fg, 'fg');
  if (rule.bg !== undefined) clean.bg = validateBackground(rule.bg);
  if (clean.fg === undefined && clean.bg === undefined) throw new Error('fg or bg is required');
  if (rule.label !== undefined) {
    if (typeof rule.label !== 'string' || rule.label.length > LIMITS.label) {
      throw new Error('label must be at most 64 characters');
    }
    clean.label = rule.label;
  }
  if (rule.description !== undefined) {
    if (typeof rule.description !== 'string' || rule.description.length > LIMITS.description) {
      throw new Error('description must be at most 256 characters');
    }
    clean.description = rule.description;
  }
  if (rule.valueMap !== undefined) {
    if (!plainObject(rule.valueMap) || Object.keys(rule.valueMap).length > LIMITS.valueMapEntries) {
      throw new Error('valueMap must be an object with at most 64 entries');
    }
    clean.valueMap = Object.create(null);
    for (const [key, value] of Object.entries(rule.valueMap)) {
      if (key.length > LIMITS.valueMapText || typeof value !== 'string'
          || value.length > LIMITS.valueMapText) {
        throw new Error('valueMap keys and values must be at most 128 characters');
      }
      clean.valueMap[key] = value;
    }
  }
  return clean;
}

function ruleInput(rule) {
  if (!plainObject(rule)) return rule;
  const clean = {};
  for (const [key, value] of Object.entries(rule)) {
    if (key !== 'source' && key !== 'overridden') clean[key] = value;
  }
  return clean;
}

function compileRules(rules, { onWarning } = {}) {
  const compiled = [];
  const warn = (id, message) => {
    try { onWarning?.({ id: typeof id === 'string' ? id : null, message }); } catch { /* observer */ }
  };
  if (!Array.isArray(rules)) {
    warn(null, 'rules must be an array');
    return compiled;
  }
  rules.forEach((raw, order) => {
    let rule;
    try { rule = validateRule(ruleInput(raw)); } catch (error) {
      warn(raw?.id, String(error?.message || error).slice(0, 120));
      return;
    }
    if (!rule.enabled) return;
    try {
      const flags = rule.group > 0 ? `${rule.flags}d` : rule.flags;
      const regex = new RegExp(rule.pattern, flags);
      const valueMap = new Map(Object.entries(rule.valueMap || {})
        .map(([key, value]) => [key.toLowerCase(), value]));
      compiled.push({ rule, regex, valueMap, order });
    } catch (error) {
      warn(rule.id, String(error?.message || error).slice(0, 120));
    }
  });
  return compiled;
}

function overlaps(left, right) {
  return left.start < right.end && right.start < left.end;
}

function matchLine(text, compiled = (defaultCompiled ||= compileRules(DEFAULT_RULES))) {
  if (typeof text !== 'string' || text.length > LIMITS.line || !Array.isArray(compiled)) return [];
  const candidates = [];
  for (const item of compiled) {
    const { rule, regex, valueMap, order } = item;
    regex.lastIndex = 0;
    let match;
    while (true) {
      const previousCursor = regex.lastIndex;
      match = regex.exec(text);
      if (!match) break;
      const range = rule.group > 0 ? match.indices?.[rule.group] : [match.index, match.index + match[0].length];
      if (range && Number.isInteger(range[0]) && Number.isInteger(range[1]) && range[1] > range[0]) {
        const value = text.slice(range[0], range[1]);
        candidates.push({
          start: range[0],
          end: range[1],
          text: value,
          ruleId: rule.id,
          fg: rule.fg,
          bg: rule.bg,
          label: rule.label || '',
          description: rule.description || '',
          translation: valueMap.get(value.toLowerCase()) || null,
          priority: rule.priority,
          order,
        });
      }
      if (match[0].length === 0) {
        const advance = (index) => {
          if (regex.unicode && index < text.length
              && text.charCodeAt(index) >= 0xD800 && text.charCodeAt(index) <= 0xDBFF
              && text.charCodeAt(index + 1) >= 0xDC00 && text.charCodeAt(index + 1) <= 0xDFFF) {
            return index + 2;
          }
          return index + 1;
        };
        regex.lastIndex = Math.max(advance(previousCursor), advance(match.index));
      }
    }
    regex.lastIndex = 0;
  }
  candidates.sort((a, b) => b.priority - a.priority || a.start - b.start
    || (b.end - b.start) - (a.end - a.start) || a.order - b.order);
  const accepted = [];
  for (const candidate of candidates) {
    if (accepted.some((row) => overlaps(row, candidate))) continue;
    accepted.push(candidate);
    if (accepted.length >= LIMITS.matches) break;
  }
  accepted.sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
  return accepted.map(({ priority, order, ...row }) => row);
}

function mergeRules({ user = [], dsh = [] } = {}) {
  const warnings = [];
  const warn = (id, message) => warnings.push({
    id: typeof id === 'string' ? id : null,
    message: String(message).slice(0, 120),
  });
  const rules = DEFAULT_RULES.map((rule) => ({ ...rule, source: 'builtin' }));
  const index = new Map(rules.map((rule, at) => [rule.id, at]));
  if (Array.isArray(dsh)) {
    for (const raw of dsh) {
      try {
        const rule = validateRule(ruleInput(raw));
        if (index.has(rule.id)) {
          warn(rule.id, 'duplicate dsh rule id');
          continue;
        }
        index.set(rule.id, rules.length);
        rules.push({ ...rule, source: 'dsh' });
      } catch (error) { warn(raw?.id, String(error?.message || error)); }
    }
  } else if (dsh !== undefined && dsh !== null) {
    warn(null, 'dsh rules must be an array');
  }

  const latest = new Map();
  if (Array.isArray(user)) {
    for (const raw of user) {
      const id = raw?.id;
      if (typeof id === 'string' && latest.has(id)) warn(id, 'duplicate user rule id; last entry wins');
      if (typeof id !== 'string') warn(null, 'user rule id is required');
      latest.set(id, raw);
    }
  } else if (user !== undefined && user !== null) {
    warn(null, 'user rules must be an array');
  }

  for (const [id, raw] of latest) {
    if (typeof id !== 'string' || !plainObject(raw)) continue;
    if (index.has(id)) {
      const at = index.get(id);
      const base = rules[at];
      try {
        for (const key of Object.keys(raw)) {
          if (!RULE_FIELDS.has(key)) throw new Error(`unknown field: ${key}`);
        }
        const baseRule = validateRule(ruleInput(base));
        const merged = validateRule({ ...baseRule, ...raw, id });
        const stable = (value) => JSON.stringify(value && typeof value === 'object'
          ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]))
          : value);
        const changed = stable(baseRule) !== stable(merged);
        rules[at] = changed
          ? { ...merged, source: base.source, overridden: true }
          : { ...baseRule, source: base.source };
      } catch (error) {
        warn(id, String(error?.message || error));
      }
      continue;
    }
    try {
      const rule = validateRule(raw);
      index.set(id, rules.length);
      rules.push({ ...rule, source: 'user' });
    } catch (error) { warn(id, String(error?.message || error)); }
  }
  return { rules, warnings };
}

module.exports = {
  DEFAULT_RULES,
  LIMITS,
  validateRule,
  compileRules,
  matchLine,
  mergeRules,
};
