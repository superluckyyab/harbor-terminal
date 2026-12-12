import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOsc7Hint, parseOsc1337Hint, validRemotePath } from '../../src/renderer/remote-path.mjs';

test('OSC 7 file:// hints decode paths; authority is never a path component', () => {
  assert.equal(parseOsc7Hint('file://host.example.com/home/user'), '/home/user');
  assert.equal(parseOsc7Hint('file:///home/user/my%20dir'), '/home/user/my dir');
  assert.equal(parseOsc7Hint('file://127.0.0.1/etc'), '/etc');
});

test('OSC 7 rejects non-file schemes and malformed input', () => {
  assert.equal(parseOsc7Hint('http://evil.example/'), null);
  assert.equal(parseOsc7Hint('ssh://host/path'), null);
  assert.equal(parseOsc7Hint('file:///rel%2'), null);   // malformed escape
  assert.equal(parseOsc7Hint('file:///a%zz'), null);
  assert.equal(parseOsc7Hint('file:///a/b%'), null);   // truncated escape at end
  assert.equal(parseOsc7Hint('not a url'), null);
  assert.equal(parseOsc7Hint('file:///x/../etc'), null); // traversal
  assert.equal(parseOsc7Hint('file:///c:\\windows'), null);  // backslash
});

test('OSC 1337 CurrentDir takes a literal absolute path', () => {
  assert.equal(parseOsc1337Hint('CurrentDir=/home/user/dir with spaces'), '/home/user/dir with spaces');
  assert.equal(parseOsc1337Hint('CurrentDir=/tmp/ünïcödé'), '/tmp/ünïcödé');
  assert.equal(parseOsc1337Hint('CurrentDir=relative'), null);
  assert.equal(parseOsc1337Hint('CurrentDir=/a\rb'), null);
  assert.equal(parseOsc1337Hint('Other=1'), null);
});

test('validRemotePath bounds and charset rules', () => {
  assert.equal(validRemotePath('/'), '/');
  assert.equal(validRemotePath('/a/b/ç'), '/a/b/ç');
  assert.equal(validRemotePath('/a%b'), '/a%b');       // literal % is fine here
  assert.equal(validRemotePath(''), null);
  assert.equal(validRemotePath('a/b'), null);
  assert.equal(validRemotePath('/a/../b'), null);
  assert.equal(validRemotePath('/a/./b'), null);
  assert.equal(validRemotePath('/a/b'.padEnd(2000, 'x')), null);
  assert.equal(validRemotePath('/a\u202eb'), null);    // bidi override
  assert.equal(validRemotePath('/a\ufeffb'), null);    // BOM/format char
  assert.equal(validRemotePath('/a\ud800b'), null);    // lone surrogate
  assert.equal(validRemotePath('/a\x1fb'), null);
  assert.equal(validRemotePath('/a\\b'), null);
});

test('validRemotePath normalizes a single trailing slash, keeps root', () => {
  assert.equal(validRemotePath('/link/'), '/link');
  assert.equal(validRemotePath('/a/b/'), '/a/b');
  assert.equal(validRemotePath('/'), '/');
  assert.equal(validRemotePath('/a//'), null); // doubled separator stays rejected
  assert.equal(validRemotePath('//'), null);
});

test('OSC 7 multibyte UTF-8, emoji and %25 decode once correctly', () => {
  assert.equal(parseOsc7Hint('file://h/%E5%B7%A5%E4%BD%9C%20%E5%8C%BA'), '/工作 区');
  assert.equal(parseOsc7Hint('file://h/%F0%9F%93%81/a'), '/📁/a');
  assert.equal(parseOsc7Hint('file://h/a%25b'), '/a%b');
  assert.equal(parseOsc7Hint('file://h/%FF'), null);          // malformed UTF-8
  assert.equal(parseOsc7Hint('file://h/%E5%B7'), null);       // truncated seq
  assert.equal(parseOsc7Hint('file://h/a%2fb'), null);        // escaped slash
  assert.equal(parseOsc7Hint('file://h/a%5cb'), null);        // escaped backslash
  assert.equal(parseOsc7Hint('file://h/%2e%2e/etc'), null);   // escaped traversal
  assert.equal(parseOsc7Hint('file://h/%2e'), null);          // escaped dot
});
