// Typed-command outline capture. Input is terminal-encoded data (xterm
// onData): printable text edits a bounded line buffer and common editing
// keys are interpreted locally. A command is published only after the same
// text is observed in terminal echo; password and other no-echo input is
// discarded and never reaches the Outline.
// Pure state machine — timers and marker ownership are injected for tests.

const DEFAULT_MAX_COMMAND = 512;
const DEFAULT_ECHO_TIMEOUT = 2500;
const ECHO_BOUND = 16 * 1024;
const LINE_BOUND = 1024;
const SEQ_BOUND = 4096; // max buffered bytes inside one escape string
const APPROVED_MAX = 4096; // agent-sent lines: CLI's 4 KiB UTF-8 bound
const MAX_PENDING = 32; // bounded echo-proof queue — oldest dropped first

// Incremental terminal display/control stripper shared by echo matching:
// a CSI/OSC/DCS split across output chunks is assembled in bounded state
// and still removed, never leaking a partial tail into the echo text.
export function createEchoStripper() {
  // states: ground, esc, csi, osc, str (DCS/SOS/PM/APC), escstr (ESC seen
  // inside a string — ST candidates)
  let state = 'ground';
  let stringState = 'str'; // which string state escstr falls back to
  let buffered = 0;
  const end = () => { state = 'ground'; buffered = 0; };
  return {
    push(chunk) {
      let out = '';
      for (const ch of String(chunk ?? '')) {
        const code = ch.codePointAt(0);
        // CAN/SUB abort any in-flight sequence; the abort byte is stripped.
        if (state !== 'ground' && (code === 0x18 || code === 0x1a)) { end(); continue; }
        if (state === 'ground') {
          if (ch === '\x1b') { state = 'esc'; buffered = 0; }
          else if (code === 0x9b) { state = 'csi'; buffered = 0; }      // C1 CSI
          else if (code === 0x9d) { state = 'osc'; buffered = 0; }      // C1 OSC
          else if (code === 0x90 || code === 0x98 || code === 0x9e
              || code === 0x9f) { state = 'str'; buffered = 0; }        // C1 strings
          else if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) out += ch;
          continue;
        }
        if (state === 'esc') {
          if (ch === '[') { state = 'csi'; buffered = 0; }
          else if (ch === ']') { state = 'osc'; buffered = 0; }
          else if (ch === 'P' || ch === 'X' || ch === '^' || ch === '_') { state = 'str'; buffered = 0; }
          else if (code >= 0x20 && code <= 0x2f) { /* ESC intermediates continue */ }
          else end(); // two-byte ESC or final byte
          continue;
        }
        if (state === 'csi') {
          if (code >= 0x40 && code <= 0x7e) end();
          else if (code < 0x20) end(); // control inside CSI aborts the sequence
          else if (++buffered > SEQ_BOUND) end();
          continue;
        }
        if (state === 'osc') {
          // OSC holds no echo payload regardless of length — BEL or ST
          // always terminate, never degrade to a string that loses BEL.
          if (ch === '\x07' || code === 0x9c) end();
          else if (ch === '\x1b') { stringState = 'osc'; state = 'escstr'; }
          continue;
        }
        if (state === 'str') {
          if (code === 0x9c) end(); // C1 ST terminates the string itself
          else if (ch === '\x1b') { stringState = 'str'; state = 'escstr'; }
          continue;
        }
        // escstr: ESC seen inside a string state
        if (ch === '\\') { end(); continue; }
        state = stringState; // not a terminator — keep swallowing the string
      }
      return out;
    },
    reset() { end(); },
  };
}

// Strip terminal display/control syntax before echo comparison. Newlines
// are removed rather than converted so a wrapped command becomes contiguous.
export function stripEchoText(value) {
  return createEchoStripper().push(value);
}

// Narrow-prompt redraw normalization. Some shells (zsh with a tight
// prompt) repaint a wrapped character as ` SP CR ESC[K <glyph> CR <glyph>`
// inside the real echo; the proof needs the single printable glyph, not
// the repaint artifacts. This is a private streaming pre-pass for the
// echo matcher — not a general ANSI emulator: complete matches collapse
// to the glyph, and a raw tail that may still grow into the pattern is
// carried to the next chunk (never re-fed already-normalized text).
const WRAP_RE = / \r\x1b\[K([^\x00-\x1f\x7f-\x9f])\r\1/gu;
const WRAP_PREFIX = ' \r\x1b[K';
const WRAP_PARTIAL_SCAN = 10; // UTF-16 units: 5 prefix + astral glyph + CR + astral glyph

function isWrapPartial(suffix) {
  if (!suffix) return false;
  if (suffix.length < WRAP_PREFIX.length) return WRAP_PREFIX.startsWith(suffix);
  if (!suffix.startsWith(WRAP_PREFIX)) return false;
  const rest = suffix.slice(WRAP_PREFIX.length);
  if (!rest) return true;
  const glyph = String.fromCodePoint(rest.codePointAt(0));
  if (/[\x00-\x1f\x7f-\x9f]/.test(glyph)) return false;
  const expected = `${glyph}\r${glyph}`;
  return expected.startsWith(rest) && rest.length < expected.length;
}

function printableChunk(text) {
  return String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

// Complete terminal REPORT sequences xterm emits on onData. They are the
// terminal answering a query, not the user editing the line: focus in/out,
// primary/secondary DA replies, DSR/status replies and cursor-position
// reports. Stripped before any editing sees the chunk.
const TERM_REPLY = /\x1b\[[IO]|\x1b\[[?>=][0-9;]*c|\x1b\[[0-9;]*[nR]/g;

export function createTypedCommandRecorder({
  term,
  captureMarker,
  onCommand,
  onDiscard,
  maxCommand = DEFAULT_MAX_COMMAND,
  echoTimeout = DEFAULT_ECHO_TIMEOUT,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  if (typeof captureMarker !== 'function') throw new TypeError('captureMarker is required');
  if (typeof onCommand !== 'function') throw new TypeError('onCommand is required');
  const discard = typeof onDiscard === 'function' ? onDiscard : () => {};
  const maxLen = Math.max(1, Math.min(DEFAULT_MAX_COMMAND, Math.floor(Number(maxCommand) || DEFAULT_MAX_COMMAND)));
  const timeoutMs = Math.max(100, Math.min(10000, Math.floor(Number(echoTimeout) || DEFAULT_ECHO_TIMEOUT)));

  let line = '';
  let cursor = 0;
  let editing = false;
  let anchor = null;
  let shellEdited = false;
  let uncertain = false; // an unrecognized edit makes the line untrustworthy
  let echoCurrent = '';
  let pasteMode = false;
  let pasteBuf = '';
  const stripper = createEchoStripper();
  let wrapTail = '';
  const pendings = []; // [{ text, echo, marker, timer }]
  let disposed = false;

  const capEcho = (s) => s.length > ECHO_BOUND ? s.slice(-ECHO_BOUND) : s;

  function normalizeWrapEcho(chunk) {
    const combined = wrapTail + String(chunk ?? '');
    wrapTail = '';
    let lastEnd = 0;
    WRAP_RE.lastIndex = 0;
    for (let m = WRAP_RE.exec(combined); m !== null; m = WRAP_RE.exec(combined)) {
      lastEnd = m.index + m[0].length;
    }
    // Only the final few units after the last complete match can still be
    // the start of the pattern — scan that window for a carried suffix.
    const region = combined.slice(lastEnd);
    const scanFrom = Math.max(0, region.length - WRAP_PARTIAL_SCAN);
    let carryLen = 0;
    for (let i = scanFrom; i < region.length; i += 1) {
      if (region[i] !== ' ') continue;
      if (isWrapPartial(region.slice(i))) { carryLen = region.length - i; break; }
    }
    const carryStart = combined.length - carryLen;
    const emitted = combined.slice(0, carryStart).replace(WRAP_RE, '$1');
    wrapTail = combined.slice(carryStart);
    return emitted;
  }

  function finishPending(p, rendered = null) {
    const i = pendings.indexOf(p);
    if (i < 0) return;
    pendings.splice(i, 1);
    if (p.timer !== null) {
      try { clearTimeoutFn(p.timer); } catch { /* injected timer */ }
      p.timer = null;
    }
    // The marker only controls whether the entry can jump later — echo
    // proof is what publishes, so a marker trimmed after submit still wins.
    if (!disposed && (rendered || (!p.shellEdited && p.echo.includes(p.text)))) {
      onCommand(rendered || p.text, p.marker, p.source, p.batch);
    } else discard(p.marker);
  }

  function armPending(text, marker, echo, source = 'manual', batch = null, boundary = null) {
    while (pendings.length >= MAX_PENDING) {
      const old = pendings.shift();
      if (old.timer !== null) {
        try { clearTimeoutFn(old.timer); } catch { /* injected timer */ }
      }
      discard(old.marker);
    }
    const p = { text, echo, marker, source, batch, boundary, shellEdited: Boolean(boundary && shellEdited), timer: null };
    pendings.push(p);
    p.timer = setTimeoutFn(() => finishPending(p), timeoutMs);
    // The complete echo commonly arrives before Enter's output chunk; finish
    // as soon as it is proven rather than waiting out the timeout.
    if (!p.shellEdited && p.echo.includes(p.text)) finishPending(p);
  }

  // Readline owns Tab expansion and history navigation. Capture the prompt
  // boundary before the first edit, then read xterm's final cells at LF,
  // after redraws and before any following command output can scroll them out.
  function beginEcho() {
    const buf = term?.buffer.active;
    if (buf?.type !== 'normal') return null;
    const row = buf.getLine(buf.baseY + buf.cursorY);
    const col = buf.cursorX;
    if (!row) return null;
    const right = row.translateToString(true, col);
    // Only accept pre-existing content separated from the input by a gap.
    if (right && !right.startsWith(' ')) return null;
    const marker = term.registerMarker(0);
    return marker && { marker, col, prefix: row.translateToString(false, 0, col), right };
  }

  function resetEcho() {
    anchor?.marker.dispose();
    anchor = null;
    shellEdited = false;
  }

  const lineFeed = term?.onLineFeed(() => {
    const buf = term.buffer.active;
    if (!pendings.length || buf.type !== 'normal') return;
    const last = buf.baseY + buf.cursorY - 1;
    for (const p of pendings) {
      if (!p.boundary || p.marker.isDisposed || p.marker.line > last) continue;
      const { col, prefix, right } = p.boundary;
      let first = last;
      while (first > p.marker.line && buf.getLine(first)?.isWrapped) first--;
      // A completion listing can redraw the prompt below its original row.
      if (first !== p.marker.line && !prefix.trim()) continue;
      if (buf.getLine(first)?.translateToString(false, 0, col) !== prefix) continue;
      let text = '';
      // Readline can move down with LF from the middle of a recalled
      // command. xterm clears isWrapped on the destination before this event.
      let end = last;
      if (p.shellEdited && first === p.marker.line && last < p.boundary.wrapEnd
          && buf.getLine(last).getCell(term.cols - 1)?.getChars()) {
        end++;
        while (buf.getLine(end + 1)?.isWrapped) end++;
      }
      for (let row = first; row <= end && text.length <= maxLen; row++) {
        text += buf.getLine(row).translateToString(row === end, row === first ? col : 0);
      }
      if (first === end && right) {
        const start = col + right.length - right.trimStart().length;
        const row = buf.getLine(first);
        if (row.translateToString(true, start) === right.trimStart()
            && !row.translateToString(false, start - 1, start).trim()) {
          text = row.translateToString(true, col, start);
        }
      }
      text = text.trim();
      if (text && text.length <= maxLen && !/[\x00-\x1f\x7f-\x9f]/.test(text)
          && (p.shellEdited || text === p.text)) {
        if (first !== p.marker.line) {
          p.marker.dispose();
          p.marker = term.registerMarker(first - last - 1);
        }
        finishPending(p, text);
      } else if (p.shellEdited) {
        finishPending(p);
      }
      break;
    }
  });

  function startLine() {
    if (!editing) {
      editing = true;
      anchor = beginEcho();
      line = '';
      cursor = 0;
      echoCurrent = '';
    }
  }

  function clearLine() {
    line = '';
    cursor = 0;
  }

  function insert(text) {
    if (uncertain) return; // cannot re-arm a suffix while the line is poisoned
    const clean = printableChunk(text);
    if (!clean) return;
    startLine();
    line = line.slice(0, cursor) + clean + line.slice(cursor);
    cursor += clean.length;
    if (line.length > LINE_BOUND) {
      markUncertain();
    }
  }

  function backspace() {
    if (!editing || cursor <= 0) return;
    line = line.slice(0, cursor - 1) + line.slice(cursor);
    cursor -= 1;
  }

  function deleteForward() {
    if (!editing || cursor >= line.length) return;
    line = line.slice(0, cursor) + line.slice(cursor + 1);
  }

  function cancelLine() {
    if (!editing) return;
    clearLine();
  }

  // An edit we cannot interpret poisons the in-progress line AND the echo
  // accumulated for it: the next submit drops the whole command rather than
  // letting a surviving suffix prove against unrelated echo.
  function markUncertain() {
    uncertain = true;
    cancelLine();
    editing = false;
    echoCurrent = '';
  }

  function submit(batch) {
    if (uncertain) {
      uncertain = false;
      cancelLine();
      editing = false;
      echoCurrent = '';
      return;
    }
    const text = line.trim();
    clearLine();
    editing = false;
    if ((!text && !shellEdited) || (shellEdited && batch) || text.length > maxLen || /[\x00-\x1f\x7f-\x9f]/.test(text)) {
      echoCurrent = '';
      return;
    }
    let marker = null;
    const boundary = batch ? null : anchor;
    try { marker = boundary?.marker ?? captureMarker(text); } catch { marker = null; }
    if (!marker) {
      echoCurrent = '';
      return;
    }
    if (boundary) {
      anchor = null; // ownership passes to the pending record
      boundary.wrapEnd = marker.line;
      while (term.buffer.active.getLine(boundary.wrapEnd + 1)?.isWrapped) boundary.wrapEnd++;
    }
    armPending(text, marker, echoCurrent, 'manual', batch, boundary);
    echoCurrent = '';
  }

  function input(data) {
    if (disposed) return;
    // xterm.js emits whole report sequences on onData (focus, DA/DSR/CPR
    // replies) — none of them are keyboard edits.
    const s = String(data ?? '').replace(TERM_REPLY, '');
    if (!s) return;
    const batch = s.indexOf('\r') !== s.lastIndexOf('\r') ? {} : null;
    let following = false;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (pasteMode) {
        const end = s.indexOf('\x1b[201~', i);
        if (end < 0) { pasteBuf += s.slice(i); break; }
        pasteBuf += s.slice(i, end);
        const pasted = pasteBuf;
        pasteMode = false;
        pasteBuf = '';
        // Bracketed paste is terminal input, but multiline/control text is
        // never flattened into a fake one-line command. Only a printable
        // single-line paste participates in the Outline.
        if (!/[\x00-\x1f\x7f-\x9f]/.test(pasted) && pasted.length <= LINE_BOUND) insert(pasted);
        else markUncertain();
        i = end + 5;
        continue;
      }
      if (ch === '\r' || (term && ch === '\n' && s[i - 1] !== '\r')) {
        submit(batch && { group: batch, following });
        resetEcho();
        following = true;
        continue;
      }
      if (ch === '\n') continue;
      // Readline can replace text without sending the replacement as input.
      const shellKey = ch === '\x1b'
        ? /^\x1b(?:(?:\[|O)[AB]|\[1;[35][CD]|[bf.d])/.exec(s.slice(i, i + 6))
        : null;
      if (term && !uncertain && (shellKey || /[\t\x10\x0e\x12\x17\x19]/.test(ch))) {
        startLine();
        if (anchor) shellEdited = true;
        else markUncertain();
        if (shellKey) i += shellKey[0].length - 1;
        continue;
      }
      if (ch === '\x7f' || ch === '\x08') { backspace(); continue; }
      if (ch === '\x01') { if (editing) cursor = 0; continue; } // Ctrl+A
      if (ch === '\x05') { if (editing) cursor = line.length; continue; } // Ctrl+E
      if (ch === '\x15') { // Ctrl+U: kill before cursor
        if (editing) { line = line.slice(cursor); cursor = 0; }
        continue;
      }
      if (ch === '\x0b') { if (editing) line = line.slice(0, cursor); continue; } // Ctrl+K
      if (ch === '\x03') { // Ctrl+C: fresh line — editing, echo and uncertainty all reset
        resetEcho();
        uncertain = false;
        cancelLine();
        editing = false;
        echoCurrent = '';
        continue;
      }
      if (ch === '\x1b') {
        if (s.startsWith('\x1b[200~', i)) { pasteMode = true; pasteBuf = ''; i += 5; continue; }
        const seq = s.slice(i, i + 4);
        if (seq.startsWith('\x1b[D')) { if (editing) cursor = Math.max(0, cursor - 1); i += 2; continue; }
        if (seq.startsWith('\x1b[C')) { if (editing) cursor = Math.min(line.length, cursor + 1); i += 2; continue; }
        if (seq.startsWith('\x1b[H') || seq.startsWith('\x1b[1~')) { if (editing) cursor = 0; i += seq.startsWith('\x1b[1~') ? 3 : 2; continue; }
        if (seq.startsWith('\x1b[F') || seq.startsWith('\x1b[4~')) { if (editing) cursor = line.length; i += seq.startsWith('\x1b[4~') ? 3 : 2; continue; }
        if (seq.startsWith('\x1b[3~')) { deleteForward(); i += 3; continue; }
        // SS3 application-cursor keys: ESC O D/C/H/F mirror the CSI forms.
        if (s.startsWith('\x1bOD')) { if (editing) cursor = Math.max(0, cursor - 1); i += 2; continue; }
        if (s.startsWith('\x1bOC')) { if (editing) cursor = Math.min(line.length, cursor + 1); i += 2; continue; }
        if (s.startsWith('\x1bOH')) { if (editing) cursor = 0; i += 2; continue; }
        if (s.startsWith('\x1bOF')) { if (editing) cursor = line.length; i += 2; continue; }
        // An unrecognized CSI/SS3/ESC sequence is consumed whole — its tail
        // must never be typed into the line — and the in-progress input is
        // canceled as uncertain.
        markUncertain();
        if (s[i + 1] === '[') {
          let j = i + 2;
          while (j < s.length && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x3f) j += 1;
          i = j < s.length ? j : s.length - 1;
        } else if (s[i + 1] === 'O') {
          i += Math.min(2, s.length - 1 - i);
        } else {
          i += 1;
        }
        continue;
      }
      if (!/[\x00-\x1f\x7f-\x9f]/.test(ch)) insert(ch);
    }
  }

  function output(data) {
    if (disposed) return;
    const clean = stripper.push(normalizeWrapEcho(data)); // incremental: split escapes still stripped
    if (!clean) return;
    if (editing) echoCurrent = capEcho(echoCurrent + clean);
    if (!pendings.length) return;
    const consumed = new Map();
    for (const p of [...pendings]) {
      if (p.shellEdited) continue;
      // A log dump can share the first read with the command echo. Check
      // before trimming, then keep only the overlap needed for a split echo.
      const group = p.batch?.group;
      const offset = consumed.get(group) || 0;
      p.echo = (offset ? '' : p.echo) + clean.slice(offset);
      const match = p.echo.indexOf(p.text);
      if (match < 0) {
        p.echo = p.echo.slice(-p.text.length);
        continue;
      }
      // An earlier line's echo cannot also prove a repeated pasted line.
      if (group) consumed.set(group, clean.length - p.echo.length + match + p.text.length);
      finishPending(p);
    }
  }

  // Alternate-screen entry (or any place keyboard input must not be
  // recorded): drop the in-progress line and pending proofs without
  // publishing — programs on the alt buffer never produce Outline entries.
  function altScreen() {
    resetEcho();
    uncertain = false;
    cancelLine();
    editing = false;
    echoCurrent = '';
    pasteMode = false;
    pasteBuf = '';
    wrapTail = '';
    stripper.reset();
    for (const p of pendings.splice(0)) {
      if (p.timer !== null) {
        try { clearTimeoutFn(p.timer); } catch { /* injected timer */ }
      }
      discard(p.marker);
    }
  }

  function agentLine(raw) {
    const text = String(raw ?? '').trim();
    if (!text || text.length > APPROVED_MAX || /[\x00-\x1f\x7f-\x9f]/.test(text)) return null;
    let marker;
    try { marker = captureMarker(text); } catch { return null; }
    return { text, marker };
  }

  // Result runs have their own channel. The main process supplies the
  // command shown in the result view, independent of the interactive line.
  function resultCommand(raw) {
    if (disposed) return;
    const run = agentLine(raw);
    if (run) onCommand(run.text, run.marker, 'dsh-result');
  }

  // An agent write to the interactive shell must not inherit a typed tail.
  function approvedCommand(raw) {
    if (disposed) return;
    resetEcho();
    uncertain = false;
    cancelLine();
    editing = false;
    echoCurrent = '';
    pasteMode = false;
    pasteBuf = '';
    const run = agentLine(raw);
    if (run?.marker) armPending(run.text, run.marker, '', 'dsh');
  }

  function dispose() {
    if (disposed) return;
    altScreen();
    lineFeed?.dispose();
    disposed = true;
  }

  // Only expose a suffix-completable line once its echo has reached us.
  function echoedPrefix() {
    if (disposed || !editing || uncertain || shellEdited || pasteMode || cursor !== line.length) return '';
    // The wrap normalizer holds a final space until the next chunk.
    const visible = wrapTail === ' ' ? echoCurrent + ' ' : echoCurrent;
    return visible.endsWith(line) ? line : '';
  }

  return { input, output, altScreen, approvedCommand, resultCommand, echoedPrefix, dispose };
}
