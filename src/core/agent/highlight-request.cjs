'use strict';

async function handleHighlightRequest(store, request, owns = () => true) {
  const live = () => {
    try { return owns() === true; } catch { return false; }
  };
  if (!live()) return { ok: false, error: 'Highlight rules access was revoked' };
  if (request.op === 'highlight-list') {
    await store.load();
    if (!live()) return { ok: false, error: 'Highlight rules access was revoked' };
    const result = store.list({ ruleId: request.ruleId });
    if (request.ruleId && result.rules.length === 0) {
      return { ok: false, error: 'no highlight rule has that id' };
    }
    if (!live()) return { ok: false, error: 'Highlight rules access was revoked' };
    return { ok: true, ...result };
  }
  if (request.op === 'highlight-edit') {
    const result = await store.edit(request.operation, live);
    if (!live()) return { ok: false, error: 'Highlight rules access was revoked' };
    return result;
  }
  return { ok: false, error: 'unsupported operation' };
}

module.exports = { handleHighlightRequest };
