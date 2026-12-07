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

// Strip terminal display/control syntax before echo comparison. Newlines
// are removed rather than converted so a wrapped command becomes contiguous.
export function stripEchoText(value) {
  return String(value ?? '')
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '') // OSC … BEL/ST
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\x1b[@-_]/g, '') // two-byte ESC sequences
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ''); // C0/C1 controls, incl. CR/LF
}

function printableChunk(text) {
  return String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

export function createTypedCommandRecorder({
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
  let echoCurrent = '';
  let pasteMode = false;
  let pasteBuf = '';
  const pendings = []; // [{ text, echo, marker, timer }]
  let disposed = false;

  const capEcho = (s) => s.length > ECHO_BOUND ? s.slice(-ECHO_BOUND) : s;

  function finishPending(p) {
    const i = pendings.indexOf(p);
    if (i < 0) return;
    pendings.splice(i, 1);
    if (p.timer !== null) {
      try { clearTimeoutFn(p.timer); } catch { /* injected timer */ }
      p.timer = null;
    }
    if (!disposed && p.echo.includes(p.text)) onCommand(p.text, p.marker);
    else discard(p.marker);
  }

  function armPending(text, marker) {
    const p = { text, echo: echoCurrent, marker, timer: null };
    pendings.push(p);
    p.timer = setTimeoutFn(() => finishPending(p), timeoutMs);
    // The complete echo commonly arrives before Enter's output chunk; finish
    // as soon as it is proven rather than waiting out the timeout.
    if (p.echo.includes(p.text)) finishPending(p);
  }

  function startLine() {
    if (!editing) {
      editing = true;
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
    const clean = printableChunk(text);
    if (!clean) return;
    startLine();
    line = line.slice(0, cursor) + clean + line.slice(cursor);
    cursor += clean.length;
    if (line.length > LINE_BOUND) {
      const overflow = line.length - LINE_BOUND;
      line = line.slice(overflow);
      cursor = Math.max(0, cursor - overflow);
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

  function submit() {
    const text = line.trim();
    clearLine();
    editing = false;
    if (!text || text.length > maxLen || /[\x00-\x1f\x7f-\x9f]/.test(text)) {
      echoCurrent = '';
      return;
    }
    let marker = null;
    try { marker = captureMarker(text); } catch { marker = null; }
    if (!marker) {
      echoCurrent = '';
      return;
    }
    armPending(text, marker);
    echoCurrent = '';
  }

  function input(data) {
    if (disposed) return;
    const s = String(data ?? '');
    // xterm.js emits whole focus reports on onData — focus notifications,
    // not keyboard edits, so they must never enter the line editor.
    if (s === '\x1b[I' || s === '\x1b[O') return;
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
        else cancelLine();
        i = end + 5;
        continue;
      }
      if (ch === '\r') { submit(); continue; }
      if (ch === '\n') continue;
      if (ch === '\x7f') { backspace(); continue; }
      if (ch === '\x01') { if (editing) cursor = 0; continue; } // Ctrl+A
      if (ch === '\x05') { if (editing) cursor = line.length; continue; } // Ctrl+E
      if (ch === '\x15') { // Ctrl+U: kill before cursor
        if (editing) { line = line.slice(cursor); cursor = 0; }
        continue;
      }
      if (ch === '\x0b') { if (editing) line = line.slice(0, cursor); continue; } // Ctrl+K
      if (ch === '\x03') { cancelLine(); continue; } // Ctrl+C
      if (ch === '\x1b') {
        if (s.startsWith('\x1b[200~', i)) { pasteMode = true; pasteBuf = ''; i += 5; continue; }
        const seq = s.slice(i, i + 4);
        if (seq.startsWith('\x1b[D')) { if (editing) cursor = Math.max(0, cursor - 1); i += 2; continue; }
        if (seq.startsWith('\x1b[C')) { if (editing) cursor = Math.min(line.length, cursor + 1); i += 2; continue; }
        if (seq.startsWith('\x1b[H') || seq.startsWith('\x1b[1~')) { if (editing) cursor = 0; i += seq.startsWith('\x1b[1~') ? 3 : 2; continue; }
        if (seq.startsWith('\x1b[F') || seq.startsWith('\x1b[4~')) { if (editing) cursor = line.length; i += seq.startsWith('\x1b[4~') ? 3 : 2; continue; }
        if (seq.startsWith('\x1b[3~')) { deleteForward(); i += 3; continue; }
        cancelLine();
        continue;
      }
      if (!/[\x00-\x1f\x7f-\x9f]/.test(ch)) insert(ch);
    }
  }

  function output(data) {
    if (disposed) return;
    const clean = stripEchoText(data);
    if (!clean) return;
    if (editing) echoCurrent = capEcho(echoCurrent + clean);
    for (const p of [...pendings]) {
      p.echo = capEcho(p.echo + clean);
      if (p.echo.includes(p.text)) finishPending(p);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const p of pendings.splice(0)) {
      if (p.timer !== null) {
        try { clearTimeoutFn(p.timer); } catch { /* injected timer */ }
      }
      discard(p.marker);
    }
    line = '';
    echoCurrent = '';
    pasteMode = false;
    pasteBuf = '';
  }

  return { input, output, dispose };
}
