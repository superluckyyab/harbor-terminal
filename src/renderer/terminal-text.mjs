// Strict backslash-escape interpretation for user-authored command text
// (Quick Commands). Pure, dependency-free.
//
// Supported escapes, interpreted as characters (the session codec encodes
// them afterward — there is deliberately no raw-byte feature):
//   \\ \0 \a \b \t \n \v \f \r         conventional
//   \NNN                              octal, 1-3 digits, value <= 255
//   \xHH                              exactly two hex digits
//   \uHHHH                            exactly four hex digits
//   \cX  \c-X                         control character: X & 0x1f
//   \mX  \m-X                         meta character: X | 0x80
// Any other backslash sequence, a truncated sequence, or an out-of-range
// value is rejected — interpretation is opt-in, so silent misparsing is
// worse than an explicit error.

const SIMPLE = {
  a: '\x07', b: '\x08', t: '\x09',
  n: '\x0a', v: '\x0b', f: '\x0c', r: '\x0d', '\\': '\\',
};

export function interpretEscapes(text) {
  if (typeof text !== 'string') throw new Error('escape text must be a string');
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== '\\') { out += ch; continue; }
    if (i + 1 >= text.length) throw new Error('trailing backslash at end of text');
    const c = text[i + 1];
    if (Object.hasOwn(SIMPLE, c)) { out += SIMPLE[c]; i += 1; continue; }
    if (c >= '0' && c <= '7') { // octal 1-3 digits (the '0' case above is 1 digit)
      let digits = '';
      let j = i + 1;
      while (j < text.length && digits.length < 3 && text[j] >= '0' && text[j] <= '7') {
        digits += text[j]; j += 1;
      }
      const value = parseInt(digits, 8);
      if (value > 255) throw new Error(`octal escape \\${digits} exceeds 255`);
      out += String.fromCharCode(value);
      i = j - 1;
      continue;
    }
    if (c === 'x') {
      const hex = text.slice(i + 2, i + 4);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error('\\x requires exactly two hex digits');
      out += String.fromCharCode(parseInt(hex, 16));
      i += 3;
      continue;
    }
    if (c === 'u') {
      const hex = text.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error('\\u requires exactly four hex digits');
      out += String.fromCharCode(parseInt(hex, 16));
      i += 5;
      continue;
    }
    if (c === 'c' || c === 'm') {
      let j = i + 2;
      if (text[j] === '-') j += 1; // optional \c-X / \m-X hyphen form
      if (j >= text.length) throw new Error(`\\${c} requires a character`);
      const code = text.charCodeAt(j);
      if (code > 127) throw new Error(`\\${c} character must be ASCII`);
      out += c === 'c'
        ? String.fromCharCode(code & 0x1f)
        : String.fromCharCode(code | 0x80);
      i = j;
      continue;
    }
    throw new Error(`unsupported escape \\${c}`);
  }
  return out;
}

// Whether the raw authored text contains a backslash escape at all — used
// to decide whether interpretation even applies.
export function hasEscapes(text) {
  return typeof text === 'string' && text.includes('\\');
}

// Whether the *interpreted* text contains a line break or control
// character (C0, DEL, or C1) — the trigger for the send-review prompt.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
export function needsSendReview(text) {
  return CONTROL_RE.test(text);
}
