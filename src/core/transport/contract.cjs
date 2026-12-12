'use strict';

// PTY-compatible transport contract shared by socket and serial adapters:
// onData(cb), onExit(cb), write(text), resize(cols, rows), kill(). onExit
// fires exactly once with { exitCode, signal }.

function sanitizeError(err) {
  const msg = err && err.message ? err.message : String(err);
  return msg.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function makeAdapter() {
  const dataCbs = [];
  const exitCbs = [];
  const state = { exited: false };
  const emitExit = (exitCode, signal = null) => {
    if (state.exited) return;
    state.exited = true;
    for (const cb of exitCbs) {
      try { cb({ exitCode, signal }); } catch { /* listener error */ }
    }
  };
  const emitData = (text) => {
    if (state.exited) return;
    for (const cb of dataCbs) {
      try { cb(text); } catch { /* listener error */ }
    }
  };
  return {
    state,
    emitExit,
    emitData,
    onData(cb) { dataCbs.push(cb); },
    onExit(cb) { exitCbs.push(cb); },
  };
}

module.exports = { makeAdapter, sanitizeError };
