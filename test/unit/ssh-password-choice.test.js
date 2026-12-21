'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSshPasswordChoice, choicesFor } = require('../../src/core/transport/ssh/password-choice.cjs');

const snapshot = {
  store: { entries: [
    { id: 'match', kind: 'ssh', name: 'Match', user: 'alice' },
    { id: 'any', kind: 'ssh', name: 'Any user', user: '' },
    { id: 'wrong', kind: 'ssh', name: 'Wrong user', user: 'bob' },
    { id: 'account', kind: 'account', name: 'Not SSH' },
    { id: 'empty', kind: 'ssh', name: 'No password', user: 'alice' },
  ] },
  credentials: [
    { id: 'match', hasPassword: true },
    { id: 'any', hasPassword: true },
    { id: 'wrong', hasPassword: true },
    { id: 'account', hasPassword: true },
    { id: 'empty', hasPassword: false },
  ],
};

test('manual SSH password choices expose only compatible saved password names', async () => {
  const choice = createSshPasswordChoice({
    snapshot: async () => snapshot,
    answers: async () => ['secret'],
    owns: () => true,
  });
  assert.deepEqual(await choice.list('alice'), [
    { id: 'match', name: 'Match' },
    { id: 'any', name: 'Any user' },
  ]);
  assert.deepEqual(await choice.list('bob'), [
    { id: 'any', name: 'Any user' },
    { id: 'wrong', name: 'Wrong user' },
  ]);
});

test('Serial offers saved SSH passwords across usernames but not Account or keys-only entries', () => {
  assert.deepEqual(choicesFor(snapshot, null), [
    { id: 'match', name: 'Match' },
    { id: 'any', name: 'Any user' },
    { id: 'wrong', name: 'Wrong user' },
  ]);
});

test('no selection and unavailable or stale answers leave manual entry available', async () => {
  let calls = 0;
  let live = true;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let decrypted;
  const choice = createSshPasswordChoice({
    snapshot: async () => snapshot,
    answers: async () => { calls += 1; await gate; decrypted = ['secret']; return decrypted; },
    owns: () => live,
  });
  assert.equal(await choice.remembered('alice'), null);
  assert.equal(await choice.choose('match', 'alice', ['other']), null);
  assert.equal(calls, 0);

  const pending = choice.choose('match', 'alice', ['match']);
  await new Promise((resolve) => setImmediate(resolve));
  live = false;
  release();
  assert.equal(await pending, null);
  assert.deepEqual(decrypted, ['']);
  live = true;
  assert.equal(await choice.remembered('alice'), null);

  const unavailable = createSshPasswordChoice({
    snapshot: async () => snapshot,
    answers: async () => null,
    owns: () => true,
  });
  const saved = await unavailable.choose('match', 'alice', ['match']);
  assert.equal(saved, null);
  assert.deepEqual(saved || ['typed manually'], ['typed manually']);
});

test('selected password is reused only until unavailable or explicitly cleared', async () => {
  let available = true;
  let answerCalls = 0;
  const choice = createSshPasswordChoice({
    snapshot: async () => snapshot,
    answers: async (id, username, prompts, owns) => {
      answerCalls += 1;
      assert.equal(id, 'match');
      assert.equal(username, 'alice');
      assert.equal(prompts, null);
      assert.equal(owns(), true);
      return available ? ['saved'] : null;
    },
    owns: () => true,
  });
  assert.deepEqual(await choice.choose('match', 'alice', ['match']), ['saved']);
  assert.deepEqual(await choice.remembered('alice'), ['saved']);
  assert.equal(answerCalls, 2);
  available = false;
  assert.equal(await choice.remembered('alice'), null);
  available = true;
  assert.equal(await choice.remembered('alice'), null);

  assert.deepEqual(await choice.choose('match', 'alice', ['match']), ['saved']);
  choice.clear();
  assert.equal(await choice.remembered('alice'), null);
});
