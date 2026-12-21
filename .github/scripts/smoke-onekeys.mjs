// OneKey smoke on the packaged app: real Manager UI (read-only → lock →
// draft → vault save), placeholder/reveal behavior, Cancel atomicity,
// endpoint-detach, and an actual second built-in SSH login answered by the
// saved password — verified via the fixture's authentication counter.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { FIXTURE_USER, FIXTURE_PASSWORD } from './ssh-fixture.mjs';

export async function smokeOnekeys({ cdp, evaluate, waitFor, capture, fixture, profile }) {
  const byId = (id) => `document.getElementById(${JSON.stringify(id)})`;
  async function point(selector) {
    return evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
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

  // ---- Manager: read-only until the lock ----
  await evaluate(`${byId('btn-onekey-manager')}.click()`);
  await waitFor('manager open + vault read', () => evaluate(
    `document.getElementById('onekey-manager').open && !document.getElementById('okm-lock').disabled`));
  assert.equal(await evaluate(`${byId('okm-ok')}.disabled`), true, 'read-only disables OK');
  assert.equal(await evaluate(`${byId('okm-add')}.disabled`), true, 'read-only disables Add');
  await trustedClick('#okm-lock');
  assert.equal(await evaluate(`${byId('okm-add')}.disabled`), false, 'lock enables Add');
  await evaluate(`${byId('okm-add')}.click()`);
  await waitFor('shared add prompt', () => evaluate(`Boolean(document.getElementById('prompt-dialog').open)`));
  await evaluate(`${byId('prompt-input')}.value = 'Fixture OneKey'; ${byId('prompt-ok')}.click()`);
  await waitFor('entry added', () => evaluate(
    `[...document.querySelectorAll('#okm-list .sess-load')].some(b => b.textContent === 'Fixture OneKey')`));
  // Username + password switch + masked value.
  await evaluate(`${byId('okm-username')}.value = ${JSON.stringify(FIXTURE_USER)}; ${byId('okm-username')}.dispatchEvent(new Event('input'))`);
  await evaluate(`${byId('okm-password-toggle')}.click()`);
  assert.equal(await evaluate(`${byId('okm-password')}.type`), 'password');
  await evaluate(`${byId('okm-password')}.value = ${JSON.stringify(FIXTURE_PASSWORD)}; ${byId('okm-password')}.dispatchEvent(new Event('input'))`);
  assert.equal(await evaluate(`${byId('okm-ok')}.disabled`), false, 'OK enabled before save');
  await evaluate(`${byId('okm-ok')}.click()`);
  assert.equal(await evaluate(`${byId('okm-cancel')}.disabled`), true, 'save click entered the saving state');
  await waitFor('manager closed after save', async () => {
    // Surface a refused save as the actionable error instead of a timeout.
    const err = await evaluate(`document.getElementById('okm-error').textContent`);
    if (err) throw new Error(`Manager save rejected: ${err}`);
    return evaluate(`!document.getElementById('onekey-manager').open`);
  });

  // ---- vault on disk: ciphertext only, snapshot has metadata ----
  const vaultPath = path.join(profile, 'onekeys.v1.json');
  const raw = await readFile(vaultPath, 'utf8');
  assert.equal(raw.includes(FIXTURE_PASSWORD), false, 'no plaintext password on disk');
  assert.equal(raw.includes(FIXTURE_USER), true, 'username is metadata');
  const parsed = JSON.parse(raw);
  const row = parsed.secrets[0];
  assert.ok(row && typeof row.password === 'string' && row.password.length > 0);
  assert.equal(await evaluate(
    `Object.keys(localStorage).filter(k => /onekey/i.test(k)).length`), 0,
    'no OneKey secrets in localStorage');
  assert.equal(await evaluate(
    `window.harbor.readOneKeys().then(s => !JSON.stringify(s).includes(${JSON.stringify(FIXTURE_PASSWORD)}))`),
    true, 'no plaintext password in the IPC snapshot');

  // ---- reopen: placeholder + reveal gesture + hide; Cancel keeps vault ----
  await evaluate(`${byId('btn-onekey-manager')}.click()`);
  await waitFor('manager reopened', () => evaluate(
    `document.getElementById('onekey-manager').open && !document.getElementById('okm-lock').disabled`));
  await capture('onekeys-password'); // read-only view of the saved credential
  await trustedClick('#okm-lock');
  await trustedClick('#okm-show-password'); // real user gesture → reveal
  await waitFor('revealed password', () => evaluate(
    `document.getElementById('okm-password').type === 'text'
      && document.getElementById('okm-password').value === ${JSON.stringify(FIXTURE_PASSWORD)}`));
  await trustedClick('#okm-show-password'); // hide again
  await waitFor('password hidden again', () => evaluate(
    `document.getElementById('okm-password').type === 'password'`));
  const before = await readFile(vaultPath, 'utf8');
  await evaluate(`${byId('okm-password-toggle')}.click()`); // switch off
  await evaluate(`${byId('okm-cancel')}.click()`);         // then Cancel
  await waitFor('manager closed on cancel', () => evaluate(`!document.getElementById('onekey-manager').open`));
  assert.equal(await readFile(vaultPath, 'utf8'), before, 'Cancel keeps the vault untouched');

  // ---- New Session: preset select → endpoint edit detaches; connect ----
  const expectedAuthentications = fixture.authentications + 1;
  await evaluate(`${byId('btn-new-tab')}.click()`);
  await evaluate(`(() => {
    const sel = ${byId('f-onekey')};
    const opt = [...sel.options].find(o => o.textContent === 'Fixture OneKey');
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change'));
  })()`);
  assert.equal(await evaluate(`${byId('f-onekey')}.value !== ''`), true);
  // Editing the host detaches the credential-carrying selection.
  await evaluate(`(() => {
    const h = ${byId('host')};
    h.value = 'changed.example';
    h.dispatchEvent(new Event('input'));
  })()`);
  assert.equal(await evaluate(`${byId('f-onekey')}.value`), '', 'endpoint edit detaches the preset');
  // Restore the loopback endpoint, reselect, connect.
  await evaluate(`(() => {
    const h = ${byId('host')};
    h.value = '127.0.0.1';
    h.dispatchEvent(new Event('input'));
    ${byId('port')}.value = ${JSON.stringify(String(fixture.port))};
    const sel = ${byId('f-onekey')};
    const opt = [...sel.options].find(o => o.textContent === 'Fixture OneKey');
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change'));
  })()`);
  await evaluate(`${byId('connect-form')}.requestSubmit()`);
  await waitFor('preset SSH connected without a prompt', () => evaluate(`(() => {
    const rows = [...document.querySelectorAll('#terminal-area .pane.active .xterm-rows > div')];
    return rows.some(r => r.textContent.includes('__fixture_ssh_ready__'))
      && !document.getElementById('ssh-auth').open;
  })()`));
  await waitFor('one additional fixture authentication', () => fixture.authentications === expectedAuthentications);
  assert.equal(fixture.authentications, expectedAuthentications, 'saved password logged in without manual auth');
  const pane = '#terminal-area .pane.active';
  const sessionId = await evaluate(`document.querySelector('${pane}').dataset.sessionId`);
  fixture.disconnectLatest();
  await waitFor('SSH authenticates again', () => fixture.authentications === expectedAuthentications + 1);
  await waitFor('SSH automatically reconnects in place', () => evaluate(`(() => {
    const tab = document.querySelector('${pane}');
    return tab.dataset.sessionId === ${JSON.stringify(sessionId)}
      && tab.querySelector('.reconnect-banner').hidden
      && tab.querySelector('.xterm-rows').textContent.includes('__fixture_ssh_ready__');
  })()`));
  const terminal = `document.querySelector('${pane}')`;
  assert.equal(fixture.authentications, expectedAuthentications + 1);
  const enter = async () => {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
  };
  await evaluate(`${terminal}.querySelector('textarea').focus()`);
  for (const command of ['hint first', 'hint second']) {
    await cdp('Input.insertText', { text: command });
    await enter();
    await waitFor('echoed ' + command, () => evaluate(
      `${terminal}.querySelector('.xterm-rows').textContent.includes('${command}')`));
  }
  await cdp('Input.insertText', { text: 'hint' });
  await waitFor('two per-tab history options', () => evaluate(
    `${terminal}.querySelectorAll('.command-hints button').length === 2`));
  await trustedClick(pane + ' .command-hints button');
  await waitFor('selected suffix echoed without submitting', () => evaluate(
    `${terminal}.querySelector('.xterm-rows').textContent.split('hint second').length === 3`));
  const stamp = await evaluate(`(() => {
    const row = [...${terminal}.querySelectorAll('.xterm-rows > div')].find(r => r.textContent.includes('1700000000'));
    const rect = row.getBoundingClientRect();
    return { x: rect.left + 20, y: rect.top + rect.height / 2 };
  })()`);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...stamp });
  await waitFor('timestamp hover shows local date', () => evaluate(
    `${terminal}.querySelector('.timestamp-hint:not([hidden])')?.textContent.startsWith('2023-11-')`));

  // Recovery appends below the normal screen, so the first greeting can
  // be outside the rendered rows. Search the entire retained buffer.
  await evaluate(`${terminal}.querySelector('textarea').focus()`);
  await cdp('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70,
    modifiers: process.platform === 'darwin' ? 4 : 2,
  });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'f', code: 'KeyF' });
  await waitFor('find input focused', () => evaluate("document.activeElement.id === 'search-input'"));
  await cdp('Input.insertText', { text: '__fixture_ssh_ready__' });
  await waitFor('both SSH greetings retained in scrollback', () => evaluate(
    `${byId('search-count')}.textContent.endsWith('/ 2')`));
  await trustedClick('#search-close');
}
