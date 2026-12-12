'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TelnetProtocol, IAC, DO, DONT, WILL, WONT, SB, SE,
  OPT_ECHO, OPT_SGA, OPT_TTYPE, OPT_NAWS, TTYPE_SEND,
} = require('../../src/core/transport/telnet/negotiation.cjs');

const cmd = (...b) => Buffer.from(b);

test('outbound encodes UTF-8 bytes unchanged and translates CR', () => {
  const t = new TelnetProtocol();
  const out = t.encodeOutbound('héllo中😀\rX\r\nY');
  const expected = Buffer.concat([
    Buffer.from('héllo中😀', 'utf8'),
    Buffer.from('\r\nX\r\nY'),
  ]);
  assert.ok(out.equals(expected));
});

test('outbound has no raw 0xff: UTF-8 encodes U+00FF as 0xC3 0xBF', () => {
  const t = new TelnetProtocol();
  const out = t.encodeOutbound('\xffx');
  assert.deepEqual([...out], [0xc3, 0xbf, 0x78]);
});

test('fragmented IAC across chunks is reassembled', () => {
  const t = new TelnetProtocol();
  const r1 = t.processInbound(cmd(72, 105, IAC));
  const r2 = t.processInbound(cmd(WILL));
  const r3 = t.processInbound(cmd(OPT_ECHO, 33));
  assert.equal(r1.data.toString(), 'Hi');
  assert.equal(r2.data.length, 0);
  assert.equal(r3.data.toString(), '!');
  assert.deepEqual([...r3.reply], [IAC, DO, OPT_ECHO]);
});

test('supported remote options answered once; unsupported refused once', () => {
  const t = new TelnetProtocol();
  let r = t.processInbound(cmd(IAC, WILL, OPT_SGA));
  assert.deepEqual([...r.reply], [IAC, DO, OPT_SGA]);
  r = t.processInbound(cmd(IAC, WILL, OPT_SGA)); // repeat: suppressed
  assert.equal(r.reply.length, 0);
  r = t.processInbound(cmd(IAC, WILL, 99));
  assert.deepEqual([...r.reply], [IAC, DONT, 99]);
  r = t.processInbound(cmd(IAC, WILL, 99)); // repeat: suppressed
  assert.equal(r.reply.length, 0);
  // WONT re-arms: next WILL answered again
  t.processInbound(cmd(IAC, WONT, 99));
  r = t.processInbound(cmd(IAC, WILL, 99));
  assert.deepEqual([...r.reply], [IAC, DONT, 99]);
});

test('DO NAWS triggers WILL + NAWS with current size', () => {
  const t = new TelnetProtocol();
  t.setSize(120, 40);
  const r = t.processInbound(cmd(IAC, DO, OPT_NAWS));
  assert.deepEqual([...r.reply], [IAC, WILL, OPT_NAWS, IAC, SB, OPT_NAWS, 0, 120, 0, 40, IAC, SE]);
});

test('NAWS resize only emits while enabled; 0xff bytes escaped', () => {
  const t = new TelnetProtocol();
  assert.equal(t.setSize(255, 100).length, 0); // not enabled yet
  t.processInbound(cmd(IAC, DO, OPT_NAWS));
  const r = t.setSize(255, 256);
  // cols 255 -> 00 ff (ff doubled), rows 256 -> 01 00
  assert.deepEqual([...r], [IAC, SB, OPT_NAWS, 0, 255, 255, 1, 0, IAC, SE]);
});

test('DONT NAWS disables; DO again re-enables', () => {
  const t = new TelnetProtocol();
  t.processInbound(cmd(IAC, DO, OPT_NAWS));
  let r = t.processInbound(cmd(IAC, DONT, OPT_NAWS));
  assert.deepEqual([...r.reply], [IAC, WONT, OPT_NAWS]);
  assert.equal(t.setSize(50, 50).length, 0); // disabled, silent
  r = t.processInbound(cmd(IAC, DO, OPT_NAWS));
  assert.deepEqual([...r.reply.slice(0, 3)], [IAC, WILL, OPT_NAWS]);
  assert.ok(t.setSize(50, 50).length > 0);
});

test('TTYPE IS reply only when enabled and only for exact SEND', () => {
  const t = new TelnetProtocol();
  // not enabled: SB TTYPE SEND ignored
  let r = t.processInbound(cmd(IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE));
  assert.equal(r.reply.length, 0);
  t.processInbound(cmd(IAC, DO, OPT_TTYPE));
  r = t.processInbound(cmd(IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE));
  assert.deepEqual(
    [...r.reply],
    [IAC, SB, OPT_TTYPE, 0, ...Buffer.from('xterm-256color'), IAC, SE],
  );
  // malformed multi-byte request: no reply
  r = t.processInbound(cmd(IAC, SB, OPT_TTYPE, TTYPE_SEND, 9, IAC, SE));
  assert.equal(r.reply.length, 0);
});

test('oversized subnegotiation discards until IAC SE, tail leaks nothing', () => {
  const t = new TelnetProtocol();
  t.processInbound(cmd(IAC, DO, OPT_TTYPE));
  const big = [IAC, SB, OPT_TTYPE, TTYPE_SEND, ...Array(400).fill(0x41), IAC, SE, 0x42, 0x43];
  const r = t.processInbound(Buffer.from(big));
  assert.equal(r.reply.length, 0); // truncated SB never answered
  assert.deepEqual([...r.data], [0x42, 0x43]); // data after SE resumes normally
});

test('CR NUL becomes single CR even across chunks; CR CR preserved', () => {
  const t = new TelnetProtocol();
  let r = t.processInbound(cmd(0x41, 0x0d));
  assert.deepEqual([...r.data], [0x41]);
  r = t.processInbound(cmd(0x00, 0x42));
  assert.deepEqual([...r.data], [0x0d, 0x42]);
  r = t.processInbound(cmd(0x0d, 0x0d, 0x43));
  assert.deepEqual([...r.data], [0x0d, 0x0d, 0x43]);
});

test('pending CR is preserved over intervening IAC control', () => {
  const t = new TelnetProtocol();
  let r = t.processInbound(cmd(0x41, 0x0d, IAC));
  assert.deepEqual([...r.data], [0x41]); // CR still pending through control
  r = t.processInbound(cmd(0xf6, 0x00, 0x42)); // IAC NOP, then NUL collapses CR
  assert.deepEqual([...r.data], [0x0d, 0x42]);
});

test('consecutive CR keeps latest pending: CR CR NUL -> CR CR', () => {
  const t = new TelnetProtocol();
  const r = t.processInbound(cmd(0x0d, 0x0d, 0x00));
  assert.deepEqual([...r.data], [0x0d, 0x0d]);
});

test('escaped IAC after pending CR emits CR then literal 0xff', () => {
  const t = new TelnetProtocol();
  const r = t.processInbound(cmd(0x0d, IAC, IAC));
  assert.deepEqual([...r.data], [0x0d, 0xff]);
});

test('escaped IAC inside SB counts toward cap and triggers discard', () => {
  const t = new TelnetProtocol();
  t.processInbound(cmd(IAC, DO, OPT_TTYPE));
  // option byte + 255 payload + escaped IAC exceeds MAX_SB_LEN (256)
  const payload = [IAC, SB, OPT_TTYPE, TTYPE_SEND, ...Array(255).fill(0x41), IAC, IAC, 0x61, IAC, SE, 0x62];
  const r = t.processInbound(Buffer.from(payload));
  assert.equal(r.reply.length, 0); // truncated/oversized SB never answered
  assert.deepEqual([...r.data], [0x62]); // only data after SE survives
});

test('end() flushes a trailing CR', () => {
  const t = new TelnetProtocol();
  t.processInbound(cmd(0x41, 0x0d));
  assert.deepEqual([...t.end()], [0x0d]);
  assert.equal(t.end().length, 0);
});

test('escaped IAC IAC yields literal 0xff byte', () => {
  const t = new TelnetProtocol();
  const r = t.processInbound(cmd(0x61, IAC, IAC, 0x62));
  assert.deepEqual([...r.data], [0x61, 0xff, 0x62]);
});

test('custom terminalType answers TTYPE with its own bytes; invalid rejected', () => {
  const t = new TelnetProtocol({ terminalType: 'vt100' });
  t.processInbound(cmd(IAC, DO, OPT_TTYPE));
  const r = t.processInbound(cmd(IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE));
  assert.deepEqual(
    [...r.reply],
    [IAC, SB, OPT_TTYPE, 0, ...Buffer.from('vt100'), IAC, SE],
  );
  assert.throws(() => new TelnetProtocol({ terminalType: 'ansi' }), /terminal type/i);
  assert.throws(() => new TelnetProtocol({ terminalType: 'xterm;evil' }), /terminal type/i);
});

test('encodeOutbound accepts a pre-encoded Buffer (CR/IAC rules still apply)', () => {
  const t = new TelnetProtocol();
  // iso-8859-1 'é' (0xE9) + literal 0xff byte + lone CR — escaping still runs.
  const out = t.encodeOutbound(Buffer.from([0x41, 0xe9, 0xff, 0x0d, 0x42]));
  assert.deepEqual([...out], [0x41, 0xe9, 0xff, 0xff, 0x0d, 0x0a, 0x42]);
});
