import test from 'node:test';
import assert from 'node:assert/strict';
import { Predictor } from '../packages/web/src/term-predict.js';

// Just enough of xterm for this: one buffer of cells, \b \r \n, CUP and EL,
// writes parsed later (as xterm does) with their callbacks in order.
function fakeTerm({ cols = 40, rows = 5 } = {}) {
  const lines = Array.from({ length: rows }, () => []);
  let x = 0; let y = 0;
  const wide = (ch) => /[一-鿿]/.test(ch);
  const active = {
    type: 'normal', baseY: 0,
    get cursorX() { return x; }, get cursorY() { return y; },
    getLine: (n) => ({
      translateToString(trim, from = 0, to = cols) {
        let s = '';
        for (let i = from; i < to; i++) { const c = lines[n][i]; if (c !== '') s += c ?? (trim && i >= lines[n].length ? '' : ' '); }
        return s;
      },
    }),
  };
  const parse = (data) => {
    const s = typeof data === 'string' ? data : new TextDecoder().decode(data);
    for (const m of s.matchAll(/\x1b\[(\d*)(?:;(\d*))?([A-Za-z])|[^]/gu)) {
      if (m[3] === 'H') { y = (m[1] || 1) - 1; x = (m[2] || 1) - 1; }
      else if (m[3] === 'K') lines[y].length = Math.min(lines[y].length, x);
      else if (m[3]) continue;
      else if (m[0] === '\b') x = Math.max(0, x - 1);
      else if (m[0] === '\r') x = 0;
      else if (m[0] === '\n') y++;
      else if (m[0] >= ' ') { while (lines[y].length < x) lines[y].push(' '); lines[y][x++] = m[0]; if (wide(m[0])) lines[y][x++] = ''; }
    }
  };
  const later = [];
  return {
    cols, buffer: { active }, write(data, cb) { later.push(() => { parse(data); cb?.(); }); },
    flush() { while (later.length) later.shift()(); },
    line: () => lines[y].join('').trimEnd(), get x() { return x; },
  };
}

function setup() {
  const term = fakeTerm();
  const timers = new Set();
  const p = new Predictor(term, { setTimer: (fn) => { timers.add(fn); return fn; }, clearTimer: (t) => timers.delete(t) });
  const enc = new TextEncoder();
  const type = (...keys) => { for (const k of keys) { p.onInput(k); term.flush(); } return term.line(); };
  const node = (s) => { p.onOutput(enc.encode(s)); term.flush(); return term.line(); };
  node('$ ');
  return { term, p, type, node, enc, expire: () => { for (const fn of [...timers]) { timers.delete(fn); fn(); } term.flush(); return term.line(); } };
}
const BS = '\x7f';

test('local echo: typing and Backspace both show at once', () => {
  const { type, node } = setup();
  assert.equal(type('l', 's', 'x'), '$ lsx');
  assert.equal(type(BS), '$ ls', 'a guess of our own');
  assert.equal(node('l'), '$ ls', 'the real "l" is in, the rest is still ours');
  assert.equal(node('sx'), '$ ls', 'so is the deletion');
  assert.equal(node('\b\x1b[K'), '$ ls');
  assert.equal(type(BS), '$ l', 'text the node has echoed');
  assert.equal(node('\b \b'), '$ l');
  assert.equal(type('a'), '$ la', 'zsh leaves blanks behind when it deletes: still the end of the line');
});

test('local echo: a guess never echoed is undone, deleted text included', () => {
  const { type, node, expire } = setup();
  type('a', 'b', 'c'); node('abc');
  assert.equal(type(BS, BS, 'x'), '$ ax');
  assert.equal(expire(), '$ abc');
  assert.equal(type(BS), '$ abc', 'and no more guessing on this line');
  type('\r'); node('\r\n$ ');
  assert.equal(type('q', BS, 'w'), '$ w');
});

test('local echo: Backspace never eats the prompt or text of unknown origin', () => {
  const { type, node, term } = setup();
  assert.equal(type(BS), '$');
  assert.equal(term.x, 2);
  node('\x07');
  assert.equal(type('a', BS), '$');
  assert.equal(type(BS), '$', 'nothing left to delete');
  assert.equal(node('a\b \b\x07'), '$');
  // History recall: the shell puts text there, but after the point where this
  // line's input began, so it can go.
  type('\x1b[A');
  assert.equal(node('make'), '$ make');
  assert.equal(type(BS), '$ mak');
});

test('local echo: wide characters go whole; emoji are left to the node', () => {
  const { type, node, term } = setup();
  assert.equal(type('中文', BS), '$ 中');
  assert.equal(term.x, 4);
  node('中文\b\b  \b\b'); type('👍');
  assert.equal(term.line(), '$ 中', 'not guessed');
  node('👍');
  assert.equal(type(BS), '$ 中👍');
});

test('local echo: not mid-line, not in a full-screen program, not at a password prompt', () => {
  const { type, node, term } = setup();
  type('a', 'b'); node('ab'); type('\x1b[D');
  node('\b');
  assert.equal(type(BS), '$ ab', 'cursor is between a and b');
  type('\r'); node('\r\nPassword: ');
  assert.equal(type('s', BS), 'Password:');
  node('\r\n$ ');
  term.buffer.active.type = 'alternate';
  assert.equal(type('x'), '$');
});

test('local echo: keys and output that arrive before xterm has caught up keep their order', () => {
  const { p, term, enc } = setup();
  p.onInput('a'); p.onInput('b'); p.onInput(BS);
  p.onOutput(enc.encode('ab')); p.onInput('c'); p.onOutput(enc.encode('\b \b')); p.onInput(BS); p.onInput('d');
  term.flush();
  assert.equal(term.line(), '$ ad');
  p.onOutput(enc.encode('c\b \bd')); term.flush();
  assert.equal(term.line(), '$ ad');
  assert.equal(p.states.length, 0, 'all of it accounted for');
});
