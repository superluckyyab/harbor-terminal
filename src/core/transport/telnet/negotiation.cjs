'use strict';

// Minimal RFC 854 Telnet protocol handler: incremental byte parser plus
// negotiation responder. Pure logic — no sockets; transport.cjs drives it.
//
// Supported: remote WILL ECHO and WILL SGA; local NAWS, TTYPE, SGA.
// Option state is tracked per side: a supported option is answered on the
// disabled -> enabled transition only; an explicit disable (DONT/WONT)
// re-arms the option so it can be renegotiated later. Unsupported options
// are refused once and repeats are suppressed until the complementary
// verb resets the refusal — no negotiation loops.

const IAC = 255;
const DONT = 254;
const DO = 253;
const WONT = 252;
const WILL = 251;
const SB = 250;
const SE = 240;

const OPT_ECHO = 1;
const OPT_SGA = 3;
const OPT_TTYPE = 24;
const OPT_NAWS = 31;

const { validateTerminalType, DEFAULT_TERMINAL_TYPE } = require('../../terminal/settings.cjs');

const TTYPE_SEND = 1;
const TTYPE_IS = 0;
// Back-compat export; instances use their own validated terminalType.
const TERMINAL_TYPE = DEFAULT_TERMINAL_TYPE;

const SUPPORTED_REMOTE = new Set([OPT_ECHO, OPT_SGA]); // server WILL -> we DO
const SUPPORTED_LOCAL = new Set([OPT_NAWS, OPT_TTYPE, OPT_SGA]); // server DO -> we WILL

const MAX_SB_LEN = 256;

const ST_DATA = 0;
const ST_IAC = 1;
const ST_OPT = 2;
const ST_SB = 3;
const ST_SB_IAC = 4;
const ST_SB_DISCARD = 5; // oversized SB: swallow until IAC SE

class TelnetProtocol {
  constructor({ terminalType } = {}) {
    // Validated by the shared helper — an invalid TTYPE string throws.
    this.terminalType = terminalType === undefined || terminalType === null
      ? DEFAULT_TERMINAL_TYPE : validateTerminalType(terminalType);
    this.state = ST_DATA;
    this.verb = 0;
    this.sbOption = -1;
    this.sbBuf = [];
    this.pendingCR = false; // CR at chunk end may precede a NUL in the next chunk
    this.remoteEnabled = new Set(); // options the remote enabled (WILL answered with DO)
    this.localEnabled = new Set(); // options we enabled (DO answered with WILL)
    this.refusedRemote = new Set(); // remote options we refused, repeats suppressed
    this.refusedLocal = new Set(); // local options we refused, repeats suppressed
    this.naws = { cols: 80, rows: 24 };
  }

  setSize(cols, rows) {
    this.naws = { cols, rows };
    if (this.localEnabled.has(OPT_NAWS)) {
      return this.buildNaws();
    }
    return Buffer.alloc(0);
  }

  buildNaws() {
    const { cols, rows } = this.naws;
    const bytes = [IAC, SB, OPT_NAWS];
    for (const v of [cols >> 8, cols & 0xff, rows >> 8, rows & 0xff]) {
      bytes.push(v);
      if (v === IAC) bytes.push(IAC); // escape literal 0xff
    }
    bytes.push(IAC, SE);
    return Buffer.from(bytes);
  }

  // Outbound (terminal -> remote): accepts a Buffer (already charset-
  // encoded by the caller) or a string (encoded as UTF-8 here). A lone CR
  // becomes CRLF (existing CRLF untouched), every literal 0xff byte is
  // doubled per RFC 854.
  encodeOutbound(text) {
    const input = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
    const out = [];
    for (let i = 0; i < input.length; i += 1) {
      const byte = input[i];
      if (byte === 0x0d) {
        out.push(0x0d);
        if (input[i + 1] === 0x0a) {
          out.push(0x0a);
          i += 1;
        } else {
          out.push(0x0a);
        }
      } else {
        if (byte === IAC) out.push(IAC);
        out.push(byte);
      }
    }
    return Buffer.from(out);
  }

  answerOption(verb, option) {
    const reply = [];
    if (verb === WILL) {
      if (this.remoteEnabled.has(option)) return reply; // already enabled, no reply
      if (SUPPORTED_REMOTE.has(option)) {
        this.remoteEnabled.add(option);
        reply.push(IAC, DO, option);
      } else if (!this.refusedRemote.has(option)) {
        this.refusedRemote.add(option);
        reply.push(IAC, DONT, option);
      }
    } else if (verb === WONT) {
      this.refusedRemote.delete(option);
      if (this.remoteEnabled.delete(option)) {
        reply.push(IAC, DONT, option); // acknowledge disable once
      }
    } else if (verb === DO) {
      if (this.localEnabled.has(option)) return reply;
      if (SUPPORTED_LOCAL.has(option)) {
        this.localEnabled.add(option);
        reply.push(IAC, WILL, option);
        if (option === OPT_NAWS) reply.push(...this.buildNaws());
      } else if (!this.refusedLocal.has(option)) {
        this.refusedLocal.add(option);
        reply.push(IAC, WONT, option);
      }
    } else if (verb === DONT) {
      this.refusedLocal.delete(option);
      if (this.localEnabled.delete(option)) {
        reply.push(IAC, WONT, option); // acknowledge disable once
      }
    }
    return reply;
  }

  handleSubnegotiation() {
    const reply = [];
    // TTYPE IS is only sent while we are enabled, and only for the exact
    // single-byte SEND request.
    if (
      this.sbOption === OPT_TTYPE &&
      this.localEnabled.has(OPT_TTYPE) &&
      this.sbBuf.length === 1 &&
      this.sbBuf[0] === TTYPE_SEND
    ) {
      reply.push(IAC, SB, OPT_TTYPE, TTYPE_IS);
      for (const c of this.terminalType) reply.push(c.charCodeAt(0));
      reply.push(IAC, SE);
    }
    // All other subnegotiation payloads are consumed and suppressed.
    return reply;
  }

  // Flush any trailing state at stream end (e.g. a lone pending CR).
  end() {
    if (this.pendingCR) {
      this.pendingCR = false;
      return Buffer.from([0x0d]);
    }
    return Buffer.alloc(0);
  }

  // Inbound (remote -> terminal): returns { data, reply }.
  // data is clean bytes for the terminal; reply is written back to the
  // socket (negotiation only, never echoed to screen).
  processInbound(chunk) {
    const data = [];
    const reply = [];
    for (const byte of chunk) {
      switch (this.state) {
        case ST_DATA:
          if (byte === IAC) {
            // Control sequences preserve a pending CR: it is resolved by
            // the next data byte (CR NUL collapses) after the control ends.
            this.state = ST_IAC;
          } else if (this.pendingCR) {
            if (byte === 0x00) {
              data.push(0x0d); // CR NUL -> single CR
              this.pendingCR = false;
            } else if (byte === 0x0d) {
              data.push(0x0d); // earlier CR emitted; latest CR stays pending
            } else {
              data.push(0x0d, byte);
              this.pendingCR = false;
            }
          } else if (byte === 0x0d) {
            this.pendingCR = true;
          } else {
            data.push(byte);
          }
          break;
        case ST_IAC:
          if (byte === IAC) {
            // escaped literal 255 is a data byte: resolve pending CR first
            if (this.pendingCR) { data.push(0x0d); this.pendingCR = false; }
            data.push(IAC);
            this.state = ST_DATA;
          } else if (byte === DO || byte === DONT || byte === WILL || byte === WONT) {
            this.verb = byte;
            this.state = ST_OPT;
          } else if (byte === SB) {
            this.sbBuf = [];
            this.sbOption = -1;
            this.state = ST_SB;
          } else {
            this.state = ST_DATA; // other commands (GA, NOP, etc.) consumed
          }
          break;
        case ST_OPT:
          reply.push(...this.answerOption(this.verb, byte));
          this.state = ST_DATA;
          break;
        case ST_SB:
          if (this.sbOption === -1) {
            this.sbOption = byte; // first SB byte is the option code
          } else if (byte === IAC) {
            this.state = ST_SB_IAC;
          } else if (this.sbBuf.length >= MAX_SB_LEN) {
            this.state = ST_SB_DISCARD; // oversized SB: drop until IAC SE
          } else {
            this.sbBuf.push(byte);
          }
          break;
        case ST_SB_IAC:
          if (this.sbOption === -2) {
            // Inside an oversized SB: keep discarding until IAC SE.
            this.state = byte === SE ? ST_DATA : ST_SB_DISCARD;
          } else if (byte === SE) {
            reply.push(...this.handleSubnegotiation());
            this.state = ST_DATA;
          } else if (byte === IAC) {
            // escaped IAC inside SB counts toward the cap
            if (this.sbBuf.length < MAX_SB_LEN) {
              this.sbBuf.push(IAC);
              this.state = ST_SB;
            } else {
              this.sbOption = -2;
              this.state = ST_SB_DISCARD;
            }
          } else {
            this.state = ST_SB;
          }
          break;
        case ST_SB_DISCARD:
          if (byte === IAC) {
            this.sbOption = -2;
            this.state = ST_SB_IAC;
          }
          break;
        default:
          this.state = ST_DATA;
      }
    }
    return {
      data: Buffer.from(data),
      reply: reply.length > 0 ? Buffer.from(reply) : Buffer.alloc(0),
      pendingCR: this.pendingCR,
    };
  }
}

module.exports = {
  TelnetProtocol,
  IAC, DONT, DO, WONT, WILL, SB, SE,
  OPT_ECHO, OPT_SGA, OPT_TTYPE, OPT_NAWS,
  TTYPE_SEND, TTYPE_IS, TERMINAL_TYPE,
};
