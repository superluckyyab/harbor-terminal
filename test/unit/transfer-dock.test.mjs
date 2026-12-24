import test from 'node:test';
import assert from 'node:assert/strict';
import { createTransferDock } from '../../src/renderer/transfer-dock.mjs';


// Minimal fake DOM: elements support the subset transfer-dock uses.
class El {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.title = '';
    this.value = '';
    this.listeners = {};
    this.className = '';
    this.parentElement = null;
    const self = this;
    this.classList = {
      add: (...c) => { self.className = `${self.className} ${c.join(' ')}`.trim(); },
      remove: (...c) => { self.className = self.className.split(' ').filter((x) => x && !c.includes(x)).join(' '); },
      toggle: (c, on) => { on ? self.classList.add(c) : self.classList.remove(c); },
      contains: (c) => self.className.split(' ').includes(c),
    };
  }
  set innerHTML(v) {
    this._html = v;
    this.children = [];
    // Build the fixed row subtree the dock queries (icon/summary/target/
    // progress/percent/button) — the real markup is static.
    if (v.includes('transfer-summary')) {
      const icon = new El('span'); icon.className = 'transfer-icon';
      const sum = new El('span'); sum.className = 'transfer-summary';
      const tgt = new El('span'); tgt.className = 'transfer-target';
      const line = new El('div'); line.className = 'transfer-line';
      line.appendChild(sum); line.appendChild(tgt);
      const prog = new El('progress');
      const pct = new El('span');
      const track = new El('div'); track.className = 'transfer-track';
      track.appendChild(prog); track.appendChild(pct);
      const content = new El('div'); content.className = 'transfer-content';
      content.appendChild(line); content.appendChild(track);
      const btn = new El('button');
      const wrap = new El('div'); wrap.appendChild(btn);
      this.appendChild(icon); this.appendChild(content); this.appendChild(wrap);
    }
  }
  get innerHTML() { return this._html || ''; }
  appendChild(c) { this.children.push(c); c.parentElement = this; return c; }
  replaceChildren(...cs) { this.children = cs; for (const c of cs) c.parentElement = this; }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this); }
  addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); }
  querySelector(sel) {
    // Supports '.cls', 'tag', and '.cls > tag' (child combinator).
    const m = sel.match(/^([.#]?[\w-]+)(?:\s*>\s*([.#]?[\w-]+))?$/);
    if (!m) return null;
    const norm = (s) => s.replace(/^[.#]/, '');
    const matchOne = (n, s) => {
      const bare = norm(s);
      const isCls = s.startsWith('.');
      return isCls ? n.className.split(' ').includes(bare)
        : n.tagName === bare.toUpperCase();
    };
    const find = (n, s) => {
      for (const c of n.children) {
        if (matchOne(c, s)) return c;
        const r = find(c, s); if (r) return r;
      }
      return null;
    };
    const first = find(this, m[1]);
    if (!first || !m[2]) return first;
    for (const c of first.children) if (matchOne(c, m[2])) return c;
    return null;
  }
  querySelectorAll() { return []; }
  setAttribute(k, v) { this[`attr_${k}`] = v; }
  getAttribute(k) { return this[`attr_${k}`]; }
  removeAttribute(k) { delete this[`attr_${k}`]; }
  matches() { return false; }
  click() { for (const fn of this.listeners.click || []) fn({ isTrusted: true }); }
  focus() {}
}

globalThis.document = {
  createElement: (tag) => new El(tag),
  body: { matches: () => false },
};

function harness({ cancelResult = true, onStatus = () => {} } = {}) {
  const ids = ['transfer-dock', 'transfer-jobs', 'transfer-empty', 'transfer-hide'];
  const els = Object.fromEntries(ids.map((id) => [id, new El(id === 'transfer-jobs' ? 'ol' : 'div')]));
  const handlers = [];
  const statuses = [];
  const api = {
    onSftpTransfer: (fn) => handlers.push(fn),
    cancelSftpTransfer: async () => cancelResult,
  };
  const dock = createTransferDock({
    $: (id) => els[id],
    api,
    fmtBytes: (n) => `${n}B`,
    setStatus: (t, isErr) => { statuses.push([t, isErr]); onStatus(t, isErr); },
    layout: () => {},
  });
  const emit = (m) => { for (const fn of handlers) fn(m); };
  const jobEl = () => els['transfer-jobs'].children[0];
  const cancelBtn = () => {
    const li = jobEl();
    return li ? li.querySelector('button') : null;
  };
  return { els, emit, dock, jobEl, cancelBtn, statuses };
}

const base = (phase, token, extra = {}) => ({
  phase, token, direction: 'download', text: `${phase} text`,
  total: 100, bytes: phase === 'running' ? 40 : 100, startedAt: 0, ...extra,
});

test('waiting -> running -> done renders one row; next transfer replaces it', () => {
  const h = harness();
  assert.equal(h.dock.isBusy(), false);
  h.emit(base('waiting', 'a'));
  assert.equal(h.dock.isBusy(), true);
  assert.equal(h.els['transfer-dock'].hidden, false);
  h.emit(base('running', 'a'));
  assert.equal(h.dock.isBusy(), true);
  assert.equal(h.jobEl().dataset.phase, 'running');
  h.emit(base('done', 'a'));
  assert.equal(h.dock.isBusy(), false);
  assert.equal(h.jobEl().dataset.phase, 'done');
  h.emit(base('waiting', 'b'));
  assert.equal(h.els['transfer-jobs'].children.length, 1);
  assert.equal(h.jobEl().dataset.phase, 'waiting');
});

test('successful upload records completion status and immediately clears its row', () => {
  const h = harness();
  h.emit(base('waiting', 'upload', { direction: 'upload' }));
  h.emit(base('running', 'upload', { direction: 'upload' }));
  h.emit(base('done', 'upload', { direction: 'upload', text: 'Upload complete.' }));
  assert.deepEqual(h.statuses.at(-1), ['Upload complete.', false]);
  assert.equal(h.els['transfer-jobs'].children.length, 0);
  assert.equal(h.els['transfer-empty'].hidden, false);
  assert.equal(h.els['transfer-dock'].hidden, true);
});

test('downloads and failed, canceled or warning uploads remain reviewable', () => {
  for (const final of [
    base('done', 'download'),
    base('failed', 'failed', { direction: 'upload' }),
    base('canceled', 'canceled', { direction: 'upload' }),
    base('done', 'warning', { direction: 'upload', warning: 'Receiver did not confirm final marker' }),
  ]) {
    const h = harness();
    h.emit(base('waiting', final.token, { direction: final.direction }));
    h.emit(final);
    assert.equal(h.els['transfer-jobs'].children.length, 1, `${final.phase}/${final.token} remains`);
    assert.equal(h.els['transfer-dock'].hidden, false);
  }
});

test('a completion status callback cannot clear a newer transfer', () => {
  let h;
  h = harness({
    onStatus: (text) => {
      if (text === 'done text') h.emit(base('waiting', 'newer', { direction: 'download' }));
    },
  });
  h.emit(base('waiting', 'old', { direction: 'upload' }));
  h.emit(base('running', 'old', { direction: 'upload' }));
  h.emit(base('done', 'old', { direction: 'upload' }));
  assert.equal(h.jobEl().dataset.phase, 'waiting');
  assert.equal(h.jobEl().querySelector('.transfer-summary').textContent, 'waiting text');
  assert.equal(h.els['transfer-dock'].hidden, false);
  h.emit(base('done', 'old', { direction: 'upload' }));
  assert.equal(h.jobEl().dataset.phase, 'waiting', 'stale completion does not clear the active token');
});

test('waiting cannot clobber an active transfer; stale and duplicate events ignored', () => {
  const h = harness();
  h.emit(base('waiting', 'a'));
  h.emit(base('running', 'a'));
  h.emit(base('waiting', 'b')); // different token while active — ignored
  assert.equal(h.jobEl().dataset.phase, 'running');
  h.emit(base('running', 'a', { bytes: 80 }));
  h.emit(base('waiting', 'a')); // rollback for same token after running — ignored
  assert.equal(h.jobEl().dataset.phase, 'running');
  h.emit(base('running', 'zzz')); // unknown token — ignored
  assert.equal(h.jobEl().dataset.phase, 'running');
  h.emit(base('done', 'a'));
  h.emit(base('done', 'a')); // final-token duplicate — ignored
  assert.equal(h.jobEl().dataset.phase, 'done');
});

test('cancel: refused re-enables, accepted stays disabled, stale async cannot touch new row', async () => {
  const h = harness({ cancelResult: false });
  h.emit(base('waiting', 'a', { cancelable: true }));
  h.emit(base('running', 'a', { cancelable: true }));
  const btn = h.cancelBtn();
  assert.equal(btn.hidden, false);
  const pending = btn.listeners.click[0]({ isTrusted: true });
  assert.equal(btn.disabled, true);
  await pending;
  assert.equal(btn.disabled, false, 'refused cancel re-enables');
  assert.equal(btn.hidden, false);

  // Accepted cancel stays disabled.
  const h2 = harness({ cancelResult: true });
  h2.emit(base('waiting', 'b', { cancelable: true }));
  h2.emit(base('running', 'b', { cancelable: true }));
  const btn2 = h2.cancelBtn();
  await btn2.listeners.click[0]({ isTrusted: true });
  assert.equal(btn2.disabled, true, 'accepted cancel stays disabled');
  assert.equal(btn2.hidden, false);

  // Stale async cancel settling after replacement cannot touch the new row.
  let resolveCancel;
  const h3 = { els: null };
  const handlers3 = [];
  const els3 = Object.fromEntries(['transfer-dock', 'transfer-jobs', 'transfer-empty', 'transfer-hide']
    .map((id) => [id, new El(id === 'transfer-jobs' ? 'ol' : 'div')]));
  const api3 = {
    onSftpTransfer: (fn) => handlers3.push(fn),
    cancelSftpTransfer: () => new Promise((res) => { resolveCancel = res; }),
  };
  createTransferDock({ $: (id) => els3[id], api: api3, fmtBytes: (n) => `${n}B`,
    setStatus: () => {}, layout: () => {} });
  const emit3 = (m) => { for (const fn of handlers3) fn(m); };
  emit3(base('waiting', 'x', { cancelable: true }));
  emit3(base('running', 'x', { cancelable: true }));
  const oldBtn = els3['transfer-jobs'].children[0].querySelector('button');
  const clickP = oldBtn.listeners.click[0]({ isTrusted: true });
  emit3(base('done', 'x'));
  emit3(base('waiting', 'y', { cancelable: true }));
  const newBtn = els3['transfer-jobs'].children[0].querySelector('button');
  resolveCancel(false); // stale refusal lands after replacement
  await clickP;
  assert.equal(newBtn.disabled, false, 'stale cancel result must not touch the new row');
});

test('hide drops a finished row but keeps an active one for View->Transfer', () => {
  const h = harness();
  h.emit(base('waiting', 'a'));
  h.emit(base('running', 'a'));
  h.els['transfer-hide'].click();
  assert.equal(h.els['transfer-dock'].hidden, true);
  assert.equal(h.els['transfer-jobs'].children.length, 1, 'active row survives hide');
  h.dock.toggle(); // View -> Transfer shows it again
  assert.equal(h.els['transfer-dock'].hidden, false);
  assert.equal(h.els['transfer-jobs'].children.length, 1);
  h.emit(base('done', 'a'));
  h.els['transfer-hide'].click();
  assert.equal(h.els['transfer-jobs'].children.length, 0, 'finished row dropped on hide');
  assert.equal(h.els['transfer-empty'].hidden, false);
});
