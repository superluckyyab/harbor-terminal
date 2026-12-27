'use strict';

const DEFAULT_NOTES = require('./default-log-notes.json').rules;
const { validateRule } = require('../terminal/highlight-engine.cjs');

const NOTE_FIELDS = new Set(['id', 'enabled', 'app', 'pattern', 'flags', 'note', 'color', 'priority']);
const EDITABLE_FIELDS = new Set(['enabled', 'app', 'pattern', 'flags', 'note', 'color', 'priority']);
const NOTE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NOTE_FLAGS = new Set(['i', 'm', 's', 'u']);
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}]/gu;

function sanitizeNoteText(value) {
  return String(value).replace(/\r\n?/g, '\n').replace(/\t/g, ' ')
    .replace(CONTROL_RE, '').replace(/\n{3,}/g, '\n\n').slice(0, 500);
}

function validApp(value) {
  return value === undefined || (typeof value === 'string' && value.length > 0 && value.length <= 64
    && !/[\x00-\x1f\x7f]/.test(value) && (!value.includes('*') || /^\*?$|^[^*]+\*$/.test(value)));
}

function validateLogNote(rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error('note rule must be an object');
  if (Object.keys(rule).some((key) => !NOTE_FIELDS.has(key))) throw new Error('unknown note rule field');
  if (!NOTE_ID_RE.test(rule.id || '')) throw new Error('invalid note rule id');
  if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') throw new Error('enabled must be boolean');
  if (!validApp(rule.app)) throw new Error('app must be an exact name or trailing-* prefix');
  if (typeof rule.note !== 'string' || rule.note.length > 500 || !rule.note.trim()
      || /[\x00-\x08\x0b-\x1f\x7f]/.test(rule.note)) throw new Error('note must be 1 to 500 printable characters');
  const flags = rule.flags === undefined ? '' : rule.flags;
  if (typeof flags !== 'string' || [...flags].some((flag) => !NOTE_FLAGS.has(flag))
      || new Set(flags).size !== flags.length) throw new Error('flags may contain only i, m, s, u');
  const color = rule.color;
  if (typeof color !== 'string') throw new Error('color is required');
  const priority = rule.priority === undefined ? 50 : rule.priority;
  if (!Number.isInteger(priority) || priority < 0 || priority > 1000) {
    throw new Error('priority must be an integer from 0 to 1000');
  }
  const flagsOrdered = 'imsu'.split('').filter((flag) => flags.includes(flag)).join('');
  const checked = validateRule({
    id: rule.id,
    enabled: rule.enabled,
    priority,
    pattern: rule.pattern,
    flags: flagsOrdered,
    fg: color,
  });
  const captureCount = new RegExp(`${checked.pattern}|`, checked.flags).exec('').length - 1;
  for (const match of rule.note.matchAll(/\$(\$|[1-9])/g)) {
    if (match[1] !== '$' && Number(match[1]) > captureCount) {
      throw new Error(`note references missing capture $${match[1]}`);
    }
  }
  return {
    id: checked.id,
    enabled: checked.enabled,
    ...(rule.app === undefined ? {} : { app: rule.app }),
    pattern: checked.pattern,
    flags: checked.flags.replace(/g/g, ''),
    note: rule.note,
    color: checked.fg,
    priority: checked.priority,
  };
}

function appMatches(pattern, app) {
  if (pattern === undefined) return true;
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) return app.startsWith(pattern.slice(0, -1));
  return pattern === app;
}

function compileGroup(rules, source, sourceName) {
  if (!Array.isArray(rules)) throw new Error('note rules must be an array');
  return rules.map((raw, order) => {
    const rule = validateLogNote(raw);
    if (!rule.enabled) return null;
    return {
      rule,
      regex: new RegExp(rule.pattern, rule.flags),
      source,
      sourceName,
      order,
    };
  }).filter(Boolean).sort((a, b) => b.rule.priority - a.rule.priority || a.order - b.order);
}

function compileLogNotes({ userRules = [], userSet = null, builtinEnabled = true, builtinRules = DEFAULT_NOTES } = {}) {
  return {
    user: compileGroup(userRules, 'user', userSet),
    builtin: builtinEnabled ? compileGroup(builtinRules, 'builtin', 'built-in') : [],
  };
}

function applyTemplate(template, match) {
  const expanded = template.replace(/\$(\$|[1-9])/g, (_whole, part) => {
    if (part === '$') return '$';
    return match[Number(part)] || '';
  });
  return sanitizeNoteText(expanded);
}

function findMatch(entry, rules) {
  for (const compiled of rules) {
    if (!appMatches(compiled.rule.app, entry.app)) continue;
    compiled.regex.lastIndex = 0;
    const match = compiled.regex.exec(entry.message);
    if (!match) continue;
    return {
      ruleId: compiled.rule.id,
      source: compiled.source,
      sourceName: compiled.sourceName,
      text: applyTemplate(compiled.rule.note, match),
      color: compiled.rule.color,
    };
  }
  return null;
}

function matchNote(entry, compiled) {
  if (!entry || typeof entry.app !== 'string' || typeof entry.message !== 'string' || !compiled) return null;
  return findMatch(entry, compiled.user || []) || findMatch(entry, compiled.builtin || []);
}

function defaultLogNotes() {
  return DEFAULT_NOTES.map((rule) => ({ ...rule }));
}

module.exports = {
  DEFAULT_NOTES,
  NOTE_FIELDS: [...NOTE_FIELDS],
  EDITABLE_FIELDS: new Set(EDITABLE_FIELDS),
  validateLogNote,
  compileLogNotes,
  matchNote,
  defaultLogNotes,
};
