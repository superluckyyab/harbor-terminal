// Session metadata helpers — Label / Group / Description.
// Pure, dependency-free. Two modes:
//   clean* — form validation, throws on malformed input;
//   meta*  — tolerant stored-profile read, returns undefined on malformed.
// Metadata is renderer-side only (display title / saved-profile grouping);
// it never enters session descriptors, IPC, or argv.

export const MAX_LABEL = 64;
export const MAX_GROUP = 64;
export const MAX_DESC = 512;

// Any control char incl. \n — invalid for single-line label/group.
const LINE_CTRL = /[\x00-\x1f\x7f]/;
// For multiline description: permit LF only; CRLF/CR normalized to LF first.
const DESC_CTRL = /[\x00-\x09\x0b-\x1f\x7f]/;
// Single-level group: no path separators.
const GROUP_SEP = /[/\\]/;

function fail(msg) { throw new Error(`metadata: ${msg}`); }

export function cleanLabel(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') fail('label must be a string');
  const t = v.trim();
  if (t === '') return undefined;
  if (t.length > MAX_LABEL) fail(`label longer than ${MAX_LABEL} chars`);
  if (LINE_CTRL.test(t)) fail('label contains control characters');
  return t;
}

export function cleanGroup(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') fail('group must be a string');
  const t = v.trim();
  if (t === '') return undefined;
  if (t.length > MAX_GROUP) fail(`group longer than ${MAX_GROUP} chars`);
  if (GROUP_SEP.test(t)) fail('group must be a single level (no / or \\)');
  if (LINE_CTRL.test(t)) fail('group contains control characters');
  return t;
}

export function cleanDescription(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') fail('description must be a string');
  const t = v.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (t === '') return undefined;
  if (t.length > MAX_DESC) fail(`description longer than ${MAX_DESC} chars`);
  if (DESC_CTRL.test(t)) fail('description contains control characters other than line breaks');
  return t;
}

// Tolerant stored-profile reads: malformed values drop to undefined
// individually instead of failing the whole profile.
const tolerant = (fn) => (v) => {
  if (typeof v !== 'string') return undefined;
  try { return fn(v); } catch { return undefined; }
};
export const metaLabel = tolerant(cleanLabel);
export const metaGroup = tolerant(cleanGroup);
export const metaDescription = tolerant(cleanDescription);
