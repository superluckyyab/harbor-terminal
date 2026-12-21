'use strict';

// Connection-recovery policy. Built-in SSH reconnects in place after an
// unexpected drop: the transport object (and therefore the Harbor session,
// its tab, and any user-granted Agent takeover) survives the outage while
// the byte channel underneath is re-established. Interactive logouts and
// user-initiated closes are final and never reconnect.
module.exports = Object.freeze({
  CONNECT_TIMEOUT_MS: 10_000,
  HEARTBEAT_MS: null,
  AUTOMATIC_RECONNECT: true,
  // Backoff per reconnect attempt; beyond the table the cap applies.
  RECONNECT_BACKOFF_MS: Object.freeze([1_000, 2_000, 5_000, 10_000, 15_000]),
  RECONNECT_CAP_MS: 30_000,
});
