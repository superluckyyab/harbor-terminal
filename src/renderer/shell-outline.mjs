// Shell Outline: semantic command entries from OSC 133 markers emitted by
// the user's own shell integration. A = prompt start, B = command start,
// C = executed, D[;<code>] = finished. No heuristics — unmarked output
// adds nothing.

const MAX_ENTRIES = 100;
const MAX_LINES = 8;
const MAX_LABEL = 256;

// A single unbracketed paste submits several lines before the first echo.
// After xterm parses the echo, locate each subsequent command in order.
export function pastedCommandMarker(term, original, text, batch) {
  const buf = term.buffer.active;
  if (buf.type !== 'normal' || original.isDisposed) return null;
  const cursor = buf.baseY + buf.cursorY;
  const previous = batch.previous;
  const start = previous && !previous.isDisposed ? previous.line : original.line;
  for (let row = start + 1; row <= cursor; row++) {
    const line = buf.getLine(row);
    if (!line || line.isWrapped) continue;
    const first = row;
    let rendered = line.translateToString(!buf.getLine(row + 1)?.isWrapped);
    while (row < cursor && buf.getLine(row + 1)?.isWrapped) {
      row++;
      rendered += buf.getLine(row).translateToString(!buf.getLine(row + 1)?.isWrapped);
    }
    if (rendered.endsWith(text)) {
      batch.previous = term.registerMarker(first - cursor);
      return batch.previous;
    }
  }
  return null;
}

export function attachShellOutline(term, onChange, nextSequence) {
  const entries = [];
  let sequence = 0;
  const sequenceForEntry = typeof nextSequence === 'function' ? nextSequence : () => ++sequence;
  let prompt = null;          // { marker, col } from 'B'
  let disposed = false;
  let refreshQueued = false;

  const schedule = () => {
    if (refreshQueued || disposed) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      if (!disposed) onChange();
    });
  };

  const clearPrompt = () => {
    const old = prompt;
    prompt = null;
    if (old) old.marker.dispose();
  };

  function readCommand(bMarker, startCol) {
    // Snapshot executed command text: normal buffer lines from the 'B'
    // marker line to the active cursor line, wrapped lines joined.
    const buf = term.buffer.active;
    if (buf.type !== 'normal') return null;
    const startLine = bMarker.line;
    const endLine = buf.baseY + buf.cursorY;
    if (endLine < startLine || endLine - startLine >= MAX_LINES) return null;
    let text = '';
    for (let i = startLine; i <= endLine; i++) {
      const line = buf.getLine(i);
      if (!line) return null;
      // A real line break (next line NOT a wrapped continuation) renders
      // as a space; wrapped continuation joins without a separator.
      if (i > startLine && !line.isWrapped && text) text += ' ';
      const isLast = i === endLine;
      const start = i === startLine ? startCol : 0;
      let endCol;
      if (isLast) {
        // The cursor can sit anywhere after editing — the command extends
        // to the last contiguous occupied cell at or right of it, never
        // across a blank gap. A cursor parked before B still reads from B.
        endCol = Math.min(Math.max(buf.cursorX | 0, 0), line.length);
        if (endCol < start) endCol = start;
        while (endCol < line.length) {
          const cell = typeof line.getCell === 'function' ? line.getCell(endCol) : null;
          const occupied = cell && (cell.getChars() !== '' || cell.getWidth() === 0);
          if (!occupied) break;
          endCol += 1;
        }
      } else {
        endCol = line.length;
      }
      if (endCol > start) {
        const next = isLast ? null : buf.getLine(i + 1);
        // Trim only when the next line is not a continuation; preserve
        // significant trailing space across a wrap boundary.
        text += line.translateToString(!(next && next.isWrapped), start, endCol);
      }
      if (text.length > MAX_LABEL) return null;
    }
    text = text.trim();
    if (!text || text.length > MAX_LABEL) return null;
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f-\x9f]/.test(text)) return null;
    return text;
  }

  const oscDisposable = term.parser.registerOscHandler(133, (data) => {
    if (disposed) return true;
    if (data === 'A' || data === 'D' || /^D;[0-9]{1,3}$/.test(data)) {
      clearPrompt();
      return true;
    }
    if (data !== 'B' && data !== 'C') return false; // not ours — let others try
    if (term.buffer.active.type !== 'normal') { clearPrompt(); return true; }
    if (data === 'B') {
      clearPrompt();
      const marker = term.registerMarker(0);
      if (marker && !marker.isDisposed) {
        prompt = { marker, col: term.buffer.active.cursorX };
      }
      return true;
    }
    // 'C': executed — snapshot the command between B and the cursor.
    const p = prompt;
    prompt = null;
    if (!p || p.marker.isDisposed) return true;
    const label = readCommand(p.marker, p.col);
    if (!label) { p.marker.dispose(); return true; }
    const entry = { marker: p.marker, label, kind: 'command', sequence: sequenceForEntry(), createdAt: Date.now() };
    entries.push(entry);
    // Scrollback trimming may dispose the marker later; the command itself
    // stays in the Outline — only its jump target is lost.
    p.marker.onDispose(() => schedule());
    while (entries.length > MAX_ENTRIES) entries.shift().marker.dispose();
    schedule();
    return true;
  });

  return {
    entries,
    dispose() {
      disposed = true;
      try {
        if (oscDisposable && typeof oscDisposable.dispose === 'function') oscDisposable.dispose();
        else if (typeof oscDisposable === 'function') oscDisposable();
      } catch { /* already removed */ }
      clearPrompt();
      for (const b of entries.splice(0)) b.marker.dispose();
    },
  };
}
