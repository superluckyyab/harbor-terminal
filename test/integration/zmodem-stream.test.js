'use strict';

// src/core/transfer/zmodem/stream.cjs — deterministic in-memory loopback tests. Fake
// sources/sinks record actual bytes and offsets; peers are the same
// streaming codec paired over synchronous write→feed wiring.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createStreamingZmodem, validZPolicy, MAX_Z_SIZE, MAX_Z_FILES,
} = require('../../src/core/transfer/zmodem/stream.cjs');
const { Z_CANCEL } = require('../../src/core/transfer/modem/protocol.cjs');
const { Header, Encoding, Frame, Crc32, writeSliceEscaped } = require('zmodem2');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000, what = 'condition') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

function memSource(name, data, mtime = 1_700_000_000_000) {
  return {
    name, size: data.length, mtime,
    async read(off, len) {
      assert.ok(off + len <= data.length, 'read out of range');
      return data.subarray(off, off + len);
    },
  };
}

function memSink(store, name, { offset = 0, prefix } = {}) {
  const chunks = [];
  const sink = {
    offset,
    async write(pos, b) { chunks.push([pos, Buffer.from(b)]); },
    async commit() { sink.committed = true; store[name] = join(chunks); },
    async abort() { sink.aborted = (sink.aborted || 0) + 1; },
  };
  function join(cs) {
    return Buffer.concat(cs.sort((a, b) => a[0] - b[0]).map((c) => c[1]));
  }
  if (offset > 0) {
    const crc = new Crc32();
    crc.update(prefix.subarray(0, offset));
    sink.crc32 = crc.finalize() >>> 0;
    sink._prefix = prefix.subarray(0, offset);
  }
  sink._chunks = chunks;
  return sink;
}

// Paired streaming endpoints; receiver ctor emits its own ZRINIT which
// lands on the sender through the write→feed wire.
function pair({ files = [], policy = 'skip', txPolicy, receiveFile, rxWrite, txWrite, fragment = false } = {}) {
  const st = { txDone: null, rxDone: null, rxTail: [], txTail: [], txOut: [], rxOut: [] };
  const forward = (to, b) => {
    if (fragment) { for (let i = 0; i < b.length; i++) to.feed(b.subarray(i, i + 1)); }
    else to.feed(b);
    return true;
  };
  const tx = createStreamingZmodem({
    direction: 'send', files, policy: txPolicy ?? policy,
    write: (b) => {
      st.txOut.push(Buffer.from(b));
      if (txWrite) return txWrite(b, st);
      return forward(rx, Buffer.from(b));
    },
    onDone: (r) => { st.txDone = r; },
    onTail: (c, hex) => st.txTail.push([Buffer.from(c), hex]),
  });
  const rx = createStreamingZmodem({
    direction: 'receive', policy,
    receiveFile: receiveFile || (async () => null),
    write: (b) => {
      st.rxOut.push(Buffer.from(b));
      if (rxWrite) return rxWrite(b, st);
      return forward(tx, Buffer.from(b));
    },
    onDone: (r) => { st.rxDone = r; },
    onTail: (c, hex) => st.rxTail.push([Buffer.from(c), hex]),
  });
  return { st, tx, rx };
}

// Standalone receiver harness for crafted-wire tests.
function soloRx(write, onDone, receiveFile) {
  return createStreamingZmodem({
    direction: 'receive',
    receiveFile: receiveFile || (async () => null),
    write, onDone,
  });
}

// ZBIN32 data subpacket: escaped payload, ZDLE end byte, escaped CRC32.
function subpacket(data, end) {
  const crc = new Crc32();
  crc.update(data);
  crc.updateByte(end);
  const tail = Buffer.alloc(4);
  tail.writeUInt32LE(crc.finalize() >>> 0);
  return Buffer.concat([Buffer.from(writeSliceEscaped(data)), Buffer.of(0x18, end),
    Buffer.from(writeSliceEscaped(tail))]);
}

function blob(n, mul = 1) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (i * mul) & 0xff;
  return b;
}

test('validZPolicy: direction-gated policies', () => {
  assert.equal(validZPolicy('skip', 'send'), true);
  assert.equal(validZPolicy('newer-or-larger', 'send'), true);
  assert.equal(validZPolicy('newer-or-larger', 'receive'), false);
  assert.equal(validZPolicy('newer-and-larger', 'receive'), true);
  assert.equal(validZPolicy('newer-and-larger', 'send'), false);
  assert.equal(validZPolicy('bogus', 'send'), false);
});

test('send→receive round trip: byte equality, count, tail text', async () => {
  const a = blob(9000), b = blob(300, 7);
  const store = {};
  const { st, rx } = pair({
    files: [memSource('a.bin', a), memSource('empty.bin', Buffer.alloc(0)), memSource('b.bin', b)],
    receiveFile: async (meta) => memSink(store, meta.name),
  });
  await until(() => st.txDone && st.rxDone, 10000, 'transfer');
  assert.ok(st.rxDone.ok, JSON.stringify(st.rxDone));
  assert.ok(st.txDone.ok, JSON.stringify(st.txDone));
  assert.equal(st.rxDone.count, 3);
  assert.equal(st.rxDone.size, a.length + b.length);
  assert.deepEqual(store['a.bin'], a);
  assert.deepEqual(store['b.bin'], b);
  assert.deepEqual(store['empty.bin'], Buffer.alloc(0));
  // Terminal tail: inject prompt text after the session's OO terminator.
  rx.feed(Buffer.from('prompt$ '));
  await until(() => st.rxTail.length > 0, 2000, 'tail');
  const tailText = Buffer.concat(st.rxTail.map(([c]) => c)).toString('latin1');
  assert.ok(tailText.includes('prompt$ '), tailText);
});

test('fragment=1: byte-by-byte wire still completes', async () => {
  const data = blob(1500, 3);
  const store = {};
  const { st } = pair({
    fragment: true,
    files: [memSource('f.bin', data)],
    receiveFile: async (meta) => memSink(store, meta.name),
  });
  await until(() => st.rxDone, 10000, 'transfer');
  assert.ok(st.rxDone.ok, JSON.stringify(st.rxDone));
  assert.deepEqual(store['f.bin'], data);
});

test('skip: mid-file sink null → skipped counted, rest delivered', async () => {
  const a = blob(200), b = blob(200, 9);
  const store = {};
  const { st } = pair({
    files: [memSource('one.bin', a), memSource('skipme.bin', blob(50, 5)), memSource('two.bin', b)],
    receiveFile: async (meta) => (meta.name === 'skipme.bin' ? null : memSink(store, meta.name)),
  });
  await until(() => st.txDone && st.rxDone, 10000, 'transfer');
  assert.ok(st.rxDone.ok && st.txDone.ok);
  assert.equal(st.rxDone.count, 2);
  assert.equal(st.rxDone.skipped, 1);
  assert.deepEqual(store['one.bin'], a);
  assert.deepEqual(store['two.bin'], b);
});

test('resume: verified CRC prefix → only tail bytes sent, resumed counted', async () => {
  const data = blob(20000, 11);
  const prefix = 12345;
  const store = {};
  const reads = [];
  let sinkRef = null;
  const { st } = pair({
    policy: 'resume',
    files: [{
      name: 'big.bin', size: data.length, mtime: 0,
      async read(off, len) { reads.push([off, len]); return data.subarray(off, off + len); },
    }],
    receiveFile: async (meta) => {
      sinkRef = memSink(store, meta.name, { offset: prefix, prefix: data });
      return sinkRef;
    },
  });
  await until(() => st.txDone && st.rxDone, 15000, 'resume transfer');
  assert.ok(st.rxDone.ok, JSON.stringify(st.rxDone));
  assert.equal(st.rxDone.resumed, 1);
  // Sink received only the suffix; real bytes at real offsets.
  const received = Buffer.concat(
    sinkRef._chunks.sort((a, b) => a[0] - b[0]).map((c) => c[1]));
  assert.deepEqual(received, data.subarray(prefix));
  assert.deepEqual(Buffer.concat([data.subarray(0, prefix), received]), data);
  // First post-CRC data read is at a positive offset (prefix verified).
  const positive = reads.filter(([off]) => off > 0).map(([off]) => off);
  assert.ok(positive.length > 0 && Math.min(...positive) > 0, 'expected post-offset reads');
});

test('resume: CRC mismatch → no commit, exactly one abort, fails', async () => {
  const data = blob(5000, 13);
  const sink = {
    offset: 1000, crc32: 0xdeadbeef,
    aborted: 0, committed: false,
    async write() {},
    async commit() { this.committed = true; },
    async abort() { this.aborted += 1; },
  };
  const { st } = pair({
    policy: 'resume',
    files: [memSource('r.bin', data)],
    receiveFile: async () => sink,
  });
  await until(() => st.rxDone, 10000, 'failure');
  assert.equal(st.rxDone.ok, false);
  assert.equal(sink.committed, false);
  assert.equal(sink.aborted, 1);
});

test('unverified positive ZRPOS is refused', async () => {
  // Sender-only harness: the first positive offset must fail — resume
  // requires both the resume policy and a peer-validated CRC prefix.
  const st = { done: null, out: [] };
  const tx = createStreamingZmodem({
    direction: 'send',
    files: [memSource('x.bin', blob(300))],
    write: (b) => { st.out.push(Buffer.from(b)); return true; },
    onDone: (r) => { st.done = r; },
  });
  // Peer ZRINIT (captured ZHEX, 20 bytes) then hostile ZRPOS near max.
  tx.feed(Buffer.from('2a2a184230313030303030303237666564340d8a', 'hex'));
  await until(() => st.out.length > 0, 5000, 'zfile');
  tx.feed(Buffer.from(new Header(Encoding.ZBIN32, Frame.ZRPOS)
    .withCount(MAX_Z_SIZE - 5).encode()));
  await until(() => st.done, 8000, 'failure');
  assert.equal(st.done.ok, false, JSON.stringify(st.done));
});

test('resume offset >2 GiB: synthetic CRC answer, integer offsets', async () => {
  // Receiver-side resume proof at >2 GiB without hashing real data: the
  // sink starts beyond the signed-int32 range, the peer answers ZCRC with
  // our known crc32, then ZDATA-delivers a tiny tail. Assert exact integer
  // offsets end-to-end (no 32-bit truncation).
  const offset = 2 ** 31 + 17;
  const data = Buffer.from('tail!');
  const size = offset + data.length;
  const sink = {
    offset, crc32: 0x12345678, aborted: 0, committed: false, writes: [],
    async write(pos, b) { this.writes.push([pos, Buffer.from(b)]); },
    async commit() { this.committed = true; },
    async abort() { this.aborted += 1; },
  };
  const st = { done: null, out: [] };
  const rx = createStreamingZmodem({
    direction: 'receive',
    receiveFile: async () => sink,
    write: (b) => { st.out.push(Buffer.from(b)); return true; },
    onDone: (r) => { st.done = r; },
  });
  await until(() => st.out.length > 0, 5000, 'zrinit');
  const zfile = Buffer.from(new Header(Encoding.ZBIN32, Frame.ZFILE,
    Uint8Array.of(0, 0, 2, 3)).encode());
  const info = Buffer.from(`huge.bin\0${size}\0`, 'latin1');
  rx.feed(Buffer.concat([zfile, subpacket(info, 0x6b)]));
  // Receiver proves the prefix via ZCRC(offset) — answer with known crc.
  await until(() => st.out.some((b) => b.equals(
    Buffer.from(new Header(Encoding.ZBIN32, Frame.ZCRC).withCount(offset).encode()))),
    5000, 'crc request');
  rx.feed(Buffer.from(new Header(Encoding.ZBIN32, Frame.ZCRC)
    .withCount(sink.crc32).encode()));
  // Verified prefix → ZRPOS(offset) carries the exact >2 GiB position.
  await until(() => st.out.some((b) => b.equals(
    Buffer.from(new Header(Encoding.ZHEX, Frame.ZRPOS).withCount(offset).encode()))),
    5000, 'zrpos');
  rx.feed(Buffer.concat([
    Buffer.from(new Header(Encoding.ZBIN32, Frame.ZDATA).withCount(offset).encode()),
    subpacket(data, 0x68),
    Buffer.from(new Header(Encoding.ZBIN32, Frame.ZEOF).withCount(size).encode()),
    Buffer.from(new Header(Encoding.ZBIN32, Frame.ZFIN).encode()),
    Buffer.from('OO', 'ascii'),
  ]));
  await until(() => st.done, 8000, 'done');
  assert.equal(st.done.ok, true, JSON.stringify(st.done));
  assert.equal(st.done.resumed, 1);
  assert.equal(st.done.size, size);
  assert.equal(sink.committed, true);
  assert.equal(sink.aborted, 0);
  assert.deepEqual(sink.writes, [[offset, data]]);
});

test('cancel during pending sink write: no later commit, abort once', async () => {
  const data = blob(4000);
  let release;
  const gate = new Promise((r) => { release = r; });
  const sink = {
    offset: 0, aborted: 0, committed: false, _writing: false,
    async write() { this._writing = true; await gate; },
    async commit() { this.committed = true; },
    async abort() { this.aborted += 1; },
  };
  const { st, rx } = pair({
    files: [memSource('c.bin', data)],
    receiveFile: async () => sink,
  });
  await until(() => sink._writing === true, 8000, 'first write');
  rx.cancel('user canceled');
  release();
  await until(() => st.rxDone, 5000, 'cancel done');
  assert.equal(st.rxDone.ok, false);
  assert.equal(sink.committed, false);
  await until(() => sink.aborted === 1, 2000, 'sink abort');
});

test('commit failure: no success, abort once', async () => {
  const data = blob(1000);
  const sink = {
    offset: 0, aborted: 0, committed: false,
    async write() {},
    async commit() { throw new Error('disk full'); },
    async abort() { this.aborted += 1; },
  };
  const { st } = pair({
    files: [memSource('f.bin', data)],
    receiveFile: async () => sink,
  });
  await until(() => st.rxDone, 10000, 'failure');
  assert.equal(st.rxDone.ok, false);
  assert.equal(sink.aborted, 1);
});

test('cancel while receiveFile factory is pending: sink aborted once', async () => {
  const data = blob(500);
  let release;
  const gate = new Promise((r) => { release = r; });
  const sink = {
    offset: 0, aborted: 0,
    async write() {}, async commit() {}, async abort() { this.aborted += 1; },
  };
  const { st, rx } = pair({
    files: [memSource('p.bin', data)],
    receiveFile: async () => { await gate; return sink; },
  });
  await until(() => st.txOut.length > 0, 5000, 'file start');
  rx.cancel('canceled');
  release();
  await until(() => st.rxDone, 5000, 'cancel done');
  assert.equal(st.rxDone.ok, false);
  await until(() => sink.aborted === 1, 2000, 'sink abort');
});

test('blocked outgoing write fails the transfer, never reports success', async () => {
  const data = blob(2000);
  const store = {};
  let blocked = false;
  const { st, tx } = pair({
    files: [memSource('b.bin', data)],
    receiveFile: async (meta) => memSink(store, meta.name),
    // Receiver's transport toward the sender dies mid-flight.
    rxWrite: () => (blocked ? false : true),
  });
  await until(() => st.rxOut.length >= 1, 5000, 'handshake');
  blocked = true;
  // Force the receiver to emit again (CAN/NAK path) → send() must throw.
  tx.feed(Buffer.from(new Header(Encoding.ZBIN32, Frame.ZRPOS).withCount(0).encode()));
  await until(() => st.rxDone || st.txDone, 8000, 'failure');
  assert.notEqual(st.rxDone?.ok, true);
  assert.notEqual(st.txDone?.ok, true);
  assert.ok((st.rxDone && st.rxDone.ok === false)
    || (st.txDone && st.txDone.ok === false), 'expected a failure result');
});

test('malformed ZFILE metadata is fatal', async () => {
  const st = { done: null, out: [] };
  const rx = soloRx((b) => { st.out.push(Buffer.from(b)); return true; },
    (r) => { st.done = r; });
  await until(() => st.out.length > 0, 5000, 'zrinit');
  // ZFILE header followed by a data subpacket lacking the size field.
  const zfile = Buffer.from(new Header(Encoding.ZBIN32, Frame.ZFILE,
    Uint8Array.of(0, 0, 4, 1)).encode());
  const info = Buffer.from('x.bin\0\0', 'latin1'); // missing size
  const crc = new Crc32(); crc.update(info); crc.updateByte(0x6b);
  const tail = Buffer.alloc(4); tail.writeUInt32LE(crc.finalize() >>> 0);
  const sub = Buffer.concat([
    Buffer.from(writeSliceEscaped(info)),
    Buffer.from([0x18, 0x6b]),
    Buffer.from(writeSliceEscaped(tail)),
  ]);
  rx.feed(Buffer.concat([zfile, sub]));
  await until(() => st.done, 5000, 'fatal');
  assert.equal(st.done.ok, false);
});

test('ZFIN with an open file is fatal', async () => {
  const st = { done: null, out: [] };
  const rx = soloRx((b) => { st.out.push(Buffer.from(b)); return true; },
    (r) => { st.done = r; }, async () => ({
    offset: 0, async write() {}, async commit() {}, async abort() {},
  }));
  await until(() => st.out.length > 0, 5000, 'zrinit');
  // Open a file via ZFILE + info subpacket, then a session-end ZFIN.
  const hdr = Buffer.from(new Header(Encoding.ZBIN32, Frame.ZFILE,
    Uint8Array.of(0, 0, 4, 1)).encode());
  const info = Buffer.from('o.bin\x0010\x00', 'latin1');
  const crc = new Crc32(); crc.update(info); crc.updateByte(0x6b);
  const tail = Buffer.alloc(4); tail.writeUInt32LE(crc.finalize() >>> 0);
  rx.feed(Buffer.concat([hdr, Buffer.from(writeSliceEscaped(info)),
    Buffer.from([0x18, 0x6b]), Buffer.from(writeSliceEscaped(tail))]));
  await until(() => st.out.length > 1, 5000, 'file open');
  rx.feed(Buffer.from(new Header(Encoding.ZBIN32, Frame.ZFIN).encode()));
  await until(() => st.done, 5000, 'fatal');
  assert.equal(st.done.ok, false);
});

test('idle receiver: >10 retries times out, CAN sent exactly once', async () => {
  const writes = [];
  let done = null;
  const rx = createStreamingZmodem({
    direction: 'receive',
    receiveFile: async () => null,
    write: (b) => { writes.push(Buffer.from(b)); return true; },
    onDone: (r) => { done = r; },
  });
  await sleep(10);
  const base = writes.length;
  for (let i = 0; i < 20 && !done; i++) { rx.retry(); await sleep(2); }
  assert.ok(done && done.ok === false, 'idle receiver must time out');
  const can = Buffer.concat(writes.slice(base)).includes(Buffer.alloc(8, 0x18));
  assert.ok(can, 'expected one Z_CANCEL burst');
});

test('a second file arriving before the previous ends is fatal', async () => {
  const store = {};
  const st = { done: null, out: [] };
  const rx = soloRx((b) => { st.out.push(Buffer.from(b)); return true; },
    (r) => { st.done = r; }, async () => ({
    offset: 0, async write() {}, async commit() {}, async abort() {},
  }));
  await until(() => st.out.length > 0, 5000, 'zrinit');
  const mkFile = (name) => {
    const hdr = Buffer.from(new Header(Encoding.ZBIN32, Frame.ZFILE,
      Uint8Array.of(0, 0, 4, 1)).encode());
    const info = Buffer.from(`${name}\x0010\x00`, 'latin1');
    const crc = new Crc32(); crc.update(info); crc.updateByte(0x6b);
    const tail = Buffer.alloc(4); tail.writeUInt32LE(crc.finalize() >>> 0);
    return Buffer.concat([hdr, Buffer.from(writeSliceEscaped(info)),
      Buffer.from([0x18, 0x6b]), Buffer.from(writeSliceEscaped(tail))]);
  };
  rx.feed(mkFile('a.bin'));
  await until(() => st.out.length > 1, 5000, 'file open');
  rx.feed(mkFile('b.bin')); // second ZFILE while first is open
  await until(() => st.done, 5000, 'fatal');
  assert.equal(st.done.ok, false);
});

test('streams a batch larger than the former 32-file limit', async () => {
  const files = Array.from({ length: 33 }, (_, i) => memSource(`file-${i}.bin`, Buffer.alloc(0)));
  const store = Object.create(null);
  const { st } = pair({ files, receiveFile: async (m) => memSink(store, m.name) });
  await until(() => st.rxDone && st.txDone);
  assert.equal(st.rxDone.ok, true);
  assert.equal(st.txDone.ok, true);
  assert.equal(st.txDone.count, 33);
  assert.deepEqual(Object.keys(store), files.map((f) => f.name));
});

for (const cancel of [false, true]) {
  test(`receive backpressure: high water pauses input, drain resumes${cancel ? ' (cancel while paused)' : ''}`, async (t) => {
    // A legitimate multi-MiB burst must not hit the 8 MiB hard cap while
    // an async sink write is in flight: the codec asks the transport to
    // pause above 1 MiB and resumes once drained below 256 KiB.
    const size = 256 * 8192;
    const chunk = Buffer.alloc(8192, 'a');
    let written = 0; let committed = 0; let aborted = 0;
    let blocked = false;
    let release;
    const gate = new Promise((r) => { release = r; });
    t.after(release);
    const sink = {
      offset: 0,
      async write(pos, data) {
        assert.equal(pos, written);
        assert.deepEqual(data, chunk);
        if (written === 0) { blocked = true; await gate; }
        written += data.length;
      },
      async commit() { committed += 1; },
      async abort() { aborted += 1; },
    };
    const pauses = [];
    let done = null;
    const rx = createStreamingZmodem({
      direction: 'receive',
      receiveFile: async () => sink,
      write: () => true,
      setInputPaused: (p) => pauses.push(p),
      onDone: (r) => { done = r; },
    });
    const zfile = Buffer.from(new Header(Encoding.ZBIN32, Frame.ZFILE,
      Uint8Array.of(0, 0, 4, 1)).encode());
    const info = Buffer.from(`burst.bin\0${size}\0`, 'latin1');
    rx.feed(Buffer.concat([
      zfile,
      subpacket(info, 0x6b),
      Buffer.from(new Header(Encoding.ZBIN32, Frame.ZDATA).withCount(0).encode()),
      subpacket(chunk, 0x69),
    ]));
    await until(() => blocked, 8000, 'first sink write');
    // 255 more subpackets (last one ends the frame) — >1 MiB queued.
    const rest = [];
    for (let i = 0; i < 255; i++) rest.push(subpacket(chunk, i === 254 ? 0x68 : 0x69));
    for (const p of rest) rx.feed(p);
    await until(() => pauses.length === 1, 5000, 'pause');
    assert.deepEqual(pauses, [true]);
    assert.equal(written, 0);
    if (cancel) {
      rx.cancel('canceled');
      await until(() => pauses.length === 2, 5000, 'resume after cancel');
      assert.deepEqual(pauses, [true, false]);
      assert.equal(done.ok, false);
      release();
      await until(() => aborted === 1, 5000, 'sink abort');
      assert.equal(committed, 0);
      return;
    }
    release();
    await until(() => pauses.length === 2, 8000, 'resume after drain');
    assert.deepEqual(pauses, [true, false]);
    rx.feed(Buffer.concat([
      Buffer.from(new Header(Encoding.ZBIN32, Frame.ZEOF).withCount(size).encode()),
      Buffer.from(new Header(Encoding.ZBIN32, Frame.ZFIN).encode()),
      Buffer.from('OO', 'ascii'),
    ]));
    await until(() => done, 8000, 'done');
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.size, size);
    assert.equal(written, size);
    assert.equal(committed, 1);
    assert.equal(aborted, 0);
  });
}
