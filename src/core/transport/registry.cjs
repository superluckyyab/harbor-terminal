'use strict';

// Protocol registry: creates the byte-stream transport for a validated
// endpoint descriptor. Protocol implementations live beside this module.

const { createSocketTransport } = require('./telnet/transport.cjs');
const { createSerialTransport } = require('./modem/transport.cjs');
const { CONNECT_TIMEOUT_MS } = require('./reconnect.cjs');

module.exports = { createSocketTransport, createSerialTransport, CONNECT_TIMEOUT_MS };
