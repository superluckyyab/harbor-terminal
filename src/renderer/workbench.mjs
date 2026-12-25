// Workbench helpers: dock-edge resize grips (pointer + keyboard, persisted
// per-dock pixel sizes) and terminal font zoom shortcut classification.
// Pure state — the resize clamps and key matching are exported for tests.

export const DOCK_SIZE_KEY = 'harbor.dock-sizes.v1';
export const TERMINAL_FONT_KEY = 'harbor.terminal-font.v1';
export const DOCK_TAB_KEY = 'harbor.dock-tabs.v1';
export const DEFAULT_FONT_SIZE = 15;

// A stored dock-size payload: object only, integer pixels, per-edge bounds.
// Bottom accepts >=80 so a short-viewport adjustment survives; at full
// height dockBounds still clamps drags/resizes to the 112px runtime floor.
export function cleanDockSizes(raw) {
  const out = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const name of ['left', 'lower', 'bottom']) {
    const v = raw[name];
    if (typeof v !== 'number' || !Number.isInteger(v) || v > 1920) continue;
    if (v >= (name === 'lower' ? 1 : name === 'bottom' ? 80 : 96)) out[name] = v;
  }
  return out;
}

// Stacked side-dock panels. Unknown/malformed entries fall back to the
// first panel in each set; persisted objects never gain extra keys.
export function cleanDockTabs(raw) {
  const out = { left: 'explorer', right: 'session' };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  if (raw.right === 'outline' || raw.right === 'agent') out.right = raw.right;
  return out;
}

export function nextDuplicateTitle(base, existingTitles) {
  const stem = String(base || 'session');
  for (let n = 2; ; n += 1) {
    const suffix = `:${n}`;
    const candidate = `${stem.slice(0, 64 - suffix.length)}${suffix}`;
    if (!existingTitles.includes(candidate)) return candidate;
  }
}

// [min, max] rendered bounds for a dock edge at the current window size.
export function dockBounds(name, { width, height, compact, modem, sideHeight, short }) {
  if (name === 'lower') {
    const available = Math.max(0, Math.floor(sideHeight) - 5);
    const min = Math.min(76, Math.floor(available / 2));
    return [min, Math.min(1920, available - min)];
  }
  if (name === 'bottom') {
    const min = short && !modem ? 80 : 112;
    const reserve = modem ? 180 : short ? 133 : 124;
    return [min, Math.max(min, Math.min(1920, Math.floor(height * 0.55),
      Math.floor(height - reserve)))];
  }
  // 248px is the measured one-line width of the Outline footer switches
  // (Resend/Follow/Time) plus a small Windows font-metric margin — it is
  // small enough to serve as the minimum in both normal and compact layouts.
  const min = 248;
  return [min, Math.max(min, Math.min(1920, Math.floor(width / 2 - 112)))];
}

// Terminal font zoom: Cmd (mac) or Ctrl — never both; Alt/AltGraph/IME never;
// '+'/'='/NumpadAdd zooms in, '-'/NumpadSubtract out, '0' resets (Harbor-only).
export function fontShortcut(e, isMac) {
  if (e.isComposing || e.altKey || e.getModifierState?.('AltGraph')
      || (e.metaKey && e.ctrlKey) || !(e.ctrlKey || (isMac && e.metaKey))) return null;
  if (e.key === '+' || e.code === 'NumpadAdd' || (!e.shiftKey && e.key === '=')) return 'zoomIn';
  if (!e.shiftKey && (e.key === '-' || e.code === 'NumpadSubtract')) return 'zoomOut';
  if (!e.shiftKey && e.key === '0') return 'zoomReset';
  return null;
}

// User font size: integer clamped to [6,32]; stored strings parse through
// Number only when nonempty — a bad/absent stored value falls back to the
// default rather than Number(null) === 0 clamping to 6.
export function normalizeFontSize(v, fallback = DEFAULT_FONT_SIZE) {
  const n = (v === null || v === undefined || v === '') ? NaN : Number(v);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.round(n);
  return Math.max(6, Math.min(32, i));
}

// Dragging right grows the sidebar; dragging up grows the lower or bottom group.
const SIGN = { left: 1, lower: -1, bottom: -1 };
const AXIS = { left: 'x', lower: 'y', bottom: 'y' };
const KEY_STEP = 8;

export function installDockResizers({ $, blocked }) {
  const stack = $('workbench-stack');
  const docks = {
    left: { dock: $('dock-left'), grip: $('resize-left') },
    lower: { dock: $('dock-left-lower'), grip: $('resize-left-split') },
    bottom: { dock: $('dock-bottom'), grip: $('resize-bottom') },
  };
  let stored = {};
  try { stored = cleanDockSizes(JSON.parse(localStorage.getItem(DOCK_SIZE_KEY) || 'null')); }
  catch { stored = {}; }
  for (const [name, px] of Object.entries(stored)) {
    stack.style.setProperty(`--dock-${name}-px`, `${px}px`);
  }
  const persist = () => {
    try { localStorage.setItem(DOCK_SIZE_KEY, JSON.stringify(stored)); } catch { /* private mode */ }
  };
  const compact = () => matchMedia('(max-width: 700px)').matches;
  const short = () => matchMedia('(max-height: 390px)').matches;
  const modemVisible = () => !$('zmodem-auto')?.hidden;
  const bounds = (name) => dockBounds(name, {
    width: $('workbench').getBoundingClientRect().width,
    height: stack.getBoundingClientRect().height,
    sideHeight: docks.left.dock.getBoundingClientRect().height,
    compact: compact(), modem: modemVisible(), short: short(),
  });
  const currentPx = (name) => {
    const r = docks[name].dock.getBoundingClientRect();
    return Math.round(AXIS[name] === 'x' ? r.width : r.height);
  };
  const setPx = (name, px, { live = false } = {}) => {
    const [min, max] = bounds(name);
    const next = Math.max(min, Math.min(max, Math.round(px)));
    stack.style.setProperty(`--dock-${name}-px`, `${next}px`);
    if (!live) {
      stored[name] = next;
      persist();
    }
    syncAria(name);
    return next;
  };
  const syncAria = (name) => {
    const [min, max] = bounds(name);
    const grip = docks[name].grip;
    grip.setAttribute('aria-valuemin', String(min));
    grip.setAttribute('aria-valuemax', String(max));
    grip.setAttribute('aria-valuenow', String(currentPx(name)));
  };
  const ro = new ResizeObserver(() => { for (const n of Object.keys(docks)) syncAria(n); });
  ro.observe(stack);
  for (const { dock } of Object.values(docks)) ro.observe(dock);

  let drag = null; // {pointerId, name, start, prior, grip}
  const cancelDrag = () => {
    if (!drag) return;
    // Restore the pre-drag inline value (or remove it if none existed).
    const { pointerId, name, grip, prior } = drag;
    drag = null;
    if (prior) stack.style.setProperty(`--dock-${name}-px`, prior);
    else stack.style.removeProperty(`--dock-${name}-px`);
    if (grip.hasPointerCapture(pointerId)) grip.releasePointerCapture(pointerId);
    grip.classList.remove('dragging');
    document.body.classList.remove('dock-dragging');
    syncAria(name);
  };
  window.addEventListener('blur', cancelDrag);

  for (const [name, { grip }] of Object.entries(docks)) {
    grip.addEventListener('pointerdown', (e) => {
      if (drag || !e.isPrimary || e.button !== 0 || blocked()) return;
      e.preventDefault();
      drag = {
        pointerId: e.pointerId, name, grip,
        start: AXIS[name] === 'x' ? e.clientX : e.clientY,
        base: currentPx(name),
        prior: stack.style.getPropertyValue(`--dock-${name}-px`),
        moved: false,
      };
      grip.setPointerCapture(e.pointerId);
      grip.classList.add('dragging');
      document.body.classList.add('dock-dragging');
    });
    grip.addEventListener('pointermove', (e) => {
      if (!drag || drag.name !== name || e.pointerId !== drag.pointerId) return;
      if (blocked()) { cancelDrag(); return; }
      const delta = ((AXIS[name] === 'x' ? e.clientX : e.clientY) - drag.start) * SIGN[name];
      if (delta === 0) return; // a plain click must not freeze the responsive basis
      drag.moved = true;
      setPx(name, drag.base + delta, { live: true });
    });
    grip.addEventListener('pointerup', (e) => {
      if (!drag || drag.name !== name || e.pointerId !== drag.pointerId) return;
      if (blocked()) { cancelDrag(); return; }
      const { base, moved } = drag;
      const delta = ((AXIS[name] === 'x' ? e.clientX : e.clientY) - drag.start) * SIGN[name];
      grip.classList.remove('dragging');
      document.body.classList.remove('dock-dragging');
      drag = null;
      if (moved) setPx(name, base + delta); // persist once on release, only if moved
      else syncAria(name);
    });
    grip.addEventListener('lostpointercapture', (e) => {
      if (drag && drag.name === name && e.pointerId === drag.pointerId) cancelDrag();
    });
    grip.addEventListener('pointercancel', (e) => {
      if (drag && drag.name === name && e.pointerId === drag.pointerId) cancelDrag();
    });
    grip.addEventListener('dblclick', () => {
      if (blocked()) return;
      stack.style.removeProperty(`--dock-${name}-px`);
      delete stored[name];
      persist();
      syncAria(name);
    });
    grip.addEventListener('keydown', (e) => {
      if (blocked()) return;
      const horizontal = AXIS[name] === 'x';
      const plus = e.key === (horizontal ? 'ArrowRight' : 'ArrowUp');
      const minus = e.key === (horizontal ? 'ArrowLeft' : 'ArrowDown');
      const cur = currentPx(name);
      if (plus) setPx(name, cur + KEY_STEP);
      else if (minus) setPx(name, cur - KEY_STEP);
      else if (e.key === 'Home') setPx(name, bounds(name)[0]);
      else if (e.key === 'End') setPx(name, bounds(name)[1]);
      else if (e.key === 'Enter') {
        stack.style.removeProperty(`--dock-${name}-px`);
        delete stored[name];
        persist();
        syncAria(name);
      } else return;
      e.preventDefault();
    });
  }

  return {
    cancel: cancelDrag,
    syncAria: () => { for (const n of Object.keys(docks)) syncAria(n); },
  };
}
