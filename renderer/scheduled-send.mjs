// Pure helpers for the Sender "Schedule…" flow: plan validation and the
// abortable multi-round runner. No DOM, no IPC — every bound is
// unit-testable; the caller owns the pinned write target.

import { runSend, abortableSleep } from './sender-text.mjs';

export const SCHEDULE_MAX_SECONDS = 86400;   // per delay field
export const SCHEDULE_MAX_COUNT = 100;
export const SCHEDULE_MAX_TOTAL_MS = 24 * 60 * 60 * 1000; // whole plan ≤ 24h

// Strict whole-second bound shared by all three schedule fields.
function secondsField(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > SCHEDULE_MAX_SECONDS) {
    throw new Error(`${label} must be a whole number of seconds (1–${SCHEDULE_MAX_SECONDS})`);
  }
  return n;
}

// Validate a schedule against an already-planned send. `sendPlan` is the
// planSend() output pinned when the dialog opened — its paced duration
// (delay × gaps between units) counts toward the 24h cap for every round.
// Returns { afterMs, intervalMs, count }.
export function planSchedule({ afterSeconds, count, intervalSeconds }, sendPlan) {
  const after = secondsField(afterSeconds, 'Send after');
  const c = Number(count);
  if (!Number.isInteger(c) || c < 1 || c > SCHEDULE_MAX_COUNT) {
    throw new Error(`Times must be a whole number (1–${SCHEDULE_MAX_COUNT})`);
  }
  // A single send ignores the interval field entirely (it is disabled in
  // the dialog) — a stale or empty value can never fail the plan.
  const interval = c > 1 ? secondsField(intervalSeconds, 'Wait between sends') : 0;
  const afterMs = after * 1000;
  const intervalMs = interval * 1000;
  const pacedMs = Math.max(0, (sendPlan?.delay || 0) * ((sendPlan?.units?.length || 1) - 1));
  const totalMs = afterMs + c * pacedMs + (c - 1) * intervalMs;
  if (totalMs > SCHEDULE_MAX_TOTAL_MS) {
    throw new Error(`Planned schedule totals over 24 hours (${Math.ceil(totalMs / 360000) / 10}h) — shorten it`);
  }
  return { afterMs, intervalMs, count: c };
}

// Run a schedule: one initial wait, then `count` sequential rounds of the
// pinned plan with the gap starting only after the previous round finished
// — never overlapping, never catching up. Returns { rounds, sent } plus
// { aborted: true } or { failed: true } on early stop; `sent` counts units
// including a partial final round. `wait(ms)` is injectable for tests;
// the production sleep resolves early on abort. onProgress reports
// { phase: 'waiting' | 'sending', round, count, waitMs }.
export async function runScheduledSend(sendPlan, schedule, { write, signal, wait, onProgress }) {
  const sleep = wait || ((ms) => abortableSleep(ms, signal));
  const note = (phase, round, waitMs = 0) => {
    if (onProgress) onProgress({ phase, round, count: schedule.count, waitMs });
  };
  let sent = 0;
  let rounds = 0;
  const pause = async (ms, round) => {
    note('waiting', round, ms);
    await sleep(ms);
    return !(signal && signal.aborted);
  };
  if (!(await pause(schedule.afterMs, 1))) return { rounds, sent, aborted: true };
  for (let round = 1; round <= schedule.count; round += 1) {
    note('sending', round);
    const res = await runSend(sendPlan, { write, signal });
    sent += res.sent;
    // A round whose last unit was accepted counts as completed even when
    // cancellation arrived right after the final write went out.
    if (res.sent === sendPlan.units.length) rounds += 1;
    if (res.failed) return { rounds, sent, failed: true };
    if (res.aborted) return { rounds, sent, aborted: true };
    if (round < schedule.count && !(await pause(schedule.intervalMs, round + 1))) {
      return { rounds, sent, aborted: true };
    }
  }
  return { rounds, sent };
}

// Exact-payload preview for the dialog: the real units joined back into
// the wire image, with control characters escaped to visible form so the
// user reviews what will actually be typed (\\, \r, \n, \t, \xHH).
export function previewPayload(sendPlan) {
  const text = sendPlan.units.join('');
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
      out += `\\x${cp.toString(16).padStart(2, '0')}`;
    } else out += ch;
  }
  return out;
}
