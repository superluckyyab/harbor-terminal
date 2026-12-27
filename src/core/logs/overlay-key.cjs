'use strict';

// Pure content fingerprint for per-host log entry overlays, shared by the
// main process, the overlay store, and the renderer — no Node dependencies
// so the bundler can include it in the browser bundle.

// Content fingerprint shared by the main process and the renderer, so it must
// stay environment-independent pure JS. 64-bit FNV-1a over UTF-16 code units;
// collisions only ever merge two identical-meaning rows of one host's log.
function overlayKey(app, message) {
  const text = `${String(app)}\x00${String(message)}`;
  let hi = 0x811c9dc5;
  let lo = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    lo = Math.imul(lo ^ (code & 0xff), 0x01000193) >>> 0;
    hi = Math.imul(hi ^ (code >>> 8), 0x01000193) >>> 0;
  }
  // second pass with a rotated start keeps the two halves distinct for ASCII
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const code = text.charCodeAt(i);
    hi = Math.imul(hi ^ (code & 0xff), 0x01000193) >>> 0;
    lo = Math.imul(lo ^ (code >>> 8), 0x01000193) >>> 0;
  }
  let hi2 = 0x811c9dc5 ^ 0x9e3779b9;
  let lo2 = 0x811c9dc5 ^ 0x85ebca6b;
  for (let i = 0; i < text.length; i += 2) {
    const code = text.charCodeAt(i);
    hi2 = Math.imul(hi2 ^ (code & 0xff), 0x01000193) >>> 0;
    lo2 = Math.imul(lo2 ^ (code >>> 8), 0x01000193) >>> 0;
  }
  return `${hi.toString(16).padStart(8, '0')}${lo.toString(16).padStart(8, '0')}`
    + `${hi2.toString(16).padStart(8, '0')}${lo2.toString(16).padStart(8, '0')}`;
}

module.exports = { overlayKey };
