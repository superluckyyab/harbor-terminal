'use strict';

// Current connection-recovery policy. Harbor does not silently reconnect an
// interactive transport; exposing this explicit policy keeps that behavior
// visible at the transport boundary instead of hiding it in callers.
module.exports = Object.freeze({
  CONNECT_TIMEOUT_MS: 10_000,
  HEARTBEAT_MS: null,
  AUTOMATIC_RECONNECT: false,
});
