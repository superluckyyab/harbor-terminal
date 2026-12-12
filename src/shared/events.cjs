'use strict';

// Event envelope names and bounded phase/state vocabulary shared by the
// stream, transfer, and audit surfaces. This module intentionally contains
// no transport, storage, or validation behavior.
module.exports = Object.freeze({
  VERSION: 1,
  STREAM_PHASES: Object.freeze(['connecting', 'connected', 'closed', 'failed']),
  TRANSFER_PHASES: Object.freeze(['waiting', 'running', 'done', 'failed', 'canceled']),
  TRANSFER_DIRECTIONS: Object.freeze(['upload', 'download']),
  AUDIT_OUTCOMES: Object.freeze(['sent', 'not-sent', 'delivery-unknown', 'outcome-unknown']),
  LOCK_STATES: Object.freeze(['unlocked', 'locked', 'unavailable']),
});
