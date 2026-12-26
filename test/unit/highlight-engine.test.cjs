'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_RULES, LIMITS, validateRule, compileRules, matchLine, mergeRules,
} = require('../../src/core/terminal/highlight-engine.cjs');

test('built-ins are frozen and validate every supplied field', () => {
  assert.equal(Object.isFrozen(DEFAULT_RULES), true);
  assert.equal(DEFAULT_RULES.length, 17);
  const error = validateRule({
    id: 'sample-error', pattern: '\\b(ERROR|ERR|FATAL)\\b', flags: 'gi', group: 1,
    priority: 110, fg: '#ff6b6b', bg: 'rgba(255, 107, 107, 0.14)',
  });
  assert.equal(error.flags, 'gi');
  assert.throws(() => validateRule({ ...error, extra: true }), /unknown field/);
  assert.throws(() => validateRule({ ...error, flags: 'gq' }), /flags/);
  assert.throws(() => validateRule({ ...error, bg: 'rgba(1,2,3,0.41)' }), /bg/);
  assert.throws(() => validateRule({ ...error, fg: 'transparent' }), /fg/);
  assert.throws(() => validateRule({ ...error, group: 2 }), /capture/);
  assert.throws(() => validateRule({ ...error, pattern: '(' }), /regular expression/);
  assert.throws(() => validateRule({ ...error, bg: undefined, fg: undefined }), /fg or bg/);
});

test('user sample rules validate unchanged, including bounded HTTP translations', () => {
  const error = validateRule({
    id: 'log-level-error', enabled: true, priority: 100,
    pattern: '\\b(ERROR|FATAL|CRIT|FAIL)\\b', flags: 'gi', group: 1,
    fg: '#ff6b6b', bg: 'rgba(255, 107, 107, 0.14)',
    label: '错误级别', description: '程序上报的错误、致命异常或失败状态',
  });
  assert.equal(error.fg, '#ff6b6b');
  const status = validateRule({
    id: 'http-status', enabled: true, priority: 80,
    pattern: '\\bstatus=([1-5][0-9]{2})\\b', flags: 'g', group: 1,
    fg: '#ffd166', bg: 'rgba(255, 209, 102, 0.10)',
    label: '状态码', description: '通用响应状态码',
    valueMap: {
      200: '请求成功 (OK)', 401: '未授权 (Unauthorized)',
      403: '禁止访问 (Forbidden)', 404: '资源不存在 (Not Found)',
      500: '服务内部错误 (Internal Server Error)',
    },
  });
  const compiled = compileRules([status]);
  assert.equal(matchLine('status=404', compiled)[0].translation, '资源不存在 (Not Found)');
});

test('compiler warns and skips invalid rules; zero-width regexps terminate', () => {
  const warnings = [];
  const compiled = compileRules([
    { id: 'bad-regex', pattern: '(', fg: 'red' },
    { id: 'empty', pattern: '(?=a)', fg: 'blue' },
  ], { onWarning: (row) => warnings.push(row) });
  assert.deepEqual(warnings.map(({ id }) => id), ['bad-regex']);
  assert.deepEqual(matchLine('a'.repeat(100), compiled), []);
});

test('capture indices, priorities, overlap order, and valueMap use exact ranges', () => {
  const compiled = compileRules([
    { id: 'overlap-low', pattern: 'ERROR', fg: 'blue', priority: 10 },
    { id: 'overlap-high', pattern: 'ERROR', fg: 'red', priority: 20 },
    { id: 'second-capture', pattern: '(ab)=(ab)', group: 2, fg: 'green' },
    { id: 'mapped', pattern: '404', fg: 'yellow', valueMap: { '404': 'not found' } },
    { id: 'plain', pattern: 'constructor', fg: 'cyan' },
  ]);
  const rows = matchLine('ERROR ab=ab 404 constructor', compiled);
  assert.deepEqual(rows.map((row) => [row.start, row.end, row.ruleId]), [
    [0, 5, 'overlap-high'], [9, 11, 'second-capture'], [12, 15, 'mapped'], [16, 27, 'plain'],
  ]);
  assert.equal(rows[1].text, 'ab');
  assert.equal(rows[2].translation, 'not found');
  const repeated = compileRules([{ id: 'repeat', pattern: '(foo)', group: 1, fg: 'red' }]);
  assert.deepEqual(matchLine('foo foo', repeated).map(({ start }) => start), [0, 4]);
  const caseMap = compileRules([{
    id: 'case-map', pattern: '(Timeout|constructor)', flags: 'i', group: 1, fg: 'red',
    valueMap: { Timeout: 'timed out' },
  }]);
  assert.deepEqual(matchLine('TIMEOUT constructor', caseMap).map(({ translation }) => translation),
    ['timed out', null]);
  assert.equal(matchLine('constructor', compileRules([
    { id: 'map-prototype', pattern: 'constructor', fg: 'red', valueMap: {} },
  ]))[0].translation, null);
});

test('Unicode zero-width matches advance by code point', () => {
  assert.deepEqual(matchLine('😀😀', compileRules([{
    id: 'unicode-zero', pattern: '(?=😀)', flags: 'u', fg: 'red',
  }])), []);
});

test('line and match counts are bounded', () => {
  assert.equal(matchLine('x'.repeat(LIMITS.line + 1)).length, 0);
  const compiled = compileRules([{ id: 'one-char', pattern: 'x', fg: 'red', priority: 1 }]);
  assert.equal(matchLine('x'.repeat(LIMITS.matches + 10), compiled).length, LIMITS.matches);
});

test('user overrides are partial, duplicate ids are last-wins, and built-ins keep precedence', () => {
  const merged = mergeRules({
    user: [
      { id: 'log-level-error', enabled: false },
      { id: 'custom', pattern: 'CUSTOM', fg: 'blue', priority: 1 },
      { id: 'custom', pattern: 'OTHER', fg: 'green', priority: 2 },
    ],
  });
  const error = merged.rules.find((rule) => rule.id === 'log-level-error');
  const custom = merged.rules.find((rule) => rule.id === 'custom');
  assert.equal(error.source, 'builtin');
  assert.equal(error.overridden, true);
  assert.equal(error.enabled, false);
  assert.equal(error.pattern, DEFAULT_RULES.find((rule) => rule.id === error.id).pattern);
  assert.equal(custom.source, 'user');
  assert.equal(custom.pattern, 'OTHER');
  assert.ok(merged.warnings.some((row) => row.id === 'custom'));
});

test('every built-in has a positive and negative sample', () => {
  const cases = [
    ['timestamp-iso', '2024-05-17T12:34:56.123Z', 'not-a-date'],
    ['timestamp-syslog', 'Jan  2 12:34:56', 'Foo  2 12:34:56'],
    ['path-unix', '/var/log/error.log', 'https://example.test/a'],
    ['path-windows', 'C:\\Windows\\System32\\drivers\\etc\\hosts', 'C:/Windows/log.txt'],
    ['log-level-error', 'ERROR', 'NOTICE'],
    ['log-level-warn', 'warning', 'NOTICE'],
    ['log-level-info', '[INFO]', 'WARNING'],
    ['log-level-debug', 'DEBUG', 'NOTICE'],
    ['http-status', 'HTTP/1.1 404', 'HTTP/1.1 999'],
    ['mac-address', 'AA:BB:CC:DD:EE:FF', 'AA:BB:CC:DD:EE'],
    ['ipv6', '2001:db8::1', 'std::string'],
    ['ipv4', '192.168.1.1:8080', '256.1.1.1'],
    ['log-success', 'SUCCESSFUL', 'FAIL'],
    ['timestamp-time', '12:34:56.123', 'x12:34:56z'],
    ['hex-sequence', '7E A0 1B 02', '10 20 30 40'],
    ['json-key', '"request.id":', 'request id'],
    ['key-value', 'status=404', '-status=404'],
  ];
  for (const [id, positive, negative] of cases) {
    assert.ok(matchLine(positive).some((row) => row.ruleId === id), `${id} should match ${positive}`);
    assert.equal(matchLine(negative).some((row) => row.ruleId === id), false,
      `${id} should not match ${negative}`);
  }
  for (const negative of ['10/12', 'a/b']) {
    assert.equal(matchLine(negative).some((row) => row.ruleId === 'path-unix'), false, negative);
  }
  assert.equal(matchLine('12:34:56').some((row) => row.ruleId === 'ipv6'), false);
  assert.equal(matchLine('/var/log/error.log').some((row) => row.ruleId === 'log-level-error'), false,
    'higher-priority paths own their overlapping error word');
});
