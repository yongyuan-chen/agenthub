import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { unescapeTmux, TerminalManager } from '../packages/executor/src/terminal.mjs';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return; await sleep(20); } throw new Error('timeout'); };

test('unescapeTmux: control-mode octal escapes back to bytes, UTF-8 passed through', () => {
  const wire = Buffer.concat([Buffer.from('hi\\015\\012'), Buffer.from('中文', 'utf8'), Buffer.from('\\134x\\033[0m')]);
  assert.deepEqual(unescapeTmux(wire), Buffer.concat([Buffer.from('hi\r\n'), Buffer.from('中文', 'utf8'), Buffer.from('\\x\x1b[0m')]));
  assert.deepEqual(unescapeTmux(Buffer.from('a\\9b\\')), Buffer.from('a\\9b\\'), 'not an escape: left alone');
});

const hasPython = spawnSync('python3', ['-c', 'import pty'], { timeout: 5000 }).status === 0;

test('fallback pty terminal: survives detach, replays its screen on reattach, resizes, and is killable', { skip: !hasPython || process.platform === 'win32' }, async () => {
  // /bin/sh, not the developer's own login shell: a zsh -l that loads
  // conda/nvm took ~5s to print anything — longer than these waits.
  const prevShell = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  const sent = [];
  const mgr = new TerminalManager((m) => sent.push(m));
  mgr.tmuxBin = null; mgr.fallbackMode = 'pty';
  const text = () => Buffer.concat(sent.filter(m => m.t === 'term_out').map(m => Buffer.from(m.data, 'base64'))).toString('utf8');
  const type = (s) => mgr.input({ taskId: 't1', data: Buffer.from(s).toString('base64') });

  mgr.attach({ taskId: 't1', cwd: '/tmp', cols: 100, rows: 30 });
  assert.deepEqual(sent.find(m => m.t === 'term_state'), { t: 'term_state', taskId: 't1', mode: 'pty', persistent: false, cwd: '/tmp' });
  type('echo marker-$((6*7)); tput cols\r');
  await until(() => /marker-42[\s\S]*100/.test(text()));

  mgr.detach({ taskId: 't1' });       // nobody watching: the shell must stay
  sent.length = 0;
  mgr.attach({ taskId: 't1', cols: 70, rows: 20 });
  assert.ok(text().includes('marker-42'), 'reattach replays what was on screen');
  type('tput cols\r');
  await until(() => /\b70\b/.test(text()));

  mgr.kill({ taskId: 't1' });
  await until(() => sent.some(m => m.t === 'term_exit'));
  mgr.shutdown();
  if (prevShell === undefined) delete process.env.SHELL; else process.env.SHELL = prevShell;
});
