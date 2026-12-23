import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPinnedSearches, normalizePinnedSearchTerm, PINNED_SEARCH_LIMIT,
} from '../../src/renderer/pinned-search.mjs';

function harness() {
  const live = [];
  const pinned = createPinnedSearches({
    createAddon(target, term, report) {
      const addon = { target, value: term.value, find: () => report(3), dispose: () => live.splice(live.indexOf(addon), 1) };
      live.push(addon);
      return addon;
    },
  });
  return { pinned, shown: () => live.map((a) => `${a.target}:${a.value}`) };
}

test('terms get distinct colors, a removed color is reused, and the limit holds', () => {
  const { pinned } = harness();
  for (let i = 0; i < PINNED_SEARCH_LIMIT; i++) assert.equal(pinned.add(`t${i}`).ok, true);
  assert.equal(new Set(pinned.terms.map((t) => t.color)).size, PINNED_SEARCH_LIMIT);
  assert.equal(pinned.add('extra').ok, false);
  const { color } = pinned.terms[2];
  assert.equal(pinned.remove('t2'), true);
  assert.equal(pinned.add('again').term.color, color);
  assert.equal(pinned.add('AGAIN').added, false, 'matching ignores case, so duplicates do too');
});

test('highlights follow the target and yield to the active query', () => {
  const { pinned, shown } = harness();
  pinned.add('foo');
  pinned.add('bar');
  assert.deepEqual(shown(), []);
  pinned.activate('A');
  assert.deepEqual(shown(), ['A:foo', 'A:bar']);
  assert.equal(pinned.hasHits, true);
  pinned.setActiveQuery('FOO');
  assert.deepEqual(shown(), ['A:bar']);
  pinned.setActiveQuery('foo', true);
  assert.deepEqual(shown(), ['A:bar', 'A:foo']);
  pinned.activate('B');
  assert.deepEqual(shown(), ['B:foo', 'B:bar']);
  pinned.deactivate();
  assert.deepEqual(shown(), []);
  assert.equal(pinned.terms.length, 2, 'closing search keeps the terms');
});

test('selections must be one bounded printable line', () => {
  assert.equal(normalizePinnedSearchTerm('  systemcheck '), 'systemcheck');
  for (const bad of ['', '  ', 'a\nb', 'x'.repeat(257), null]) assert.equal(normalizePinnedSearchTerm(bad), null);
});
