import engine from '../core/terminal/highlight-engine.cjs';

const { DEFAULT_RULES, LIMITS, compileRules, matchLine } = engine;
const MAX_CELL_SLOTS = LIMITS.line * 2;
const MATCH_CACHE_MAX = 512;
const TOOLTIP_DELAY = 150;

export function createTerminalHighlighter({ getPalette = () => ({}) } = {}) {
  let rules = DEFAULT_RULES;
  let compiled = compileRules(rules);
  let enabled = true;
  let terminal = null;
  let frame = 0;
  let rows = new Map();
  let matchCache = new Map();
  let tooltip = null;
  let tooltipTimer = null;
  let hovered = null;
  let disposed = false;
  const listeners = [];

  function hideTooltip() {
    clearTimeout(tooltipTimer);
    tooltipTimer = null;
    hovered = null;
    if (tooltip) tooltip.hidden = true;
  }

  function ensureTooltip() {
    if (tooltip) return tooltip;
    tooltip = document.createElement('div');
    tooltip.className = 'terminal-highlight-tooltip';
    tooltip.setAttribute('role', 'tooltip');
    tooltip.hidden = true;
    document.body.appendChild(tooltip);
    return tooltip;
  }

  function showTooltip(hit, event) {
    if (disposed || !enabled || !hit || !event) return;
    const node = ensureTooltip();
    const lines = [hit.label, hit.text, hit.translation, hit.description].filter(Boolean);
    if (!lines.length) return;
    node.textContent = lines.join('\n');
    node.hidden = false;
    node.style.left = `${Math.max(6, Math.min(event.clientX + 12,
      globalThis.innerWidth - node.offsetWidth - 6))}px`;
    node.style.top = `${Math.max(6, Math.min(event.clientY + 12,
      globalThis.innerHeight - node.offsetHeight - 6))}px`;
  }

  function schedule() {
    if (disposed || !enabled || !terminal || frame) return;
    if (terminal.buffer.active.type !== 'normal') {
      clearRows();
      return;
    }
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (disposed || !enabled || terminal.buffer.active.type !== 'normal') {
        clearRows();
        return;
      }
      scan();
    });
  }

  function resolveForeground(value) {
    if (!value) return undefined;
    if (/^#[0-9A-Fa-f]{6}$/.test(value)) return value;
    const palette = getPalette() || {};
    const color = palette[value];
    return typeof color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(color) ? color : undefined;
  }

  function matchCached(text) {
    if (matchCache.has(text)) return matchCache.get(text);
    const matches = matchLine(text, compiled);
    matchCache.set(text, matches);
    if (matchCache.size > MATCH_CACHE_MAX) matchCache.delete(matchCache.keys().next().value);
    return matches;
  }

  function bufferLine(buffer, row) {
    try { return buffer.getLine(row); } catch { return undefined; }
  }

  function findLogicalStart(buffer, row, cols) {
    let start = row;
    while (start > 0 && bufferLine(buffer, start)?.isWrapped) {
      start -= 1;
      if ((row - start + 1) * cols > MAX_CELL_SLOTS) return { start, oversized: true };
    }
    return { start, oversized: false };
  }

  function findLogicalEnd(buffer, start, cols) {
    let end = start;
    while (end + 1 < buffer.length && bufferLine(buffer, end + 1)?.isWrapped) {
      end += 1;
      if ((end - start + 1) * cols > MAX_CELL_SLOTS) return { end, oversized: true };
    }
    return { end, oversized: false };
  }

  function skipVisibleContinuation(buffer, row, scanEnd) {
    let end = row;
    while (end < scanEnd && bufferLine(buffer, end + 1)?.isWrapped) end += 1;
    return end;
  }

  function buildLogicalText(buffer, start, end, cols) {
    const cell = buffer.getNullCell?.();
    let text = '';
    const indexMap = [];
    for (let row = start; row <= end; row += 1) {
      const line = bufferLine(buffer, row);
      const nextLine = bufferLine(buffer, row + 1);
      for (let col = 0; col < cols; col += 1) {
        const current = line?.getCell(col, cell);
        const width = current?.getWidth?.() ?? 1;
        if (width === 0) continue;
        const chars = current?.getChars?.() || '';
        if (!chars && col === cols - 1 && nextLine?.isWrapped) continue;
        const value = chars || ' ';
        const protectedCell = current
          ? !current.isFgDefault() || !current.isBgDefault() || Boolean(current.isInverse())
          : false;
        text += value;
        const entry = { row, col, width: Math.max(1, width), protected: protectedCell, empty: !chars };
        for (let at = 0; at < value.length; at += 1) indexMap.push(entry);
        if (text.length > MAX_CELL_SLOTS) return { text: '', indexMap: [], oversized: true };
      }
    }
    while (indexMap.at(-1)?.empty) {
      indexMap.pop();
      text = text.slice(0, -1);
    }
    if (text.length > LIMITS.line) return { text: '', indexMap: [], oversized: true };
    return { text, indexMap, oversized: false };
  }

  function finalSegments(text, indexMap) {
    const byRow = new Map();
    for (const hit of matchCached(text)) {
      const cells = new Map();
      let protectedMatch = false;
      for (let index = hit.start; index < hit.end; index += 1) {
        const cell = indexMap[index];
        if (!cell) { protectedMatch = true; break; }
        if (cell.protected) protectedMatch = true;
        cells.set(`${cell.row}:${cell.col}`, cell);
      }
      if (protectedMatch) continue;
      const byPhysicalRow = new Map();
      for (const cell of cells.values()) {
        if (!byPhysicalRow.has(cell.row)) byPhysicalRow.set(cell.row, []);
        byPhysicalRow.get(cell.row).push(cell);
      }
      for (const [row, selectedCells] of byPhysicalRow) {
        const col = Math.min(...selectedCells.map((cell) => cell.col));
        const end = Math.max(...selectedCells.map((cell) => cell.col + cell.width));
        const fg = resolveForeground(hit.fg);
        const bg = hit.bg || '';
        const segment = {
          col, width: end - col, fg: fg || '', bg,
          label: hit.label, text: hit.text,
          translation: hit.translation || '', description: hit.description,
        };
        if (!byRow.has(row)) byRow.set(row, []);
        byRow.get(row).push(segment);
      }
    }
    for (const segments of byRow.values()) {
      segments.sort((a, b) => a.col - b.col || a.width - b.width);
    }
    return byRow;
  }

  function signatureOf(segments) {
    return JSON.stringify(segments.map((segment) => [
      segment.col, segment.width, segment.fg, segment.bg,
      segment.label, segment.text, segment.translation, segment.description,
    ]));
  }

  function onEnter(row, element, segment, event) {
    if (!segment.label && !segment.description && !segment.translation) return;
    hideTooltip();
    hovered = { row, element, segment };
    if (event.buttons) return;
    const pending = hovered;
    tooltipTimer = setTimeout(() => {
      tooltipTimer = null;
      if (hovered !== pending) return;
      showTooltip(segment, event);
    }, TOOLTIP_DELAY);
  }

  function disposeRow(row) {
    if (hovered?.row === row) hideTooltip();
    for (const cleanup of row.cleanups) {
      try { cleanup(); } catch { /* gone */ }
    }
    for (const decoration of row.decorations) {
      try { decoration.dispose(); } catch { /* gone */ }
    }
    try { row.marker.dispose(); } catch { /* gone */ }
  }

  function clearRows() {
    hideTooltip();
    for (const row of rows.values()) disposeRow(row);
    rows.clear();
  }

  function rekeyRows() {
    const next = new Map();
    for (const row of rows.values()) {
      if (row.marker.isDisposed || next.has(row.marker.line)) {
        disposeRow(row);
        continue;
      }
      row.line = row.marker.line;
      next.set(row.line, row);
    }
    rows = next;
  }

  function createRow(line, segments, signature) {
    const buffer = terminal.buffer.normal;
    const marker = terminal.registerMarker(line - (buffer.baseY + buffer.cursorY));
    if (!marker || marker.isDisposed) {
      marker?.dispose();
      return null;
    }
    const row = { line, marker, signature, decorations: [], cleanups: [] };
    for (const segment of segments) {
      const options = {
        marker,
        x: segment.col,
        width: segment.width,
        layer: 'bottom',
      };
      if (segment.fg) options.foregroundColor = segment.fg;
      const decoration = terminal.registerDecoration(options);
      if (!decoration) continue;
      row.decorations.push(decoration);
      let boundElement = null;
      const onRender = decoration.onRender((element) => {
        if (boundElement === element) return;
        boundElement = element;
        if (segment.bg) element.style.backgroundColor = segment.bg;
        if (segment.label || segment.description || segment.translation) {
          element.style.pointerEvents = 'auto';
          const enter = (event) => onEnter(row, element, segment, event);
          const leave = () => {
            if (hovered?.row === row) hideTooltip();
          };
          const down = () => hideTooltip();
          element.addEventListener('pointerenter', enter);
          element.addEventListener('pointerleave', leave);
          element.addEventListener('pointerdown', down);
          row.cleanups.push(() => {
            element.removeEventListener('pointerenter', enter);
            element.removeEventListener('pointerleave', leave);
            element.removeEventListener('pointerdown', down);
          });
        }
      });
      row.cleanups.push(() => onRender.dispose());
    }
    if (!row.decorations.length) {
      disposeRow(row);
      return null;
    }
    return row;
  }

  function scan() {
    if (disposed || !enabled || !terminal || terminal.buffer.active.type !== 'normal') {
      clearRows();
      return;
    }
    const buffer = terminal.buffer.normal;
    const cols = terminal.cols;
    const rowsOnScreen = terminal.rows;
    if (!cols || !rowsOnScreen || !buffer.length) {
      clearRows();
      return;
    }
    rekeyRows();
    const viewportStart = buffer.viewportY;
    const scanStart = Math.max(0, viewportStart - 10);
    const scanEnd = Math.min(buffer.length - 1, viewportStart + rowsOnScreen + 10);
    const desired = new Map();
    for (let row = scanStart; row <= scanEnd;) {
      const startInfo = findLogicalStart(buffer, row, cols);
      if (startInfo.oversized) {
        row = skipVisibleContinuation(buffer, row, scanEnd) + 1;
        continue;
      }
      const endInfo = findLogicalEnd(buffer, startInfo.start, cols);
      if (endInfo.oversized) {
        row = skipVisibleContinuation(buffer, row, scanEnd) + 1;
        continue;
      }
      const logical = buildLogicalText(buffer, startInfo.start, endInfo.end, cols);
      if (!logical.oversized) {
        const segments = finalSegments(logical.text, logical.indexMap);
        for (const [line, parts] of segments) {
          desired.set(line, { parts, signature: signatureOf(parts) });
        }
      }
      row = Math.max(row, endInfo.end) + 1;
    }
    for (const [line, existing] of [...rows]) {
      const next = desired.get(line);
      if (!next || existing.marker.isDisposed || existing.signature !== next.signature) {
        rows.delete(line);
        disposeRow(existing);
      } else {
        desired.delete(line);
      }
    }
    for (const [line, next] of desired) {
      const created = createRow(line, next.parts, next.signature);
      if (created) rows.set(line, created);
    }
  }

  function attach(nextTerminal) {
    if (disposed) return;
    if (terminal === nextTerminal) return;
    if (terminal) clearRows();
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    for (const listener of listeners.splice(0)) listener.dispose();
    terminal = nextTerminal;
    if (!terminal) return;
    listeners.push(
      terminal.onWriteParsed(schedule),
      terminal.onScroll(() => { hideTooltip(); schedule(); }),
      terminal.onResize(schedule),
      terminal.buffer.onBufferChange((buffer) => {
        if (buffer.type !== 'normal') {
          if (frame) cancelAnimationFrame(frame);
          frame = 0;
          clearRows();
        } else schedule();
      }),
    );
    document.addEventListener('pointerdown', hideTooltip, true);
    listeners.push({ dispose: () => document.removeEventListener('pointerdown', hideTooltip, true) });
    schedule();
  }

  function reloadRules(nextRules) {
    if (disposed) return [];
    const warnings = [];
    rules = Array.isArray(nextRules) ? nextRules : DEFAULT_RULES;
    compiled = compileRules(rules, { onWarning: (item) => warnings.push(item) });
    matchCache.clear();
    refresh();
    return warnings;
  }

  function setEnabled(value) {
    if (disposed) return;
    enabled = value === true;
    if (!enabled) {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      clearRows();
    } else refresh();
  }

  function refresh() {
    if (!enabled || disposed) return;
    schedule();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    clearRows();
    for (const listener of listeners.splice(0)) listener.dispose();
    matchCache.clear();
    tooltip?.remove();
    tooltip = null;
    terminal = null;
  }

  return { attach, reloadRules, setEnabled, refresh, hideTooltip, dispose };
}
