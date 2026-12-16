// Persistent terminals for the board's 「终端」 tab and terminal-only
// conversations: a shell on this machine that outlives the browser tab, the
// network, and — where tmux is available — this daemon itself.
//
// Zero-dependency on purpose (no node-pty: the executor ships as plain .mjs),
// so the PTY always belongs to something else:
//
//   tmux   tmux holds the shell; we drive it through control mode (`tmux -C`),
//          which is line-oriented over ordinary pipes — no PTY needed on our
//          side. The session lives in tmux's server, so a daemon restart
//          (self-update!) only drops our control client; the next attach
//          picks the very same shell back up. Under systemd the server is
//          started in its own transient scope, or stopping/restarting the
//          service would kill it along with everything else in the unit's
//          cgroup.
//   pty    no tmux: a tiny python3 pty proxy (resizable) held by this
//          daemon. Survives the browser going away (output is kept in a ring
//          buffer and replayed on reattach), not a daemon restart.
//   script no python3 either: `script` gives a PTY, but can't be resized.
//   pipe   Windows / nothing else available: the shell on plain pipes. Line
//          based — no full-screen programs — but it's a shell.
//
// One terminal per conversation (keyed by task id). Viewers come and go; the
// shell doesn't.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMUX_SOCKET = 'agenthub';
const RING_BYTES = 256 * 1024;     // fallback backends: replayed on reattach
const SNAPSHOT_LINES = 2000;       // tmux: scrollback sent on attach
const FLUSH_MS = 8;                // coalesce output into frames
const MAX_FRAME_BYTES = 64 * 1024;

const sessionName = (key) => `ah-${String(key).replace(/[^A-Za-z0-9_-]/g, '_')}`;

function which(bin) {
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { encoding: 'utf8', timeout: 3000 });
    return r.status === 0 ? r.stdout.trim().split(/\r?\n/)[0] : null;
  } catch { return null; }
}

// tmux's control-mode %output escapes every byte < 0x20 and the backslash as
// a three-digit octal sequence; everything else is the pane's bytes verbatim.
export function unescapeTmux(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  const out = Buffer.allocUnsafe(buf.length);
  let n = 0;
  const isOct = (b) => b >= 0x30 && b <= 0x37;
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i];
    if (c === 0x5c && i + 3 < buf.length + 1 && isOct(buf[i + 1]) && isOct(buf[i + 2]) && isOct(buf[i + 3])) {
      out[n++] = ((buf[i + 1] - 0x30) << 6) | ((buf[i + 2] - 0x30) << 3) | (buf[i + 3] - 0x30);
      i += 3;
    } else out[n++] = c;
  }
  return out.subarray(0, n);
}

// Services (systemd, launchd) often start with no locale at all, and then
// both tmux and the shell treat every non-ASCII byte as garbage — CJK shows
// up as underscores or dashes. A terminal is for humans: default to UTF-8.
function terminalEnv(extra = {}) {
  const env = { ...process.env, TERM: 'xterm-256color', ...extra };
  if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE && process.platform !== 'win32') {
    env.LANG = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
  }
  return env;
}

function defaultShell() {
  if (process.platform === 'win32') return process.env.COMSPEC || 'cmd.exe';
  return process.env.SHELL || (fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh');
}

function resolveCwd(cwd) {
  if (cwd && path.isAbsolute(cwd) && fs.existsSync(cwd)) return cwd;
  return os.homedir();
}

// ---------------------------------------------------------------- tmux

class TmuxTerminal {
  constructor(mgr, key, cwd) {
    this.mgr = mgr; this.key = key; this.cwd = cwd;
    this.name = sessionName(key);
    this.client = null;
    this.mode = 'tmux';
    this.persistent = mgr.tmuxSurvivesRestart;
  }

  tmux(args, opts = {}) {
    return spawnSync(this.mgr.tmuxBin, ['-u', '-L', TMUX_SOCKET, ...args], { encoding: 'utf8', timeout: 5000, env: terminalEnv(), ...opts });
  }

  exists() { return this.tmux(['has-session', '-t', `=${this.name}`]).status === 0; }

  ensureSession(cols, rows) {
    if (this.exists()) return;
    const args = ['-u', '-L', TMUX_SOCKET, 'new-session', '-d', '-s', this.name, '-c', this.cwd, '-x', String(cols), '-y', String(rows)];
    // A transient scope moves the tmux *server* (started by this, the first
    // session on the socket) out of the service's cgroup — see the file
    // header. Harmless when the server already runs: the new session just
    // joins it.
    const wrapped = this.mgr.scopePrefix ? [...this.mgr.scopePrefix, this.mgr.tmuxBin, ...args] : [this.mgr.tmuxBin, ...args];
    const env = terminalEnv();
    let r = spawnSync(wrapped[0], wrapped.slice(1), { encoding: 'utf8', timeout: 10000, cwd: this.cwd, env });
    if (r.status !== 0 && this.mgr.scopePrefix) {
      r = spawnSync(this.mgr.tmuxBin, args, { encoding: 'utf8', timeout: 10000, cwd: this.cwd, env });
    }
    if (r.status !== 0) throw new Error(`tmux new-session failed: ${(r.stderr || r.error?.message || '').trim()}`);
    // A web terminal has its own chrome: no status bar, no tmux prefix
    // surprises, a deep scrollback, no ESC delay. Scoped to our socket only.
    for (const opt of [['status', 'off'], ['history-limit', '50000'], ['escape-time', '0'], ['prefix', 'None'], ['mouse', 'off']]) {
      this.tmux(['set-option', '-t', `=${this.name}`, ...opt]);
    }
    this.tmux(['set-option', '-s', 'escape-time', '0']);
  }

  // Everything on screen plus scrollback, with colours, so a re-opened tab
  // looks like the terminal it left instead of a blank one waiting for output.
  snapshot() {
    const cap = this.tmux(['capture-pane', '-p', '-e', '-t', `=${this.name}:`, '-S', `-${SNAPSHOT_LINES}`], { maxBuffer: 16 * 1024 * 1024 });
    const pos = this.tmux(['display-message', '-p', '-t', `=${this.name}:`, '#{cursor_x} #{cursor_y} #{alternate_on}']);
    const lines = String(cap.stdout || '').replace(/\n$/, '').split('\n');
    const [x, y] = String(pos.stdout || '0 0').trim().split(' ').map(Number);
    return Buffer.from(`\x1b[H\x1b[2J\x1b[3J${lines.join('\r\n')}\x1b[${(y || 0) + 1};${(x || 0) + 1}H`, 'utf8');
  }

  attach(cols, rows) {
    this.ensureSession(cols, rows);
    if (!this.client) {
      const client = spawn(this.mgr.tmuxBin, ['-u', '-L', TMUX_SOCKET, '-C', 'attach-session', '-t', `=${this.name}`], { stdio: ['pipe', 'pipe', 'ignore'], env: terminalEnv() });
      this.client = client;
      // Bytes, not text: pane output is passed through verbatim above 0x7f,
      // and need not be valid UTF-8 (or UTF-8 at all).
      let pending = Buffer.alloc(0);
      const OUTPUT = Buffer.from('%output ');
      client.stdout.on('data', (chunk) => {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        let nl;
        while ((nl = pending.indexOf(0x0a)) >= 0) {
          const line = pending.subarray(0, nl); pending = pending.subarray(nl + 1);
          if (line.subarray(0, OUTPUT.length).equals(OUTPUT)) {
            const sp = line.indexOf(0x20, OUTPUT.length);   // "%output %<pane> <data>"
            if (sp > 0) this.mgr.output(this.key, unescapeTmux(line.subarray(sp + 1)));
          } else if (line.subarray(0, 5).toString() === '%exit') {
            // Session gone (the shell exited) or we were detached.
            if (!this.exists()) this.mgr.exited(this.key);
          }
        }
      });
      client.on('exit', () => { if (this.client === client) this.client = null; });
      client.on('error', () => { if (this.client === client) this.client = null; });
    }
    this.resize(cols, rows);
    return this.snapshot();
  }

  command(line) {
    if (!this.client) return;
    try { this.client.stdin.write(line + '\n'); } catch { /* client died; next attach respawns it */ }
  }

  write(bytes) {
    // send-keys -H takes hex bytes; chunked so one huge paste doesn't make one
    // huge command line.
    for (let i = 0; i < bytes.length; i += 256) {
      const hex = [...bytes.subarray(i, i + 256)].map(b => b.toString(16).padStart(2, '0')).join(' ');
      this.command(`send-keys -t =${this.name}: -H ${hex}`);
    }
  }

  resize(cols, rows) {
    if (!(cols > 0 && rows > 0)) return;
    this.command(`refresh-client -C ${cols},${rows}`);
  }

  detach() {
    const c = this.client; this.client = null;
    if (c) { try { c.stdin.end(); } catch { /* gone */ } try { c.kill(); } catch { /* gone */ } }
  }

  kill() {
    this.detach();
    this.tmux(['kill-session', '-t', `=${this.name}`]);
  }
}

// ---------------------------------------------------------- fallbacks

// Reads framed resize requests ("cols rows\n") from fd 3 so the PTY can
// follow the browser's size; stdin/stdout are the terminal's bytes.
const PY_PTY = `
import os,pty,sys,select,fcntl,termios,struct,signal
shell=sys.argv[1]
pid,fd=pty.fork()
if pid==0:
    os.execvp(shell,[shell,'-l'])
def sz(c,r):
    try: fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',r,c,0,0))
    except Exception: pass
sz(int(sys.argv[2]),int(sys.argv[3]))
ctl=b''
while True:
    try: r,_,_=select.select([fd,0,3],[],[])
    except InterruptedError: continue
    if fd in r:
        try: d=os.read(fd,65536)
        except OSError: break
        if not d: break
        os.write(1,d)
    if 0 in r:
        d=os.read(0,65536)
        if not d: break
        os.write(fd,d)
    if 3 in r:
        d=os.read(3,4096)
        if not d: continue
        ctl+=d
        while b'\\n' in ctl:
            line,ctl=ctl.split(b'\\n',1)
            try:
                c,rr=line.split(); sz(int(c),int(rr))
            except Exception: pass
try: os.kill(pid,signal.SIGHUP)
except Exception: pass
`;

// ---- pipe mode: a line discipline of our own
//
// With no TTY anywhere, nothing echoes what's typed or edits the line, and a
// shell may or may not echo a line back once it's read it (cmd always does;
// bash 5 on Linux does; bash 3.2 on macOS doesn't). So: echo locally as the
// user types, send whole lines, and drop the shell's own echo of a line when
// its output starts with exactly that line.

// Windows pipes speak the system ANSI code page (chcp does nothing without a
// console), so text is converted both ways. TextDecoder knows the CJK code
// pages; the encoder is the decoder run backwards, built on first use.
const CODEPAGES = { 936: 'gbk', 950: 'big5', 932: 'shift_jis', 949: 'euc-kr', 1252: 'windows-1252', 65001: 'utf-8' };
function windowsCodepage() {
  try {
    const r = spawnSync('cmd.exe', ['/c', 'chcp'], { encoding: 'latin1', timeout: 3000 });
    const n = Number((String(r.stdout).match(/(\d{3,5})/) || [])[1]);
    return CODEPAGES[n] || 'utf-8';
  } catch { return 'utf-8'; }
}
const encoderTables = new Map();
function encodeLegacy(text, label) {
  if (label === 'utf-8') return Buffer.from(text, 'utf8');
  let table = encoderTables.get(label);
  if (!table) {
    table = new Map();
    const dec = new TextDecoder(label);
    for (let a = 0x81; a <= 0xfe; a++) {
      for (let b = 0x40; b <= 0xfe; b++) {
        const ch = dec.decode(Uint8Array.of(a, b));
        if (ch.length === 1 && ch !== '�' && !table.has(ch)) table.set(ch, [a, b]);
      }
    }
    encoderTables.set(label, table);
  }
  const out = [];
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code < 0x80) out.push(code);
    else out.push(...(table.get(ch) || [0x3f]));
  }
  return Buffer.from(out);
}
// East Asian wide characters take two terminal columns (enough of Unicode's
// ranges to get CJK editing right).
const isWide = (ch) => /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]|[\u{20000}-\u{3fffd}]/u.test(ch);

class LineDiscipline {
  constructor(term) {
    this.term = term;
    this.line = '';
    this.pendingEcho = null;
    this.inEscape = false;
    this.codec = process.platform === 'win32' ? windowsCodepage() : 'utf-8';
    this.decoder = new TextDecoder(this.codec);
  }

  echo(text) { this.term.push(Buffer.from(text, 'utf8')); }

  input(bytes) {
    for (const ch of bytes.toString('utf8')) {
      if (this.inEscape) {   // arrow keys & co: no history/cursor editing here
        if (/[A-Za-z~]/.test(ch)) this.inEscape = false;
        continue;
      }
      if (ch === '\x1b') { this.inEscape = true; continue; }
      if (ch === '\r' || ch === '\n') {
        this.echo('\r\n');
        this.pendingEcho = this.line;
        this.term.send(encodeLegacy(this.line + (process.platform === 'win32' ? '\r\n' : '\n'), this.codec));
        this.line = '';
      } else if (ch === '\x7f' || ch === '\b') {
        const chars = [...this.line];
        const last = chars.pop();
        if (last === undefined) continue;
        this.line = chars.join('');
        this.echo(isWide(last) ? '\b\b  \b\b' : '\b \b');
      } else if (ch === '\x03') {
        this.echo('^C\r\n');
        this.line = '';
        this.term.interrupt();
      } else if (ch >= ' ' || ch === '\t') {
        this.line += ch;
        this.echo(ch);
      }
    }
  }

  output(bytes) {
    let text = this.decoder.decode(bytes, { stream: true });
    if (this.pendingEcho !== null) {
      const echoed = this.pendingEcho;
      this.pendingEcho = null;
      for (const nl of ['\r\n', '\n']) {
        if (echoed && text.startsWith(echoed + nl)) { text = text.slice(echoed.length + nl.length); break; }
      }
    }
    if (text) this.term.push(Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8'));
  }
}

class ProcTerminal {
  constructor(mgr, key, cwd) {
    this.mgr = mgr; this.key = key; this.cwd = cwd;
    this.proc = null;
    this.ring = [];
    this.ringBytes = 0;
    this.mode = mgr.fallbackMode;
    this.persistent = false;
  }

  start(cols, rows) {
    const shell = defaultShell();
    const env = terminalEnv({ COLUMNS: String(cols), LINES: String(rows) });
    let proc;
    if (this.mode === 'pty') {
      proc = spawn(this.mgr.pythonBin, ['-c', PY_PTY, shell, String(cols), String(rows)], { cwd: this.cwd, env, stdio: ['pipe', 'pipe', 'ignore', 'pipe'] });
    } else if (this.mode === 'script') {
      const args = ['-qfec', `${shell} -l`, '/dev/null'];   // util-linux (Linux only, see _probe)
      proc = spawn('script', args, { cwd: this.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    } else {
      // bash rather than the login shell: its interactive mode prints a prompt
      // off a TTY (zsh -i on macOS goes silent). Own process group on unix so
      // Ctrl+C can reach whatever the shell is running.
      const unixShell = fs.existsSync('/bin/bash') ? '/bin/bash' : shell;
      proc = process.platform === 'win32'
        ? spawn(shell, [], { cwd: this.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        : spawn(unixShell, ['-i'], { cwd: this.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      this.discipline = new LineDiscipline(this);
      // No TTY: say so once, so missing features aren't a mystery.
      this.push(Buffer.from('\x1b[33m[降级终端:这台机器没有 tmux/python3,只支持逐行输入,全屏程序(vim/top)不可用]\x1b[0m\r\n'));
    }
    this.proc = proc;
    const onData = (d) => (this.discipline ? this.discipline.output(d) : this.push(d));
    proc.stdout.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.on('exit', () => { if (this.proc === proc) { this.proc = null; this.mgr.exited(this.key); } });
    proc.on('error', (e) => { this.push(Buffer.from(`\r\n[终端启动失败: ${e.message}]\r\n`)); });
  }

  push(bytes) {
    this.ring.push(bytes); this.ringBytes += bytes.length;
    while (this.ringBytes > RING_BYTES && this.ring.length > 1) this.ringBytes -= this.ring.shift().length;
    this.mgr.output(this.key, bytes);
  }

  attach(cols, rows) {
    if (!this.proc) { this.ring = []; this.ringBytes = 0; this.start(cols, rows); return Buffer.alloc(0); }
    this.resize(cols, rows);
    return Buffer.concat([Buffer.from('\x1b[H\x1b[2J'), ...this.ring]);
  }

  write(bytes) {
    if (!this.proc) return;
    if (this.discipline) this.discipline.input(bytes);
    else this.send(bytes);
  }

  send(bytes) {
    try { this.proc?.stdin.write(bytes); } catch { /* exiting */ }
  }

  // Pipe mode's Ctrl+C: to what the shell is running, never the shell itself
  // (off a TTY nothing makes bash ignore SIGINT, so it would just die).
  // Windows has no equivalent for a pipe-attached console program.
  interrupt() {
    if (!this.proc || process.platform === 'win32') return;
    try { spawnSync('pkill', ['-INT', '-P', String(this.proc.pid)], { timeout: 3000 }); } catch { /* no pkill */ }
  }

  resize(cols, rows) {
    if (this.mode !== 'pty' || !this.proc || !(cols > 0 && rows > 0)) return;
    try { this.proc.stdio[3].write(`${cols} ${rows}\n`); } catch { /* exiting */ }
  }

  detach() { /* the process stays; viewers are the cloud's business */ }

  kill() {
    const p = this.proc; this.proc = null;
    if (!p) return;
    const signal = (sig) => {
      try { if (this.discipline && process.platform !== 'win32') process.kill(-p.pid, sig); else p.kill(sig); } catch { /* gone */ }
    };
    signal('SIGHUP');
    setTimeout(() => signal('SIGKILL'), 2000).unref?.();
  }
}

// -------------------------------------------------------------- manager

export class TerminalManager {
  /** @param {(msg: object) => void} send — to the cloud */
  constructor(send, { resolveTaskCwd = () => null } = {}) {
    this.send = send;
    this.resolveTaskCwd = resolveTaskCwd;
    this.terms = new Map();
    this.buffers = new Map();   // key -> Buffer[] awaiting flush
    this.flushTimer = null;
    this._probe();
  }

  _probe() {
    this.tmuxBin = process.platform === 'win32' ? null : which('tmux');
    // Found is not enough: it has to actually run here (a wrong-architecture
    // build answers `which` and then fails every spawn with EBADARCH).
    this.pythonBin = process.platform === 'win32' ? null : which('python3');
    if (this.pythonBin && spawnSync(this.pythonBin, ['-c', 'import pty, termios, fcntl'], { timeout: 5000 }).status !== 0) this.pythonBin = null;
    // util-linux `script` happily runs on pipes; BSD/macOS `script` insists
    // on a TTY for stdin (tcgetattr fails on our socket pair), so it's Linux only.
    this.fallbackMode = this.pythonBin ? 'pty' : (process.platform === 'linux' && which('script') ? 'script' : 'pipe');
    // Under systemd (INVOCATION_ID is set for every unit's processes) the tmux
    // server must not be born inside our cgroup. System instance first (we're
    // root, or have the rights), then the per-user manager.
    this.scopePrefix = null;
    this.tmuxSurvivesRestart = !!this.tmuxBin;
    if (this.tmuxBin && process.env.INVOCATION_ID && which('systemd-run')) {
      // A system unit run as root can open a system scope; a user unit (the
      // no-sudo install, see setup-node.sh) needs the per-user manager; a
      // system unit with User= may have either, depending on polkit/linger.
      const candidates = process.getuid?.() === 0 ? [[]] : [['--user'], []];
      for (const extra of candidates) {
        const prefix = ['systemd-run', ...extra, '--scope', '--quiet', '--collect'];
        const probe = spawnSync(prefix[0], [...prefix.slice(1), 'true'], { timeout: 5000 });
        if (probe.status === 0) { this.scopePrefix = prefix; break; }
      }
      // Can't escape the cgroup: tmux still beats a held process (browser and
      // network drops are the common case), but a service restart will take
      // the shell down with it. Said honestly in the UI.
      if (!this.scopePrefix) this.tmuxSurvivesRestart = false;
    }
  }

  capability() {
    return this.tmuxBin
      ? { mode: 'tmux', persistent: this.tmuxSurvivesRestart }
      : { mode: this.fallbackMode, persistent: false };
  }

  _term(key, cwd) {
    let t = this.terms.get(key);
    if (!t) {
      const dir = resolveCwd(this.resolveTaskCwd(key) || cwd);
      t = this.tmuxBin ? new TmuxTerminal(this, key, dir) : new ProcTerminal(this, key, dir);
      this.terms.set(key, t);
    }
    return t;
  }

  attach({ taskId, cwd, cols, rows }) {
    const c = Math.max(10, Math.min(Number(cols) || 80, 500));
    const r = Math.max(4, Math.min(Number(rows) || 24, 300));
    let t;
    let snapshot;
    try {
      t = this._term(taskId, cwd);
      snapshot = t.attach(c, r);
    } catch (e) {
      this.terms.delete(taskId);
      this.send({ t: 'term_state', taskId, error: e.message });
      return;
    }
    this.send({ t: 'term_state', taskId, mode: t.mode, persistent: t.persistent, cwd: t.cwd });
    if (snapshot.length) this._sendFrames(taskId, snapshot, true);
  }

  input({ taskId, data }) {
    const t = this.terms.get(taskId);
    if (t && typeof data === 'string') t.write(Buffer.from(data, 'base64'));
  }

  resize({ taskId, cols, rows }) { this.terms.get(taskId)?.resize(Number(cols), Number(rows)); }

  // Nobody is looking any more: stop streaming. The shell keeps running.
  detach({ taskId }) {
    const t = this.terms.get(taskId);
    if (!t) return;
    t.detach();
    if (t instanceof TmuxTerminal) this.terms.delete(taskId);
  }

  kill({ taskId }) {
    const t = this.terms.get(taskId) || (this.tmuxBin ? new TmuxTerminal(this, taskId, os.homedir()) : null);
    this.terms.delete(taskId);
    t?.kill();
    this.send({ t: 'term_exit', taskId });
  }

  output(key, bytes) {
    if (!bytes.length) return;
    if (!this.buffers.has(key)) this.buffers.set(key, []);
    this.buffers.get(key).push(bytes);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this._flush(), FLUSH_MS);
  }

  exited(key) {
    this._flush();
    const t = this.terms.get(key);
    if (t) { t.detach(); this.terms.delete(key); }
    this.send({ t: 'term_exit', taskId: key });
  }

  _flush() {
    this.flushTimer = null;
    for (const [key, parts] of this.buffers) this._sendFrames(key, Buffer.concat(parts), false);
    this.buffers.clear();
  }

  _sendFrames(taskId, bytes, reset) {
    for (let i = 0; i < bytes.length; i += MAX_FRAME_BYTES) {
      this.send({ t: 'term_out', taskId, data: bytes.subarray(i, i + MAX_FRAME_BYTES).toString('base64'), ...(reset && i === 0 ? { reset: true } : {}) });
    }
  }

  shutdown() {
    // tmux sessions are meant to outlive us; held processes can't.
    for (const t of this.terms.values()) (t instanceof TmuxTerminal ? t.detach() : t.kill());
    this.terms.clear();
  }
}
