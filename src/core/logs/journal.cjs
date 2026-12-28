'use strict';

const OUTPUT_FIELDS = [
  'MESSAGE', 'PRIORITY', 'SYSLOG_IDENTIFIER', '_COMM', '_PID', 'SYSLOG_PID',
  '_SYSTEMD_UNIT', '_SYSTEMD_USER_UNIT', '_TRANSPORT',
].join(',');
const CURSOR_RE = /^[A-Za-z0-9;=_:-]{1,4096}$/;
const MESSAGE_LIMIT = 4000;
const APP_LIMIT = 64;
const UNIT_LIMIT = 128;
const PID_LIMIT = 32;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}]/gu;

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildSourceCommand({
  cursor = null, lines = 2000, resume = false, preferSyslog = false,
} = {}) {
  const limit = Number.isInteger(lines) ? Math.max(1, Math.min(100000, lines)) : 2000;
  const safeCursor = typeof cursor === 'string' && CURSOR_RE.test(cursor) ? cursor : null;
  const journalArgs = [
    '--no-pager', '--all', '-o', 'json',
    ...(safeCursor ? [`--after-cursor=${safeCursor}`] : ['-n', String(resume ? 0 : limit)]),
  ];
  const tailLines = resume ? 0 : limit;
  const fieldsArgs = [...journalArgs, `--output-fields=${OUTPUT_FIELDS}`, '-f'];
  const plainArgs = [...journalArgs, '-f'];
  const command = (args) => `exec journalctl ${args.map((arg) => `"${arg}"`).join(' ')}`;
  const logreadLines = resume ? 0 : limit;
  const journal = `if command -v journalctl >/dev/null 2>&1; then if journalctl --help 2>/dev/null | grep -q -- --output-fields; then printf "%s\\n" "HARBOR-LOG-SOURCE journal"; ${command(fieldsArgs)}; else printf "%s\\n" "HARBOR-LOG-SOURCE journal"; ${command(plainArgs)}; fi; fi`;
  const dump = resume ? '' : `if command -v tail >/dev/null 2>&1; then logread | tail -n ${limit}; fi; `;
  const fallback = [
    `if [ -r /var/log/syslog ]; then printf "%s\\n" "HARBOR-LOG-SOURCE syslog"; exec tail -n ${tailLines} -F /var/log/syslog; fi`,
    `if [ -r /var/log/messages ]; then printf "%s\\n" "HARBOR-LOG-SOURCE syslog"; exec tail -n ${tailLines} -F /var/log/messages; fi`,
    `if command -v logread >/dev/null 2>&1; then if logread --help 2>&1 | grep -q -- "-l"; then printf "%s\\n" "HARBOR-LOG-SOURCE syslog"; exec logread -f -l ${logreadLines}; else printf "%s\\n" "HARBOR-LOG-SOURCE syslog"; ${dump}exec logread -f; fi; fi`,
  ];
  const script = [
    ...(preferSyslog ? [...fallback, journal] : [journal, ...fallback]),
    `printf "%s\\n" "HARBOR-LOG-SOURCE none"`,
  ].join('; ');
  return `sh -c ${shellQuote(script)}`;
}

function safeText(value, max = MESSAGE_LIMIT) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n|\r|\n/g, ' ↵ ')
    .replace(/\t/g, ' ')
    .replace(CONTROL_RE, '')
    .slice(0, max);
}

function validCustomLogCommand(command) {
  return typeof command === 'string' && command.isWellFormed() && /\S/.test(command)
    && Buffer.byteLength(command, 'utf8') <= 4096
    && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(command);
}

function sanitizeDefaultApp(value) {
  return typeof value === 'string' ? safeText(value.trim(), APP_LIMIT) : '';
}

function asText(value, max = MESSAGE_LIMIT) {
  if (typeof value === 'string') return safeText(value, max);
  if (Array.isArray(value)) {
    if (value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) {
      return safeText(new TextDecoder('utf-8').decode(Uint8Array.from(value)), max);
    }
    return safeText(value.map((item) => typeof item === 'string' ? item : '').join('\n'), max);
  }
  return '';
}

function fieldText(value, max = 256) {
  if (Array.isArray(value)) {
    if (value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) {
      return safeText(new TextDecoder('utf-8').decode(Uint8Array.from(value)), max);
    }
    value = value[0];
  }
  if (typeof value === 'number' || typeof value === 'bigint') value = String(value);
  return typeof value === 'string' ? safeText(value, max) : '';
}

function timestampMs(value, fallback) {
  const raw = fieldText(value, 32);
  if (!/^\d{1,24}$/.test(raw)) return fallback;
  try {
    const milliseconds = Number(BigInt(raw) / 1000n);
    return Number.isFinite(milliseconds) && milliseconds >= 0 ? milliseconds : fallback;
  } catch {
    return fallback;
  }
}

function layerFor({ app, unit, userUnit, transport }) {
  const appName = String(app || '').toLowerCase();
  const service = String(unit || '').toLowerCase();
  const user = String(userUnit || '').toLowerCase();
  if (transport === 'kernel' || appName === 'kernel') return 'kernel';
  if (user || /^user@\d+\.service$/.test(service) || /^session-\d+\.scope$/.test(service)) return 'user';
  if (/\.(service|slice|socket|target|timer|mount|automount|path|scope)$/.test(service)) return 'system';
  return 'other';
}

function normalizeEntry({ time, app, unit, userUnit, pid, level, transport, message, cursor }, now = Date.now()) {
  const cleanApp = safeText(app, APP_LIMIT) || 'unknown';
  const cleanUnit = safeText(unit, UNIT_LIMIT);
  const cleanTransport = safeText(transport, 32).toLowerCase();
  const cleanLevel = Number.isInteger(level) && level >= 0 && level <= 7 ? level : null;
  const cleanMessage = safeText(message, MESSAGE_LIMIT);
  return {
    time: Number.isFinite(time) && time >= 0 ? time : now,
    app: cleanApp,
    unit: cleanUnit || null,
    pid: safeText(pid, PID_LIMIT) || null,
    level: cleanLevel,
    layer: layerFor({ app: cleanApp, unit: cleanUnit, userUnit, transport: cleanTransport }),
    message: cleanMessage,
    cursor: typeof cursor === 'string' && CURSOR_RE.test(cursor) ? cursor : null,
  };
}

function parseJournalLine(line, now = Date.now()) {
  let row = line;
  if (typeof row === 'string') {
    try { row = JSON.parse(row); } catch { return null; }
  }
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const app = fieldText(row.SYSLOG_IDENTIFIER, APP_LIMIT)
    || fieldText(row._COMM, APP_LIMIT)
    || fieldText(row._SYSTEMD_UNIT, APP_LIMIT)
    || 'unknown';
  const unit = fieldText(row._SYSTEMD_UNIT, UNIT_LIMIT);
  const userUnit = fieldText(row._SYSTEMD_USER_UNIT, UNIT_LIMIT);
  const priority = fieldText(row.PRIORITY, 8);
  return normalizeEntry({
    time: timestampMs(row.__REALTIME_TIMESTAMP, now),
    app,
    unit,
    userUnit,
    pid: fieldText(row._PID ?? row.SYSLOG_PID, PID_LIMIT),
    level: /^[0-7]$/.test(priority) ? Number(priority) : null,
    transport: fieldText(row._TRANSPORT, 32),
    message: asText(row.MESSAGE),
    cursor: fieldText(row.__CURSOR, 4096),
  }, now);
}

function syslogTime(month, day, clock, now, year = null) {
  const date = new Date(now);
  const monthIndex = new Date(`${month} 1, 2000`).getMonth();
  const [hour, minute, second] = clock.split(':').map(Number);
  if (!Number.isInteger(monthIndex) || !Number.isInteger(day) || !Number.isInteger(hour)) return now;
  let candidate = new Date(year ?? date.getFullYear(), monthIndex, day, hour, minute, second).getTime();
  if (year !== null) return Number.isFinite(candidate) ? candidate : now;
  if (candidate - now > 24 * 60 * 60 * 1000) candidate = new Date(date.getFullYear() - 1, monthIndex, day, hour, minute, second).getTime();
  if (now - candidate > 366 * 24 * 60 * 60 * 1000) candidate = now;
  return candidate;
}

const SYSLOG_LEVELS = {
  emerg: 0, emergency: 0, alert: 1, crit: 2, critical: 2,
  err: 3, error: 3, warning: 4, warn: 4, notice: 5, info: 6, debug: 7,
};
const AUTO_LOG_LEVELS = { ...SYSLOG_LEVELS, note: 5 };

function processDetails(value) {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  let level = null;
  const facility = /^(?:[a-z0-9_-]+)\.([a-z]+)$/i.exec(parts[0] || '');
  if (facility) {
    level = SYSLOG_LEVELS[facility[1].toLowerCase()] ?? null;
    parts.shift();
  }
  const processField = parts.join(' ') || value.trim();
  const processMatch = /^(.*?)(?:\[(\d+)\])?$/.exec(processField);
  return {
    app: processMatch?.[1] || processField || 'unknown',
    pid: processMatch?.[2] || '',
    level,
  };
}

function parseRecognizedSyslogLine(raw, now) {
  const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\s+\S+\s+([^:]+):\s?(.*)$/.exec(raw);
  const openWrt = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}:\d{2}:\d{2})\s+(\d{4})\s+([^:]+):\s?(.*)$/.exec(raw);
  const rfc3164 = /^(?:<(\d{1,3})>)?([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}:\d{2}:\d{2})\s+(\S+)\s+([^:]+):\s?(.*)$/.exec(raw);
  let time = now;
  let details;
  let message;
  let priority = null;
  if (iso) {
    time = Date.parse(iso[1]);
    details = processDetails(iso[2]);
    message = iso[3];
  } else if (openWrt) {
    time = syslogTime(openWrt[1], Number(openWrt[2]), openWrt[3], now, Number(openWrt[4]));
    details = processDetails(openWrt[5]);
    message = openWrt[6];
  } else if (rfc3164) {
    time = syslogTime(rfc3164[2], Number(rfc3164[3]), rfc3164[4], now);
    details = processDetails(rfc3164[6]);
    message = rfc3164[7];
    if (rfc3164[1] !== undefined) priority = Number(rfc3164[1]) % 8;
  } else {
    return null;
  }
  const app = details.app;
  if (app.toLowerCase() === 'kernel') message = message.replace(/^\[\s*\d+(?:\.\d+)?\]\s*/, '');
  return normalizeEntry({
    time: Number.isFinite(time) ? time : now,
    app,
    unit: '',
    pid: details.pid,
    level: priority ?? details.level,
    transport: '',
    message,
    cursor: null,
  }, now);
}

function parseSyslogLine(line, now = Date.now()) {
  if (typeof line !== 'string') return null;
  const raw = line.replace(/\r$/, '');
  return parseRecognizedSyslogLine(raw, now) || normalizeEntry({
    time: now, app: 'unknown', unit: '', pid: '', level: null,
    transport: '', message: raw, cursor: null,
  }, now);
}

function parseAutoLogLine(line, now = Date.now(), { defaultApp = '' } = {}) {
  if (typeof line !== 'string') return null;
  const raw = line.replace(/\r$/, '');
  if (!raw.trim()) return null;
  const fallbackApp = sanitizeDefaultApp(defaultApp) || 'unknown';
  if (raw.trimStart().startsWith('{')) {
    try {
      const row = JSON.parse(raw);
      if (row && typeof row === 'object' && !Array.isArray(row)
          && ['MESSAGE', 'SYSLOG_IDENTIFIER', '_COMM', '_SYSTEMD_UNIT', '__REALTIME_TIMESTAMP']
            .some((field) => Object.hasOwn(row, field))) {
        const entry = parseJournalLine(row, now);
        if (entry) {
          if (entry.app === 'unknown' && fallbackApp !== 'unknown') {
            return normalizeEntry({
              ...entry, app: fallbackApp, userUnit: fieldText(row._SYSTEMD_USER_UNIT, UNIT_LIMIT),
              transport: fieldText(row._TRANSPORT, 32),
            }, now);
          }
          return entry;
        }
      }
    } catch { /* not journal JSON */ }
  }
  const syslog = parseRecognizedSyslogLine(raw, now);
  if (syslog) {
    return syslog.app === 'unknown' && fallbackApp !== 'unknown'
      ? normalizeEntry({ ...syslog, app: fallbackApp }, now) : syslog;
  }
  const device = /^(?:\[(\d{2}:\d{2}:\d{2})\]\s+)?(?:\d+\s+)?([A-Za-z0-9_@.-]{1,64})\[(\d{1,10})\]:?\s+(?:\[(EMERG|ALERT|CRIT|ERROR|WARN|NOTE|INFO|DEBUG)\]\s+)?(.*)$/.exec(raw);
  if (device) {
    let time = now;
    if (device[1]) {
      const date = new Date(now);
      date.setHours(...device[1].split(':').map(Number), 0);
      time = date.getTime();
    }
    return normalizeEntry({
      time, app: device[2], unit: '', pid: device[3],
      level: device[4] ? AUTO_LOG_LEVELS[device[4].toLowerCase()] : null,
      transport: '', message: device[5], cursor: null,
    }, now);
  }
  const iso = /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(?:\[?(EMERG|EMERGENCY|ALERT|CRIT|CRITICAL|ERR|ERROR|WARN|WARNING|NOTICE|NOTE|INFO|DEBUG)\]?\s+)?(.*)$/i.exec(raw);
  if (iso) {
    const process = /^([A-Za-z0-9_@.-]{1,64})\[(\d{1,10})\]:?\s+(.*)$/.exec(iso[3]);
    return normalizeEntry({
      time: Date.parse(iso[1].replace(' ', 'T')),
      app: process?.[1] || fallbackApp, unit: '', pid: process?.[2] || '',
      level: iso[2] ? AUTO_LOG_LEVELS[iso[2].toLowerCase()] : null,
      transport: '', message: process ? process[3] : iso[3], cursor: null,
    }, now);
  }
  const embedded = /^(\d{2})-(\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?\s+/.exec(raw);
  if (embedded && Number(embedded[1]) >= 1 && Number(embedded[1]) <= 12
      && Number(embedded[2]) >= 1 && Number(embedded[2]) <= 31) {
    const date = new Date(now);
    const [hour, minute, second] = embedded[3].split(':').map(Number);
    const ms = Number((embedded[4] || '').padEnd(3, '0').slice(0, 3));
    const makeTime = (year) => new Date(year, Number(embedded[1]) - 1, Number(embedded[2]),
      hour, minute, second, ms).getTime();
    let time = makeTime(date.getFullYear());
    if (time - now > 24 * 60 * 60 * 1000) time = makeTime(date.getFullYear() - 1);
    if (now - time > 366 * 24 * 60 * 60 * 1000) time = now;
    return normalizeEntry({
      time, app: fallbackApp, unit: '', pid: '', level: null, transport: '', message: raw, cursor: null,
    }, now);
  }
  return normalizeEntry({
    time: now, app: fallbackApp, unit: '', pid: '', level: null, transport: '', message: raw, cursor: null,
  }, now);
}

function createLineSplitter({ maxLineBytes = 256 * 1024, onLine = () => {} } = {}) {
  if (!Number.isInteger(maxLineBytes) || maxLineBytes < 1) throw new Error('maxLineBytes must be positive');
  let parts = [];
  let size = 0;
  let dropping = false;
  let dropped = 0;

  function finishLine() {
    if (dropping) {
      dropped += 1;
      dropping = false;
      parts = [];
      size = 0;
      return;
    }
    const buffer = parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
    parts = [];
    size = 0;
    onLine(new TextDecoder('utf-8').decode(buffer).replace(/\r$/, ''));
  }

  function push(chunk) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(0x0a, start);
      const end = newline < 0 ? bytes.length : newline;
      const length = end - start;
      if (!dropping) {
        if (size + length > maxLineBytes) {
          dropping = true;
          parts = [];
          size = 0;
        } else if (length > 0) {
          parts.push(bytes.subarray(start, end));
          size += length;
        }
      }
      if (newline < 0) break;
      finishLine();
      start = newline + 1;
    }
  }

  function end() {
    if (dropping) {
      dropped += 1;
      dropping = false;
      parts = [];
      size = 0;
    } else if (size > 0) finishLine();
  }

  return {
    push,
    end,
    get dropped() { return dropped; },
    get bufferedBytes() { return size; },
  };
}

module.exports = {
  OUTPUT_FIELDS,
  CURSOR_RE,
  MESSAGE_LIMIT,
  buildSourceCommand,
  parseJournalLine,
  parseSyslogLine,
  parseAutoLogLine,
  validCustomLogCommand,
  sanitizeDefaultApp,
  createLineSplitter,
  sanitizeLogText: safeText,
};
