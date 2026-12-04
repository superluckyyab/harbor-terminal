// Workbench smoke: real trusted-input dock edge resizes (all three grips,
// pointer + keyboard + reset, persistence), font zoom shortcuts across
// panes, and the Quick Commands manager + Quick Bar send path against the
// bottom local shell. Runs on the packaged app via CDP.

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

export async function smokeWorkbench({ cdp, evaluate, waitFor, capture }) {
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

  // ---- three edge resizes ----
  const lw0 = await width('#dock-left');
  await drag('#resize-left', 40, 0);
  await waitFor('left dock grew', async () => (await width('#dock-left')) > lw0 + 20);
  const rw0 = await width('#dock-right');
  await drag('#resize-right', -40, 0); // dragging left grows the right dock
  await waitFor('right dock grew', async () => (await width('#dock-right')) > rw0 + 20);
  const bh0 = await height('#dock-bottom');
  await drag('#resize-bottom', 0, -40); // dragging up grows the bottom dock
  await waitFor('bottom dock grew', async () => (await height('#dock-bottom')) > bh0 + 20);
  const stored = await evaluate(`JSON.parse(localStorage.getItem('harbor.dock-sizes.v1'))`);
  assert.ok(stored.left > 0 && stored.right > 0 && stored.bottom > 0, 'dock sizes persisted');
  // Keyboard Enter resets the focused separator.
  await evaluate(`${byId('resize-left')}.focus()`);
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  await waitFor('left dock reset', () => evaluate(
    `!document.getElementById('workbench-stack').style.getPropertyValue('--dock-left-px')`));
  // Center must remain usable throughout.
  assert.ok((await width('#center')) > 200, 'center stays wide enough');

  // ---- two local sessions + split, font zoom ----
  const openLocal = async () => {
    await evaluate(`(() => {
      document.getElementById('btn-new-tab').click();
      document.querySelector('input[name="proto"][value="local"]').click();
      document.getElementById('connect-form').requestSubmit();
    })()`);
  };
  await openLocal();
  await waitFor('first local tab live', () => evaluate(
    `document.querySelectorAll('#terminal-area .pane .xterm').length >= 1`));
  await openLocal();
  await waitFor('second local tab live', () => evaluate(
    `document.querySelectorAll('#tabs .tab').length >= 2`));
  await evaluate(`${byId('btn-split')}.click()`);
  await waitFor('split panes', () => evaluate(
    `document.querySelectorAll('#terminal-area .pane .xterm').length >= 2`));
  const fontSizes = () => evaluate(
    `[...document.querySelectorAll('.xterm-rows')].map(e => getComputedStyle(e).fontSize)`);
  const keyEv = async (k, code, mods) => {
    await cdp('Input.dispatchKeyEvent', {
      type: 'keyDown', key: k, code, modifiers: mods,
      windowsVirtualKeyCode: k === '=' ? 187 : k === '-' ? 189 : 48 });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code });
  };
  // Exactly two rendered center panes before font assertions.
  assert.equal(await evaluate(
    `document.querySelectorAll('#terminal-area .pane.active .xterm, #terminal-area .pane.split-secondary .xterm').length`),
    2, 'active + split-secondary center panes');
  const mod = process.platform === 'darwin' ? 4 : 2; // meta / ctrl
  const originalFonts = await fontSizes();
  assert.equal(originalFonts.length, 3, 'active + split + bottom xterm rows');
  await keyEv('=', 'Equal', mod);
  await waitFor('font grew to 10px', async () => (await fontSizes()).every((f) => f === '10px'));
  await keyEv('-', 'Minus', mod);
  await waitFor('font shrank back to 9px', async () => (await fontSizes()).every((f) => f === '9px'));
  await keyEv('=', 'Equal', mod);
  await keyEv('0', 'Digit0', mod);
  await waitFor('font reset to 9px', async () => (await fontSizes()).every((f) => f === '9px'));
  // No zoom while a real editor input has focus.
  await evaluate(`${byId('explorer-filter')}.focus()`);
  await keyEv('=', 'Equal', mod);
  await sleep(200);
  assert.deepEqual(await fontSizes(), originalFonts, 'filter input blocks zoom');
  await evaluate(`${byId('explorer-filter')}.blur()`);

  // ---- Quick Commands: manager + scoped bar send ----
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
  // changed underneath it. literal-enter needs the review prompt.
  const chooseBottomShell = `document.querySelector('#bottom-tabs .tab')?.click()`;
  await evaluate(chooseBottomShell);
  await evaluate(`[...document.querySelectorAll('#qb-buttons .qb-cmd')].find(b => b.textContent.includes('Fixture command')).click()`);
  await waitFor('send review prompt', () => evaluate(`Boolean(document.getElementById('prompt-dialog').open)`));
  await trustedClick('#prompt-cancel'); // canceled once — nothing sent
  await waitFor('prompt closed', () => evaluate(`!document.getElementById('prompt-dialog').open`));
  await sleep(120); // let the native close event/listener teardown finish before reusing the modal
  assert.equal(await evaluate(
    `[...document.querySelectorAll('#bottom-area .xterm-rows > div')]
      .some(row => row.textContent.trim() === '__harbor_quick_ok__')`),
    false, 'canceled review sends nothing');
  await evaluate(chooseBottomShell);
  await evaluate(`[...document.querySelectorAll('#qb-buttons .qb-cmd')].find(b => b.textContent.includes('Fixture command')).click()`);
  await waitFor('send review prompt 2', () => evaluate(`Boolean(document.getElementById('prompt-dialog').open)`));
  await trustedClick('#prompt-ok');
  await waitFor('send review prompt 2 closed', () => evaluate(`!document.getElementById('prompt-dialog').open`));
  try {
    await waitFor('quick output in bottom shell', () => evaluate(
      `[...document.querySelectorAll('#bottom-area .xterm-rows > div')]
        .some(row => row.textContent.trim() === '__harbor_quick_ok__')`), 40000);
  } catch (err) {
    const diag = await evaluate(`JSON.stringify({
      target: document.getElementById('qb-target').textContent,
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
  for (const id of ['resize-left', 'resize-right', 'resize-bottom']) {
    await evaluate(`${byId(id)}.focus()`);
    await pressEnter();
    await waitFor(`${id} reset`, () => evaluate(
      `!document.getElementById('workbench-stack').style.getPropertyValue('--dock-${id.slice(7)}-px')`));
  }
  assert.equal(await evaluate(`localStorage.getItem('harbor.dock-sizes.v1')`), '{}',
    'all dock size overrides cleared');
}
