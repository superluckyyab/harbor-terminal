'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAuthHandler } = require('../../src/core/transport/ssh/auth.cjs');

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
