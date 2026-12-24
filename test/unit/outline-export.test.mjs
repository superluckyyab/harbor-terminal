import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { copyHostValue, outlineCommandsForExport } from '../../src/renderer/context-actions.mjs';

const require = createRequire(import.meta.url);
const {
  MAX_OUTLINE_COMMANDS, MAX_OUTLINE_COMMAND_LENGTH,
  formatOutlineExport, validateOutlineCommands,
} = require('../../src/shared/outline-export.cjs');

test('Outline export selects chronological commands only and keeps repeats', () => {
  const entries = [
    { kind: 'bookmark', label: 'mark' },
    { kind: 'command', label: 'echo one' },
    { kind: 'command', label: 'echo one', source: 'dsh-result' },
    { kind: 'output', label: 'ignored output' },
  ];
  assert.deepEqual(outlineCommandsForExport(entries), ['echo one', 'echo one']);
  assert.equal(formatOutlineExport(outlineCommandsForExport(entries)), 'echo one\necho one\n');
});

test('Outline export validates entry and character bounds and rejects controls', () => {
  assert.equal(validateOutlineCommands(['x'.repeat(MAX_OUTLINE_COMMAND_LENGTH)])[0].length, 4096);
  assert.equal(validateOutlineCommands(Array(MAX_OUTLINE_COMMANDS).fill('cmd')).length, 200);
  for (const invalid of [
    null, [''], ['   '], [4], ['x'.repeat(MAX_OUTLINE_COMMAND_LENGTH + 1)],
    ['a\nb'], ['a\tb'], ['a\u0085b'], Array(MAX_OUTLINE_COMMANDS + 1).fill('cmd'),
  ]) assert.throws(() => validateOutlineCommands(invalid));
});

test('Copy IP host formatting removes user and port while preserving IPv6', () => {
  assert.equal(copyHostValue('user@host.example:2222'), 'host.example');
  assert.equal(copyHostValue('[2001:db8::1]:22'), '2001:db8::1');
  assert.equal(copyHostValue('user@2001:db8::1'), '2001:db8::1');
  assert.equal(copyHostValue(null), '');
});
