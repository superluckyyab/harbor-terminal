export function isAutoZEventCurrent(state, message) {
  return Boolean(state && message && message.token === state.token
    && message.sessionId === state.sessionId);
}

export function finishAutoZProgress(state, message, {
  setText = () => {}, setStatus = () => {}, dismiss = () => {},
} = {}) {
  if (!isAutoZEventCurrent(state, message) || message.phase !== 'done') {
    return { action: 'ignore', text: null };
  }
  const action = message.ok === true && state.direction === 'send'
    && message.direction === 'send' && !message.warning ? 'dismiss' : 'review';
  const extras = [
    message.skipped ? `${message.skipped} skipped` : null,
    message.resumed ? `${message.resumed} resumed` : null,
    message.warning ? message.warning : null,
  ].filter(Boolean);
  const text = message.ok === true
    ? `ZMODEM complete — ${message.count != null ? `${message.count} file(s), ` : ''}${message.bytes ?? 0} bytes.${extras.length ? ` (${extras.join(', ')})` : ''}`
    : `ZMODEM failed: ${message.error || 'transfer failed'}`;
  setText(text);
  if (action === 'dismiss') {
    setStatus(text);
    dismiss();
  }
  return { action, text };
}
