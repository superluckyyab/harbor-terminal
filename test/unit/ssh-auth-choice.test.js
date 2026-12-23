'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAuthHandler } = require('../../src/core/transport/ssh/auth.cjs');
const { validateIdentityFile, validateUsername } = require('../../src/core/storage/options.cjs');

function authPrompt(peer, remote, over = {}) {
  const signal = new AbortController().signal;
  const state = { challenges: [], methods: [], rejected: 0 };
  const handler = createAuthHandler(peer, remote, {
    home: '/nonexistent', localUser: 'local', agent: null, signal,
    verifyHost: async () => true,
    ask: async (challenge) => {
      state.challenges.push(challenge);
      return ['typed'];
    },
    oneKeyAnswers: async () => null,
    oneKeyRejected: () => { state.rejected += 1; },
    closeOnError: () => {},
    ...over,
  });
  return {
    state,
    request() {
      return new Promise((resolve) => {
        handler(['password'], false, (method) => {
          state.methods.push(method);
          resolve(method);
        });
      });
    },
  };
}

test('only the target host password prompt carries a trusted username', async () => {
  const target = { host: 'target.example', user: 'alice' };
  const direct = authPrompt(target, target);
  await direct.request();
  assert.equal(direct.state.challenges[0].passwordUsername, 'alice');

  const jump = authPrompt({ host: 'jump.example', user: 'relay' }, target);
  await jump.request();
  assert.equal(Object.hasOwn(jump.state.challenges[0], 'passwordUsername'), false);
});

test('rejected selected OneKey password is cleared before manual fallback', async () => {
  const peer = { host: 'target.example', user: 'alice' };
  let saved = true;
  let selected = false;
  const prompt = authPrompt(peer, peer, {
    oneKeyAnswers: async () => {
      if (!saved) return null;
      saved = false;
      return ['saved'];
    },
    ask: async (challenge, _signal, onSelected) => {
      prompt.state.challenges.push(challenge);
      onSelected?.();
      selected = true;
      return ['typed'];
    },
  });
  await prompt.request();
  assert.equal(prompt.state.methods[0].type, 'password');
  assert.equal(selected, false);
  const fallback = await prompt.request();
  assert.equal(prompt.state.rejected, 1);
  assert.equal(fallback.type, 'password');
  assert.equal(selected, true);
});

test('mixed password/publickey prompts offer both choices and defer remember until use', async () => {
  const peer = { host: 'target.example', user: 'alice' };
  let challenge;
  let restart;
  let remembered;
  let finishRestart;
  const restarted = new Promise((resolve) => { finishRestart = resolve; });
  const handler = createAuthHandler(peer, peer, {
    home: '/nonexistent', localUser: 'local', agent: null,
    signal: new AbortController().signal,
    oneKeyAnswers: async () => null,
    ask: async (value) => {
      challenge = value;
      return { username: 'bob', answers: ['typed'], remember: true };
    },
    onPasswordChoice: (choice) => { remembered = choice; },
    onUsernameRestart: (choice) => { restart = choice; finishRestart(); },
    closeOnError: assert.fail,
  });
  handler(['publickey', 'password'], false, assert.fail);
  await restarted;
  assert.equal(challenge.identityChoice, true);
  assert.equal(challenge.passwordUsername, 'alice');
  assert.deepEqual(challenge.replyMethods, ['password']);
  assert.equal(remembered, undefined, 'the password is not selected before its method is used');
  assert.equal(restart.kind, 'password');
  assert.equal(restart.username, 'bob');
  assert.deepEqual(restart.answers, ['typed']);
});

test('username changes are rejected after partial authentication', async () => {
  const peer = { host: 'target.example', user: 'alice' };
  let closed;
  let restarted = false;
  let finishClose;
  const closedPromise = new Promise((resolve) => { finishClose = resolve; });
  const handler = createAuthHandler(peer, peer, {
    home: '/nonexistent', localUser: 'local', agent: null,
    signal: new AbortController().signal,
    oneKeyAnswers: async () => null,
    ask: async () => ({ username: 'bob', answers: ['typed'], remember: true }),
    onUsernameRestart: () => { restarted = true; },
    closeOnError: (error) => { closed = error; finishClose(); },
  });
  handler(['password'], true, assert.fail);
  await closedPromise;
  assert.equal(restarted, false);
  assert.match(closed.message, /partial authentication/);
});

test('username and manually chosen identity paths use the existing validators', () => {
  assert.equal(validateUsername('new.user-1'), 'new.user-1');
  assert.throws(() => validateUsername('bad user'), /Invalid username/);
  assert.equal(validateIdentityFile('/tmp/identity', 'linux'), '/tmp/identity');
  assert.throws(() => validateIdentityFile('relative/identity', 'linux'), /absolute POSIX path/);
});

test('partial success stays latched for username edits but rejection uses the current partial flag', async () => {
  const peer = { host: 'target.example', user: 'alice' };
  const challenges = [];
  let asks = 0;
  let rejects = 0;
  let closed;
  const handler = createAuthHandler(peer, peer, {
    home: '/nonexistent', localUser: 'local', agent: null,
    signal: new AbortController().signal,
    oneKeyAnswers: async () => null,
    ask: async (challenge) => {
      challenges.push(challenge);
      asks += 1;
      return asks === 1 ? ['first-password']
        : { username: 'bob', answers: ['second-password'], remember: false };
    },
    onPasswordRejected: () => { rejects += 1; },
    closeOnError: (error) => { closed = error; },
  });
  const firstMethod = await new Promise((resolve) => handler(['password'], true, resolve));
  assert.equal(firstMethod.type, 'password');
  await new Promise((resolve) => {
    const check = () => closed ? resolve() : setImmediate(check);
    handler(['password'], false, assert.fail);
    check();
  });
  assert.equal(challenges[1].usernameChangeAllowed, false);
  assert.equal(rejects, 1, 'the later non-partial rejection is reported');
  assert.match(closed.message, /partial authentication/);
});

test('publickey plus keyboard-interactive keeps the interactive fallback reachable', async () => {
  const peer = { host: 'target.example', user: 'alice' };
  const challenges = [];
  const handler = createAuthHandler(peer, peer, {
    home: '/nonexistent', localUser: 'local', agent: null,
    signal: new AbortController().signal,
    oneKeyAnswers: async () => null,
    ask: async (challenge) => { challenges.push(challenge); return ['123456']; },
    closeOnError: assert.fail,
  });
  const method = await new Promise((resolve) =>
    handler(['publickey', 'keyboard-interactive'], false, resolve));
  assert.equal(method.type, 'keyboard-interactive');
  const answers = await new Promise((resolve) =>
    method.prompt('', '', '', [{ prompt: 'Code', echo: true }], (values) => resolve([...values])));
  assert.deepEqual(answers, ['123456']);
  assert.deepEqual(challenges[0].prompts, [{ text: 'Code', echo: true }]);
});
