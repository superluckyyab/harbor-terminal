'use strict';

// Bidirectional terminal byte codec. UTF-8 keeps the existing
// StringDecoder path (no BOM or behavior change); legacy encodings go
// through iconv-lite's persistent incremental decoder so multi-byte
// sequences split across chunks are preserved until flush.

const { StringDecoder } = require('node:string_decoder');
const iconv = require('iconv-lite');

// Returns a { write(buf)->string, end()->string } decoder.
function makeDecoder(encoding) {
  if (!encoding || encoding === 'utf8') return new StringDecoder('utf8');
  return iconv.getDecoder(encoding);
}

// text -> Buffer for outbound writes.
function encodeText(text, encoding) {
  if (!encoding || encoding === 'utf8') return Buffer.from(text, 'utf8');
  return iconv.encode(text, encoding);
}

module.exports = { makeDecoder, encodeText };
