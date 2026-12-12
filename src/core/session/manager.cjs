'use strict';

// Bounded lifecycle registry for live terminal runtimes. The manager owns
// capacity and duplicate enforcement in one place; transport teardown stays
// with the caller because teardown policy differs by session kind.
function createSessionManager({ limit }) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error('Session limit must be a positive integer');
  const entries = new Map();
  return {
    get size() { return entries.size; },
    get limit() { return limit; },
    get(id) { return entries.get(id); },
    has(id) { return entries.has(id); },
    set(id, entry) {
      if (entries.has(id)) throw new Error('Session id already exists');
      if (entries.size >= limit) throw new Error(`Session limit reached (${limit})`);
      entries.set(id, entry);
      return entry;
    },
    delete(id) { return entries.delete(id); },
    keys() { return entries.keys(); },
    values() { return entries.values(); },
    entries() { return entries.entries(); },
    clear() { entries.clear(); },
  };
}

module.exports = { createSessionManager };
