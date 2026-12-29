import { copyHostValue } from './context-actions.mjs';

function hostKeyFor(record) {
  let host = copyHostValue(record?.request?.host).trim().toLowerCase();
  if (!host) return null;
  if (host.includes(':')) {
    try {
      host = new URL(`http://[${host}]/`).hostname.toLowerCase();
    } catch {
      // Keep the conservative lowercase fallback for malformed IPv6 text.
    }
  }
  return host;
}

export function groupTabsByHost(records) {
  const buckets = new Map();
  for (const record of records) {
    const key = hostKeyFor(record) || record;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(record);
  }
  return [...buckets.values()].flat();
}

export function moveTabBefore(records, source, before) {
  const sourceIndex = records.indexOf(source);
  if (sourceIndex < 0 || (before !== null && !records.includes(before)) || source === before) {
    return records.slice();
  }
  const next = records.filter((record) => record !== source);
  if (before === null) {
    next.push(source);
    return next;
  }
  next.splice(next.indexOf(before), 0, source);
  return next;
}

function sameRecords(a, b) {
  return a.length === b.length && a.every((record, index) => record === b[index]);
}

export function installSessionTabs({ list, tabs, organize, blocked, onReorder }) {
  let drag = null;
  let suppressClick = false;
  let marked = null;
  let scrollFrame = 0;

  const cancel = (id = null) => {
    if (!drag || (id !== null && drag.record.id !== id)) return;
    finishDrag(false);
  };

  function recordsNow() {
    return [...tabs.values()];
  }

  function commitOrder(next) {
    const current = recordsNow();
    if (sameRecords(current, next)) return false;
    if (next.length !== current.length || !next.every((record) => (
      record && !record.disposed && tabs.get(record.id) === record
    ))) return false;
    tabs.clear();
    for (const record of next) tabs.set(record.id, record);
    for (const record of next) {
      if (record.li?.parentNode === list) list.appendChild(record.li);
    }
    onReorder();
    return true;
  }

  function clearInsertion() {
    if (!marked) return;
    marked.li.classList.remove(marked.className);
    marked = null;
  }

  function markInsertion(li, className) {
    if (marked?.li === li && marked.className === className) return;
    clearInsertion();
    if (!li) return;
    li.classList.add(className);
    marked = { li, className };
  }

  function insertionFor(clientX) {
    for (const candidate of tabs.values()) {
      if (candidate === drag.record || candidate.disposed || candidate.li?.parentNode !== list) continue;
      const rect = candidate.li.getBoundingClientRect();
      if (clientX < rect.left + rect.width / 2) return candidate;
    }
    return null;
  }

  function updateInsertion(clientX) {
    if (!drag?.dragged) return;
    const before = insertionFor(clientX);
    if (before === drag.before) return;
    drag.before = before;
    if (before) {
      markInsertion(before.li, 'tab-insert-before');
      return;
    }
    let appendTarget = null;
    for (const candidate of tabs.values()) {
      if (candidate !== drag.record && !candidate.disposed && candidate.li?.parentNode === list) appendTarget = candidate;
    }
    markInsertion((appendTarget || drag.record).li, 'tab-insert-after');
  }

  function scrollDirection(clientX) {
    const rect = list.getBoundingClientRect();
    const edge = 28;
    if (clientX < rect.left + edge && list.scrollLeft > 0) return -1;
    if (clientX > rect.right - edge && list.scrollLeft + list.clientWidth < list.scrollWidth) return 1;
    return 0;
  }

  function stopScrollLoop() {
    if (scrollFrame) cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
  }

  function ensureScrollLoop() {
    if (scrollFrame || !drag?.dragged || !scrollDirection(drag.lastX)) return;
    const step = () => {
      scrollFrame = 0;
      if (!drag?.dragged) return;
      const direction = scrollDirection(drag.lastX);
      if (!direction) return;
      list.scrollLeft += direction * 12;
      updateInsertion(drag.lastX);
      if (scrollDirection(drag.lastX)) scrollFrame = requestAnimationFrame(step);
    };
    scrollFrame = requestAnimationFrame(step);
  }

  function dragStateValid(current) {
    return current && tabs.get(current.record.id) === current.record && !current.record.disposed && !blocked();
  }

  function cleanupDragVisuals() {
    drag?.li?.classList.remove('tab-dragging');
    clearInsertion();
    stopScrollLoop();
  }

  function finishDrag(commit) {
    const current = drag;
    if (!current) return;
    cleanupDragVisuals();
    drag = null;
    try { current.tab.releasePointerCapture(current.pointerId); } catch { /* capture already gone */ }
    if (current.dragged) suppressClick = true;
    if (!commit || !dragStateValid(current)) return;
    const records = recordsNow();
    if (!records.includes(current.record)) return;
    if (current.before !== null && !records.includes(current.before)) return;
    if (commitOrder(moveTabBefore(records, current.record, current.before))) {
      current.li?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  function cancelDragEvent(event) {
    if (!drag) return;
    event.preventDefault();
    event.stopPropagation();
    finishDrag(false);
  }

  function selectedRecord() {
    for (const record of tabs.values()) {
      if (record.tabBtn?.getAttribute('aria-selected') === 'true') return record;
    }
    return null;
  }

  document.addEventListener('pointerdown', () => { suppressClick = false; }, true);

  list.addEventListener('pointerdown', (event) => {
    if (drag || !event.isPrimary || event.button !== 0 || blocked()) return;
    const tab = event.target.closest('.tab');
    if (!tab || !list.contains(tab) || event.target.closest('.close')) return;
    const li = tab.closest('.tab-item');
    const id = li?.dataset.sid;
    const record = id ? tabs.get(id) : null;
    if (!record || record.disposed) return;
    drag = {
      pointerId: event.pointerId, record, li, tab,
      startX: event.clientX, lastX: event.clientX,
      dragged: false, before: record,
    };
    try { tab.setPointerCapture(event.pointerId); } catch { /* unsupported capture */ }
  });

  list.addEventListener('mousedown', (event) => {
    if (event.button === 0 && event.target.closest('.tab') && !event.target.closest('.close')) {
      event.preventDefault();
    }
  });

  list.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.lastX = event.clientX;
    if (!dragStateValid(drag)) {
      finishDrag(false);
      return;
    }
    const dx = event.clientX - drag.startX;
    if (!drag.dragged) {
      if (Math.abs(dx) < 5) return;
      drag.dragged = true;
      drag.li.classList.add('tab-dragging');
    }
    updateInsertion(event.clientX);
    ensureScrollLoop();
  });

  list.addEventListener('pointerup', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const rect = list.getBoundingClientRect();
    const verticallyAway = event.clientY < rect.top - 8 || event.clientY > rect.bottom + 8;
    if (drag.dragged) updateInsertion(event.clientX);
    finishDrag(drag.dragged && !verticallyAway);
  });

  list.addEventListener('pointercancel', (event) => {
    if (drag && event.pointerId === drag.pointerId) cancelDragEvent(event);
  });
  list.addEventListener('lostpointercapture', (event) => {
    if (drag && event.pointerId === drag.pointerId) finishDrag(false);
  }, true);
  list.addEventListener('dragstart', (event) => {
    if (event.target.closest('.tab')) event.preventDefault();
  });
  window.addEventListener('blur', () => finishDrag(false));
  document.addEventListener('keydown', (event) => {
    if (drag && event.key === 'Escape') cancelDragEvent(event);
  }, true);

  document.addEventListener('click', (event) => {
    if (!suppressClick || event.detail === 0) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  organize.addEventListener('mousedown', (event) => {
    if (event.button === 0) event.preventDefault();
  });
  organize.addEventListener('click', () => {
    if (blocked() || drag) return;
    if (commitOrder(groupTabsByHost(recordsNow()))) {
      selectedRecord()?.li?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  });

  return cancel;
}
