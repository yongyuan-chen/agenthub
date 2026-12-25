// Signing this machine's own claude / codex in from the board: 「登录」 in the
// new-chat pane and in 节点管理. The CLI's own login command does all the
// OAuth work; this file only runs it, reads the link (and, for codex, the
// one-time code) off its output, and hands claude the code the user pastes
// back. Neither the code nor any token is logged or stored here.
//
//   claude auth login          prints a link, reads "code#state" from stdin,
//                              exits 0 on success. A failed or abandoned
//                              login leaves the previous one in place.
//   codex login --device-auth  prints a link and a one-time code, then polls
//                              until the browser side is done. It deletes the
//                              existing auth.json the moment it starts
//                              (0.172), so it runs in a CODEX_HOME of its own
//                              and the result is moved over only on success —
//                              opening the dialog and thinking better of it
//                              must not sign the machine out.
//
// Both work over plain pipes, so this needs no TTY (Windows nodes have none).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nativeEnv } from './native-auth.mjs';
import { binFor } from './cli-upgrade.mjs';

const LOGIN_TIMEOUT_MS = 15 * 60_000;   // how long codex's one-time code lives
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const START_WAIT_MS = 10_000;           // reply to `start` with the link in it if it's quick
const isWin = process.platform === 'win32';

export const CLI_PACKAGES = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' };
const MIRROR = 'https://registry.npmmirror.com';

// eslint-disable-next-line no-control-regex
export const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

// What the login command has asked for so far, or null while it hasn't.
export function parseLoginPrompt(backend, raw) {
  const text = stripAnsi(raw);
  // Whole lines only: a chunk can end halfway through the link.
  const url = text.match(/(https:\/\/\S+)\s*\n/)?.[1];
  if (!url) return null;
  if (backend !== 'codex') return { url, needsCode: true };
  const userCode = text.slice(text.indexOf(url)).match(/^\s*([A-Z0-9]{4,}-[A-Z0-9]{4,})\s*$/m)?.[1];
  return userCode ? { url, userCode } : null;
}

export function loginError(raw) {
  const lines = stripAnsi(raw).split(/\r?\n/).map(l => l.replace(/^Paste code here if prompted >\s*/, '').trim()).filter(Boolean);
  const line = [...lines].reverse().find(l => /couldn't|error|fail|denied|invalid|expired|not /i.test(l)) || lines.at(-1) || '登录命令没有给出原因就退出了';
  const hint = /\b403\b|unsupported.*(country|region)/i.test(line) ? '(这台机器的网络出口可能不在官方支持的地区,需要先给它配代理)' : '';
  return `${line.slice(0, 300)}${hint}`;
}

// Credentials kept in the OS keyring can't be moved between homes as a file.
function codexUsesKeyring(home) {
  try {
    for (const line of fs.readFileSync(path.join(home, 'config.toml'), 'utf8').split('\n')) {
      if (/^\s*\[/.test(line)) return false;
      if (/^\s*cli_auth_credentials_store\s*=\s*["'](keyring|auto)["']/.test(line)) return true;
    }
  } catch { /* no config: the default is a file */ }
  return false;
}

function adoptCodexAuth(from, home) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  let target = path.join(home, 'auth.json');
  try { target = fs.realpathSync(target); } catch { /* not there yet */ }
  const tmp = `${target}.agenthub-${process.pid}`;
  fs.copyFileSync(from, tmp);
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, target);
}

// cmd.exe gets one joined string with shell:true, so a path with a space in
// it (C:\Users\First Last\...) has to arrive quoted.
const quoted = (s) => (isWin && /[\s&()^]/.test(s) ? `"${s}"` : s);

function writable(dir) {
  let d = dir;
  while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
  try { fs.accessSync(d, fs.constants.W_OK); return true; } catch { return false; }
}

export class CliLogin {
  /**
   * @param {object} opts
   * @param {object} opts.config
   * @param {(what: {installed?: boolean}) => Promise<void>} opts.onChange  a login or an install finished: re-report
   */
  constructor({ config, onChange = async () => {}, spawnImpl = spawn, home = os.homedir(), env = null, npmBin = null, log = console.log }) {
    this.config = config;
    this.onChange = onChange;
    this.spawnImpl = spawnImpl;
    this.home = home;
    this._env = env;
    this._npmBin = npmBin;
    this.log = log;
    this.jobs = new Map();   // backend -> job
  }

  env() {
    const env = this._env ? { ...this._env } : nativeEnv();
    // The person logging in is looking at the board, not at this machine.
    if (!isWin) env.BROWSER = 'true';
    return env;
  }

  view(backend) {
    const j = this.jobs.get(backend);
    if (!j) return { phase: 'idle' };
    const { phase, method, url, userCode, needsCode, error } = j;
    return { phase, method, url, userCode, needsCode, error };
  }

  async handle({ action, backend, method, code }) {
    if (!CLI_PACKAGES[backend]) return { phase: 'failed', error: 'unknown backend' };
    if (action === 'install') this._install(backend);
    else if (action === 'start') await this._start(backend, method);
    else if (action === 'code') this._code(backend, code);
    else if (action === 'cancel') this._cancel(backend);
    return this.view(backend);
  }

  stop() { for (const b of [...this.jobs.keys()]) this._cancel(b, { force: true }); }

  _spawn(bin, args, env) {
    return this.spawnImpl(quoted(bin), args, {
      env, stdio: ['pipe', 'pipe', 'pipe'], shell: isWin, windowsHide: true, detached: !isWin,
    });
  }

  // The CLI may be a launcher around the real binary: take the whole tree.
  _kill(child) {
    if (!child || child.exitCode !== null || child.signalCode) return;
    try {
      if (isWin) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
      else process.kill(-child.pid, 'SIGTERM');
    } catch { try { child.kill(); } catch { /* gone */ } }
  }

  _cancel(backend, { force = false } = {}) {
    const j = this.jobs.get(backend);
    // An install isn't undone halfway because a dialog was closed.
    if (!j || (j.phase === 'installing' && !force)) return;
    this.jobs.delete(backend);
    clearTimeout(j.timer);
    this._kill(j.child);
    j.cleanup?.();
    j.settled?.();
  }

  async _start(backend, method) {
    if (this.jobs.get(backend)?.phase === 'installing') return;
    this._cancel(backend);
    const console_ = backend === 'claude' && method === 'console';
    const job = { phase: 'starting', method: console_ ? 'console' : null };
    this.jobs.set(backend, job);
    const env = this.env();
    const codexHome = path.join(this.home, '.codex');
    let tmpHome = null;
    let args;
    if (backend === 'claude') {
      args = ['auth', 'login', console_ ? '--console' : '--claudeai'];
    } else {
      args = ['login', '--device-auth'];
      if (!codexUsesKeyring(codexHome)) {
        // Not under /tmp: codex complains about a CODEX_HOME there.
        tmpHome = path.join(this.home, '.agenthub', `codex-login-${crypto.randomBytes(6).toString('hex')}`);
        fs.mkdirSync(tmpHome, { recursive: true, mode: 0o700 });
        env.CODEX_HOME = tmpHome;
      }
    }
    job.cleanup = () => { if (tmpHome) try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best effort */ } };
    const ready = new Promise((r) => { job.settled = r; });
    const current = () => this.jobs.get(backend) === job;
    const end = (phase, error) => {
      clearTimeout(job.timer);
      job.cleanup();
      if (!current()) return;
      Object.assign(job, { phase, error, url: undefined, userCode: undefined, needsCode: undefined, child: null });
      this.log(`[login] ${backend}: ${phase}${error ? ` — ${error}` : ''}`);
      job.settled();
    };

    let out = '';
    try { job.child = this._spawn(binFor(this.config, backend), args, env); }
    catch (e) { end('failed', e.message); return; }
    const child = job.child;
    const onData = (d) => {
      out = (out + d).slice(-20_000);
      if (job.phase !== 'starting') return;
      const prompt = parseLoginPrompt(backend, out);
      if (prompt) { Object.assign(job, prompt, { phase: 'waiting' }); job.settled(); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.stdin.on('error', () => { /* it exited first; 'close' tells the story */ });
    child.on('error', (e) => end('failed', e.message));
    child.on('close', async (exit) => {
      if (!current() || job.phase === 'failed') { job.cleanup(); return; }
      if (exit !== 0) { end('failed', loginError(out)); return; }
      try { if (tmpHome) adoptCodexAuth(path.join(tmpHome, 'auth.json'), codexHome); }
      catch (e) { end('failed', `登录成功但保存失败:${e.message}`); return; }
      // Reported before it says "done", so the board already shows the new
      // state when the dialog closes.
      job.phase = 'verifying';
      await Promise.resolve(this.onChange({})).catch(() => {});
      end('done');
    });
    job.timer = setTimeout(() => { this._kill(child); end('failed', '登录超时(15 分钟),请重新开始'); }, LOGIN_TIMEOUT_MS);
    job.timer.unref?.();
    let waitTimer;
    await Promise.race([ready, new Promise((r) => { waitTimer = setTimeout(r, START_WAIT_MS); })]);
    clearTimeout(waitTimer);
  }

  _code(backend, code) {
    const j = this.jobs.get(backend);
    const clean = String(code || '').trim();
    if (j?.phase !== 'waiting' || !j.needsCode || !/^[\x21-\x7e]{4,2000}$/.test(clean)) return;
    j.phase = 'verifying';
    try { j.child.stdin.write(`${clean}\n`); } catch { /* 'close' reports it */ }
  }

  _run(bin, args, env, timeoutMs) {
    return new Promise((resolve) => {
      let child; let out = '';
      try { child = this._spawn(bin, args, env); } catch (e) { resolve({ ok: false, out: e.message }); return; }
      child.stdin.on('error', () => {});
      child.stdin.end();
      const add = (d) => { out = (out + d).slice(-20_000); };
      child.stdout.on('data', add); child.stderr.on('data', add);
      const timer = setTimeout(() => { this._kill(child); resolve({ ok: false, out: `${out}\n安装超时` }); }, timeoutMs);
      child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, out: e.message }); });
      child.on('close', (c) => { clearTimeout(timer); resolve({ ok: c === 0, out: out.trim() }); });
    });
  }

  // Same choices as install.sh / install.ps1: npm's own global prefix when
  // it's ours to write (so it's on the user's PATH and `<cli> update` finds
  // it), a per-user one otherwise.
  async _install(backend) {
    if (this.jobs.get(backend)?.phase === 'installing') return;
    this._cancel(backend);
    const job = { phase: 'installing' };
    this.jobs.set(backend, job);
    const fail = (error) => { this.log(`[login] installing ${backend} failed: ${error}`); Object.assign(job, { phase: 'failed', error }); };
    try {
      const env = this.env();
      const sibling = path.join(path.dirname(process.execPath), isWin ? 'npm.cmd' : 'npm');
      const npm = this._npmBin || (fs.existsSync(sibling) ? sibling : 'npm');
      let prefix;
      if (isWin) prefix = path.join(this.home, '.agenthub', 'runtime', backend);
      else {
        const r = await this._run(npm, ['config', 'get', 'prefix'], env, 30_000);
        prefix = r.ok ? r.out.split('\n').at(-1).trim() : '';
        if (!path.isAbsolute(prefix) || !writable(path.join(prefix, 'lib', 'node_modules')) || !writable(path.join(prefix, 'bin'))) {
          prefix = path.join(this.home, '.agenthub', 'npm-global');
        }
      }
      fs.mkdirSync(prefix, { recursive: true });
      const args = ['install', '-g', CLI_PACKAGES[backend], '--prefix', quoted(prefix), '--no-audit', '--no-fund', '--fetch-timeout=30000', '--fetch-retries=1'];
      this.log(`[login] installing ${backend} into ${prefix}`);
      let r = await this._run(npm, args, env, INSTALL_TIMEOUT_MS);
      if (!r.ok) r = await this._run(npm, [...args, `--registry=${MIRROR}`], env, INSTALL_TIMEOUT_MS);
      if (this.jobs.get(backend) !== job) return;
      if (!r.ok) { fail(`安装失败:${stripAnsi(r.out).split('\n').filter(l => /err/i.test(l)).slice(0, 4).join(' ').slice(0, 300) || r.out.slice(-300)}`); return; }
      const bin = isWin ? path.join(prefix, `${backend}.cmd`) : path.join(prefix, 'bin', backend);
      const v = await this._run(bin, ['--version'], env, 30_000);
      if (!v.ok) { fail(`装好了但运行不了:${v.out.slice(0, 300)}`); return; }
      this._useBin(backend, bin);
      await Promise.resolve(this.onChange({ installed: true })).catch(() => {});
      this.log(`[login] installed ${backend}: ${bin}`);
      job.phase = 'installed';
    } catch (e) { fail(e.message); }
  }

  // Now, and after the next restart.
  _useBin(backend, bin) {
    const key = backend === 'codex' ? 'codexBin' : 'claudeBin';
    this.config[key] = bin;
    const file = this.config.configFile;
    if (!file) return;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw[key] = bin;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: fs.statSync(file).mode & 0o777 });
    fs.renameSync(tmp, file);
  }
}
