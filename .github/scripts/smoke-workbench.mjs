// Workbench smoke: real trusted-input dock edge resizes (all three grips,
// pointer + keyboard + reset, persistence), font zoom shortcuts across
// panes, and the Quick Commands manager + Quick Bar send path against the
// bottom local shell. Runs on the packaged app via CDP.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const execFileP = promisify(execFile);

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
    const tap = { bufs: {}, lens: {}, events: [], off: [] };
    for (const pane of document.querySelectorAll('#terminal-area .pane[data-session-id]')) {
      const id = pane.dataset.sessionId;
      if (!id || tap.bufs[id] !== undefined) continue;
      tap.bufs[id] = '';
      tap.lens[id] = [];
      const off = window.harbor.onData(id, (chunk) => {
        const text = typeof chunk === 'string' ? chunk : String(chunk);
        tap.bufs[id] = (tap.bufs[id] + text).slice(-8192);
        tap.lens[id].push(text.length);
        if (tap.lens[id].length > 40) tap.lens[id].splice(0, tap.lens[id].length - 40);
      });
      if (typeof off === 'function') tap.off.push(off);
    }
    window.__outlineWireTap = tap;
  })()`);
  try {
    // TEMPORARY Windows-only CI trace: conditional (never-pausing)
    // breakpoints inside the bundled Outline line-editor path, logging
    // what the wire/editor actually saw. Removed with the fix handoff.
    if (process.platform === 'win32') {
      const bundleSrc = await readFile(new URL('../../renderer/bundle.js', import.meta.url), 'utf8');
      const bundleLines = bundleSrc.split('\n');
      const anchorLine = (needle) => {
        const hits = [];
        bundleLines.forEach((l, i) => { if (l.trim() === needle) hits.push(i); });
        assert.equal(hits.length, 1, `unique anchor for ${needle}`);
        return hits[0];
      };
      const ev = `(window.__outlineWireTap && window.__outlineWireTap.events`;
      const pushExpr = (cond, expr) => `${ev} && (${cond}) ? (window.__outlineWireTap.events.push(${expr}), window.__outlineWireTap.events.length > 128 ? window.__outlineWireTap.events.splice(0, window.__outlineWireTap.events.length - 128) : 0) : 0), false`;
      await cdp('Debugger.enable');
      const anchors = [
        ['if (record.typedOutline) record.typedOutline.input(data);',
          pushExpr(`window.__outlineWireTap.bufs[record.id] !== undefined`,
            `['input', record.id, String(data).slice(0, 256)]`)],
        ['const text = line.trim();',
          pushExpr('true',
            `['submit', String(line).slice(0, 256), String(echoCurrent).slice(-512)]`)],
        ['if (!disposed && p.echo.includes(p.text)) onCommand(p.text, p.marker);',
          pushExpr('true',
            `['settle', String(p.text).slice(0, 256), p.echo.includes(p.text), String(p.echo).slice(-512), p.marker ? p.marker.line : null, p.marker ? !!p.marker.isDisposed : null]`)],
        ['const i = record.typedEntries.indexOf(entry);',
          pushExpr(`window.__outlineWireTap.bufs[record.id] !== undefined`,
            `['marker-disposed', record.id, String(entry.label).slice(0, 256)]`)],
      ];
      for (const [needle, condition] of anchors) {
        const r = await cdp('Debugger.setBreakpointByUrl', {
          lineNumber: anchorLine(needle),
          urlRegex: '/renderer/bundle\\.js$',
          condition,
        });
        assert.ok(r.locations && r.locations.length > 0,
          `breakpoint resolved for anchor: ${needle}`);
      }
    }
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
      wireLens: window.__outlineWireTap ? window.__outlineWireTap.lens : null,
      trace: window.__outlineWireTap ? window.__outlineWireTap.events : null,
    })`).catch(() => null);
    if (diag) err.message = `${err.message}; outline diagnostic ${diag}`;
    throw err;
  } finally {
    if (process.platform === 'win32') {
      await cdp('Debugger.disable').catch(() => {});
    }
    await evaluate(`(() => {
      const tap = window.__outlineWireTap;
      if (tap) {
        for (const off of tap.off) { try { off(); } catch { /* noop */ } }
      }
      delete window.__outlineWireTap;
    })()`).catch(() => {});
  }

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

  // ---- scheduled Sender send: pinned target, delayed write, cancel ----
  // Focus the first center tab so it becomes the Sender target, then open
  // the Sender dock and arm a delayed send on it.
  await evaluate(`document.querySelectorAll('#tabs .tab')[0].click()`);
  await waitFor('first center terminal focused for schedule', () => evaluate(
    `document.querySelector('#terminal-area .pane.active .xterm textarea') === document.activeElement`));
  await evaluate(`${byId('dock-tab-sender')}.click()`);
  await waitFor('sender dock visible', () => evaluate(
    `!document.getElementById('sender-view').hidden`));
  // The marker is generated by the shell at runtime from split parts, so
  // only a real PTY write can produce the exact output line — the echoed
  // command text itself never matches it verbatim.
  const schedCommand = process.platform === 'win32'
    ? `Write-Output ('sched' + '_ok')`
    : `printf '%s%s\\n' 'sched' '_ok'`;
  await evaluate(`${byId('sender-input')}.value = ${JSON.stringify(schedCommand)};`
    + ` ${byId('sender-input')}.dispatchEvent(new Event('input'));`
    + ` ${byId('sender-enter')}.checked = true;`);
  await trustedClick('#sender-schedule');
  await waitFor('schedule dialog open', () => evaluate(
    `Boolean(document.getElementById('sched-dialog').open)`));
  assert.match(await evaluate(`document.getElementById('sched-target').textContent`), /pinned/);
  const previewValue = await evaluate(`document.getElementById('sched-preview').value`);
  assert.equal(previewValue, schedCommand.replaceAll('\\', '\\\\') + '\\r',
    'preview shows the exact payload and escaped Enter');
  await evaluate(`${byId('sched-after')}.value = '2'; ${byId('sched-after')}.dispatchEvent(new Event('input'))`);
  await trustedClick('#sched-confirm');
  await waitFor('schedule dialog closed after confirm', () => evaluate(
    `!document.getElementById('sched-dialog').open`));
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
  await trustedClick('#sender-schedule');
  await waitFor('schedule dialog open for cancel case', () => evaluate(
    `Boolean(document.getElementById('sched-dialog').open)`));
  await evaluate(`${byId('sched-after')}.value = '3'; ${byId('sched-after')}.dispatchEvent(new Event('input'))`);
  await trustedClick('#sched-confirm');
  await waitFor('schedule dialog closed for cancel case', () => evaluate(
    `!document.getElementById('sched-dialog').open`));
  await waitFor('delayed job armed', () => evaluate(
    `document.getElementById('sender-status').textContent.includes('Scheduled')`));
  await trustedClick('#sender-cancel');
  await sleep(4000); // beyond the 3s delay — a leaked write would have landed
  assert.equal(await evaluate(`${secondTabRows}.includes('sched_no__')`), false,
    'canceled scheduled send still typed its command on the focused tab');
  assert.equal(await evaluate(`${firstTabRows}.includes('sched_no__')`), false,
    'canceled scheduled send typed its command on the pinned tab');

  // ---- Agent dock: CLI propose → trusted approve → audit ----
  // The second center tab is still focused; proposals for the first tab
  // must write only there. The marker is built at runtime from split
  // parts so only a real PTY write can emit the exact output line.
  const agentCmd = process.platform === 'win32'
    ? `Write-Output ('agent' + '_ok')`
    : `printf '%s%s\\n' 'agent' '_ok'`;
  await evaluate(`${byId('dock-tab-agent')}.click()`);
  await waitFor('agent dock visible', () => evaluate(
    `!document.getElementById('agent-box').hidden`));
  await trustedClick('#agent-toggle');
  await waitFor('agent bridge enabled', () => evaluate(
    `Boolean(document.getElementById('agent-connection-file').value)`), 15000);
  const connFile = await evaluate(`document.getElementById('agent-connection-file').value`);
  const cliPath = await evaluate(`document.getElementById('agent-cli-path').value`);
  assert.ok(connFile && cliPath, 'agent state exposes cliPath + connection file');
  const agentCli = (...args) => execFileP(process.execPath, [cliPath, '--connection', connFile, ...args])
    .then(({ stdout }) => JSON.parse(stdout));
  const listRes = await agentCli('list');
  assert.equal(listRes.ok, true);
  assert.ok(listRes.sessions.length >= 2, 'CLI list exposes the local tabs');
  const listIds = new Set(listRes.sessions.map((s) => s.id));
  assert.equal(listIds.size, listRes.sessions.length, 'session ids are distinct');
  assert.ok(listRes.sessions.some((s) => s.canPropose), 'at least one session can receive proposals');
  assert.equal(await evaluate(`${byId('agent-target')}.value`), '', 'no implicit target');
  // Pick the non-focused center terminal explicitly.
  await evaluate(`(() => {
    const sel = document.getElementById('agent-target');
    sel.value = document.querySelector('#terminal-area .pane.split-secondary').dataset.sessionId;
    sel.dispatchEvent(new Event('change'));
  })()`);
  const chosenId = await evaluate(`document.getElementById('agent-target').value`);
  assert.ok(listIds.has(chosenId), 'dock target is a CLI-listed session');
  const prop = await agentCli('propose', chosenId, '--command', agentCmd);
  assert.equal(prop.ok, true);
  assert.equal(prop.status, 'pending');
  await waitFor('pending proposal card', () => evaluate(
    `Boolean(document.querySelector('#agent-pending .agent-cmd'))`), 15000);
  assert.equal(await evaluate(`document.querySelector('#agent-pending .agent-cmd').textContent`),
    agentCmd, 'pending card shows the exact command verbatim');
  assert.equal(await evaluate(
    `[...document.querySelectorAll('.xterm-rows > div')]
      .some(row => row.textContent.trim() === 'agent_ok')`),
    false, 'a proposed command never types before approval');
  await trustedClick('#agent-pending .agent-approve');
  await waitFor('approved proposal leaves the pending list', () => evaluate(
    `!document.querySelector('#agent-pending .agent-cmd')`), 15000);
  const agentRowText = (scope) => `[...document.querySelectorAll(${JSON.stringify(scope)})]
      .map(row => row.textContent.trim()).includes('agent_ok')`;
  await waitFor('agent marker only on the pinned session', () => evaluate(
    `[...document.querySelectorAll('#terminal-area .pane:not(.active) .xterm-rows > div')]
      .some(row => row.textContent.trim() === 'agent_ok')`), 20000);
  assert.equal(await evaluate(agentRowText('#terminal-area .pane.active .xterm-rows > div')), false,
    'approved line must not land on the tab focused after proposing');
  assert.equal(await evaluate(agentRowText('#bottom-area .xterm-rows > div')), false,
    'approved line must not land on the bottom shell');
  const st = await agentCli('status', prop.id);
  assert.equal(st.status, 'sent');
  await waitFor('audit row visible', () => evaluate(
    `[...document.querySelectorAll('#agent-history *')].some(el => el.textContent.includes('sent'))`), 15000);
  // Reject path: a second proposal is discarded without any PTY write.
  const prop2 = await agentCli('propose', chosenId, '--command',
    process.platform === 'win32' ? `Write-Output ('__harbor_' + 'agent_no__')`
      : `printf '%s%s\\n' '__harbor_' 'agent_no__'`);
  assert.equal(prop2.ok, true);
  await waitFor('second pending proposal card', () => evaluate(
    `Boolean(document.querySelector('#agent-pending .agent-cmd'))`), 15000);
  await trustedClick('#agent-pending .agent-reject');
  await waitFor('rejected proposal leaves the pending list', () => evaluate(
    `!document.querySelector('#agent-pending .agent-cmd')`), 15000);
  const st2 = await agentCli('status', prop2.id);
  assert.equal(st2.status, 'rejected');
  await sleep(300);
  assert.equal(await evaluate(
    `[...document.querySelectorAll('.xterm-rows > div')]
      .some(row => row.textContent.trim() === '__harbor_agent_no__')`),
    false, 'rejected proposal must never type');
  // Disabling stops the bridge: the old descriptor can no longer be used.
  await trustedClick('#agent-toggle');
  await waitFor('agent bridge disabled', () => evaluate(
    `!document.getElementById('agent-connection-file').value`), 15000);
  const dead = await execFileP(process.execPath, [cliPath, '--connection', connFile, 'list'])
    .then(() => null, (err) => err);
  assert.ok(dead, 'stale descriptor must fail after disable');
  assert.ok(await evaluate(
    `[...document.querySelectorAll('#agent-history *')].some(el => el.textContent.includes('sent'))`),
    'audit history stays visible after disabling');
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
              if (parseFloat(getComputedStyle(node).fontSize) < 13 || text.height <= 0 ||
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
              if (parseFloat(getComputedStyle(node).fontSize) < 13 || text.height <= 0 ||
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
