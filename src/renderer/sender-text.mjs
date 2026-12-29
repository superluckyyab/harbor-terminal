// Pure helpers for the Sender dock and Paste dialog. No DOM, no IPC —
// planning/validation only, so every bound is unit-testable.

import { interpretEscapes } from './terminal-text.mjs';

export const SENDER_MAX_TEXT = 8192;        // UTF-16 units in the editor
export const SENDER_MAX_UNITS = 512;        // per paced job
export const SENDER_MAX_TOTAL_MS = 120_000; // total paced duration
export const SENDER_MAX_DELAY_MS = 5000;
export const SENDER_MIN_DELAY = Object.freeze({ line: 100, char: 20, all: 0 });
export const SENDER_MODES = Object.freeze(['all', 'line', 'char']);

export const PASTE_MAX_BYTES = 24 * 1024;   // UTF-8 bytes, before and after

const utf8len = (s) => new TextEncoder().encode(s).length;

// Split text into line units, preserving each line's own terminator
// (LF, CR, or CRLF); a final unterminated segment is kept as-is.
function lineUnits(text) {
  const units = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '\r') {
      const isCrlf = text[i + 1] === '\n';
      units.push(text.slice(start, isCrlf ? i + 2 : i + 1));
      i = isCrlf ? i + 1 : i;
      start = i + 1;
    } else if (c === '\n') {
      units.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) units.push(text.slice(start));
  if (units.length === 0 && text === '') units.push('');
  return units;
}

// Split into per-keystroke units by Unicode code point; CRLF stays one
// unit so a Telnet/serial peer never sees a double end-of-line.
function charUnits(text) {
  const units = [];
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    if (ch === '\r' && text[i] === '\n') { units.push('\r\n'); i += 1; continue; }
    units.push(ch);
  }
  return units;
}


// Strict hexadecimal input: spaces and line breaks may separate byte pairs,
// but the payload must otherwise be complete two-digit bytes.
export function parseHexInput(text) {
  if (typeof text !== 'string') throw new Error('Hex to send must be text');
  if (text.length > SENDER_MAX_TEXT) {
    throw new Error(`Text is limited to ${SENDER_MAX_TEXT} characters`);
  }
  if (/[^0-9a-fA-F \r\n]/.test(text)) throw new Error('Hex input may contain only hexadecimal digits, spaces, and line breaks.');
  const tokens = text.trim() ? text.trim().split(/[ \r\n]+/) : [];
  if (tokens.some((token) => token.length % 2 !== 0)) {
    throw new Error('Hex input must contain complete byte pairs.');
  }
  return tokens.join('').toUpperCase();
}

function hexLineUnits(text) {
  const units = [];
  for (const line of text.split(/\r\n|\r|\n/)) {
    const compact = parseHexInput(line);
    if (compact) units.push(compact);
  }
  return units;
}

// Plan a send. Returns { units, delay, mode } or throws with a
// user-presentable message. `escapes` opts into strict backslash
// interpretation (validated even for mode 'all').
export function planSend({ text, mode = 'all', delay = 0, appendEnter = false, escapes = false, hex = false }) {
  if (typeof text !== 'string') throw new Error('Text to send must be text');
  if (!SENDER_MODES.includes(mode)) throw new Error(`Unknown send mode: ${mode}`);
  if (text.length > SENDER_MAX_TEXT) {
    throw new Error(`Text is limited to ${SENDER_MAX_TEXT} characters`);
  }
  const d = Math.round(Number(delay));
  if (!Number.isFinite(d) || d < SENDER_MIN_DELAY[mode] || d > SENDER_MAX_DELAY_MS) {
    throw new Error(`Interval must be ${SENDER_MIN_DELAY[mode]}–${SENDER_MAX_DELAY_MS} ms`);
  }
  let units;
  if (hex) {
    if (mode === 'all') {
      const compact = parseHexInput(text);
      units = (compact || appendEnter) ? [compact + (appendEnter && !compact.endsWith('0D') ? '0D' : '')] : [];
    } else if (mode === 'line') {
      units = hexLineUnits(text);
      if (appendEnter) {
        if (!units.length) units = ['0D'];
        else if (!units[units.length - 1].endsWith('0D')) units[units.length - 1] += '0D';
      }
    } else {
      const compact = parseHexInput(text);
      units = compact.match(/../g) || [];
      if (appendEnter && units[units.length - 1] !== '0D') units.push('0D');
    }
    if (units.some((unit) => unit.length % 2 !== 0)) throw new Error('Hex input must contain complete byte pairs.');
  } else {
    let body = text;
    if (escapes && text.length > 0) body = interpretEscapes(text); // throws
    if (mode === 'all') {
      units = [body + (appendEnter ? '\r' : '')];
    } else {
      units = mode === 'line' ? lineUnits(body) : charUnits(body);
      if (appendEnter && units.length === 0) {
        units = ['\r']; // Enter alone still sends in every mode
      } else if (appendEnter && units.length > 0) {
        if (mode === 'char') {
          // Char pacing: Enter is its own timed unit, appended only when the
          // text didn't already end in a terminator.
          const last = units[units.length - 1];
          if (!last.endsWith('\r') && !last.endsWith('\n')) units.push('\r');
        } else {
          // Line pacing: a bare final segment gets its own terminator; a text
          // already ending in a line break needs no extra Enter.
          const last = units[units.length - 1];
          if (!last.endsWith('\r') && !last.endsWith('\n')) {
            units[units.length - 1] = `${last}\r`;
          }
        }
      }
    }
  }
  if (units.length === 0 || (units.length === 1 && units[0] === '')) {
    throw new Error('Nothing to send.');
  }
  if (units.length > SENDER_MAX_UNITS) {
    throw new Error(`At most ${SENDER_MAX_UNITS} units per send (${units.length} planned)`);
  }
  const total = d * (units.length - 1);
  if (total > SENDER_MAX_TOTAL_MS) {
    throw new Error(`Paced send would take ${Math.ceil(total / 1000)}s — at most ${SENDER_MAX_TOTAL_MS / 1000}s`);
  }
  return { units, delay: d, mode };
}

// Shared abortable sleep: resolves early on abort — callers re-check the
// signal — and always removes its listener when it finishes either way.
export function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) { resolve(); return; } // already dead — no wait at all
    let onAbort;
    const cleanup = () => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      onAbort = null;
    };
    const t = setTimeout(() => { cleanup(); resolve(); }, ms);
    if (signal) {
      onAbort = () => { clearTimeout(t); cleanup(); resolve(); };
      signal.addEventListener('abort', onAbort);
    }
  });
}

// Run a plan: sequential awaited writes, abortable between units. Any
// non-true write result or rejection stops the job — no retries, no
// overlap. `delay(ms)` is injectable for tests.
export async function runSend(plan, { write, signal, delay: waitDelay }) {
  const sleep = waitDelay || ((ms) => abortableSleep(ms, signal));
  let sent = 0;
  for (let i = 0; i < plan.units.length; i += 1) {
    if (signal && signal.aborted) return { sent, aborted: true };
    const ok = await write(plan.units[i]);
    if (ok !== true) return { sent, failed: true };
    sent += 1;
    // Abort between units too — a write accepted before the cancel counts
    // as sent, but the following unit must never leave.
    if (signal && signal.aborted) return { sent, aborted: true };
    if (i < plan.units.length - 1 && plan.delay > 0) await sleep(plan.delay);
  }
  return { sent };
}

// ---------- paste preparation ----------

const PASTE_BAD_CONTROL = /[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/; // eslint-disable-line no-control-regex

// Validate + transform clipboard text for the Paste dialog. Only CR, LF
// and TAB controls are permitted — ESC, other C0s, DEL and C1 are rejected
// outright so a pasted escape sequence can't reach a shell.
export function preparePaste(raw, { convertTabs = false, tabWidth = 8, convertEol = true } = {}) {
  if (typeof raw !== 'string') throw new Error('Clipboard content is not text');
  if (PASTE_BAD_CONTROL.test(raw)) {
    throw new Error('Clipboard contains control characters other than Tab/CR/LF — paste refused');
  }
  if (utf8len(raw) > PASTE_MAX_BYTES) {
    throw new Error(`Clipboard text exceeds ${PASTE_MAX_BYTES / 1024} KiB`);
  }
  let text = raw;
  if (convertTabs) {
    const w = Math.min(16, Math.max(1, Number(tabWidth) || 8));
    text = text.replace(/\t/g, ' '.repeat(w));
  }
  if (convertEol) text = text.replace(/\r\n|\r|\n/g, '\r');
  if (utf8len(text) > PASTE_MAX_BYTES) {
    throw new Error(`Converted text exceeds ${PASTE_MAX_BYTES / 1024} KiB`);
  }
  return text;
}

// Wrap for bracketed paste when the destination terminal advertises it —
// exactly one open/close pair around the whole payload.
export function bracketWrap(text) {
  return `\x1b[200~${text}\x1b[201~`;
}
