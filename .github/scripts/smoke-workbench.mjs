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
  assert.deepEqual(originalFonts, ['13px', '13px', '13px'], 'fresh terminals use the larger default');
  await keyEv('=', 'Equal', mod);
  await waitFor('font grew to 14px', async () => (await fontSizes()).every((f) => f === '14px'));
  await keyEv('-', 'Minus', mod);
  await waitFor('font shrank back to 13px', async () => (await fontSizes()).every((f) => f === '13px'));
  await keyEv('=', 'Equal', mod);
  await keyEv('0', 'Digit0', mod);
  await waitFor('font reset to 13px', async () => (await fontSizes()).every((f) => f === '13px'));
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
  assert.equal(await evaluate(`${outlineText}.includes('echo __outline_two__')`), false,
    'second terminal command is isolated from the first outline');
  await evaluate(`document.querySelectorAll('#tabs .tab')[1].click()`);
  await waitFor('second center terminal focused', () => evaluate(
    `document.querySelector('#terminal-area .pane.active .xterm textarea') === document.activeElement`));
  await waitFor('second terminal outline only', () => evaluate(
    `${outlineText}.includes('echo __outline_two__')`));
  assert.equal(await evaluate(`${outlineText}.includes('echo __outline_one__')`), false,
    'first terminal command is isolated from the second outline');

  // ---- terminal right-click properties menu ----
  await trustedRightClick('#terminal-area .pane.active');
  await waitFor('terminal context menu', () => evaluate(`Boolean(document.querySelector('.popup-menu'))`));
  const menuText = await evaluate(`[...document.querySelectorAll('.popup-menu button')].map(b => b.textContent).join('|')`);
  for (const item of ['Copy', 'Paste…', 'Select All', 'Open Remote Filer', 'Rename…', 'Duplicate', 'Reconnect', 'Properties…', 'Close']) {
    assert.ok(menuText.includes(item), `terminal menu contains ${item}`);
  }
  assert.equal(await evaluate(`[...document.querySelectorAll('.popup-menu button')].find(b => b.textContent === 'Open Remote Filer').disabled`),
    true, 'local terminal cannot open a Remote Filer');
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
  await smokeReadableChrome({ cdp, evaluate, waitFor, capture });
}

// Readable-chrome regression: real bounds/clickability/text checks at the
// reference and compact viewports, incl. complete Shell rows and footer
// separation.
async function smokeReadableChrome({ cdp, evaluate, waitFor, capture }) {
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
              if (parseFloat(getComputedStyle(node).fontSize) < 12 || text.height <= 0 ||
                  text.top < edge.top - 1 || text.bottom > edge.bottom + 1 ||
                  text.left < edge.left - 1 || text.right > edge.left + parent.clientLeft + parent.clientWidth + 1) {
                out.push(selector + ' text is too small or clipped');
              }
            }
            for (const [tab, selector, container] of [
              ['dock-tab-explorer', '#explorer-list li.quiet', '#explorer-list'],
              ['dock-tab-filer', '#filer-body .quiet', '#filer-body'],
              ['dock-tab-session', '#session-list li.quiet', '#session-list'],
              ['dock-tab-outline', '#outline-body .quiet, #outline-body li', '#outline-body'],
            ]) {
              document.getElementById(tab).click();
              const node = el(selector);
              if (!node) { out.push(selector + ' is missing'); continue; }
              const parent = el(container);
              const edge = parent.getBoundingClientRect();
              const range = document.createRange();
              range.selectNodeContents(node);
              const text = range.getBoundingClientRect();
              // Long command rows intentionally ellipsize horizontally in a
              // narrow dock; readability regression coverage here is font
              // size and vertical clipping, not full-width visibility.
              if (parseFloat(getComputedStyle(node).fontSize) < 12 || text.height <= 0 ||
                  text.top < edge.top - 1 || text.bottom > edge.bottom + 1) {
                out.push(selector + ' text is too small or clipped');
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
        throw new Error(err.message + ': ' + (issues ?? []).join('; '));
      }
      await capture(`readable-workbench-${width}x${height}`);
    }
    assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem('harbor.dock-tabs.v1'))`),
      { left: 'filer', right: 'outline' }, 'stacked panel selection persists');
  } finally {
    await cdp('Emulation.clearDeviceMetricsOverride');
    if (!await transferHidden()) await evaluate(toggleTransfer);
  }
}
