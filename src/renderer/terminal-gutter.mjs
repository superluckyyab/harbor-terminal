import { formatOutlineTime } from './outline-ux.mjs';

const ANCHOR_ROWS = 64;
const MAX_ANCHORS = 512;
const MAX_WRAP_LOOKBACK = 256;
const GUTTER_WIDTH = '148px';
const GUTTER_CH = 6.7; // advance of the fixed 11px gutter font
const NOTE_MIN_CH = 12;

export function formatMeasurementTooltip(startAt, rowAt) {
  const start = formatOutlineTime(startAt);
  if (!start || !formatOutlineTime(rowAt)) return null;
  const seconds = Math.floor(rowAt / 1000) - Math.floor(startAt / 1000);
  const magnitude = Math.abs(seconds);
  const hours = String(Math.floor(magnitude / 3600)).padStart(2, '0');
  const minutes = String(Math.floor((magnitude % 3600) / 60)).padStart(2, '0');
  const remainder = String(magnitude % 60).padStart(2, '0');
  const delta = `${seconds < 0 ? '-' : '+'}${hours}:${minutes}:${remainder}`;
  return `Start ${start.title} Δ ${delta}`;
}

export function attachTerminalGutter(term, termHost, enabled = false, { lineProvider = null } = {}) {
  const gutter = document.createElement('div');
  gutter.className = 'terminal-gutter';
  gutter.setAttribute('aria-hidden', 'true');
  termHost.appendChild(gutter);
  const noteResizer = document.createElement('div');
  noteResizer.className = 'terminal-gutter-resizer';
  noteResizer.hidden = true;
  // Outside the redrawn gutter: re-inserting it would drop pointer capture.
  if (lineProvider) termHost.appendChild(noteResizer);
  const pointerWindow = termHost.ownerDocument?.defaultView
    || (typeof globalThis.window !== 'undefined' ? globalThis.window : null);
  const gutterDocument = termHost.ownerDocument || (typeof document !== 'undefined' ? document : null);
  let resizePointer = null;
  let notesCompact = false;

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
  let measuring = false;
  let selected = null;
  let selectedNoteRow = null;
  let lastViewportStart = -1;
  let deferredDraw = false;
  let forceNextDraw = false;
  let normalResumeState = null;
  const tooltip = document.createElement('div');
  tooltip.className = 'terminal-measure-tooltip';
  tooltip.hidden = true;
  document.body.appendChild(tooltip);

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

  function timestampAtRow(row) {
    if (!Number.isInteger(row) || row < 0 || row > highestRow) return null;
    const anchor = anchorBefore(row);
    if (anchor && !anchor.marker.isDisposed) return anchor.createdAt;
    if (fallbackTime !== null && (!anchors[0] || row < anchors[0].marker.line)) return fallbackTime;
    return null;
  }

  function hideTooltip() {
    tooltip.hidden = true;
  }

  function clearSelection() {
    const previous = selected;
    selected = null;
    hideTooltip();
    if (previous) {
      previous.disposeListener?.dispose();
      previous.marker.dispose();
    }
  }

  function selectRow(row) {
    if (!measuring || isAlternate || !Number.isInteger(row)) return;
    if (selected?.marker.line === row) {
      clearSelection();
      queueDraw();
      return;
    }
    const createdAt = timestampAtRow(row);
    if (createdAt === null) return;
    let marker;
    try { marker = term.registerMarker(row - bufferRow()); } catch { marker = null; }
    if (!marker || marker.isDisposed || marker.line !== row) {
      marker?.dispose();
      return;
    }
    const previous = selected;
    selected = { marker, createdAt, disposeListener: null };
    selected.disposeListener = marker.onDispose(() => {
      if (selected?.marker === marker) {
        selected = null;
        hideTooltip();
        queueDraw();
      }
    });
    if (previous) {
      previous.disposeListener?.dispose();
      previous.marker.dispose();
    }
    queueDraw();
  }

  function onGutterClick(event) {
    if (lineProvider) {
      if (pointerWindow?.getSelection?.()?.toString()) return;
      const noteEl = event.target.closest?.('.terminal-gutter-note');
      if (noteEl?.textContent) {
        selectedNoteRow = Number(noteEl.dataset.row);
        for (const line of gutter.querySelectorAll('.terminal-gutter-row')) {
          const row = Number(line.querySelector('.terminal-gutter-note')?.dataset.row);
          line.classList.toggle('note-selected', row === selectedNoteRow);
        }
      }
      return;
    }
    if (!measuring) return;
    const time = event.target.closest?.('.terminal-gutter-time');
    if (time && (time.textContent || Number(time.dataset.row) === selected?.marker.line)) {
      selectRow(Number(time.dataset.row));
    }
  }

  function onPointerMove(event) {
    if (!measuring || !selected || isAlternate || selected.marker.isDisposed) {
      hideTooltip();
      return;
    }
    const screen = termHost.querySelector('.xterm-screen');
    const rect = screen?.getBoundingClientRect();
    if (!rect?.height || event.clientY < rect.top || event.clientY >= rect.bottom || !term.rows) {
      hideTooltip();
      return;
    }
    const row = term.buffer.normal.viewportY
      + Math.floor((event.clientY - rect.top) / (rect.height / term.rows));
    const createdAt = selected.marker.line === row ? selected.createdAt : timestampAtRow(row);
    const text = createdAt === null ? null : formatMeasurementTooltip(selected.createdAt, createdAt);
    if (!text) {
      hideTooltip();
      return;
    }
    tooltip.textContent = text;
    tooltip.hidden = false;
    tooltip.style.maxWidth = `${Math.max(0, globalThis.innerWidth - 12)}px`;
    tooltip.style.left = `${Math.max(6, Math.min(event.clientX + 12, globalThis.innerWidth - tooltip.offsetWidth - 6))}px`;
    tooltip.style.top = `${Math.max(6, Math.min(event.clientY + 12, globalThis.innerHeight - tooltip.offsetHeight - 6))}px`;
  }

  function onPointerLeave() {
    hideTooltip();
  }

  function onScroll() {
    hideTooltip();
    queueDraw();
  }

  function logicalStart(buffer, row) {
    let start = row;
    for (let i = 0; i < MAX_WRAP_LOOKBACK && start > 0 && getLine(buffer, start)?.isWrapped; i += 1) {
      start -= 1;
    }
    return start;
  }

  function queueDraw() {
    if (!isVisible() || disposed || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!isVisible()) {
        gutter.replaceChildren();
        return;
      }
      draw();
    });
  }

  function isVisible() {
    return isEnabled && !isAlternate;
  }

  function syncVisibility() {
    const visible = isVisible();
    termHost.classList.toggle('has-terminal-gutter', visible);
    if (visible) {
      const columns = lineProvider?.columns?.();
      if (columns) {
        const screen = termHost.querySelector('.xterm-screen');
        const cellWidth = screen?.clientWidth && term.cols
          ? screen.clientWidth / term.cols : 8;
        const fixedWidth = ((columns.time ? 10 : 0) + 7 + 2) * GUTTER_CH + 8;
        const paneWidth = Math.max(0, termHost.clientWidth);
        // Without room for readable notes beside ~40 log columns, keep a
        // coloured dot whose tooltip carries the full note.
        const room = Math.min(Number(columns.noteWidth || 36) * GUTTER_CH,
          paneWidth * 0.5, paneWidth - 40 * cellWidth - fixedWidth);
        notesCompact = columns.notes && room < NOTE_MIN_CH * GUTTER_CH;
        const noteWidth = !columns.notes ? 0 : notesCompact ? 2 * GUTTER_CH : room;
        termHost.style.setProperty('--terminal-gutter-note-width', `${noteWidth}px`);
        termHost.style.setProperty('--terminal-gutter-width', `${Math.ceil(fixedWidth + noteWidth)}px`);
      } else {
        termHost.style.setProperty('--terminal-gutter-width', GUTTER_WIDTH);
      }
      gutter.classList.toggle('log-notes-visible', columns?.notes === true);
      gutter.classList.toggle('log-gutter', Boolean(columns));
    }
    else termHost.style.removeProperty('--terminal-gutter-width');
    gutter.hidden = !visible;
    noteResizer.hidden = !visible || notesCompact || lineProvider?.columns?.().notes !== true;
    if (!visible) {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      gutter.style.removeProperty('width');
      gutter.replaceChildren();
      termHost.style.removeProperty('--terminal-gutter-note-width');
    }
    return visible;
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

  function snapshotNormalState(buffer) {
    const row = bufferRow(buffer);
    return {
      length: buffer.length,
      baseY: buffer.baseY,
      cursorY: buffer.cursorY,
      viewportY: buffer.viewportY,
      text: getLine(buffer, row)?.translateToString(true) ?? null,
    };
  }

  function normalStateUnchanged(snapshot, buffer) {
    const row = bufferRow(buffer);
    return snapshot.length === buffer.length
      && snapshot.baseY === buffer.baseY
      && snapshot.cursorY === buffer.cursorY
      && snapshot.viewportY === buffer.viewportY
      && snapshot.text === (getLine(buffer, row)?.translateToString(true) ?? null);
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
    if (lineProvider) {
      queueDraw();
      return;
    }
    rowsSinceAnchor += 1;
    const createdAt = Date.now();
    anchorCurrentRow(createdAt, row - 1, -1);
    queueDraw();
  }

  function onWriteParsed() {
    if (disposed || term.buffer.active.type !== 'normal') return;
    const buffer = term.buffer.normal;
    const row = bufferRow(buffer);
    if (normalResumeState) {
      const snapshot = normalResumeState;
      normalResumeState = null;
      if (normalStateUnchanged(snapshot, buffer)) {
        lastBufferLength = buffer.length;
        return;
      }
    }
    if (buffer.length < lastBufferLength) fallbackTime = null;
    lastBufferLength = buffer.length;
    if (!rowHasText(buffer, row)) return;
    highestRow = Math.max(highestRow, row);
    if (lineProvider) {
      queueDraw();
      return;
    }
    const createdAt = Date.now();
    anchorCurrentRow(createdAt, row);
    queueDraw();
  }

  function onResize() {
    if (lineProvider && !disposed) syncVisibility();
    if (disposed || term.buffer.active.type !== 'normal') return;
    const buffer = term.buffer.normal;
    const row = bufferRow(buffer);
    if (highestRow >= 0) highestRow = Math.max(0, rowHasText(buffer, row) ? row : row - 1);
    lastFeedRow = row;
    lastBufferLength = buffer.length;
    queueDraw();
  }

  function onBufferChange(buffer) {
    hideTooltip();
    isAlternate = buffer.type !== 'normal';
    syncVisibility();
    rowsSinceAnchor = 0;
    if (!isAlternate) {
      if (anchors.length === 0) fallbackTime = null;
      lastFeedRow = bufferRow(buffer);
      lastBufferLength = buffer.length;
      normalResumeState = snapshotNormalState(buffer);
    }
    queueDraw();
  }

  function gutterHasSelection() {
    const sel = pointerWindow?.getSelection?.();
    if (!sel || sel.isCollapsed || typeof gutter.contains !== 'function') return false;
    return Boolean(sel.anchorNode && sel.focusNode
      && gutter.contains(sel.anchorNode) && gutter.contains(sel.focusNode));
  }

  function onSelectionChange() {
    if (deferredDraw && !gutterHasSelection()) {
      deferredDraw = false;
      queueDraw();
    }
  }

  function draw() {
    if (disposed || !isVisible()) return;
    hideTooltip();
    const buffer = term.buffer.normal;
    const viewportStart = buffer.viewportY;
    const force = forceNextDraw;
    forceNextDraw = false;
    if (!force && gutterHasSelection() && lastViewportStart === viewportStart) {
      deferredDraw = true;
      return;
    }
    deferredDraw = false;
    lastViewportStart = viewportStart;
    const screen = termHost.querySelector('.xterm-screen');
    if (!screen || highestRow < 0) {
      gutter.replaceChildren();
      return;
    }
    const hostRect = termHost.getBoundingClientRect();
    const screenRect = screen.getBoundingClientRect();
    if (!screenRect.height || !term.rows) return;

    const viewportEnd = Math.min(viewportStart + term.rows - 1, highestRow, buffer.length - 1);
    if (viewportEnd < viewportStart) {
      gutter.replaceChildren();
      return;
    }
    gutter.style.top = `${screenRect.top - hostRect.top}px`;
    gutter.style.height = `${screenRect.height}px`;
    const rowHeight = screenRect.height / term.rows;
    const cursorRow = buffer.baseY + buffer.cursorY;
    const fragment = document.createDocumentFragment();
    for (let row = viewportStart; row <= viewportEnd; row += 1) {
      const selectedRow = selected && !selected.marker.isDisposed && selected.marker.line === row;
      const line = document.createElement('div');
      line.className = 'terminal-gutter-row';
      if (lineProvider) line.classList.add('terminal-gutter-log');
      if (lineProvider && selectedNoteRow === row) line.classList.add('note-selected');
      if (!lineProvider && selectedRow) line.classList.add('selected');
      line.style.top = `${(row - viewportStart) * rowHeight}px`;
      line.style.height = `${rowHeight}px`;
      if (!lineProvider && row === cursorRow) line.classList.add('cursor');
      const time = document.createElement('span');
      time.className = 'terminal-gutter-time';
      time.dataset.row = String(row);
      const number = document.createElement('span');
      number.className = 'terminal-gutter-number';
      if (lineProvider) {
        const columns = lineProvider.columns?.() || {};
        line.style.gridTemplateColumns = `${columns.time ? '10ch' : '0ch'} 7ch var(--terminal-gutter-note-width, 0px)`;
        const value = lineProvider.lookup?.(row);
        const formatted = value && Number.isFinite(value.time) && formatOutlineTime(value.time);
        time.textContent = columns.time && formatted ? `[${formatted.text}]` : '';
        number.textContent = value && Number.isSafeInteger(value.seq) ? String(value.seq) : '';
        const note = document.createElement('span');
        note.className = 'terminal-gutter-note';
        note.dataset.row = String(row);
        const display = columns.notes && value ? (value.note || '') : '';
        note.textContent = '';
        if (columns.notes && (display || value?.marked || value?.noteFind)) {
          const noteText = notesCompact
            ? (value?.marked ? '★' : '●')
            : `${value?.marked ? '★ ' : ''}${display}`;
          const noteFind = value?.noteFind;
          if (noteFind) {
            note.classList.add('note-find-hit');
            let offset = 0;
            for (const match of noteText.matchAll(noteFind)) {
              const start = match.index;
              if (start > offset) note.appendChild(document.createTextNode(noteText.slice(offset, start)));
              const mark = document.createElement('mark');
              mark.textContent = match[0];
              note.appendChild(mark);
              offset = start + match[0].length;
            }
            if (offset < noteText.length) {
              note.appendChild(document.createTextNode(noteText.slice(offset)));
            }
            if (!note.childNodes.length) note.textContent = noteText;
          } else {
            note.textContent = noteText;
          }
        }
        // Marks stay visible when the notes column is closed: the star rides
        // in front of the sequence number instead.
        if (!columns.notes && value?.marked && number.textContent) {
          number.textContent = `★${number.textContent}`;
          number.title = 'Marked line';
        }
        if (columns.notes && (display || value?.marked || value?.noteFind)) {
          note.style.color = value.noteColor || '';
          // The full multi-line note/remark is only ever revealed on hover;
          // the column itself keeps its width and shows just the first line.
          const full = value.noteFull || display;
          note.title = `${full || 'Marked line'}\n— ${value.noteSource || 'Note rule'}`;
          if ((value.noteFull || '').includes('\n')) note.classList.add('multiline-note');
          if (value.noteUser) note.classList.add('user-note');
        }
        line.append(time, number, note);
      } else {
        const createdAt = selectedRow ? selected.createdAt : timestampAtRow(row);
        const formatted = createdAt !== null && formatOutlineTime(createdAt);
        time.textContent = formatted ? `[${formatted.text}]` : '';
        number.textContent = String(trimOffset + row + 1);
        line.append(time, number);
      }
      fragment.appendChild(line);
    }
    gutter.style.left = '0px';
    gutter.style.width = 'var(--terminal-gutter-width)';
    gutter.replaceChildren(fragment);
  }

  addListener(term.onLineFeed, onLineFeed);
  addListener(term.onWriteParsed, onWriteParsed);
  addListener(term.onScroll, onScroll);
  addListener(term.onResize, onResize);
  addListener(term.buffer.onBufferChange, onBufferChange);
  gutter.addEventListener('click', onGutterClick);
  gutterDocument?.addEventListener?.('selectionchange', onSelectionChange);
  noteResizer.addEventListener('pointerdown', onNoteResizeStart);
  noteResizer.addEventListener('pointermove', onNoteResizeMove);
  noteResizer.addEventListener('pointerup', onNoteResizeEnd);
  noteResizer.addEventListener('pointercancel', onNoteResizeEnd);
  pointerWindow?.addEventListener('pointerup', onNoteResizeEnd);
  pointerWindow?.addEventListener('pointercancel', onNoteResizeEnd);
  termHost.addEventListener('pointermove', onPointerMove);
  termHost.addEventListener('pointerleave', onPointerLeave);
  setEnabled(enabled);

  function setEnabled(value) {
    if (disposed) return;
    isEnabled = value === true;
    if (!isEnabled) setMeasuring(false);
    if (syncVisibility()) queueDraw();
  }

  function onNoteResizeStart(event) {
    if (!lineProvider?.columns?.().notes || event.button !== 0) return;
    event.preventDefault();
    resizePointer = { id: event.pointerId, x: event.clientX };
    noteResizer.setPointerCapture?.(event.pointerId);
  }

  function onNoteResizeMove(event) {
    if (!resizePointer || event.pointerId !== resizePointer.id) return;
    const delta = (event.clientX - resizePointer.x) / GUTTER_CH;
    if (!Number.isFinite(delta) || Math.abs(delta) < 0.1) return;
    resizePointer.x = event.clientX;
    lineProvider?.resizeNoteWidth?.(delta, false);
    syncVisibility();
    queueDraw();
  }

  function onNoteResizeEnd(event) {
    if (!resizePointer || (event.pointerId !== undefined && event.pointerId !== resizePointer.id)) return;
    resizePointer = null;
    lineProvider?.resizeNoteWidth?.(0, true);
    queueDraw();
  }

  function setMeasuring(value) {
    if (disposed) return;
    measuring = !lineProvider && value === true;
    gutter.classList.toggle('measuring', measuring);
    const hadSelection = Boolean(selected);
    if (!measuring) clearSelection();
    if (measuring || hadSelection) queueDraw();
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
    normalResumeState = null;
    selectedNoteRow = null;
    if (selected) {
      selected.disposeListener?.dispose();
      selected.marker.dispose();
      selected = null;
    }
    gutter.removeEventListener('click', onGutterClick);
    gutterDocument?.removeEventListener?.('selectionchange', onSelectionChange);
    noteResizer.removeEventListener('pointerdown', onNoteResizeStart);
    noteResizer.removeEventListener('pointermove', onNoteResizeMove);
    noteResizer.removeEventListener('pointerup', onNoteResizeEnd);
    noteResizer.removeEventListener('pointercancel', onNoteResizeEnd);
    pointerWindow?.removeEventListener('pointerup', onNoteResizeEnd);
    pointerWindow?.removeEventListener('pointercancel', onNoteResizeEnd);
    termHost.removeEventListener('pointermove', onPointerMove);
    termHost.removeEventListener('pointerleave', onPointerLeave);
    tooltip.remove();
    termHost.classList.remove('has-terminal-gutter');
    termHost.style.removeProperty('--terminal-gutter-width');
    termHost.style.removeProperty('--terminal-gutter-note-width');
    noteResizer.remove();
    gutter.remove();
  }

  function reset() {
    if (!lineProvider || disposed) return;
    highestRow = -1;
    trimOffset = 0;
    selectedNoteRow = null;
    lastViewportStart = -1;
    deferredDraw = false;
    anchors.splice(0).forEach((anchor) => {
      anchor.disposeListener?.dispose();
      anchor.marker.dispose();
    });
    leadingAnchor = null;
    fallbackTime = null;
    queueDraw();
  }

  function refresh() {
    forceNextDraw = true;
    syncVisibility();
    queueDraw();
  }

  function refreshLive() {
    syncVisibility();
    queueDraw();
  }

  return { setEnabled, setMeasuring, reset, refresh, refreshLive, dispose };
}
