import { formatOutlineTime } from './outline-ux.mjs';

const ANCHOR_ROWS = 64;
const MAX_ANCHORS = 512;
const MAX_WRAP_LOOKBACK = 256;
const GUTTER_WIDTH = '148px';

export function attachTerminalGutter(term, termHost, enabled = false) {
  const gutter = document.createElement('div');
  gutter.className = 'terminal-gutter';
  gutter.setAttribute('aria-hidden', 'true');
  termHost.appendChild(gutter);

  const listeners = [];
  const anchors = [];
  let leadingAnchor = null;
  let fallbackTime = null;
  let disposed = false;
  let isEnabled = false;
  let isAlternate = term.buffer.active.type !== 'normal';
  let frame = 0;
  let highestRow = -1;
  let trimOffset = 0;
  let lastFeedRow = bufferRow(term.buffer.normal);
  let rowsSinceAnchor = 0;
  let lastBufferLength = term.buffer.normal.length;

  function bufferRow(buffer = term.buffer.normal) {
    return buffer.baseY + buffer.cursorY;
  }
  const addListener = (event, callback) => {
    const disposable = event(callback);
    listeners.push(disposable);
  };
  function anchorBefore(row) {
    let lo = 0, hi = anchors.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (anchors[mid].marker.line <= row) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 ? anchors[lo - 1] : null;
  }

  function logicalStart(buffer, row) {
    let start = row;
    for (let i = 0; i < MAX_WRAP_LOOKBACK && start > 0 && getLine(buffer, start)?.isWrapped; i += 1) {
      start -= 1;
    }
    return start;
  }

  function queueDraw() {
    if (!isEnabled || isAlternate || disposed || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      draw();
    });
  }

  function anchorCurrentRow(createdAt, row, offset = 0) {
    const second = Math.floor(createdAt / 1000);
    const start = logicalStart(term.buffer.normal, row);
    const exact = anchorBefore(start);
    if (exact && exact.marker.line === start) return;
    if (exact && start - exact.marker.line < ANCHOR_ROWS
      && second === Math.floor(exact.createdAt / 1000)
      && rowsSinceAnchor < Math.min(ANCHOR_ROWS, Math.max(1, term.rows))) return;
    if (!exact || second !== Math.floor(exact.createdAt / 1000)
      || rowsSinceAnchor >= Math.min(ANCHOR_ROWS, Math.max(1, term.rows))
      || start - exact.marker.line >= ANCHOR_ROWS) {
      addAnchorAt(createdAt, start, offset + start - row);
    }
  }

  function getLine(buffer, row) {
    try { return buffer.getLine(row); } catch { return undefined; }
  }

  function rowHasText(buffer, row) {
    return Boolean(getLine(buffer, row)?.translateToString(true));
  }

  function addAnchorAt(createdAt, row, offset = 0) {
    try {
      const marker = term.registerMarker(offset);
      if (!marker || marker.isDisposed) return;
      if (anchors.some((item) => !item.marker.isDisposed && item.marker.line === marker.line)) {
        marker.dispose();
        return;
      }
      const anchor = { marker, createdAt };
      let at = anchors.findIndex((item) => item.marker.line > marker.line);
      if (at < 0) at = anchors.length;
      anchors.splice(at, 0, anchor);
      if (!leadingAnchor || marker.line < leadingAnchor.marker.line) leadingAnchor = anchor;
      anchor.disposeListener = marker.onDispose(() => {
        const at = anchors.indexOf(anchor);
        if (at >= 0) anchors.splice(at, 1);
        if (leadingAnchor === anchor) {
          fallbackTime = marker.line < 0 ? anchor.createdAt : null;
          leadingAnchor = anchors[0] || null;
        }
        queueDraw();
      });
      rowsSinceAnchor = 0;
      while (anchors.length > MAX_ANCHORS) {
        const oldest = anchors.shift();
        if (leadingAnchor === oldest) leadingAnchor = anchors[0] || null;
        oldest.disposeListener?.dispose();
        oldest.marker.dispose();
      }
    } catch { /* marker unavailable */ }
  }

  function onLineFeed() {
    if (disposed || term.buffer.active.type !== 'normal') return;
    const buffer = term.buffer.normal;
    const row = bufferRow(buffer);
    const scrollback = Number(term.options.scrollback) || 0;
    const maxLines = term.rows + scrollback;
    const trimmed = lastFeedRow === row && buffer.length === lastBufferLength
      && buffer.length >= maxLines && buffer.baseY >= scrollback && buffer.cursorY === term.rows - 1;
    if (trimmed) {
      trimOffset += 1;
      if (highestRow >= 0) highestRow = Math.max(-1, highestRow - 1);
    }
    lastBufferLength = buffer.length;
    lastFeedRow = row;
    highestRow = Math.max(highestRow, row - 1);
    rowsSinceAnchor += 1;
    const createdAt = Date.now();
    anchorCurrentRow(createdAt, row - 1, -1);
    queueDraw();
  }

  function onWriteParsed() {
    if (disposed || term.buffer.active.type !== 'normal') return;
    const buffer = term.buffer.normal;
    const row = bufferRow(buffer);
    if (buffer.length < lastBufferLength) fallbackTime = null;
    lastBufferLength = buffer.length;
    if (!rowHasText(buffer, row)) return;
    highestRow = Math.max(highestRow, row);
    const createdAt = Date.now();
    anchorCurrentRow(createdAt, row);
    queueDraw();
  }

  function onResize() {
    if (disposed || term.buffer.active.type !== 'normal') return;
    const buffer = term.buffer.normal;
    const row = bufferRow(buffer);
    if (highestRow >= 0) highestRow = Math.max(0, rowHasText(buffer, row) ? row : row - 1);
    lastFeedRow = row;
    lastBufferLength = buffer.length;
    queueDraw();
  }

  function onBufferChange(buffer) {
    isAlternate = buffer.type !== 'normal';
    gutter.hidden = !isEnabled || isAlternate;
    rowsSinceAnchor = 0;
    if (!isAlternate) {
      if (anchors.length === 0) fallbackTime = null;
      lastFeedRow = bufferRow(buffer);
      lastBufferLength = buffer.length;
      queueDraw();
    } else {
      gutter.replaceChildren();
    }
  }

  function draw() {
    if (disposed || !isEnabled || isAlternate) return;
    const buffer = term.buffer.normal;
    const screen = termHost.querySelector('.xterm-screen');
    if (!screen || highestRow < 0) {
      gutter.replaceChildren();
      return;
    }
    const hostRect = termHost.getBoundingClientRect();
    const screenRect = screen.getBoundingClientRect();
    if (!screenRect.height || !term.rows) return;

    const viewportStart = buffer.viewportY;
    const viewportEnd = Math.min(viewportStart + term.rows - 1, highestRow, buffer.length - 1);
    if (viewportEnd < viewportStart) {
      gutter.replaceChildren();
      return;
    }
    gutter.style.top = `${screenRect.top - hostRect.top}px`;
    gutter.style.height = `${screenRect.height}px`;
    const rowHeight = screenRect.height / term.rows;
    const cursorRow = buffer.baseY + buffer.cursorY;
    const visibleAnchors = anchors.filter((anchor) => !anchor.marker.isDisposed);
    let anchorIndex = -1;
    const fragment = document.createDocumentFragment();
    for (let row = viewportStart; row <= viewportEnd; row += 1) {
      while (anchorIndex + 1 < visibleAnchors.length
        && visibleAnchors[anchorIndex + 1].marker.line <= row) anchorIndex += 1;
      const anchor = anchorIndex >= 0 ? visibleAnchors[anchorIndex]
        : fallbackTime !== null && (!visibleAnchors[0] || row < visibleAnchors[0].marker.line)
          ? { createdAt: fallbackTime } : null;
      const line = document.createElement('div');
      line.className = 'terminal-gutter-row';
      line.style.top = `${(row - viewportStart) * rowHeight}px`;
      line.style.height = `${rowHeight}px`;
      if (row === cursorRow) line.classList.add('cursor');
      const time = document.createElement('span');
      time.className = 'terminal-gutter-time';
      const formatted = anchor && formatOutlineTime(anchor.createdAt);
      time.textContent = formatted ? `[${formatted.text}]` : '';
      const number = document.createElement('span');
      number.className = 'terminal-gutter-number';
      number.textContent = String(trimOffset + row + 1);
      line.append(time, number);
      fragment.appendChild(line);
    }
    gutter.style.left = '0px';
    gutter.style.width = 'var(--terminal-gutter-width)';
    gutter.replaceChildren(fragment);
  }

  addListener(term.onLineFeed, onLineFeed);
  addListener(term.onWriteParsed, onWriteParsed);
  addListener(term.onScroll, queueDraw);
  addListener(term.onResize, onResize);
  addListener(term.buffer.onBufferChange, onBufferChange);
  setEnabled(enabled);

  function setEnabled(value) {
    if (disposed) return;
    isEnabled = value === true;
    termHost.classList.toggle('has-terminal-gutter', isEnabled);
    if (isEnabled) termHost.style.setProperty('--terminal-gutter-width', GUTTER_WIDTH);
    else termHost.style.removeProperty('--terminal-gutter-width');
    gutter.hidden = !isEnabled || isAlternate;
    if (isEnabled && !isAlternate) queueDraw();
    else gutter.replaceChildren();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    for (const listener of listeners) {
      try { listener.dispose(); } catch { /* disposed */ }
    }
    for (const anchor of anchors) {
      try { anchor.disposeListener?.dispose(); } catch { /* disposed */ }
      try { anchor.marker.dispose(); } catch { /* disposed */ }
    }
    anchors.length = 0;
    termHost.classList.remove('has-terminal-gutter');
    termHost.style.removeProperty('--terminal-gutter-width');
    gutter.remove();
  }

  return { setEnabled, dispose };
}
