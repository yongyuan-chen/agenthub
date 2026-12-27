// Local echo for the web terminal ("predictive echo", as mosh does it).
//
// Every keystroke goes browser → relay → node → shell, and the character only
// appears once the shell's echo has made the whole trip back: measured
// 280–520ms per key depending on where the node is. So an ordinary printable
// character typed at the end of the line is drawn here at once, and Backspace
// there erases at once. Each guess is remembered as what the line should look
// like after it. When the node's real output arrives the guesses are undone,
// the real output is drawn, and the line it leaves is looked up among them:
// everything up to that one has been echoed, the rest is drawn again. The
// node's output always wins — a wrong guess lasts one round trip at most.
//
// Guessing is skipped whenever it could plausibly be wrong: full-screen
// programs (alternate screen), other keys (Enter, arrows, Ctrl-*, paste),
// typing mid-line, a line that wraps, a password prompt, and deleting past
// where this line's input began (that's the prompt). And if a guess is never
// echoed (echo turned off), it's undone and guessing stops until the next
// Enter.

const PRINTABLE = /^[^\x00-\x1f\x7f-\x9f]+$/u;
const BACKSPACE = /^[\x7f\b]+$/;
// Keys after which the line's old starting point means nothing.
const NEW_LINE = /[\r\n\x03\x04\x0c\x12]/;
// More than one code point (or an unpredictable width) to a character.
const COMPLEX = /[\p{M}\p{Extended_Pictographic}\u200d\ufe0f\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}]/u;
const PASSWORD_PROMPT = /(pass(word|phrase)|密码|口令|PIN)[^\n]*[:：]\s*$/i;
const MAX_TYPED = 8;          // more at once is a paste or IME burst: don't guess
const UNECHOED_MS = 1500;     // a guess not echoed by then: echo is off

const isWide = (ch) => /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]|[\u{20000}-\u{3fffd}]/u.test(ch);
const widthOf = (s) => [...s].reduce((w, ch) => w + (isWide(ch) ? 2 : 1), 0);

export class Predictor {
  // Timers wrapped, not stored bare: a browser's setTimeout called as a
  // method of this object throws "Illegal invocation".
  constructor(term, { setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t) } = {}) {
    this.term = term;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.enabled = true;
    // The line up to the cursor, as {text, x}: [0] is what the node has
    // really drawn, then one entry per guess not echoed yet. [] = no guesses.
    this.states = [];
    this.row = 0;             // viewport row the guesses are on
    this.start = null;        // {x, line}: where this line's input begins
    this.blocked = false;     // after a non-guessable key, until the node speaks
    this.echoOff = false;     // a guess was never echoed: until the next Enter
    this.writing = 0;         // writes xterm hasn't parsed yet (its cursor is stale)
    this.queue = [];          // keys and output waiting for that, in order
    this.checking = false;    // real output written, guesses not yet compared
    this.epoch = 0;
    this.timer = null;
  }

  setEnabled(on) {
    this.enabled = on;
    if (!on && !this.checking) this._undo();
  }

  reset() {
    this._forget();
    this.epoch++;
    this.queue = [];
    this.checking = false;
    this.start = null;
    this.blocked = false;
  }

  // A keystroke, as it's sent.
  onInput(text) { this.queue.push({ text }); this._drain(); }

  // Output from the node (bytes as they arrived).
  onOutput(bytes) { this.queue.push({ bytes }); this._drain(); }

  _drain() {
    while (this.queue.length && !this.checking) {
      const ev = this.queue[0];
      if (ev.bytes !== undefined && !this.states.length) {
        this.queue.shift();
        this.blocked = false;
        this._write(ev.bytes);
        continue;
      }
      if (this.writing) return;   // the write's callback comes back here
      this.queue.shift();
      if (ev.bytes !== undefined) this._reconcile(ev.bytes);
      else this._key(ev.text);
    }
  }

  _write(data, done) {
    this.writing++;
    this.term.write(data, () => { this.writing--; done?.(); this._drain(); });
  }

  _forget() {
    this.clearTimer(this.timer);
    this.timer = null;
    this.states = [];
  }

  _arm() {
    this.clearTimer(this.timer);
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (!this.states.length || this.checking) return;
      this._undo();
      this.echoOff = true;
    }, UNECHOED_MS);
  }

  // The line as xterm has it, or null where nothing can be guessed about it.
  _line() {
    const buf = this.term.buffer.active;
    if (buf.type !== 'normal') return null;
    const row = buf.getLine(buf.baseY + buf.cursorY);
    // Something to the right = editing mid-line, where the shell shifts text.
    // Blanks don't count: zsh deletes by writing spaces over what was there.
    if (!row || row.translateToString(true, buf.cursorX).trim()) return null;
    const text = row.translateToString(false, 0, buf.cursorX);
    return { text, x: buf.cursorX, row: buf.cursorY, line: buf.baseY + buf.cursorY };
  }

  _key(text) {
    const usable = this.enabled && !this.blocked;
    if (text.includes('\r')) this.echoOff = false;
    const now = usable ? (this.states.at(-1) || this._line()) : null;
    if (now && !this.states.length && !(this.start && this.start.line === now.line && this.start.x <= now.x)) {
      this.start = { x: now.x, line: now.line };
    }
    const next = now && !this.echoOff ? this._after(now, text) : null;
    if (NEW_LINE.test(text)) this.start = null;
    if (!next) {
      // The cursor is about to go somewhere we can't follow (Enter, arrows,
      // a paste...): no more guesses until the node has shown where.
      if (!PRINTABLE.test(text) || this.states.length) this.blocked = true;
      return;
    }
    if (!this.states.length) {
      this.states = [{ text: now.text, x: now.x }];
      this.row = now.row;
      this._arm();
    }
    const from = this.states.length - 1;
    this.states.push(...next);
    this._draw(from, this.states.length - 1);
  }

  // The states `text` leads to from `now`, one per character; null = no guess.
  _after(now, text) {
    if (text.length > MAX_TYPED) return null;
    const out = [];
    let { text: line, x } = now;
    if (BACKSPACE.test(text)) {
      if (x >= this.term.cols) return null;
      for (let i = 0; i < text.length; i++) {
        const ch = [...line].at(-1);
        if (!ch || COMPLEX.test(ch)) return null;
        line = line.slice(0, -ch.length);
        x -= widthOf(ch);
        if (x < this.start.x) return null;                    // the prompt, or text we didn't see typed
        out.push({ text: line, x });
      }
      return out;
    }
    if (!PRINTABLE.test(text) || COMPLEX.test(text)) return null;
    if (!this.states.length && PASSWORD_PROMPT.test(line)) return null;
    for (const ch of text) {
      line += ch;
      x += widthOf(ch);
      if (x >= this.term.cols) return null;                   // would wrap
      out.push({ text: line, x });
    }
    return out;
  }

  // Take the screen from states[from] to states[to], whichever way it went in
  // between: back to the shortest the line ever was, then what follows.
  _draw(from, to) {
    const [a, b] = from < to ? [from, to] : [to, from];
    const low = this.states.slice(a, b + 1).reduce((m, s) => (s.x < m.x ? s : m));
    this._write(`\x1b[${this.row + 1};${low.x + 1}H\x1b[K${this.states[to].text.slice(low.text.length)}`);
  }

  _undo() {
    if (this.states.length > 1) this._draw(this.states.length - 1, 0);
    this._forget();
  }

  _reconcile(bytes) {
    const { epoch } = this;
    const guessed = this.states;
    this._undo();
    this.checking = true;
    this._write(bytes, () => {
      if (epoch !== this.epoch) return;
      this.checking = false;
      const now = this.enabled ? this._line() : null;
      const at = now ? guessed.findLastIndex(s => s.text === now.text && s.x === now.x) : -1;
      if (at < 0 || at === guessed.length - 1) {
        this.blocked = false;
        return;
      }
      // Still in flight: draw them again after the real output.
      this.states = guessed.slice(at);
      this.row = now.row;
      if (this.start) this.start.line = now.line;
      this._arm();
      this._draw(0, this.states.length - 1);
    });
  }
}
