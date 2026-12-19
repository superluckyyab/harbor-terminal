'use strict';

// src/core/transfer/zmodem/ssh.cjs — ZHEX start scanner + the offer→consent→wire arbiter.
// Real captured lrzsz 0.13.1 headers:
//   lrz emits ZRINIT: 2a2a1842 + "0100000027fed4" + 0d 8a + 11(XON)
//   lsz emits ZRQINIT: 2a2a1842 + "00000000000000" + 0d 8a + 11(XON)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createZStartScanner, createSshZmodem } = require('../../src/core/transfer/zmodem/ssh.cjs');
const { createZModem, Z_CANCEL } = require('../../src/core/transfer/modem/protocol.cjs');

const LRZ = Buffer.from('2a2a184230313030303030303237666564340d8a11', 'hex');
const LSZ = Buffer.from('2a2a184230303030303030303030303030300d8a11', 'hex');
const HDR = 20;

function scanner() {
  const texts = [], starts = [];
  const sc = createZStartScanner({
    onText: (b) => texts.push(Buffer.from(b)),
    onStart: (d, h, r) => starts.push({ d, h: Buffer.from(h), r: Buffer.from(r) }),
    tailMs: 30,
  });
  return { sc, texts, starts, text: () => Buffer.concat(texts) };
}

test('scanner: byte-by-byte detection of both captured headers', () => {
  {
    const { sc, texts, starts } = scanner();
    for (const b of LRZ) sc.feed(Buffer.from([b]));
    assert.equal(starts.length, 1);
    assert.equal(starts[0].d, 'send'); // ZRINIT (01) → peer receives, we send
    assert.equal(starts[0].h.length, HDR);
    assert.equal(starts[0].r.length, 0); // trailing XON belongs to next feed
    sc.feed(Buffer.from([0x00])); // flush path: XON+next byte → text
    assert.deepEqual(Buffer.concat(texts), Buffer.from([0x11, 0x00]));
    sc.dispose();
  }
  {
    const { sc, texts, starts } = scanner();
    for (const b of LSZ) sc.feed(Buffer.from([b]));
    assert.equal(starts.length, 1);
    assert.equal(starts[0].d, 'receive'); // ZRQINIT (00) → peer sends
    assert.equal(starts[0].r.length, 0);
    assert.deepEqual(Buffer.concat(texts), Buffer.from([0x11])); // trailing XON as text
    sc.dispose();
  }
});

test('scanner: prefix text, header, and tail in one chunk', () => {
  const { sc, texts, starts, text } = scanner();
  sc.feed(Buffer.concat([Buffer.from('prompt$ '), LSZ, Buffer.from('after')]));
  assert.equal(starts.length, 1);
  assert.equal(starts[0].d, 'receive');
  assert.deepEqual(starts[0].r, Buffer.concat([Buffer.from([0x11]), Buffer.from('after')]));
  assert.deepEqual(text(), Buffer.from('prompt$ '));
  sc.dispose();
});

test('scanner: multibyte text passes through unaltered', () => {
  const { sc, starts, text } = scanner();
  const utf = Buffer.from('héllo wörld $ ', 'utf8');
  for (const b of utf) sc.feed(Buffer.from([b]));
  sc.feed(LRZ.subarray(0, 8)); // partial header held
  for (const b of LRZ.subarray(8)) sc.feed(Buffer.from([b]));
  assert.equal(starts.length, 1);
  // The post-header XON byte lands in the following feed as plain text.
  assert.deepEqual(text(), Buffer.concat([utf, Buffer.from([0x11])]));
  sc.dispose();
});

test('scanner: bad CRC and fake magic emit as ordinary text', () => {
  const bad = Buffer.from(LRZ);
  bad[10] ^= 0x07; // corrupt a hex digit → CRC fails
  const { sc, starts, text } = scanner();
  sc.feed(bad);
  assert.equal(starts.length, 0);
  assert.deepEqual(text(), bad);
  const fake = Buffer.from('noise **\x18Bzzzzzzzzzzzzzz\r\n more');
  sc.feed(fake);
  assert.equal(starts.length, 0);
  sc.dispose();
});

test('scanner: lone star and held fragment flush on timeout', async () => {
  const { sc, text } = scanner();
  sc.feed(Buffer.from('a*b'));
  sc.flush();
  assert.deepEqual(text(), Buffer.from('a*b'));
  sc.feed(Buffer.from('ok **')); // possible header start — held
  assert.deepEqual(text(), Buffer.from('a*bok '));
  await new Promise((r) => setTimeout(r, 80)); // > tailMs
  sc.feed(Buffer.from('tail'));
  assert.deepEqual(text(), Buffer.from('a*bok **tail'));
  sc.dispose();
});

// ---- arbiter loopback ----
// Wire: arbiter's write() goes straight into the peer codec's feed(); the
// peer's write() is remote terminal output → arbiter.feed() (through the
// scanner while idle, the streaming codec once the wire is live). Both
// codecs are async — tests poll for results.
const { createStreamingZmodem } = require('../../src/core/transfer/zmodem/stream.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await sleep(5);
  }
}
function memSource(name, data) {
  return { name, size: data.length, mtime: 1_700_000_000_000,
    async read(off, len) { return data.subarray(off, off + len); } };
}
function memSink(store, name) {
  const chunks = [];
  return { offset: 0,
    async write(pos, b) { chunks.push([pos, Buffer.from(b)]); },
    async commit() { store[name] = Buffer.concat(chunks.sort((a, b2) => a[0] - b2[0]).map((c) => c[1])); },
    async abort() { store[name + '.aborted'] = true; } };
}
function harness({ onOffer, offerMs } = {}) {
  const writes = [], texts = [];
  let peer = null, offerDir = null, doneR = null;
  const opts = {
    write: (b) => { writes.push(Buffer.from(b)); peer.feed(b); return true; },
    onText: (b) => texts.push(Buffer.from(b)),
    onOffer: onOffer || ((d) => { offerDir = d; return true; }),
    onProgress: () => {},
    onDone: (r) => { doneR = r; },
  };
  if (offerMs) opts.offerMs = offerMs;
  const arb = createSshZmodem(opts);
  return {
    arb, writes, texts,
    get offerDir() { return offerDir; },
    get done() { return doneR; },
    setPeer(p) { peer = p; },
    peerWrite: (b) => arb.feed(Buffer.from(b)),
  };
}

test('arbiter: rz (ZRINIT) → no writes before consent; send 2 files incl empty', async () => {
  const h = harness();
  const payload = Buffer.alloc(3000);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
  const store = {};
  let peerRes = null;
  h.setPeer(createStreamingZmodem({
    direction: 'receive',
    receiveFile: async (meta) => memSink(store, meta.name),
    write: h.peerWrite,
    onDone: (r2) => { peerRes = r2; },
  }));
  h.peerWrite(LRZ);
  await until(() => h.offerDir === 'send');
  assert.equal(h.writes.length, 0); // consent gate: nothing written yet
  const ok = h.arb.send([memSource('a.bin', payload), memSource('empty.bin', Buffer.alloc(0))]);
  assert.equal(ok, true);
  await Promise.all([until(() => h.done), until(() => peerRes)]);
  assert.ok(peerRes.ok, JSON.stringify(peerRes));
  assert.equal(peerRes.count, 2);
  assert.deepEqual(store['a.bin'], payload);
  assert.deepEqual(store['empty.bin'], Buffer.alloc(0));
  assert.ok(h.done.ok && h.done.sent === payload.length, JSON.stringify(h.done));
  h.peerWrite(Buffer.from('prompt$ '));
  assert.equal(Buffer.concat(h.texts).toString(), 'prompt$ ');
  assert.ok(!h.writes.some((w) => w.includes('rz', 0, 'latin1')));
  h.arb.dispose();
});

test('arbiter: sz (ZRQINIT) → receive two files, all octets', async () => {
  const h = harness();
  const a = Buffer.alloc(2048);
  for (let i = 0; i < a.length; i++) a[i] = i & 0xff;
  const b = Buffer.alloc(300);
  for (let i = 0; i < b.length; i++) b[i] = (i * 53) & 0xff;
  let peerRes = null;
  h.setPeer(createStreamingZmodem({
    direction: 'send',
    files: [memSource('one.bin', a), memSource('two.bin', b)],
    write: h.peerWrite,
    onDone: (r2) => { peerRes = r2; },
  }));
  h.peerWrite(LSZ); // remote `sz` ZRQINIT through scanner
  await until(() => h.offerDir === 'receive');
  assert.equal(h.writes.length, 0);
  const store = {};
  assert.equal(h.arb.receive(async (meta) => memSink(store, meta.name)), true);
  await Promise.all([until(() => h.done), until(() => peerRes)]);
  assert.ok(h.done.ok && h.done.count === 2 && h.done.size === a.length + b.length,
    JSON.stringify(h.done));
  assert.ok(peerRes.ok, JSON.stringify(peerRes));
  assert.deepEqual(store['one.bin'], a);
  assert.deepEqual(store['two.bin'], b);
  h.arb.dispose();
});

test('arbiter: expired offer writes nothing (no CAN) and reports failure', async () => {
  const h = harness({ offerMs: 30 });
  h.setPeer({ feed() {} }); // no peer needed; offer never consented
  h.peerWrite(LRZ);
  await until(() => h.offerDir === 'send');
  await until(() => h.done, 2000);
  assert.equal(h.done.ok, false);
  assert.match(h.done.error, /expired/i);
  assert.equal(h.writes.length, 0); // offer timeout must not write a CAN
  h.arb.dispose();
});

test('arbiter: cancel while waiting emits Z_CANCEL once', async () => {
  const h = harness();
  h.setPeer({ feed() {} });
  h.peerWrite(LRZ);
  await until(() => h.offerDir === 'send');
  h.arb.cancel('no thanks');
  assert.equal(h.writes.length, 1);
  assert.deepEqual(h.writes[0], Z_CANCEL);
  h.arb.cancel('again'); // no second burst — state already stopped
  assert.equal(h.writes.length, 1);
  assert.ok(h.done && !h.done.ok);
  h.arb.dispose();
});

test('arbiter: declined offer suppresses re-offer briefly, text resumes', async () => {
  const h = harness();
  h.setPeer({ feed() {} });
  h.peerWrite(LRZ);
  await until(() => h.offerDir === 'send');
  h.arb.cancel('canceled'); // wire stopped → bounded quiet window
  h.arb.feed(Buffer.from('quiet period output')); // inside 250ms: dropped
  assert.equal(h.texts.length, 0);
  await sleep(300);
  h.arb.feed(Buffer.from('normal $ '));
  assert.deepEqual(Buffer.concat(h.texts), Buffer.from('normal $ '));
  h.arb.dispose();
});
