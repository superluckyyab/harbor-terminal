// Send Text Trigger — pure matcher, no DOM or session knowledge.
//
// A trigger watches *decoded terminal output* for a literal pattern and
// resolves true exactly once, gated by a condition:
//   'match'  — immediately when the pattern appears
//   'line'   — after the pattern, at the next line break (CR or LF)
//   'prompt' — after the pattern, at the next OSC 133 ;B shell-prompt
//              marker (\x1b]133;B terminated by BEL or ST) — this never
//              guesses prompts from '$' or '>' characters.
//
// feed(chunk) returns true at most once per instance; callers own the
// arming lifecycle, deadline, and the actual write. Buffers are two
// independent bounded strings — a pre-match tail (at most pattern-1
// chars, so a pattern split across feeds still matches) and a post-match
// window (at most marker length + 1 chars) — so no arithmetic offset can
// corrupt matching and a malformed OSC can't hide a later valid one.

export const TRIGGER_MODES = Object.freeze(['match', 'line', 'prompt']);
export const TRIGGER_PATTERN_MAX = 128;
export const TRIGGER_REPLY_MAX = 2048;

const PROMPT_MARKER = '\x1b]133;B';

export function validateTriggerPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error('Pattern must be nonempty literal text');
  }
  if (pattern.length > TRIGGER_PATTERN_MAX) {
    throw new Error(`Pattern is limited to ${TRIGGER_PATTERN_MAX} characters`);
  }
  // Literal only — no regexp. Control characters other than TAB can never
  // match output text usefully, so they're rejected up front.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0a-\x1f\x7f-\x9f]/.test(pattern)) {
    throw new Error('Pattern may not contain control characters other than Tab');
  }
  return pattern;
}

// Scan every OSC 133 ;B occurrence in `s` — a malformed one (no BEL/ST
// terminator) must not shadow a later valid marker in the same feed.
function hasPromptMarker(s) {
  let i = 0;
  for (;;) {
    const j = s.indexOf(PROMPT_MARKER, i);
    if (j < 0) return false;
    const after = s[j + PROMPT_MARKER.length];
    if (after === '\x07') return true;
    if (after === '\x1b' && s[j + PROMPT_MARKER.length + 1] === '\\') return true;
    i = j + 1;
  }
}

export function createSendTrigger(pattern, condition) {
  validateTriggerPattern(pattern);
  if (!TRIGGER_MODES.includes(condition)) {
    throw new Error(`Unknown trigger condition: ${JSON.stringify(condition)}`);
  }
  // pattern.length - 1 can be 0 for a one-char pattern: slice(-0) would be
  // the whole string, so clamp the tail size explicitly.
  const PRE_CAP = Math.max(1, pattern.length - 1);
  const POST_CAP = PROMPT_MARKER.length + 2; // room for a split ST terminator
  let pre = '';
  let post = '';
  let matched = false;
  let fired = false;
  function feed(chunk) {
    if (fired) return false;
    const s = typeof chunk === 'string' ? chunk : String(chunk);
    if (!matched) {
      pre += s;
      const i = pre.indexOf(pattern);
      if (i < 0) {
        pre = PRE_CAP === 0 ? '' : pre.slice(-PRE_CAP);
        return false;
      }
      matched = true;
      // bytes after the match already count toward the condition
      post = pre.slice(i + pattern.length);
      pre = '';
      if (condition === 'match') { fired = true; return true; }
    } else {
      post += s;
    }
    if (condition === 'line') {
      if (/[\r\n]/.test(post)) { fired = true; return true; }
    } else if (hasPromptMarker(post)) { // 'prompt'
      fired = true;
      return true;
    }
    post = post.slice(-POST_CAP);
    return false;
  }
  return { feed };
}
