// Workbench smoke: real trusted-input dock edge resizes (all three grips,
// pointer + keyboard + reset, persistence), font zoom shortcuts across
// panes, and the Quick Commands manager + Quick Bar send path against the
// bottom local shell. Runs on the packaged app via CDP.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const execFileP = promisify(execFile);

export async function smokeWorkbench({ cdp, evaluate, waitFor, capture, profile, agentEnv = process.env }) {
  const byId = (id) => `document.getElementById(${JSON.stringify(id)})`;

  async function point(selector) {
    return evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const x = Math.round(r.x + r.width / 2);
      const y = Math.round(r.y + r.height / 2);
      return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`);
  }
  async function trustedClick(selector) {
    const at = await point(selector);
    assert.ok(at, `${selector} hit-testable`);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', clickCount: 1 });
  }
  async function clickText(selector, wanted) {
    const at = await evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find((node) => node.textContent.trim() === ${JSON.stringify(wanted)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
      return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`);
    await clickAt(at, `${selector} with text ${wanted}`);
  }
  async function trustedRightClick(selector) {
    const at = await point(selector);
    assert.ok(at, `${selector} hit-testable`);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'right', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'right', clickCount: 1 });
  }
  async function clickAt(at, label) {
    assert.ok(at, `${label} hit-testable`);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', clickCount: 1 });
  }
  async function drag(selector, dx, dy) {
    const at = await point(selector);
    assert.ok(at, `grip ${selector} hit-testable`);
    const seq = [
      { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount: 1 },
      { type: 'mouseMoved', x: at.x + dx / 2, y: at.y + dy / 2, button: 'left', buttons: 1 },
      { type: 'mouseMoved', x: at.x + dx, y: at.y + dy, button: 'left', buttons: 1 },
      { type: 'mouseReleased', x: at.x + dx, y: at.y + dy, button: 'left', clickCount: 1 },
    ];
    for (const e of seq) {
      await cdp('Input.dispatchMouseEvent', e);
      await sleep(40);
    }
  }
  const width = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().width`);
  const height = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().height`);

  // ---- stacked left dock + edge resizes ----
  // One left column holds the upper (Explorer/Filer) and lower
  // (Session/Outline/Agent) groups; the right column is gone.
  assert.equal(await evaluate(`Boolean(document.getElementById('dock-right'))`), false,
    'right dock column removed');
  assert.equal(await evaluate(`Boolean(document.getElementById('resize-right'))`), false,
    'right dock grip removed');
  // The default window is compact; widen the viewport so a 40px drag is
  // comfortably inside the left dock's width cap (window/2 - 112).
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
  await waitFor('wide viewport', () => evaluate('innerWidth === 1100'));
  const [upperR, lowerR, leftR] = await evaluate(`(() => {
    const r = (s) => { const b = document.getElementById(s).getBoundingClientRect();
      return { left: b.left, right: b.right, top: b.top, bottom: b.bottom,
        width: b.width, height: b.height }; };
    return [r('dock-left-upper'), r('dock-left-lower'), r('dock-left')];
  })()`);
  assert.ok(upperR.height > 0 && lowerR.height > 0, 'both stacked groups visible');
  assert.ok(upperR.bottom <= lowerR.top + 1, 'upper group sits above the lower group');
  assert.ok(Math.abs(upperR.left - leftR.left) < 2 && Math.abs(lowerR.left - leftR.left) < 2,
    'both groups align on the left edge');
  assert.ok(Math.abs(upperR.left - lowerR.left) < 2, 'groups share the same x position');
  const lw0 = await width('#dock-left');
  await drag('#resize-left', 40, 0);
  await waitFor('left dock grew', async () => (await width('#dock-left')) > lw0 + 20);
  // The split grip separates the two stacked groups: dragging up grows
  // the lower group, and the override lands in `--dock-lower-px`.
  const lh0 = await height('#dock-left-lower');
  await drag('#resize-left-split', 0, -40);
  await waitFor('lower group grew', async () => (await height('#dock-left-lower')) > lh0 + 20);
  const uh0 = await height('#dock-left-upper');
  assert.ok(uh0 > 0, 'upper group stays usable after the split drag');
  const bh0 = await height('#dock-bottom');
  await drag('#resize-bottom', 0, -40); // dragging up grows the bottom dock
  await waitFor('bottom dock grew', async () => (await height('#dock-bottom')) > bh0 + 20);
  const stored = await evaluate(`JSON.parse(localStorage.getItem('harbor.dock-sizes.v1'))`);
  assert.ok(stored.left > 0 && stored.lower > 0 && stored.bottom > 0, 'dock sizes persisted');
  assert.equal('right' in stored, false, 'no legacy right width is persisted');
  // Keyboard Enter resets the focused separator.
  await evaluate(`${byId('resize-left')}.focus()`);
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  await waitFor('left dock reset', () => evaluate(
    `!document.getElementById('workbench-stack').style.getPropertyValue('--dock-left-px')`));
  await evaluate(`${byId('resize-left-split')}.focus()`);
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  await waitFor('lower split reset', () => evaluate(
    `!document.getElementById('workbench-stack').style.getPropertyValue('--dock-lower-px')`));
  await evaluate(`${byId('resize-bottom')}.focus()`);
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  await waitFor('bottom dock reset', () => evaluate(
    `!document.getElementById('workbench-stack').style.getPropertyValue('--dock-bottom-px')`));
  assert.equal(await evaluate(
    `document.getElementById('workbench-stack').style.getPropertyValue('--dock-left-split-px')`),
    '', 'the override lives on --dock-lower-px only');
  // Center must remain usable throughout.
  assert.ok((await width('#center')) > 200, 'center stays wide enough');
  await cdp('Emulation.clearDeviceMetricsOverride');

  // ---- two local sessions + split, font zoom ----
  const openLocal = async () => {
    await evaluate(`(() => {
      document.getElementById('btn-ctx-new').click();
      document.querySelector('input[name="proto"][value="local"]').click();
      document.getElementById('connect-form').requestSubmit();
    })()`);
  };
  const openLocalTab = async (index) => {
    await openLocal();
    await waitFor(`local tab ${index} active`, () => evaluate(`(() => {
      const item = document.querySelectorAll('#tabs li[data-sid]')[${index} - 1];
      const active = document.querySelector('#terminal-area .pane.active');
      return item?.querySelector('.tab')?.getAttribute('aria-selected') === 'true'
        && active?.dataset.sessionId === item.dataset.sid
        && Boolean(active.querySelector('.xterm'));
    })()`));
  };
  await openLocalTab(1);
  await openLocalTab(2);
  const localIds = await evaluate(
    `[...document.querySelectorAll('#tabs li[data-sid]')].map((li) => li.dataset.sid)`);
  assert.equal(localIds.length, 2, 'two live local center tabs');
  await evaluate(`${byId('btn-split')}.click()`);
  await waitFor('split panes for both local sessions', () => evaluate(`(() => {
    const wanted = new Set(${JSON.stringify(localIds)});
    const active = document.querySelector('#terminal-area .pane.active');
    const split = document.querySelector('#terminal-area .pane.split-secondary');
    return active?.querySelector('.xterm') && split?.querySelector('.xterm')
      && wanted.has(active.dataset.sessionId) && wanted.has(split.dataset.sessionId)
      && active.dataset.sessionId !== split.dataset.sessionId;
  })()`));

  {
    // Center tabs are directly reorderable without changing either displayed
    // pane. Drag the inactive tab beyond the other tab's midpoint, then back.
    const tabSnapshot = () => evaluate(`(() => ({
      order: [...document.querySelectorAll('#tabs li[data-sid]')].map((li) => li.dataset.sid),
      active: document.querySelector('#terminal-area .pane.active')?.dataset.sessionId || null,
      split: document.querySelector('#terminal-area .pane.split-secondary')?.dataset.sessionId || null,
      bottom: [...document.querySelectorAll('#bottom-tabs li[data-sid]')].map((li) => li.dataset.sid),
    }))()`);
    const beforeReorder = await tabSnapshot();
    assert.equal(beforeReorder.order.length, 2, 'two center tab ids available for reorder');
    assert.notEqual(beforeReorder.order[0], beforeReorder.order[1]);
    const inactiveSid = beforeReorder.order.find((sid) => sid !== beforeReorder.active);
    assert.ok(inactiveSid, 'inactive center tab found');
    const inactiveTab = `#tabs li[data-sid="${inactiveSid}"] .tab`;
    const oppositeTabSelector = `#tabs li[data-sid="${beforeReorder.order.find((sid) => sid !== inactiveSid)}"] .tab`;
    const firstIsInactive = beforeReorder.order[0] === inactiveSid;
    const dragDelta = async (right) => evaluate(`(() => {
      const source = document.querySelector(${JSON.stringify(inactiveTab)}).getBoundingClientRect();
      const opposite = document.querySelector(${JSON.stringify(oppositeTabSelector)})
        .closest('.tab-item').getBoundingClientRect();
      const targetX = opposite.left + opposite.width * (${right} ? 0.75 : 0.25);
      return Math.round(targetX - (source.left + source.width / 2));
    })()`);
    const reversedOrder = [...beforeReorder.order].reverse();
    for (const [right, expectedOrder, label] of [
      [firstIsInactive, reversedOrder, 'across'],
      [!firstIsInactive, beforeReorder.order, 'back'],
    ]) {
      await drag(inactiveTab, await dragDelta(right), 0);
      await waitFor(`center tab dragged ${label}`, async () => {
        const now = await tabSnapshot();
        return now.order.join(',') === expectedOrder.join(',');
      });
      const nowReorder = await tabSnapshot();
      assert.equal(nowReorder.active, beforeReorder.active, `drag ${label} preserves active pane`);
      assert.equal(nowReorder.split, beforeReorder.split, `drag ${label} preserves split pane`);
      assert.deepEqual(nowReorder.bottom, beforeReorder.bottom, `drag ${label} leaves bottom shell untouched`);
    }

    // Escape cancels a real in-progress drag without committing it or letting
    // the release activate another tab.
    const cancelAt = await point(inactiveTab);
    assert.ok(cancelAt, 'inactive tab hit-testable for cancel drag');
    const cancelDx = await dragDelta(firstIsInactive);
    const cancelEnd = { x: cancelAt.x + cancelDx, y: cancelAt.y };
    await cdp('Input.dispatchMouseEvent', {
      type: 'mousePressed', ...cancelAt, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved', ...cancelEnd, button: 'left', buttons: 1 });
    await waitFor('tab drag feedback before cancel', () => evaluate(
      `Boolean(document.querySelector('#tabs .tab-dragging'))
        && Boolean(document.querySelector('#tabs .tab-insert-before, #tabs .tab-insert-after'))`));
    await cdp('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await cdp('Input.dispatchMouseEvent', {
      type: 'mouseReleased', ...cancelEnd, button: 'left', clickCount: 1 });
    await waitFor('tab drag feedback removed after cancel', () => evaluate(
      `!document.querySelector('#tabs .tab-dragging')
        && !document.querySelector('#tabs .tab-insert-before, #tabs .tab-insert-after')`));
    assert.deepEqual(await tabSnapshot(), beforeReorder, 'Escape-cancelled drag leaves all tab state unchanged');
  }

  const fontSizes = () => evaluate(
    `[...document.querySelectorAll('.xterm-rows')].map(e => getComputedStyle(e).fontSize)`);
  const keyEv = async (k, code, mods) => {
    await cdp('Input.dispatchKeyEvent', {
      type: 'keyDown', key: k, code, modifiers: mods,
      windowsVirtualKeyCode: k === '=' ? 187 : k === '-' ? 189 : k.toUpperCase().charCodeAt(0) });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code });
  };
  // Exactly two rendered center panes before font assertions.
  assert.equal(await evaluate(
    `document.querySelectorAll('#terminal-area .pane.active .xterm, #terminal-area .pane.split-secondary .xterm').length`),
    2, 'active + split-secondary center panes');
  const typeKeys = async (text) => {
    for (const key of text) {
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key });
    }
  };
  const pressEnterKey = async () => {
    await cdp('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
    });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  };
  const mod = process.platform === 'darwin' ? 4 : 2; // meta / ctrl
  const originalFonts = await fontSizes();
  assert.deepEqual(originalFonts, ['15px', '15px', '15px'], 'fresh terminals use the larger default');
  await keyEv('=', 'Equal', mod);
  await waitFor('font grew to 16px', async () => (await fontSizes()).every((f) => f === '16px'));
  await keyEv('-', 'Minus', mod);
  await waitFor('font shrank back to 15px', async () => (await fontSizes()).every((f) => f === '15px'));
  await keyEv('=', 'Equal', mod);
  await keyEv('0', 'Digit0', mod);
  await waitFor('font reset to 15px', async () => (await fontSizes()).every((f) => f === '15px'));
  // No zoom while a real editor input has focus.
  await evaluate(`${byId('explorer-filter')}.focus()`);
  await keyEv('=', 'Equal', mod);
  await sleep(200);
  assert.deepEqual(await fontSizes(), originalFonts, 'filter input blocks zoom');
  await evaluate(`${byId('explorer-filter')}.blur()`);

  // ---- per-terminal typed Outline isolation ----
  const centerRowText = `[...document.querySelectorAll('#terminal-area .xterm-rows > div')].map(r => r.textContent).join(' ')`;
  const typeCommand = async (command, marker) => {
    await typeKeys(command);
    await pressEnterKey();
    await waitFor(`${marker} output`, () => evaluate(`${centerRowText}.includes(${JSON.stringify(marker)})`));
  };
  const outlineText = `document.getElementById('outline-body').textContent`;
  // CI-only wire tap on the two isolated center shells: keeps the last
  // ~8KiB of raw session output per id so a failure can show what the
  // wire actually delivered (escapes preserved through JSON encoding).
  await evaluate(`(() => {
    const tap = { bufs: {}, off: [] };
    for (const pane of document.querySelectorAll('#terminal-area .pane[data-session-id]')) {
      const id = pane.dataset.sessionId;
      if (!id || tap.bufs[id] !== undefined) continue;
      tap.bufs[id] = '';
      const off = window.harbor.onData(id, (chunk) => {
        tap.bufs[id] = (tap.bufs[id] + (typeof chunk === 'string' ? chunk : String(chunk))).slice(-8192);
      });
      if (typeof off === 'function') tap.off.push(off);
    }
    window.__outlineWireTap = tap;
  })()`);
  try {
    await evaluate(`document.getElementById('dock-tab-outline').click()`);
    await evaluate(`document.querySelector('#terminal-area .pane.active .xterm textarea').focus()`);
    await typeCommand('echo __outline_two__', '__outline_two__');
    await evaluate(`document.querySelectorAll('#tabs .tab')[0].click()`);
    await waitFor('first center tab active', () => evaluate(
      `document.querySelectorAll('#tabs .tab')[0]?.getAttribute('aria-selected') === 'true'`));
    await waitFor('first center terminal focused', () => evaluate(
      `document.querySelector('#terminal-area .pane.active .xterm textarea') === document.activeElement`));
    await typeCommand('echo __outline_one__', '__outline_one__');
    await waitFor('first terminal outline only', () => evaluate(
      `${outlineText}.includes('echo __outline_one__')`));
    assert.equal(await evaluate(`[...document.querySelectorAll('#outline-body li')]
      .some(li => li.textContent === 'echo __outline_one__' && li.querySelector('.outline-manual'))`), true);
    assert.equal(await evaluate(`${outlineText}.includes('echo __outline_two__')`), false,
      'second terminal command is isolated from the first outline');
    await evaluate(`document.querySelectorAll('#tabs .tab')[1].click()`);
    await waitFor('second center terminal focused', () => evaluate(
      `document.querySelector('#terminal-area .pane.active .xterm textarea') === document.activeElement`));
    await waitFor('second terminal outline only', () => evaluate(
      `${outlineText}.includes('echo __outline_two__')`));
    assert.equal(await evaluate(`${outlineText}.includes('echo __outline_one__')`), false,
      'first terminal command is isolated from the second outline');
    // Long scrollback must not displace the recorded commands: flood the
    // selected second PTY well past the recorder's retained window, then the
    // earlier command must still be listed (and marked non-jumping once the
    // underlying rows scrolled away).
    const trimCommand = process.platform === 'win32'
      ? `1..1150 | ForEach-Object { "line$_" }; Write-Output '__harbor_trim_end__'`
      : `i=0; while [ "$i" -lt 1150 ]; do printf 'line%s\\n' "$i"; i=$((i+1)); done; printf '__harbor_trim_end__\\n'`;
    const secondId = await evaluate(`document.querySelector('#terminal-area .pane.active').dataset.sessionId`);
    await evaluate(`window.harbor.write(${JSON.stringify(secondId)}, ${JSON.stringify(trimCommand + '\r')})`);
    await waitFor('trim flood finished', () => evaluate(
      `[...document.querySelectorAll(${JSON.stringify(`.pane[data-session-id="${secondId}"] .xterm-rows > div`)})].map(r => r.textContent).join(' ').includes('__harbor_trim_end__')`));
    await waitFor('old command still outlined after scroll', () => evaluate(
      `[...document.querySelectorAll('#outline-body .outline-nojump')].some(li => li.textContent === 'echo __outline_two__')`));
  } catch (err) {
    const diag = await evaluate(`JSON.stringify({
      outline: document.getElementById('outline-body').textContent,
      focusedPane: document.activeElement && document.activeElement.closest
        ? (document.activeElement.closest('.pane') || {}).dataset?.sessionId || document.activeElement.tagName
        : null,
      panes: [...document.querySelectorAll('#terminal-area .pane')].map(p => ({
        id: p.dataset.sessionId || null,
        active: p.classList.contains('active'),
        splitSecondary: p.classList.contains('split-secondary'),
        rows: [...p.querySelectorAll('.xterm-rows > div')].map(r => r.textContent),
      })),
      wire: window.__outlineWireTap ? window.__outlineWireTap.bufs : null,
    })`).catch(() => null);
    if (diag) err.message = `${err.message}; outline diagnostic ${diag}`;
    throw err;
  } finally {
    await evaluate(`(() => {
      const tap = window.__outlineWireTap;
      if (tap) {
        for (const off of tap.off) { try { off(); } catch { /* noop */ } }
      }
      delete window.__outlineWireTap;
    })()`).catch(() => {});
  }

  // Search two distant rows in the retained history and jump via the painted ruler.
  const activeRows = `[...document.querySelectorAll('#terminal-area .pane.active .xterm-rows > div')]`;
  const count = `document.getElementById('search-count').textContent`;
  await keyEv('f', 'KeyF', mod);
  await waitFor('find input focused', () => evaluate(`document.activeElement.id === 'search-input'`));
  await cdp('Input.insertText', { text: 'line(500|900)' });
  await waitFor('plain text search is literal', () => evaluate(`${count} === '0'`));
  await trustedClick('#search-regex');
  await waitFor('two regex hits with visible highlights', () => evaluate(
    `${count}.endsWith('/ 2') && !!document.querySelector('.pane.active .xterm-find-result-decoration')`));
  await trustedClick('#search-next');
  await waitFor('next match visible', () => evaluate(`${activeRows}.some(r => r.textContent.includes('line900'))`));
  const firstMark = await evaluate(`(() => {
    const ruler = document.querySelector('.pane.active .search-hits .xterm-decoration-overview-ruler');
    const rect = ruler.getBoundingClientRect();
    const pixels = ruler.getContext('2d').getImageData(Math.floor(ruler.width / 2), 0, 1, ruler.height).data;
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i]) return { x: rect.left + rect.width / 2, y: rect.top + Math.floor(i / 4) * rect.height / ruler.height };
    }
  })()`);
  await clickAt(firstMark, 'first scrollback search marker');
  await waitFor('ruler jumps to first match', () => evaluate(`${activeRows}.some(r => r.textContent.includes('line500'))`));
  await trustedClick('#search-input');
  await cdp('Input.insertText', { text: '[' });
  await waitFor('invalid regex clears markers', () => evaluate(
    `${count} === 'Invalid regex' && !document.querySelector('.search-hits')`));
  await trustedClick('#search-regex');
  for (const text of ['line500', 'line50']) {
    await evaluate(`document.getElementById('search-input').select()`);
    await cdp('Input.insertText', { text });
    await trustedClick('#search-add');
  }
  assert.equal(await evaluate(`new Set([...document.querySelectorAll('.search-chip')]
    .map(c => c.style.getPropertyValue('--chip-color'))).size`), 2, 'search terms get distinct colors');
  await waitFor('pinned terms highlight without an active query', () => evaluate(
    `!!document.querySelector('.pane.active .search-hits .xterm-find-result-decoration')`));
  await trustedClick('.search-chip-remove');
  await trustedClick('.search-chip-remove');
  await waitFor('removed terms clear their highlights', () => evaluate(
    `!document.querySelector('.search-chip') && !document.querySelector('.search-hits')`));
  await trustedClick('#search-close');

  // Real xterm output: uncolored status and log levels highlight, SGR-colored
  // text does not, and the View toggle removes and restores decorations.
  const highlightPaneId = await evaluate(
    `document.querySelector('#terminal-area .pane.active').dataset.sessionId`);
  const highlightPane = `(() => [...document.querySelectorAll('#terminal-area .pane')]
    .find(p => p.dataset.sessionId === ${JSON.stringify(highlightPaneId)}))()`;
  const selectionActions = await evaluate(`(() => {
    const selection = [...document.querySelectorAll('.menu-label')]
      .find(button => button.textContent === 'Selection');
    selection.click();
    const actions = [...selection.parentElement.querySelectorAll('.menu-drop button')]
      .map(button => button.textContent.trim());
    selection.click();
    return actions;
  })()`);
  assert.deepEqual(selectionActions, ['Select All', 'Clear Selection']);
  assert.equal(await evaluate(`Boolean(document.getElementById('btn-bookmark'))`), true,
    'Outline retains its bookmark action');
  await evaluate(`(() => {
    const goto = [...document.querySelectorAll('.menu-label')].find(button => button.textContent === 'Goto');
    goto.click();
    [...goto.parentElement.querySelectorAll('.menu-drop button')]
      .find(button => button.textContent === 'Scroll to Bottom').click();
  })()`);
  const highlightCommand = process.platform === 'win32'
    ? `Write-Output ('status=' + '404'); Write-Output ([char]27 + '[32m' + 'ER' + 'ROR' + [char]27 + '[0m'); Write-Output ('ER' + 'ROR')`
    : `printf '%s\\n' 'status=404'; printf '\\033[32m%s%s\\033[0m\\n' 'ER' 'ROR'; printf '%s%s\\n' 'ER' 'ROR'`;
  const highlightWrite = await evaluate(
    `window.harbor.write(${JSON.stringify(highlightPaneId)}, ${JSON.stringify(`${highlightCommand}\r`)})`);
  // xterm can paint the text before the highlighter's next frame and decoration render.
  const readHighlightRows = () => evaluate(`(() => {
    const pane = ${highlightPane};
    if (!pane) return null;
    const rows = [...pane.querySelectorAll('.xterm-rows > div')];
    const statusRow = rows.find(row => row.textContent.trim() === 'status=404');
    const errors = rows.filter(row => row.textContent.trim() === 'ERROR');
    if (!statusRow || errors.length !== 2) return null;
    const decorations = [...pane.querySelectorAll('.xterm-decoration')]
      .filter(decoration => decoration.style.pointerEvents === 'auto' && decoration.style.backgroundColor);
    const onRow = row => decorations.filter(decoration =>
      Math.abs(decoration.getBoundingClientRect().top - row.getBoundingClientRect().top) < 2);
    const status = onRow(statusRow);
    const plain = onRow(errors[1]);
    if (!status.length || !plain.length) return null;
    const r = status[0].getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return {
      status: status.length,
      colored: onRow(errors[0]).length,
      plain: plain.length,
      hover: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
    };
  })()`);
  let highlightRows;
  try {
    highlightRows = await waitFor('rendered status and plain ERROR highlights', readHighlightRows);
  } catch (err) {
    const diagnostic = await evaluate(`JSON.stringify({
      sessionId: ${JSON.stringify(highlightPaneId)},
      write: ${JSON.stringify(highlightWrite)},
      active: document.querySelector('#terminal-area .pane.active')?.dataset.sessionId || null,
      panes: [...document.querySelectorAll('#terminal-area .pane')].map(p => ({
        id: p.dataset.sessionId || null,
        rows: [...p.querySelectorAll('.xterm-rows > div')].slice(-8).map(r => r.textContent),
      })),
    })`).catch(() => null);
    if (diagnostic) err.message = `${err.message}; log-highlight diagnostic ${diagnostic}`;
    throw err;
  }
  assert.equal(highlightRows.status, 1, 'plain status=404 output is decorated');
  assert.equal(highlightRows.colored, 0, 'SGR-colored ERROR output is not decorated');
  assert.equal(highlightRows.plain, 1, 'plain ERROR output is decorated');
  assert.ok(highlightRows.hover, 'status decoration has a hover target');
  await cdp('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: highlightRows.hover.x, y: highlightRows.hover.y, button: 'none', buttons: 0,
  });
  await waitFor('HTTP status tooltip after hover delay', () => evaluate(
    `(() => { const tip = document.querySelector('.terminal-highlight-tooltip'); return tip && !tip.hidden; })()`));
  const tooltipText = await evaluate(`document.querySelector('.terminal-highlight-tooltip').textContent`);
  assert.match(tooltipText, /HTTP 状态码/);
  assert.match(tooltipText, /404/);
  assert.match(tooltipText, /未找到/);
  await capture('terminal-log-highlight-tooltip');
  const highlightAway = await evaluate('({ x: innerWidth - 5, y: innerHeight - 5 })');
  await cdp('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: highlightAway.x, y: highlightAway.y, button: 'none', buttons: 0,
  });
  await waitFor('highlight tooltip hides when pointer leaves', () => evaluate(
    `(() => { const tip = document.querySelector('.terminal-highlight-tooltip'); return !tip || tip.hidden; })()`));
  const toggleLogHighlighting = () => evaluate(`(() => {
    const view = [...document.querySelectorAll('.menu-label')].find(button => button.textContent === 'View');
    view.click();
    const toggle = [...view.parentElement.querySelectorAll('.menu-drop button')]
      .find(button => button.textContent.includes('Log Highlighting'));
    if (!toggle) return false;
    toggle.click();
    return true;
  })()`);
  assert.equal(await toggleLogHighlighting(), true, 'View menu has Log Highlighting');
  await waitFor('log highlight decorations removed', () => evaluate(`(() => {
    const pane = ${highlightPane};
    return ![...pane.querySelectorAll('.xterm-decoration')]
      .some(decoration => decoration.style.pointerEvents === 'auto' && decoration.style.backgroundColor);
  })()`));
  const rawErrorColors = await evaluate(`(() => {
    const pane = ${highlightPane};
    const rows = [...pane.querySelectorAll('.xterm-rows > div')]
      .filter(row => row.textContent.trim() === 'ERROR');
    return rows.map(row => getComputedStyle(row.querySelector('span') || row).color);
  })()`);
  assert.equal(rawErrorColors.length, 2);
  assert.notEqual(rawErrorColors[0], rawErrorColors[1], 'the first ERROR row is SGR colored');
  assert.equal(await toggleLogHighlighting(), true, 'View menu restores Log Highlighting');
  await waitFor('log highlight decorations restored', readHighlightRows);

  // ---- terminal right-click properties menu ----
  await trustedRightClick('#terminal-area .pane.active');
  await waitFor('terminal context menu', () => evaluate(`Boolean(document.querySelector('.popup-menu'))`));
  const menuText = await evaluate(`[...document.querySelectorAll('.popup-menu button')].map(b => b.textContent).join('|')`);
  for (const item of ['Copy', 'Paste…', 'Select All', 'Rename…', 'Duplicate', 'Reconnect', 'Properties…', 'Close']) {
    assert.ok(menuText.includes(item), `terminal menu contains ${item}`);
  }
  assert.doesNotMatch(menuText, /filer/i, 'terminal menu no longer exposes the Filer');
  assert.equal(await evaluate(`Boolean(document.querySelector('#dock-tab-filer, #filer-box, #btn-remote-filer'))`),
    false, 'Filer panel, tab and context button are absent');
  assert.deepEqual(await evaluate(`Object.keys(window.harbor).filter(k => /^(filer|sftp)/.test(k))`),
    [], 'the renderer bridge exposes no graphical browser APIs');
  const propertiesAt = await evaluate(`(() => {
    const b = [...document.querySelectorAll('.popup-menu button')].find(x => x.textContent === 'Properties…');
    const r = b.getBoundingClientRect();
    const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
    return b.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`);
  await clickAt(propertiesAt, 'terminal Properties menu item');
  await waitFor('terminal properties dialog', () => evaluate(`document.getElementById('prompt-dialog').open
    && document.getElementById('prompt-title').textContent === 'Terminal Properties'`));
  assert.match(await evaluate(`document.getElementById('prompt-note').textContent`), /Protocol: local/);
  assert.match(await evaluate(`document.getElementById('prompt-note').textContent`), /Credential secrets are never shown/);
  await trustedClick('#prompt-close');
  await waitFor('terminal properties closed', () => evaluate(`!document.getElementById('prompt-dialog').open`));

  // ---- scheduled Sender send: pinned target, delayed write, cancel ----
  // Focus the first center tab so it becomes the Sender target, then use
  // the inline After control and review inside the Sender dock.
  await evaluate(`document.querySelectorAll('#tabs .tab')[0].click()`);
  await waitFor('first center terminal focused for schedule', () => evaluate(
    `document.querySelector('#terminal-area .pane.active .xterm textarea') === document.activeElement`));
  await evaluate(`${byId('dock-tab-sender')}.click()`);
  await waitFor('sender dock visible', () => evaluate(
    `!document.getElementById('sender-view').hidden`));
  assert.equal(await evaluate(`document.querySelectorAll('#sender-gutter div').length >= 1
    && document.querySelector('#sender-drafts .sender-draft')?.textContent === '0'`), true,
    'sender line-number gutter and numbered draft buttons are visible');
  // The marker is generated by the shell at runtime from split parts, so
  // only a real PTY write can produce the exact output line — the echoed
  // command text itself never matches it verbatim.
  const schedCommand = process.platform === 'win32'
    ? `Write-Output ('sched' + '_ok')`
    : `printf '%s%s\\n' 'sched' '_ok'`;
  await evaluate(`${byId('sender-input')}.value = ${JSON.stringify(schedCommand)};`
    + ` ${byId('sender-input')}.dispatchEvent(new Event('input'));`
    + ` ${byId('sender-enter')}.checked = true;`);
  await trustedClick('#sender-after-toggle');
  await evaluate(`${byId('sender-after')}.value = '2'; ${byId('sender-after')}.dispatchEvent(new Event('input'))`);
  await trustedClick('#sender-send');
  await waitFor('inline sender review open', () => evaluate(
    `!document.getElementById('sched-review').hidden`));
  assert.equal(await evaluate(`document.getElementById('sched-dialog')`), null,
    'Sender scheduling stays inline and never opens the removed dialog');
  assert.match(await evaluate(`document.getElementById('sched-target').textContent`), /pinned/);
  const previewValue = await evaluate(`document.getElementById('sched-preview').value`);
  assert.equal(previewValue, schedCommand.replaceAll('\\', '\\\\') + '\\r',
    'preview shows the exact payload and escaped Enter');
  await trustedClick('#sched-confirm');
  await waitFor('inline sender review closed after confirm', () => evaluate(
    `document.getElementById('sched-review').hidden`));
  // Refocusing the second tab after arming must never retarget the job.
  await evaluate(`document.querySelectorAll('#tabs .tab')[1].click()`);
  await waitFor('second center terminal focused after arming', () => evaluate(
    `document.querySelector('#terminal-area .pane.active .xterm textarea') === document.activeElement`));
  const firstTabRows = `[...document.querySelectorAll('#terminal-area .pane.split-secondary .xterm-rows > div')].map(r => r.textContent).join(' ')`;
  const secondTabRows = `[...document.querySelectorAll('#terminal-area .pane.active .xterm-rows > div')].map(r => r.textContent).join(' ')`;
  try {
    await waitFor('scheduled marker on pinned first tab', () => evaluate(
      `[...document.querySelectorAll('#terminal-area .pane.split-secondary .xterm-rows > div')]
        .some(row => row.textContent.trim() === 'sched_ok')`), 10000);
  } catch (err) {
    const details = await evaluate(`({
      first: ${firstTabRows}, second: ${secondTabRows},
      status: ${byId('status')}.textContent, progress: ${byId('sender-status')}.textContent
    })`);
    throw new Error(`${err.message}: ${JSON.stringify(details)}`);
  }
  assert.equal(await evaluate(
    `[...document.querySelectorAll('#terminal-area .pane.active .xterm-rows > div')]
      .some(row => row.textContent.trim() === 'sched_ok')`), false,
    'scheduled send leaked to the tab focused after arming');
  // A delayed job canceled before it comes due never writes.
  const schedNever = process.platform === 'win32'
    ? `Write-Output ('__harbor_' + 'sched_no__')`
    : `printf '%s%s\\n' '__harbor_' 'sched_no__'`;
  await evaluate(`${byId('sender-input')}.value = ${JSON.stringify(schedNever)};`
    + ` ${byId('sender-input')}.dispatchEvent(new Event('input'))`);
  await evaluate(`${byId('sender-after')}.value = '3'; ${byId('sender-after')}.dispatchEvent(new Event('input'))`);
  await trustedClick('#sender-send');
  await waitFor('inline review open for cancel case', () => evaluate(
    `!document.getElementById('sched-review').hidden`));
  await trustedClick('#sched-confirm');
  await waitFor('inline review closed for cancel case', () => evaluate(
    `document.getElementById('sched-review').hidden`));
  await waitFor('delayed job armed', () => evaluate(
    `document.getElementById('sender-status').textContent.includes('in ')`));
  await trustedClick('#sender-cancel');
  await sleep(4000); // beyond the 3s delay — a leaked write would have landed
  assert.equal(await evaluate(`${secondTabRows}.includes('sched_no__')`), false,
    'canceled scheduled send still typed its command on the focused tab');
  assert.equal(await evaluate(`${firstTabRows}.includes('sched_no__')`), false,
    'canceled scheduled send typed its command on the pinned tab');

  // ---- Paste dialog: trusted clipboard, focused default button, Enter send ----
  // Seed clipboard text inside one real mouse gesture. The sender-add button
  // is otherwise harmless here and its extra draft is exercised/removed below.
  await evaluate(`(() => {
    window.__pasteSeedResult = new Promise((resolve, reject) => {
      document.getElementById('sender-add').addEventListener('click', () => {
        window.harbor.copySelection('\\n\\n').then(resolve, reject);
      }, { once: true });
    });
  })()`);
  await trustedClick('#sender-add');
  assert.equal(await evaluate(`window.__pasteSeedResult.then(() => true, () => false)`), true,
    'trusted gesture seeds the clipboard through the supported copy bridge');
  await evaluate(`delete window.__pasteSeedResult`);
  await clickText('.menu-label', 'Edit');
  await clickText('.menu-drop button', 'Paste…');
  await waitFor('paste dialog open from Edit menu', () => evaluate(
    `Boolean(document.getElementById('paste-dialog').open)`));
  assert.equal(await evaluate(`document.activeElement.id`), 'paste-send',
    'Paste button is focused instead of the textarea');
  assert.equal(await evaluate(`document.getElementById('paste-tabs').checked === false
    && document.getElementById('paste-tabwidth').value === '4'
    && document.getElementById('paste-eol').checked === true`), true,
    'Paste conversion defaults are preserved');
  assert.equal(await evaluate(`document.getElementById('paste-text').scrollTop === 0
    && document.getElementById('paste-text').scrollLeft === 0
    && document.getElementById('paste-text').selectionStart === 0`), true,
    'paste preview starts at the first line with no selection');
  assert.equal(await evaluate(`(() => {
    const v = document.getElementById('paste-text').value;
    return v.length >= 2 && v.length <= 8 && /^[\\r\\n]+$/.test(v);
  })()`), true,
    'paste preview contains the bounded blank-line fixture');
  assert.equal(await evaluate(`document.getElementById('status').textContent.includes('Pasted')`), false,
    'opening Paste never sends clipboard text by itself');
  await evaluate(`${byId('paste-text')}.value = '\\n'; ${byId('paste-text')}.dispatchEvent(new Event('input'))`);
  await evaluate(`(() => {
    window.__pasteSendClicks = 0;
    window.__pasteSendClickCount = () => { window.__pasteSendClicks += 1; };
    document.getElementById('paste-send').addEventListener('click', window.__pasteSendClickCount);
  })()`);
  try {
    assert.equal(await evaluate(`document.activeElement.id`), 'paste-send',
      'Paste button remains focused immediately before Enter');
    await cdp('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Enter', code: 'Enter', nativeVirtualKeyCode: 13, windowsVirtualKeyCode: 13,
    });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
    await waitFor('paste Enter produces close or validation error', () => evaluate(
      `!document.getElementById('paste-dialog').open || !document.getElementById('paste-error').hidden`));
    const pasteFailure = await evaluate(`document.getElementById('paste-error').hidden
      ? '' : document.getElementById('paste-error').textContent`);
    assert.equal(pasteFailure, '', `Paste Enter validation error: ${pasteFailure}`);
    assert.equal(await evaluate(`Boolean(document.getElementById('paste-dialog').open)`), false,
      'paste dialog closes after Enter activation');
    assert.equal(await evaluate(`window.__pasteSendClicks`), 1,
      'Enter activates the Paste button exactly once');
    await waitFor('single newline paste status', () => evaluate(
      `document.getElementById('status').textContent.startsWith('Pasted 1 char(s)')`));
  } finally {
    await evaluate(`(() => {
      document.getElementById('paste-send')?.removeEventListener('click', window.__pasteSendClickCount);
      delete window.__pasteSendClickCount;
      delete window.__pasteSendClicks;
    })()`);
  }

  // ---- Sender drafts switch and restore without leaking options ----
  assert.equal(await evaluate(`document.querySelectorAll('#sender-drafts .sender-draft').length === 2
    && document.querySelector('#sender-drafts .sender-draft.active')?.textContent === '1'`), true,
    'clipboard seeding click produced the expected second draft');
  await evaluate(`${byId('sender-input')}.value = 'draft-one';`
    + ` ${byId('sender-input')}.dispatchEvent(new Event('input'));`
    + ` ${byId('sender-scope')}.value = 'window'; ${byId('sender-scope')}.dispatchEvent(new Event('change'));`
    + ` ${byId('sender-count')}.value = '2'; ${byId('sender-count')}.dispatchEvent(new Event('input'));`
    + ` ${byId('sender-interval')}.value = '2.50'; ${byId('sender-interval')}.dispatchEvent(new Event('input'));`);
  await trustedClick('#sender-drafts .sender-draft:nth-child(1)');
  assert.equal(await evaluate(`${byId('sender-input')}.value === ${JSON.stringify(schedNever)}
    && ${byId('sender-count')}.value === '1'
    && ${byId('sender-scope')}.value === 'current'`), true,
    'switching back restores the first draft text and timing');
  await trustedClick('#sender-drafts .sender-draft:nth-child(2)');
  assert.equal(await evaluate(`${byId('sender-input')}.value === 'draft-one'
    && ${byId('sender-count')}.value === '2'
    && ${byId('sender-interval')}.value === '2.50'
    && ${byId('sender-scope')}.value === 'window'`), true,
    'switching forward restores the second draft text, scope, and timing');
  await trustedClick('#sender-remove');
  assert.equal(await evaluate(`document.querySelectorAll('#sender-drafts .sender-draft').length === 1
    && document.querySelector('#sender-drafts .sender-draft.active')?.textContent === '0'`), true,
    'removing the added draft returns to draft 0');
  await evaluate(`${byId('sender-input')}.value = '';`
    + ` ${byId('sender-input')}.dispatchEvent(new Event('input'));`
    + ` ${byId('sender-scope')}.value = 'current'; ${byId('sender-scope')}.dispatchEvent(new Event('change'));`
    + ` ${byId('sender-count')}.value = '1'; ${byId('sender-count')}.dispatchEvent(new Event('input'));`
    + ` ${byId('sender-interval')}.value = '1.00'; ${byId('sender-interval')}.dispatchEvent(new Event('input'));`);
  if (await evaluate(`${byId('sender-after-toggle')}.getAttribute('aria-pressed') === 'true'`)) {
    await trustedClick('#sender-after-toggle');
  }
  assert.equal(await evaluate(`${byId('sender-input')}.value === ''
    && ${byId('sender-scope')}.value === 'current'
    && ${byId('sender-count')}.value === '1'
    && ${byId('sender-interval')}.value === '1.00'
    && ${byId('sender-after-toggle')}.getAttribute('aria-pressed') === 'false'`), true,
    'draft smoke leaves no changed text, scope, timing, or active extra draft');

  // Staging Paste Line By Line pins only the draft receiving it. A pin in
  // the first draft must survive staging a separate second draft.
  await clickText('.menu-label', 'Edit');
  await clickText('.menu-drop button', 'Paste…');
  await waitFor('paste dialog open for first staged draft', () => evaluate(
    `Boolean(document.getElementById('paste-dialog').open)`));
  await trustedClick('#paste-lines');
  await waitFor('first staged paste dialog closed', () => evaluate(
    `!document.getElementById('paste-dialog').open`));
  assert.equal(await evaluate(`${byId('sender-scope')}.disabled`), true,
    'first staged paste draft disables target scope');
  await trustedClick('#sender-add');
  assert.equal(await evaluate(`document.querySelectorAll('#sender-drafts .sender-draft').length === 2
    && document.querySelector('#sender-drafts .sender-draft.active')?.textContent === '1'`), true,
    'second draft added for independent paste staging');
  await clickText('.menu-label', 'Edit');
  await clickText('.menu-drop button', 'Paste…');
  await waitFor('paste dialog open for second staged draft', () => evaluate(
    `Boolean(document.getElementById('paste-dialog').open)`));
  await trustedClick('#paste-lines');
  await waitFor('second staged paste dialog closed', () => evaluate(
    `!document.getElementById('paste-dialog').open`));
  await trustedClick('#sender-drafts .sender-draft:nth-child(1)');
  assert.equal(await evaluate(`${byId('sender-scope')}.disabled
    && ${byId('sender-target')}.textContent.includes('(staged)')`), true,
    'first draft keeps its staged pin after staging another draft');
  await trustedClick('#sender-drafts .sender-draft:nth-child(2)');
  await trustedClick('#sender-remove');
  await trustedClick('#sender-clear');
  assert.equal(await evaluate(`document.querySelectorAll('#sender-drafts .sender-draft').length === 1
    && ${byId('sender-input')}.value === ''
    && !${byId('sender-scope')}.disabled`), true,
    'staged draft smoke removes the extra draft and clears the first pin');

  // ---- Serial New Session layout: device+baud on Session, tree leaves ----
  // The Serial page must match the reference chrome: device row with a
  // refresh icon on the Session page, a Serial tree with Protocol and
  // X/Y/Z Modem leaves, and a modem leaf gated by the framing fields.
  await evaluate(`(() => {
    document.getElementById('btn-ctx-new').click();
    document.querySelector('input[name="proto"][value="serial"]').click();
  })()`);
  await waitFor('serial session page rendered', () => evaluate(`(() => {
    const dev = document.querySelector('.field[data-for="device"]');
    return document.getElementById('modal-overlay').open && dev && !dev.hidden
      && !document.querySelector('.field[data-for="baud"]').hidden
      && document.getElementById('device').getClientRects().length > 0
      && document.getElementById('baud').getClientRects().length > 0;
  })()`));
  assert.equal(await evaluate(`(() => {
    const tree = document.getElementById('ns-serial-tree');
    const leaves = [...tree.querySelectorAll('.ns-navbtn')].map((b) => b.textContent.trim());
    return !tree.hidden && leaves.includes('Protocol') && leaves.includes('X/Y/Z Modem');
  })()`), true, 'Serial tree shows Protocol and X/Y/Z Modem leaves');
  assert.equal(await evaluate(`(() => {
    const page = document.querySelector('.ns-page[data-nspage="session"]');
    const active = document.querySelector('.ns-navbtn.active');
    return page.classList.contains('active') && active?.dataset.nspage === 'session';
  })()`), true, 'selecting Serial stays on the Session page');
  const modemLeaf = `document.querySelector('.ns-navbtn[data-nspage="serialmodem"]')`;
  await evaluate(`(() => {
    document.querySelector('.ns-navbtn[data-nspage="serialproto"]').click();
  })()`);
  await waitFor('serial protocol page active', () => evaluate(
    `document.querySelector('.ns-page[data-nspage="serialproto"]').classList.contains('active')`));
  assert.equal(await evaluate(`!${modemLeaf}.disabled`), true,
    'X/Y/Z Modem leaf is enabled at 8-N-1 no flow');
  await evaluate(`(() => { const s = document.getElementById('ser-flow'); s.value = 'software'; s.dispatchEvent(new Event('change')); })()`);
  assert.equal(await evaluate(`${modemLeaf}.disabled`), true,
    'XON/XOFF flow control disables the X/Y/Z Modem leaf');
  assert.match(await evaluate(`document.getElementById('serial-framing').textContent`),
    /8-N-1/, 'framing summary tracks the current line settings');
  await evaluate(`(() => { const s = document.getElementById('ser-flow'); s.value = 'none'; s.dispatchEvent(new Event('change')); })()`);
  assert.equal(await evaluate(`!${modemLeaf}.disabled`), true);
  await evaluate(`(() => {
    document.querySelector('.ns-navbtn[data-nspage="serialmodem"]').click();
  })()`);
  await waitFor('serial modem page active', () => evaluate(
    `document.querySelector('.ns-page[data-nspage="serialmodem"]').classList.contains('active')`));
  assert.equal(await evaluate(`!document.getElementById('serial-modem-note').hidden
    && document.getElementById('serial-modem-deny').hidden`), true,
    'eligible line shows the modem availability note');
  await evaluate(`document.getElementById('btn-modal-cancel').click()`);
  await waitFor('serial dialog closed', () => evaluate(`!document.getElementById('modal-overlay').open`));

  // ---- Agent dock: CLI auto-discovery propose → Show terminal → approve ----
  // The second center tab is still focused; proposals for the first tab
  // must write only there. The marker is built at runtime from split
  // parts so only a real PTY write can emit the exact output line.
  const agentCmd = process.platform === 'win32'
    ? `Write-Output ('agent' + '_ok')`
    : `printf '%s%s\\n' 'agent' '_ok'`;
  await evaluate(`${byId('dock-tab-agent')}.click()`);
  await waitFor('agent dock visible', () => evaluate(
    `!document.getElementById('agent-box').hidden`));
  await waitFor('agent bridge starts enabled', () => evaluate(
    `document.getElementById('agent-toggle').getAttribute('aria-checked') === 'true'`), 15000);
  const agentIdle = () => evaluate(`document.getElementById('agent-pending').hidden
    && !document.getElementById('agent-history') && !document.getElementById('agent-msg').textContent`);
  assert.equal(await agentIdle(), true, 'idle panel shows no instructions, pending rows or history');
  const agentState = await evaluate(`window.harbor.agentState()`);
  const { cliPath, connectionFile: connFile } = agentState;
  assert.ok(connFile && cliPath, 'agent state exposes cliPath + connection file');
  assert.equal(Object.hasOwn(agentState, 'history') || Object.hasOwn(agentState, 'auditPath'), false);
  // Auto-discovery: no --connection — the isolated HOME registry finds
  // exactly this one bridge.
  const agentCli = (...args) => execFileP(process.execPath, [cliPath, ...args], { env: agentEnv })
    .then(({ stdout }) => JSON.parse(stdout));
  const sessionFromCli = async (sessionId) => (await agentCli('list')).sessions
    .find((session) => session.id === sessionId);
  const listRes = await agentCli('list');
  assert.equal(listRes.ok, true);
  assert.ok(listRes.sessions.length >= 2, 'CLI list exposes the local tabs');
  const listIds = new Set(listRes.sessions.map((s) => s.id));
  assert.equal(listIds.size, listRes.sessions.length, 'session ids are distinct');
  assert.ok(listRes.sessions.some((s) => s.canPropose), 'at least one session can receive proposals');
  // Propose to the split-secondary (non-active) pane — the pinned
  // session, never whatever happens to be focused later.
  const chosenId = await evaluate(
    `document.querySelector('#terminal-area .pane.split-secondary')?.dataset.sessionId`);
  assert.ok(chosenId && listIds.has(chosenId), 'split pane is a CLI-listed session');
  const prop = await agentCli('propose', chosenId, '--command', agentCmd);
  assert.equal(prop.ok, true);
  assert.equal(prop.status, 'pending');
  await waitFor('pending proposal card', () => evaluate(
    `Boolean(document.querySelector('#agent-pending .agent-cmd'))`), 15000);
  assert.equal(await evaluate(`document.querySelector('#agent-pending .agent-cmd').textContent`),
    agentCmd, 'pending card shows the exact command verbatim');
  const chosenPaneSelector = `.pane[data-session-id=${JSON.stringify(chosenId)}]`;
  const targetAgentBanner = `${chosenPaneSelector} .agent-sent-banner`;
  const targetAgentCommand = `${targetAgentBanner} .agent-sent-command`;
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(targetAgentBanner)})?.hidden`),
    true, 'pending proposal does not show an Agent sent banner');
  // Approve stays disabled until the user shows the pinned terminal.
  assert.equal(await evaluate(`document.querySelector('#agent-pending .agent-approve').disabled`),
    true, 'approve is disabled before Show terminal');
  assert.equal(await evaluate(
    `[...document.querySelectorAll('.xterm-rows > div')]
      .some(row => row.textContent.trim() === 'agent_ok')`),
    false, 'a proposed command never types before approval');
  await trustedClick('#agent-pending .agent-select');
  await waitFor('pinned terminal focused by Show terminal', () => evaluate(
    `document.querySelector('#terminal-area .pane.active')?.dataset.sessionId === ${JSON.stringify(chosenId)}`));
  await waitFor('approve enabled after Show terminal', () => evaluate(
    `!document.querySelector('#agent-pending .agent-approve').disabled`));
  // Deliberately refocus the other tab before approving — the write must
  // still land on the pinned session only.
  const otherTab = `document.querySelector('#tabs .tab-item:not([data-sid=${JSON.stringify(chosenId)}]) .tab')`;
  await evaluate(`${otherTab}?.click()`);
  await waitFor('other tab refocused', () => evaluate(
    `document.querySelector('#terminal-area .pane.active')?.dataset.sessionId !== ${JSON.stringify(chosenId)}`));
  await trustedClick('#agent-pending .agent-approve');
  await waitFor('approved proposal leaves the pending list', () => evaluate(
    `!document.querySelector('#agent-pending .agent-cmd')`), 15000);
  const agentRowText = (scope) => `[...document.querySelectorAll(${JSON.stringify(scope)})]
      .map(row => row.textContent.trim()).includes('agent_ok')`;
  const targetAgentOutput = agentRowText(`${chosenPaneSelector} .xterm-rows > div`);
  await waitFor('sent banner and output on the pinned session', () => evaluate(`(() => {
    const banner = document.querySelector(${JSON.stringify(targetAgentBanner)});
    return Boolean(banner && !banner.hidden && banner.getClientRects().length
      && banner.querySelector('.agent-sent-command')?.textContent === ${JSON.stringify(agentCmd)}
      && (${targetAgentOutput}));
  })()`), 20000);
  assert.equal(await evaluate(`[...document.querySelectorAll(${JSON.stringify(
    `#terminal-area .pane:not([data-session-id=${JSON.stringify(chosenId)}]) .agent-sent-banner`
  )})].some(banner => !banner.hidden && banner.getClientRects().length)`), false,
  'sent banner must not appear in another center pane');
  assert.equal(await evaluate(`[...document.querySelectorAll('#bottom-area .agent-sent-banner')]
    .some(banner => !banner.hidden && banner.getClientRects().length)`), false,
  'sent banner must not appear in the bottom pane');
  assert.equal(await evaluate(agentRowText(
    `#terminal-area .pane:not([data-session-id=${JSON.stringify(chosenId)}]) .xterm-rows > div`)), false,
    'approved line must not land on the other center pane');
  assert.equal(await evaluate(agentRowText('#bottom-area .xterm-rows > div')), false,
    'approved line must not land on the bottom shell');
  const st = await agentCli('status', prop.id);
  assert.equal(st.status, 'sent');
  await waitFor('idle Agent panel after delivery', agentIdle);
  await assert.rejects(stat(path.join(profile, 'agent-audit.v1.jsonl')), { code: 'ENOENT' });
  // Focus the exact receiver and verify the approved line went through the
  // same Outline as typed commands, not a separate Agent history.
  await evaluate(`document.querySelector('#tabs .tab-item[data-sid=${JSON.stringify(chosenId)}] .tab').click()`);
  await evaluate(`${byId('dock-tab-outline')}.click()`);
  const outlineHasAgentCmd = (s) => evaluate(`[...document.querySelectorAll('#outline-body li')]
    .some(li => li.textContent === ${JSON.stringify(s)} && li.querySelector('.outline-dsh'))`);
  await waitFor('full approved line in the pinned terminal Outline', () => outlineHasAgentCmd(agentCmd));
  await evaluate(`${otherTab}?.click()`);
  assert.equal(await outlineHasAgentCmd(agentCmd), false, 'approved command stays isolated to its terminal');
  await evaluate(`${byId('dock-tab-agent')}.click()`);
  // Reject path: a second proposal is discarded without any PTY write.
  const prop2 = await agentCli('propose', chosenId, '--command',
    process.platform === 'win32' ? `Write-Output ('__harbor_' + 'agent_no__')`
      : `printf '%s%s\\n' '__harbor_' 'agent_no__'`);
  assert.equal(prop2.ok, true);
  await waitFor('second pending proposal card', () => evaluate(
    `Boolean(document.querySelector('#agent-pending .agent-cmd'))`), 15000);
  await trustedClick('#agent-pending .agent-select');
  await waitFor('second pinned terminal shown', () => evaluate(
    `!document.querySelector('#agent-pending .agent-approve').disabled`));
  await trustedClick('#agent-pending .agent-reject');
  await waitFor('rejected proposal leaves the pending list', () => evaluate(
    `!document.querySelector('#agent-pending .agent-cmd')`), 15000);
  const st2 = await agentCli('status', prop2.id);
  assert.equal(st2.status, 'rejected');
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(targetAgentCommand)})?.textContent`),
    agentCmd, 'rejected proposal does not replace the prior sent banner');
  await sleep(300);
  assert.equal(await evaluate(
    `[...document.querySelectorAll('.xterm-rows > div')]
      .some(row => row.textContent.trim() === '__harbor_agent_no__')`),
    false, 'rejected proposal must never type');
  // ---- PowerShell takeover: terminal input plus bounded command output ----
  // The default bottom shell on Windows resolves to fixed-path Windows
  // PowerShell. Input control (`exec`) writes to the interactive pane;
  // output control (`run`) uses the separate PowerShell executor and
  // returns stdout/stderr without reading the screen.
  if (process.platform === 'win32') {
    await evaluate(`${byId('dock-tab-shell')}.click()`);
    await waitFor('bottom shell view visible for PowerShell takeover', () => evaluate(
      `!document.getElementById('bottom-shell-view').hidden`));
    const psId = await evaluate(
      `document.querySelector('#bottom-area .pane[data-session-id]')?.dataset.sessionId`);
    assert.ok(psId && listIds.has(psId), 'bottom PowerShell pane is a CLI-listed session');
    const psPaneSelector = `.pane[data-session-id=${JSON.stringify(psId)}]`;
    await evaluate(`document.querySelector('#bottom-tabs .tab')?.click()`);
    await waitFor('bottom PowerShell pane active for takeover', () => evaluate(
      `document.querySelector('#bottom-area .pane.active')?.dataset.sessionId === ${JSON.stringify(psId)}`));
    assert.equal(await evaluate(`!document.getElementById('btn-bottom-takeover').hidden
      && !document.getElementById('bottom-takeover').hidden`), true,
      'bottom PowerShell pane shows takeover controls');
    assert.equal((await sessionFromCli(psId))?.takeover, false);
    await trustedClick('#btn-bottom-takeover');
    await waitFor('PowerShell takeover active', async () =>
      (await sessionFromCli(psId))?.takeover === true);
    const psRow = await sessionFromCli(psId);
    assert.equal(psRow.canExec, true, 'PowerShell takeover accepts direct input');
    assert.equal(psRow.canRun, true, 'PowerShell takeover accepts result execution');
    assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(`${psPaneSelector} .agent-result-view`)}))`),
      true, 'PowerShell pane has an Agent result view');
    await evaluate(`(() => {
      window.__psResultProbe = [];
      window.__psResultProbeOff = window.harbor.onAgentResult(${JSON.stringify('__ps_id__')}, (payload) => {
        window.__psResultProbe.push(JSON.parse(JSON.stringify(payload)));
      });
    })()`.replace('__ps_id__', psId));

    const inputCmd = `Write-Output ('ps' + '_in_ok')`;
    const sent = await agentCli('exec', psId, '--command', inputCmd);
    assert.deepEqual(sent, { ok: true, sessionId: psId, status: 'sent' });
    await waitFor('PowerShell direct input reached the interactive pane', () => evaluate(
      `[...document.querySelectorAll(${JSON.stringify(`${psPaneSelector} .xterm-rows > div`)})]
        .some(row => row.textContent.trim() === 'ps_in_ok')`));

    const outputCmd = `Write-Output ('ps' + '_out_ok'); [Console]::Error.WriteLine(('ps' + '_err_ok'))`;
    const runResult = await agentCli('run', psId, '--command', outputCmd);
    assert.equal(runResult.ok, true);
    assert.equal(runResult.status, 'completed');
    assert.equal(runResult.result.exitCode, 0);
    assert.match(runResult.result.stdout, /ps_out_ok/);
    assert.match(runResult.result.stderr, /ps_err_ok/);
    assert.doesNotMatch(runResult.result.stderr, /CLIXML|Preparing modules/,
      'PowerShell stderr stays readable on a fresh profile');
    try {
      await waitFor('PowerShell run output is visible in its pane', () => evaluate(`(() => {
        const rows = [...document.querySelectorAll(${JSON.stringify(`${psPaneSelector} .xterm-rows > div`)})]
          .map(row => row.textContent).join(' ');
        const view = document.querySelector(${JSON.stringify(`${psPaneSelector} .agent-result-view`)});
        return rows.includes('ps_out_ok') && rows.includes('ps_err_ok')
          && Boolean(view && !view.hidden && view.textContent.includes('ps_out_ok'));
      })()`), 15000);
    } catch (err) {
      const diag = await evaluate(`JSON.stringify({
        events: window.__psResultProbe || null,
        rows: [...document.querySelectorAll(${JSON.stringify(`${psPaneSelector} .xterm-rows > div`)})]
          .map(row => row.textContent).slice(-30),
        view: (() => {
          const v = document.querySelector(${JSON.stringify(`${psPaneSelector} .agent-result-view`)});
          return v ? { hidden: v.hidden, text: v.textContent, open: v.open } : null;
        })(),
        paneActive: document.querySelector(${JSON.stringify(psPaneSelector)})?.className || null,
        bottomHidden: document.getElementById('bottom-shell-view').hidden,
      })`).catch((diagErr) => `diagnostic failed: ${diagErr.message}`);
      throw new Error(`${err.message}; PowerShell result diagnostic ${diag}`);
    } finally {
      await evaluate(`(() => {
        try { window.__psResultProbeOff?.(); } catch { /* noop */ }
        delete window.__psResultProbeOff;
        delete window.__psResultProbe;
      })()`).catch(() => {});
    }

    await trustedClick('#btn-bottom-takeover');
    await waitFor('PowerShell takeover stopped', async () =>
      (await sessionFromCli(psId))?.takeover === false);
    const deniedRun = await agentCli('run', psId, '--command', 'Write-Output denied')
      .then(() => null, (err) => {
        try { return JSON.parse(err.stdout || '{}'); } catch { return null; }
      });
    assert.equal(deniedRun?.ok, false, 'stopped PowerShell takeover rejects further result execution');
  }

  // Disabling stops auto-discovery and revokes the stale descriptor.
  await trustedClick('#agent-toggle');
  await waitFor('agent bridge disabled', () => evaluate(
    `document.getElementById('agent-toggle').getAttribute('aria-checked') === 'false'`), 15000);
  const deadAuto = await execFileP(process.execPath, [cliPath, 'list'], { env: agentEnv })
    .then(() => null, (err) => err);
  assert.ok(deadAuto, 'auto-discovery must fail after disable');
  const deadExplicit = await execFileP(process.execPath,
    [cliPath, '--connection', connFile, 'list'], { env: agentEnv })
    .then(() => null, (err) => err);
  assert.ok(deadExplicit, 'stale descriptor must fail after disable');
  assert.equal(await agentIdle(), true, 'no Agent history remains after disabling');
  await capture('agent-dock');

  // ---- Quick Commands: manager + scoped bar send ----
  await evaluate(`${byId('dock-tab-shell')}.click()`);
  await evaluate(`(() => {
    document.getElementById('qb-options').open = true;
    document.getElementById('qb-gear').click();
  })()`);
  await waitFor('manager open', () => evaluate(`Boolean(document.getElementById('qb-manager').open)`));
  // A modal dialog blocks zoom the same way a text field does.
  await keyEv('=', 'Equal', mod);
  await sleep(150);
  assert.deepEqual(await fontSizes(), originalFonts, 'open manager blocks zoom');
  // Author one literal-enter command in the default 'Quick' group.
  await evaluate(`${byId('qbm-add')}.click()`);
  await evaluate(`${byId('qbm-label')}.value = 'Fixture command'; ${byId('qbm-label')}.dispatchEvent(new Event('input'))`);
  await evaluate(`${byId('qbm-type')}.value = 'literal-enter'; ${byId('qbm-type')}.dispatchEvent(new Event('change'))`);
  const marker = process.platform === 'win32'
    ? `Write-Output ('__harbor_' + 'quick_ok__')`
    : `printf '%s%s\\n' '__harbor_' 'quick_ok__'`;
  await evaluate(`${byId('qbm-text')}.value = ${JSON.stringify(marker)}; ${byId('qbm-text')}.dispatchEvent(new Event('input'))`);
  await capture('quick-commands');
  await evaluate(`${byId('qbm-ok')}.click()`);
  await waitFor('manager closed', () => evaluate(`!document.getElementById('qb-manager').open`));
  await waitFor('command button on the bar', () => evaluate(
    `[...document.querySelectorAll('#qb-buttons .qb-cmd')].some(b => b.textContent.includes('Fixture command'))`));
  // Select the bottom shell through its real tab handler: focus() alone can
  // be a no-op if the textarea was already focused while the Sender target
  // changed underneath it.
  const chooseBottomShell = `document.querySelector('#bottom-tabs .tab')?.click()`;
  await evaluate(chooseBottomShell);
  await evaluate(`[...document.querySelectorAll('#qb-buttons .qb-cmd')].find(b => b.textContent.includes('Fixture command')).click()`);
  await sleep(120);
  assert.equal(await evaluate(`Boolean(document.getElementById('prompt-dialog').open)`),
    false, 'Quick Bar Enter sends do not open a confirmation dialog');
  try {
    await waitFor('quick output in bottom shell', () => evaluate(
      `[...document.querySelectorAll('#bottom-area .xterm-rows > div')]
        .some(row => row.textContent.trim() === '__harbor_quick_ok__')`), 40000);
  } catch (err) {
    const diag = await evaluate(`JSON.stringify({
      target: document.getElementById('sender-target')?.textContent || '',
      status: document.getElementById('status')?.textContent || '',
      promptOpen: Boolean(document.getElementById('prompt-dialog').open),
      bottom: [...document.querySelectorAll('#bottom-area .xterm-rows > div')].map(r => r.textContent).slice(-8),
      center: [...document.querySelectorAll('#terminal-area .xterm-rows > div')].map(r => r.textContent).slice(-8),
    })`);
    throw new Error(`${err.message}; quick-bar diagnostic ${diag}`);
  }
  assert.equal(await evaluate(
    `[...document.querySelectorAll('#terminal-area .xterm-rows > div')]
      .some(row => row.textContent.trim() === '__harbor_quick_ok__')`),
    false, 'never leaks to center panes');
  await capture('quick-bar');

  // Cleanup: close created center tabs; Enter on each grip resets its dock.
  await evaluate(`(() => {
    for (const b of document.querySelectorAll('#tabs li .close')) b.click();
  })()`);
  const pressEnter = async () => {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  };
  for (const [id, prop] of [['resize-left', '--dock-left-px'],
      ['resize-left-split', '--dock-lower-px'], ['resize-bottom', '--dock-bottom-px']]) {
    await evaluate(`${byId(id)}.focus()`);
    await pressEnter();
    await waitFor(`${id} reset`, () => evaluate(
      `!document.getElementById('workbench-stack').style.getPropertyValue('${prop}')`));
  }
  assert.equal(await evaluate(`localStorage.getItem('harbor.dock-sizes.v1')`), '{}',
    'all dock size overrides cleared');
  assert.equal(await evaluate(`window.__harborSessionStoreFlush()`), true,
    'automatic Session metadata writes settle before readability checks');
  const savedProfiles = await evaluate(`window.harbor.readSessionStore().then((s) => s.profiles)`);
  assert.ok(Object.values(savedProfiles).some((prof) => prof.protocol === 'local'),
    'center local sessions remain saved after their tabs close');
  assert.ok(await evaluate(`document.querySelectorAll('#session-list .sess-load').length > 0`),
    'saved Session rows remain after center-tab cleanup');
  assert.equal(await evaluate(`document.querySelector('#session-list li.quiet') === null`), true,
    'populated Session state has no empty placeholder');
  await smokeReadableChrome({ cdp, evaluate, waitFor, capture });

  const filterInput = 'document.getElementById("session-filter")';
  const originalFilter = await evaluate(`${filterInput}.value`);
  const savedStoreBeforeFilter = await evaluate(
    `window.harbor.readSessionStore().then((s) => JSON.stringify(s))`);
  try {
    await evaluate(`(() => {
      const input = ${filterInput};
      input.value = '__harbor_smoke_no_matching_saved_session__';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('empty filtered Session list', () => evaluate(
      `Boolean(document.querySelector('#session-list li.quiet')) &&
        document.querySelectorAll('#session-list .sess-load').length === 0`));
    assert.equal(await evaluate(`window.harbor.readSessionStore().then((s) => JSON.stringify(s))`),
      savedStoreBeforeFilter, 'filtering does not change persisted sessions');
    await smokeReadableChrome({
      cdp, evaluate, waitFor,
      capture: async (name) => capture(`${name}-sessions-filtered`),
    });
    assert.equal(await evaluate(`window.harbor.readSessionStore().then((s) => JSON.stringify(s))`),
      savedStoreBeforeFilter, 'empty-state readability checks do not change persisted sessions');
  } finally {
    await evaluate(`(() => {
      const input = ${filterInput};
      input.value = ${JSON.stringify(originalFilter)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('Session filter restored', () => evaluate(
      `${filterInput}.value === ${JSON.stringify(originalFilter)}`));
  }
}

// Readable-chrome regression: real bounds/clickability/text checks at the
// reference and compact viewports, incl. complete Shell rows and footer
// separation.
export async function smokeReadableChrome({ cdp, evaluate, waitFor, capture }) {
  const toggleTransfer = `(() => {
    const view = [...document.querySelectorAll('.menu-label')].find(b => b.textContent === 'View');
    view.click();
    [...view.parentElement.querySelectorAll('.menu-drop button')].find(b => b.textContent === 'Transfer').click();
  })()`;
  const transferHidden = () => evaluate(`document.getElementById('transfer-dock').hidden`);
  assert.equal(await transferHidden(), true);
  try {
    for (const [width, height] of [[1024, 566], [640, 400], [640, 360]]) {
      if (width === 640 && await transferHidden()) await evaluate(toggleTransfer);
      await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await waitFor(`viewport ${width}x${height}`, () => evaluate(`innerWidth === ${width} && innerHeight === ${height}`));
      let issues;
      try {
        await waitFor(`readable workbench at ${width}x${height}`, async () => {
          issues = await evaluate(`(() => {
            const el = (s) => document.querySelector(s);
            const rect = (s) => el(s).getBoundingClientRect();
            const out = [];
            const compact = innerHeight <= 480;
            const outlineFooter = el('#outline-box .outline-footer');
            const outlineOptions = el('#outline-options');
            if (compact) {
              if (getComputedStyle(outlineFooter).display !== 'none' ||
                  getComputedStyle(outlineOptions).display === 'none') {
                out.push('compact Outline options/footer visibility is incorrect');
              }
            } else if (getComputedStyle(outlineFooter).display === 'none' ||
                getComputedStyle(outlineOptions).display !== 'none') {
              out.push('full-size Outline footer/options visibility is incorrect');
            }
            const bar = rect('#quickbar');
            const footer = rect('.status-strip');
            const previous = rect(el('#transfer-dock').hidden ? '#dock-bottom' : '#transfer-dock');
            if (bar.height < 30 || previous.bottom > bar.top + 1 || bar.bottom > footer.top + 1 ||
                Math.abs(footer.bottom - innerHeight) > 1) out.push('Shell/Transfer, Quick Bar and footer overlap or leave the viewport');
            if (rect('.menubar-tools').right > innerWidth + 1) out.push('menubar tools leave the viewport');
            const start = rect('#btn-empty-new');
            const center = rect('#terminal-area');
            if (start.top < center.top || start.bottom > center.bottom ||
                !el('#btn-empty-new').contains(document.elementFromPoint(start.x + start.width / 2, start.y + start.height / 2))) {
              out.push('New Session button overflows the empty terminal or is occluded');
            }
            for (const [selector, container] of [
              ['.menu-label', '.menubar'], ['#bottom-tabs .tab', '#bottom-shell-view .tab-bar'],
              ['#qb-options > summary', '#quickbar'], ['#qb-buttons .qb-cmd', '#quickbar'],
              ['#status', '.status-strip'], ['#st-clock', '.status-strip'],
            ]) {
              const node = el(selector);
              if (!node) { out.push(selector + ' is missing'); continue; }
              const parent = el(container);
              const edge = parent.getBoundingClientRect();
              const range = document.createRange();
              range.selectNodeContents(node);
              const text = range.getBoundingClientRect();
              if (parseFloat(getComputedStyle(node).fontSize) < 13 || text.height <= 0 ||
                  text.top < edge.top - 1 || text.bottom > edge.bottom + 1 ||
                  text.left < edge.left - 1 || text.right > edge.left + parent.clientLeft + parent.clientWidth + 1) {
                out.push(selector + ' text is too small or clipped');
              }
            }
            for (const [tab, selector, container, action] of [
              ['dock-tab-explorer', '#explorer-list li.quiet', '#explorer-list', '#explorer-gear'],
              ['dock-tab-session',
                '#session-list li.quiet, #session-list .sess-load span:last-child',
                '#session-list', '#btn-new-session-dock'],
              ['dock-tab-outline', '#outline-body .quiet, #outline-body li', '#outline-body', '#btn-bookmark'],
            ]) {
              document.getElementById(tab).click();
              const node = el(selector);
              if (!node) { out.push(selector + ' is missing'); continue; }
              // Saved rows can follow group headings in scrollable lists.
              node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
              const parent = el(container);
              const edge = parent.getBoundingClientRect();
              const range = document.createRange();
              range.selectNodeContents(node);
              const text = range.getBoundingClientRect();
              // Long command rows intentionally ellipsize horizontally in a
              // narrow dock; readability regression coverage here is font
              // size and vertical clipping, not full-width visibility.
              if (parseFloat(getComputedStyle(node).fontSize) < 13 || text.height <= 0 ||
                  text.top < edge.top - 1 || text.bottom > edge.bottom + 1) {
                out.push(selector + ' text is too small or clipped' +
                  ' (fs=' + getComputedStyle(node).fontSize +
                  ' text=' + Math.round(text.top) + '-' + Math.round(text.bottom) +
                  ' edge=' + Math.round(edge.top) + '-' + Math.round(edge.bottom) + ')');
              }
              const button = node.closest('.sess-load');
              if (button) {
                const b = button.getBoundingClientRect();
                if (!button.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2))) {
                  out.push('saved Session row is not hit-testable while ' + tab + ' is active');
                }
              }
              // Pane heads are hidden in compact viewports; the section
              // actions live beside their filter inputs and must stay usable.
              const btn = el(action);
              if (btn) {
                const b = btn.getBoundingClientRect();
                if (!btn.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))) {
                  out.push(action + ' is not hit-testable while ' + tab + ' is active');
                }
              } else out.push(action + ' is missing');
              if (tab === 'dock-tab-outline' && innerHeight <= 480) {
                const options = el('#outline-options');
                const r = options.getBoundingClientRect();
                if (!options.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) {
                  out.push('#outline-options is not hit-testable in compact Outline');
                }
              }
            }
            const lock = rect('#st-lock');
            if (!el('#st-lock').contains(document.elementFromPoint(lock.x + lock.width / 2, lock.y + lock.height / 2))) {
              out.push('screen lock button is occluded');
            }
            const rows = rect('#bottom-area .pane.active .xterm-rows');
            if (rows.height <= 0 || rows.bottom > rect('#bottom-area').bottom + 1) out.push('bottom Shell rows are clipped');
            return out;
          })()`);
          return issues.length === 0;
        }, 5000);
      } catch (err) {
        const layout = await evaluate(`(() => {
          const h = (s) => { const n = document.querySelector(s);
            return n ? Math.round(n.getBoundingClientRect().height) : -1; };
          return JSON.stringify({ body: document.body.className, ih: innerHeight,
            dockLeft: h('#dock-left'), upper: h('#dock-left-upper'), lower: h('#dock-left-lower'),
            bottom: h('#dock-bottom'), transfer: h('#transfer-dock'), transferHidden: document.getElementById('transfer-dock').hidden,
            quickbar: h('#quickbar'), footer: h('.status-strip'), menubar: h('.menubar') });
        })()`);
        throw new Error(err.message + ': ' + (issues ?? []).join('; ') + ' | layout ' + layout);
      }
      await capture(`readable-workbench-${width}x${height}`);
    }
    assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem('harbor.dock-tabs.v1'))`),
      { left: 'explorer', right: 'outline' }, 'lower panel selection persists with Explorer above');
  } finally {
    await cdp('Emulation.clearDeviceMetricsOverride');
    if (!await transferHidden()) await evaluate(toggleTransfer);
  }
}
