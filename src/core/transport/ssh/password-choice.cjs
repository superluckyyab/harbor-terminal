'use strict';

function choicesFor(snapshot, username) {
  const entries = snapshot?.store?.entries;
  const credentials = snapshot?.credentials;
  if (!Array.isArray(entries) || !Array.isArray(credentials)) return [];
  const passwords = new Set(credentials.filter((row) => row?.hasPassword === true)
    .map((row) => row.id));
  return entries.filter((entry) => entry?.kind === 'ssh'
      && typeof entry.id === 'string' && typeof entry.name === 'string'
      && (username === null || !entry.user || entry.user === username) && passwords.has(entry.id))
    .map(({ id, name }) => ({ id, name }));
}

function createSshPasswordChoice({ snapshot, answers, owns }) {
  let selectedId = null;
  const live = (signal) => !signal?.aborted && owns(signal);
  const validAnswers = (value) => Array.isArray(value) && value.length === 1
    && typeof value[0] === 'string';

  return {
    async list(username, signal) {
      if (!live(signal)) return [];
      try {
        const value = await snapshot();
        return live(signal) ? choicesFor(value, username) : [];
      } catch { return []; }
    },
    async choose(id, username, offeredIds, signal) {
      if (!Array.isArray(offeredIds) || !offeredIds.includes(id) || !live(signal)) return null;
      let value;
      try { value = await answers(id, username, null, () => live(signal)); } catch { return null; }
      if (!live(signal) || !validAnswers(value)) {
        value?.fill?.('');
        return null;
      }
      selectedId = id;
      return value;
    },
    async remembered(username, signal) {
      if (!selectedId || !live(signal)) return null;
      const id = selectedId;
      let value;
      try { value = await answers(id, username, null, () => live(signal)); } catch { value = null; }
      if (!live(signal) || !validAnswers(value)) {
        value?.fill?.('');
        if (selectedId === id) selectedId = null;
        return null;
      }
      return value;
    },
    useSaved(id) { selectedId = id; },
    clear() { selectedId = null; },
  };
}

module.exports = { choicesFor, createSshPasswordChoice };
