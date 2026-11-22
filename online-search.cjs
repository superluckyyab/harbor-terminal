'use strict';

// Search Online: builds a provider URL for an explicit user query. Only
// fixed HTTPS endpoints from the enum — the query is the sole variable.

const ENDPOINTS = Object.freeze({
  google: ['https://www.google.com/search', 'q'],
  bing: ['https://www.bing.com/search', 'q'],
  github: ['https://github.com/search', 'q'],
  stackoverflow: ['https://stackoverflow.com/search', 'q'],
  wikipedia: ['https://en.wikipedia.org/w/index.php', 'search'],
  duckduckgo: ['https://duckduckgo.com/', 'q'],
});

const MAX_QUERY_BYTES = 1024;

function makeSearchUrl(engine, query) {
  if (!Object.hasOwn(ENDPOINTS, engine)) throw new Error('Unknown search provider');
  if (typeof query !== 'string') throw new Error('Invalid query');
  const trimmed = query.trim();
  if (!trimmed) throw new Error('Empty query');
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_QUERY_BYTES) throw new Error('Query too long');
  // No C0/C1/DEL controls — nothing but printable text reaches the URL.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f-\x9f]/.test(trimmed)) throw new Error('Query contains control characters');
  const [base, param] = ENDPOINTS[engine];
  const url = new URL(base);
  url.searchParams.set(param, trimmed);
  return url.toString();
}

module.exports = { ENDPOINTS, makeSearchUrl };
