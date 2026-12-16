// Local echo for the web terminal ("predictive echo", as mosh does it).
//
// Every keystroke goes browser → relay → node → shell, and the character only
// appears once the shell's echo has made the whole trip back: measured
// 280–520ms per key depending on where the node is. So an ordinary printable
// character typed at the end of the line is drawn here at once, and when the
// node's real output arrives the guesses are erased, the real output is
// drawn, and only the characters it doesn't account for yet are drawn again.
// The node's output always wins — a wrong guess lasts one round trip at most.
//
// Guessing is skipped whenever it could plausibly be wrong: full-screen
// programs (alternate screen), anything but plain characters (Enter, arrows,
// Ctrl-*, paste), typing mid-line, a line that wraps, a password prompt. And
// if a guess is never echoed (echo turned off), it's erased and guessing
// stops until the next Enter.

const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const PRINTABLE = /^[^\x00-\x1f\x7f-\x9f]+$/u;
const PASSWORD_PROMPT = /(pass(word|phrase)|密码|口令|PIN)[^\n]*[:：]\s*$/i;
const MAX_TYPED = 8;          // more at once is a paste or IME burst: don't guess
const UNECHOED_MS = 1500;     // a guess not echoed by then: echo is off

const isWide = (ch) => /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]|[\u{20000}-\u{3fffd}]/u.test(ch);
const widthOf = (s) => [...s].reduce((w, ch) => w + (isWide(ch) ? 2 : 1), 0);

// How many of `predicted`'s leading characters the real output echoed, in
// order (escape sequences — colors, cursor moves — stripped first).
export function confirmedCount(predicted, output) {
  const plain = output.replace(ANSI, '');
  const want = [...predicted];
  let i = 0;
  for (const ch of plain) {
    if (i < want.length && ch === want[i]) i++;
  }
  return i;
}

export class Predictor {
  // Timers wrapped, not stored bare: a browser's setTimeout called as a
  // method of this object throws "Illegal invocation".
  constructor(term, { now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t) } = {}) {
    this.term = term;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.enabled = true;
    this.pending = '';        // drawn here, not yet echoed by the node
    this.anchor = null;       // cursor where the first pending char was drawn
    this.blocked = false;     // after a non-guessable key, until the node speaks
    this.echoOff = false;     // a guess was never echoed: until the next Enter
    this.writing = 0;         // writes xterm hasn't parsed yet (its cursor is stale)
    this.timer = null;
  }

  setEnabled(on) {
    this.enabled = on;
    if (!on) this.rollback();
  }

  reset() {
    this.clearTimer(this.timer);
    this.timer = null;
    this.pending = '';
    this.anchor = null;
    this.blocked = false;
  }

  _write(data, done) {
    this.writing++;
    this.term.write(data, () => { this.writing--; done?.(); });
  }

  _canGuess(text) {
    if (!this.enabled || this.blocked || this.echoOff || this.writing) return false;
    if (text.length > MAX_TYPED || !PRINTABLE.test(text)) return false;
    const buf = this.term.buffer.active;
    if (buf.type !== 'normal') return false;
    const line = buf.getLine(buf.baseY + buf.cursorY);
    if (!line) return false;
    const before = line.translateToString(false, 0, buf.cursorX);
    const after = line.translateToString(true, buf.cursorX);
    if (after.length) return false;                                   // mid-line: the shell would shift text right
    if (buf.cursorX + widthOf(text) >= this.term.cols) return false;  // would wrap
    if (!this.pending && PASSWORD_PROMPT.test(before)) return false;
    return true;
  }

  // A keystroke, before it's sent.
  onInput(text) {
    if (text.includes('\r')) this.echoOff = false;
    if (!this._canGuess(text)) {
      // The cursor is about to go somewhere we can't follow (Enter, arrows,
      // a paste...): no more guesses until the node has shown where.
      if (!PRINTABLE.test(text) || this.pending) this.blocked = true;
      return;
    }
    const buf = this.term.buffer.active;
    if (!this.pending) {
      this.anchor = { x: buf.cursorX, y: buf.cursorY };
      this.clearTimer(this.timer);
      this.timer = this.setTimer(() => this._unechoed(), UNECHOED_MS);
    }
    this.pending += text;
    this._write(text);
  }

  // Undo every guess on screen (cursor back to where they started, line
  // cleared from there — nothing was to the right, see _canGuess).
  rollback() {
    if (!this.pending || !this.anchor) { this.reset(); return; }
    const { x, y } = this.anchor;
    this.reset();
    this._write(`\x1b[${y + 1};${x + 1}H\x1b[K`);
  }

  _unechoed() {
    this.timer = null;
    if (!this.pending) return;
    this.rollback();
    this.echoOff = true;
  }

  // Output from the node (bytes as they arrived).
  onOutput(bytes) {
    if (!this.pending) {
      this.blocked = false;
      this._write(bytes);
      return;
    }
    const predicted = this.pending;
    const text = typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
    const confirmed = confirmedCount(predicted, text);
    this.rollback();
    const rest = [...predicted].slice(confirmed).join('');
    this._write(bytes, () => {
      // Still in flight: draw them again after the real output, if that
      // left the cursor somewhere they can still go.
      if (rest && this._canGuess(rest)) {
        const buf = this.term.buffer.active;
        this.anchor = { x: buf.cursorX, y: buf.cursorY };
        this.pending = rest;
        this.timer = this.setTimer(() => this._unechoed(), UNECHOED_MS);
        this._write(rest);
      }
    });
  }
}
