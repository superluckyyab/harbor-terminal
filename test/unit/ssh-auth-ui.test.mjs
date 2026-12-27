import test from 'node:test';
import assert from 'node:assert/strict';
import { initSshAuth } from '../../src/renderer/ssh-auth-ui.mjs';

function harness() {
  const elements = new Map();
  function element() {
    const listeners = new Map();
    return {
      children: [], hidden: false, disabled: false, required: false, value: '',
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      emit(type, event = {}) {
        for (const fn of listeners.get(type) || []) fn({ preventDefault() {}, ...event });
      },
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.children.push(child); return child; },
      replaceChildren(...children) { this.children = children; },
      set innerHTML(value) { if (value === '') this.children = []; },
      setAttribute() {},
      remove() {},
      focus() {},
      showModal() { this.open = true; },
      close() { this.open = false; this.emit('close'); },
      get options() { return this.children; },
      closest() { return null; },
    };
  }
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  return { $, document: { createElement: element } };
}

test('manual identity Browse works in the open SSH dialog and submits only its path and username', async () => {
  const previousDocument = globalThis.document;
  const dom = harness();
  globalThis.document = dom.document;
  let blockedNow = false;
  let selected = 0;
  let reply;
  try {
    const ui = initSshAuth({
      $: dom.$,
      blocked: () => blockedNow,
      api: {
        async chooseIdentity() { selected += 1; return { path: '/tmp/identity-key' }; },
        async replySsh(_id, _token, value) { reply = value; return true; },
      },
    });
    ui.show('session-1', {
      token: 'reply-token', endpoint: 'host.example:22',
      username: 'old-user', prompts: [], authMethods: ['publickey'],
      identityChoice: true, usernameChangeAllowed: true,
    });
    const fields = dom.$('ssh-auth-fields');
    const username = fields.children[0].children[1];
    assert.equal(username.value, 'old-user');
    assert.equal(username.required, true);
    blockedNow = true; // anyDialogOpen includes the auth dialog itself
    const browse = fields.children[1];
    assert.equal(browse.hidden, false);
    browse.emit('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(selected, 1);
    assert.equal(fields.children[2].textContent, 'identity-key');
    dom.$('ssh-auth-form').emit('submit', { isTrusted: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(reply, { username: 'old-user', identityFile: '/tmp/identity-key' });
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test('password-only prompts without presets show Remember and render host:port without username', () => {
  const previousDocument = globalThis.document;
  const dom = harness();
  globalThis.document = dom.document;
  try {
    const ui = initSshAuth({
      $: dom.$, blocked: () => false,
      api: { replySsh: async () => true, chooseIdentity: async () => ({ canceled: true }) },
    });
    ui.show('session-2', {
      token: 'password-token', endpoint: 'old-user@host.example:2222',
      username: 'old-user', passwordUsername: 'old-user',
      prompts: [{ text: 'Password', echo: false }], authMethods: ['password'],
    });
    assert.equal(dom.$('ssh-auth-remember-wrap').hidden, false);
    assert.equal(dom.$('ssh-auth-onekey-wrap').hidden, true,
      'no preset means the method picker stays hidden');
    assert.equal(dom.$('ssh-auth-endpoint').textContent, 'host.example:2222');
    assert.equal(dom.$('ssh-auth-instruction').textContent, '');
    const usernameLabel = dom.$('ssh-auth-fields').children[0];
    const passwordLabel = dom.$('ssh-auth-fields').children[1];
    assert.equal(usernameLabel.hidden, false);
    assert.equal(passwordLabel.hidden, false);
    ui.close('session-2');
    ui.show('session-3', {
      token: 'saved-token', endpoint: 'host.example:2222', username: 'saved-user',
      passwordUsername: 'saved-user', identityChoice: true, usernameChangeAllowed: true,
      oneKeys: [{ id: 'saved', name: 'Saved password' }],
      prompts: [{ text: 'Password', echo: false }], authMethods: ['password', 'publickey'],
    });
    const select = dom.$('ssh-auth-onekey');
    assert.equal(dom.$('ssh-auth-onekey-wrap').hidden, false);
    assert.equal(select.value, '', 'Manual password is the initial choice');
    assert.deepEqual(select.children.map((option) => option.textContent), [
      'Manual password', 'Manual private key', 'Saved password',
    ]);
    assert.equal(dom.$('ssh-auth-fields').children[0].hidden, false,
      'manual mode keeps the editable username visible');
    select.value = 'saved';
    select.emit('change');
    assert.equal(dom.$('ssh-auth-fields').children[0].hidden, true,
      'preset selection hides the username row instead of leaving it disabled');
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test('sudo log prompts use the masked SSH dialog without OneKeys or password remembering', async () => {
  const previousDocument = globalThis.document;
  const dom = harness();
  globalThis.document = dom.document;
  let reply;
  try {
    const ui = initSshAuth({
      $: dom.$, blocked: () => false,
      api: {
        async chooseIdentity() { return { canceled: true }; },
        async replySsh(_id, _token, value) { reply = Array.isArray(value) ? [...value] : value; return true; },
      },
    });
    ui.show('sudo-logs', {
      token: 'sudo-reply-token',
      endpoint: 'fixture-user@host.example:2222',
      logSudo: true,
      replyMethods: ['sudo'],
      instruction: 'Enter the remote account sudo password to read logs. It will not be saved.',
      prompts: [{ text: 'sudo password', echo: false }],
    });
    assert.equal(dom.$('ssh-auth-title').textContent, 'Log Viewer: sudo');
    assert.equal(dom.$('ssh-auth-go').textContent, 'Read logs');
    assert.equal(dom.$('ssh-auth-endpoint').textContent, 'fixture-user@host.example:2222');
    assert.equal(dom.$('ssh-auth-remember-wrap').hidden, true);
    assert.equal(dom.$('ssh-auth-onekey-wrap').hidden, true);
    const input = dom.$('ssh-auth-fields').children[0].children[1].children[0];
    assert.equal(input.type, 'password');
    input.value = 'fixture-answer';
    dom.$('ssh-auth-form').emit('submit', { isTrusted: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(reply, ['fixture-answer']);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});
