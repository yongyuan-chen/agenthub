// 「VS Code」: a real VS Code (code-server) for this machine, in the
// browser, without opening a port.
//
// code-server listens on a private unix socket only. The browser's tab talks
// to a VscodeRelay Durable Object (worker/src/vscode-relay.mjs) placed near
// this machine; this module keeps one WebSocket to that relay and carries
// every HTTP request and WebSocket of the tab over it (frame format in
// shared/vscode-tunnel.mjs). The relay asks for that connection through the
// Hub ({t:'vscode_connect'}) whenever a tab needs it.
//
// code-server itself is downloaded on first use (pinned version, ~200MB, to
// ~/.agenthub/code-server/<version>/), started on demand, left running
// across executor restarts (the next executor adopts it through its pid
// file), and stopped after a while with no tab open.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  encodeFrame, decodeFrame, forwardableHeaders, CHUNK, tarballName as distName,
  VSCODE_EXTENSIONS, extensionTarget, extensionFile, openVsxUrl,
} from '../../shared/vscode-tunnel.mjs';

export const CODE_SERVER_VERSION = '4.151.0';
const IDLE_STOP_MS = 30 * 60_000;
const SLOW_GITHUB_BYTES_PER_S = 1024 * 1024;
const SLOW_CHECK_AFTER_MS = 15_000;
const SEND_HIGH_WATER = 4 * 1024 * 1024;
// Environment variables applyAgentConfig owns in the terminal's env setting.
const MANAGED_ENV = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CODEX_HOME', 'AGENTHUB_RELAY_KEY'];

// code-server ships for these only; no Windows build exists.
export function codeServerPlatform(platform = process.platform, arch = process.arch) {
  const os_ = platform === 'linux' ? 'linux' : platform === 'darwin' ? 'macos' : null;
  const a = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null;
  return os_ && a ? `${os_}-${a}` : null;
}

export const tarballName = (version = CODE_SERVER_VERSION, plat = codeServerPlatform()) => distName(version, plat);

const httpBase = (cloudUrl) => String(cloudUrl || '').replace(/^ws/, 'http').replace(/\/$/, '');

// ---------------------------------------------------------------------------
// code-server: install + process
// ---------------------------------------------------------------------------

export class CodeServer {
  constructor({ config, home = path.join(os.homedir(), '.agenthub', 'code-server'), version = CODE_SERVER_VERSION, fetchImpl = fetch } = {}) {
    this.config = config || {};
    this.home = home;
    this.version = version;
    this.fetch = fetchImpl;
    this.dir = path.join(home, version);
    this.socketPath = path.join(home, 'cs.sock');
    this.configFile = path.join(home, 'config.yaml');
    this.userDataDir = path.join(home, 'user-data');
    this.extensionsDir = path.join(home, 'extensions');
    this.extProgress = null;
    this._extPending = null;
    this.pidFile = path.join(home, 'cs.pid');
    this.state = 'idle';          // idle | installing | starting | ready | error
    this.progress = { got: 0, total: 0, via: '' };
    this.error = '';
    this._pending = null;
  }

  get bin() { return path.join(this.dir, 'bin', 'code-server'); }
  installed() { return fs.existsSync(this.bin); }

  // Resolves once code-server answers on its socket. Concurrent callers
  // share one attempt; a failed attempt is retried by the next call.
  ensure() {
    if (this.state === 'ready') return Promise.resolve();
    if (!this._pending) {
      this._pending = this._ensure().then(
        () => { this.state = 'ready'; this.error = ''; this.ensureExtensions(); },
        (e) => { this.state = 'error'; this.error = String(e?.message || e); throw e; },
      ).finally(() => { this._pending = null; });
    }
    return this._pending;
  }

  async _ensure() {
    fs.mkdirSync(this.home, { recursive: true });
    if (await this.alive()) return;          // left running by an earlier executor
    if (!this.installed()) {
      this.state = 'installing';
      await this.install();
    }
    this.state = 'starting';
    await this.start();
  }

  // The side-bar Claude Code and Codex. Installed in the background after
  // code-server is up — a running editor picks a newly installed extension
  // up without a reload — so the first open isn't held back by ~600MB.
  ensureExtensions() {
    if (!this._extPending) {
      this._extPending = this._ensureExtensions()
        .catch((e) => console.warn('[vscode] extension install failed:', e.message))
        .finally(() => { this._extPending = null; });
    }
    return this._extPending;
  }

  installedExtension(ext) {
    try { return fs.readdirSync(this.extensionsDir).some(d => d.startsWith(`${ext.id}-`)); } catch { return false; }
  }

  async _ensureExtensions() {
    const target = extensionTarget(codeServerPlatform());
    if (!target) return;
    for (const ext of VSCODE_EXTENSIONS) {
      if (this.installedExtension(ext)) continue;
      const file = extensionFile(ext, target);
      const tmp = path.join(this.home, `${file}.part`);
      const progress = { got: 0, total: 0, via: '' };
      this.extProgress = { id: ext.id, progress };
      let ok = false;
      try { ok = await this.download(openVsxUrl(ext, target), tmp, 'Open VSX', true, progress); } catch (e) { console.warn(`[vscode] ${ext.id} from Open VSX failed:`, e.message); }
      if (!ok) {
        if (!this.config.cloudUrl) throw new Error(`下载 ${ext.id} 失败`);
        await this.download(this.distUrl(file), tmp, 'AgentHub', false, progress);
      }
      // code-server only takes a path that ends in .vsix (anything else is
      // read as an extension id).
      const vsix = path.join(this.home, file);
      fs.renameSync(tmp, vsix);
      // Asynchronously: this takes many seconds, and a blocked event loop
      // starves every socket this executor holds (found live: the editor's
      // tunnel dropped mid-install).
      const r = await runAsync(this.bin, ['--config', this.configFile, '--user-data-dir', this.userDataDir, '--extensions-dir', this.extensionsDir, '--install-extension', vsix],
        { env: { ...process.env, NODE_OPTIONS: '' }, timeoutMs: 300_000 });
      fs.rmSync(vsix, { force: true });
      if (r.status !== 0) throw new Error(`安装 ${ext.id} 失败: ${r.output.trim().slice(0, 200)}`);
      console.log(`[vscode] installed ${ext.id} ${ext.version}`);
    }
    this.extProgress = null;
  }

  distUrl(file) {
    return `${httpBase(this.config.cloudUrl)}/vscode-dist/${file}?node=${encodeURIComponent(this.config.nodeId || '')}&token=${encodeURIComponent(this.config.nodeToken || '')}`;
  }

  // Which credentials the side-bar Claude Code / Codex (and claude/codex in
  // the integrated terminal) use: each either null — the node's own login and
  // config, untouched — or an AgentHub relay profile {baseUrl, apiKey, model}.
  // Written into the editor's user settings, which a running editor applies
  // live (new sessions pick it up), so switching needs no restart.
  applyAgentConfig({ claude = null, codex = null } = {}) {
    const file = path.join(this.userDataDir, 'User', 'settings.json');
    seedSettings(file);
    let settings;
    try { settings = parseJsonc(fs.readFileSync(file, 'utf8')); } catch { settings = {}; }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) settings = {};
    const termEnv = {};
    const relay = (p) => p && !p.native && p.baseUrl && p.apiKey;

    if (relay(claude)) {
      const env = {
        ANTHROPIC_BASE_URL: claude.baseUrl,
        ANTHROPIC_API_KEY: claude.apiKey,
        ANTHROPIC_AUTH_TOKEN: claude.apiKey,
        // Same isolated config dir AgentHub's own tasks use, so a login in
        // ~/.claude can't take precedence over the relay.
        CLAUDE_CONFIG_DIR: path.join(this.config.workRoot || path.join(os.homedir(), 'agenthub'), 'claude-config'),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ...(claude.model ? { ANTHROPIC_MODEL: claude.model } : {}),
      };
      settings['claudeCode.environmentVariables'] = Object.entries(env).map(([name, value]) => ({ name, value }));
      settings['claudeCode.disableLoginPrompt'] = true;
      Object.assign(termEnv, env);
    } else {
      delete settings['claudeCode.environmentVariables'];
      delete settings['claudeCode.disableLoginPrompt'];
    }

    const wrapper = path.join(this.home, 'codex-relay');
    if (relay(codex)) {
      const home = path.join(this.home, 'codex-home');
      fs.mkdirSync(home, { recursive: true });
      const toml = [
        'model_provider = "agenthub"',
        ...(codex.model ? [`model = ${JSON.stringify(codex.model)}`] : []),
        '',
        '[model_providers.agenthub]',
        'name = "AgentHub relay"',
        `base_url = ${JSON.stringify(codex.baseUrl)}`,
        'env_key = "AGENTHUB_RELAY_KEY"',
        'wire_api = "responses"',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(home, 'config.toml'), toml);
      // The extension runs `codex app-server` from its own bundled binary;
      // this stands in for it with the relay's home and key.
      const sq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
      fs.writeFileSync(wrapper, [
        '#!/bin/sh',
        '# Written by AgentHub (VS Code: Codex through an AgentHub relay profile).',
        `export CODEX_HOME=${sq(home)}`,
        `export AGENTHUB_RELAY_KEY=${sq(codex.apiKey)}`,
        'unset OPENAI_API_KEY CODEX_API_KEY',
        'bin=',
        `for d in ${sq(this.extensionsDir)}/openai.chatgpt-*/bin/*; do [ -x "$d/codex" ] && bin="$d/codex"; done`,
        '[ -n "$bin" ] || bin=codex',
        'exec "$bin" "$@"',
        '',
      ].join('\n'), { mode: 0o700 });
      fs.chmodSync(wrapper, 0o700);
      settings['chatgpt.cliExecutable'] = wrapper;
      Object.assign(termEnv, { CODEX_HOME: home, AGENTHUB_RELAY_KEY: codex.apiKey });
    } else {
      delete settings['chatgpt.cliExecutable'];
      fs.rmSync(wrapper, { force: true });
    }

    const termKey = process.platform === 'darwin' ? 'terminal.integrated.env.osx' : 'terminal.integrated.env.linux';
    const term = { ...(settings[termKey] || {}) };
    for (const k of MANAGED_ENV) delete term[k];
    Object.assign(term, termEnv);
    if (Object.keys(term).length) settings[termKey] = term; else delete settings[termKey];

    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    console.log(`[vscode] side-bar agents: claude=${relay(claude) ? 'relay' : 'native'} codex=${relay(codex) ? 'relay' : 'native'}`);
  }

  async alive() {
    if (!fs.existsSync(this.socketPath)) return false;
    try {
      const status = await new Promise((resolve, reject) => {
        const r = http.get({ socketPath: this.socketPath, path: '/healthz', timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode); });
        r.on('error', reject);
        r.on('timeout', () => r.destroy(new Error('timeout')));
      });
      return status === 200;
    } catch { return false; }
  }

  async install() {
    const plat = codeServerPlatform();
    if (!plat) throw new Error(`这台机器(${process.platform}/${process.arch})没有可用的 code-server 版本`);
    const file = tarballName(this.version, plat);
    const tmp = path.join(this.home, `${file}.part`);
    const github = `https://github.com/coder/code-server/releases/download/v${this.version}/${file}`;
    const viaCloud = this.distUrl(file);
    // GitHub first; if it crawls (mainland China), the same file through
    // AgentHub's own CDN.
    let ok = false;
    try { ok = await this.download(github, tmp, 'GitHub', true); } catch (e) { console.warn('[vscode] GitHub download failed:', e.message); }
    if (!ok && this.config.cloudUrl) await this.download(viaCloud, tmp, 'AgentHub', false);
    else if (!ok) throw new Error('下载 code-server 失败');
    const stage = `${this.dir}.extract-${process.pid}`;
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    const r = await runAsync('tar', ['-xzf', tmp, '-C', stage, '--strip-components=1']);
    if (r.status !== 0) { fs.rmSync(stage, { recursive: true, force: true }); throw new Error(`解压失败: ${r.output.trim().slice(0, 200)}`); }
    if (!fs.existsSync(path.join(stage, 'bin', 'code-server'))) throw new Error('安装包内容不对(缺 bin/code-server)');
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.renameSync(stage, this.dir);
    fs.rmSync(tmp, { force: true });
  }

  // false = gave up because it was too slow (only when bailOnSlow).
  async download(url, dest, via, bailOnSlow, progress = null) {
    if (!progress) { this.progress = { got: 0, total: 0, via }; progress = this.progress; }
    else Object.assign(progress, { got: 0, total: 0, via });
    const ac = new AbortController();
    const res = await this.fetch(url, { signal: ac.signal, redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`${via} 下载失败: HTTP ${res.status}`);
    progress.total = Number(res.headers.get('content-length')) || 0;
    const out = fs.createWriteStream(dest);
    const t0 = Date.now();
    let slow = false;
    try {
      for await (const chunk of res.body) {
        progress.got += chunk.length;
        if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
        const dt = Date.now() - t0;
        if (bailOnSlow && dt > SLOW_CHECK_AFTER_MS && progress.got / (dt / 1000) < SLOW_GITHUB_BYTES_PER_S
            && progress.got < progress.total * 0.7) {
          slow = true; ac.abort(); break;
        }
      }
    } catch (e) {
      if (!slow) { out.destroy(); throw e; }
    }
    await new Promise((resolve, reject) => out.end((e) => e ? reject(e) : resolve()));
    if (slow) return false;
    if (progress.total && progress.got !== progress.total) throw new Error(`${via} 下载不完整`);
    return true;
  }

  async start() {
    try { fs.unlinkSync(this.socketPath); } catch { /* none */ }
    const config = this.configFile;
    // Our own config file, or code-server would create and read the user's
    // ~/.config/code-server/config.yaml.
    fs.writeFileSync(config, 'auth: none\ncert: false\n');
    const userData = this.userDataDir;
    seedSettings(path.join(userData, 'User', 'settings.json'));
    const log = fs.openSync(path.join(this.home, 'code-server.log'), 'a');
    const proc = spawn(this.bin, [
      '--config', config,
      '--socket', this.socketPath, '--socket-mode', '600',
      '--auth', 'none',
      '--disable-telemetry', '--disable-update-check', '--disable-workspace-trust',
      '--user-data-dir', userData,
      '--extensions-dir', this.extensionsDir,
      '--ignore-last-opened',
    ], { stdio: ['ignore', log, log], detached: true, env: { ...process.env, NODE_OPTIONS: '' } });
    fs.closeSync(log);
    proc.unref();
    fs.writeFileSync(this.pidFile, String(proc.pid));
    let exited = null;
    proc.once('exit', (code) => { exited = code ?? 'signal'; });
    for (let i = 0; i < 150; i++) {
      if (exited !== null) throw new Error(`code-server 启动失败(退出码 ${exited}),见 ~/.agenthub/code-server/code-server.log`);
      if (await this.alive()) return;
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('code-server 30 秒内没有启动');
  }

  stop() {
    let pid = 0;
    try { pid = Number(fs.readFileSync(this.pidFile, 'utf8')) || 0; } catch { /* none */ }
    if (pid > 1) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
    try { fs.unlinkSync(this.pidFile); } catch { /* */ }
    this.state = 'idle';
  }
}

// First-run defaults for the embedded editor, merged under whatever the user
// has since set in it.
function seedSettings(file) {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    'workbench.startupEditor': 'none',
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
  }, null, 2) + '\n');
}

// VS Code's settings.json allows comments and trailing commas.
export function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

// ---------------------------------------------------------------------------
// Minimal WebSocket client over an already-upgraded socket (code-server's
// side of a tunnelled WebSocket). Zero-dependency, as the executor is:
// text/binary/fragmented messages, ping/pong, close. No extensions are
// negotiated, so no compression.
// ---------------------------------------------------------------------------

export class UpstreamWs {
  constructor(socket, head, { onMessage, onClose }) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.buf = Buffer.alloc(0);
    this.frag = null;           // { op, parts }
    this.closed = false;
    socket.setNoDelay?.(true);
    socket.on('data', (d) => this._data(d));
    socket.on('close', () => this._closed(1006, ''));
    socket.on('error', () => this._closed(1006, ''));
    if (head?.length) this._data(head);
  }

  _closed(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.onClose(code, reason);
  }

  _data(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      const masked = b1 & 0x80;
      const maskOff = off;
      if (masked) off += 4;
      if (this.buf.length < off + len) return;
      let payload = this.buf.subarray(off, off + len);
      if (masked) {
        const mask = this.buf.subarray(maskOff, maskOff + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buf = this.buf.subarray(off + len);
      this._frame(b0 & 0x80, b0 & 0x0f, payload);
    }
  }

  _frame(fin, op, payload) {
    if (op === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      if (!this.closed) { this._send(0x8, payload.subarray(0, 2)); this.socket.end(); }
      this._closed(code, reason);
      return;
    }
    if (op === 0x9) { this._send(0xA, payload); return; }
    if (op === 0xA) return;
    if (op === 0x1 || op === 0x2) {
      if (fin) { this.onMessage(Buffer.from(payload), op === 0x2); return; }
      this.frag = { op, parts: [Buffer.from(payload)] };
      return;
    }
    if (op === 0x0 && this.frag) {
      this.frag.parts.push(Buffer.from(payload));
      if (fin) { const { op: o, parts } = this.frag; this.frag = null; this.onMessage(Buffer.concat(parts), o === 0x2); }
    }
  }

  _send(op, payload) {
    if (this.socket.destroyed) return;
    const len = payload.length;
    const head = len < 126 ? Buffer.alloc(6) : len < 65536 ? Buffer.alloc(8) : Buffer.alloc(14);
    head[0] = 0x80 | op;
    let off;
    if (len < 126) { head[1] = 0x80 | len; off = 2; }
    else if (len < 65536) { head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); off = 4; }
    else { head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2); off = 10; }
    const mask = crypto.randomBytes(4);
    mask.copy(head, off);
    const body = Buffer.from(payload);
    for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
    this.socket.write(Buffer.concat([head, body]));
  }

  send(data, binary) { if (!this.closed) this._send(binary ? 0x2 : 0x1, Buffer.isBuffer(data) ? data : Buffer.from(data)); }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const p = Buffer.alloc(2 + Buffer.byteLength(reason));
    p.writeUInt16BE(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000, 0);
    p.write(reason, 2);
    this._send(0x8, p);
    this.closed = true;
    setTimeout(() => this.socket.destroy(), 2000).unref?.();
  }
}

// ---------------------------------------------------------------------------
// The tunnel
// ---------------------------------------------------------------------------

export class VscodeLink {
  constructor({ config, resolveTaskDir = () => null, makeSocket, codeServer } = {}) {
    this.config = config || {};
    this.resolveTaskDir = resolveTaskDir;
    this.makeSocket = makeSocket || ((url) => new WebSocket(url));
    this.cs = codeServer || new CodeServer({ config });
    this.ws = null;
    this.open = false;
    this.streams = new Map();
    this.lastUse = Date.now();
    this.idleTimer = null;
    this.pingTimer = null;
  }

  url() {
    const base = String(this.config.cloudUrl || '').replace(/^http/, 'ws').replace(/\/$/, '');
    return `${base}/ws/vscode-node?node=${encodeURIComponent(this.config.nodeId)}&token=${encodeURIComponent(this.config.nodeToken)}`;
  }

  // {t:'vscode_connect'}: the relay has a tab waiting for us.
  connect() {
    this.lastUse = Date.now();
    // The relay only asks when it has no connection from us, so a socket we
    // still hold is dead even if it never said so (undici doesn't always
    // deliver close) — replace it rather than wait on it forever.
    if (this.ws) {
      const stale = this.ws;
      if (!this.open && Date.now() - (this._connectingSince || 0) < 15_000) return; // still connecting
      this.ws = null;
      this.open = false;
      clearInterval(this.pingTimer);
      try { stale.close(); } catch { /* */ }
      for (const id of [...this.streams.keys()]) this._drop(id);
    }
    this._connectingSince = Date.now();
    let ws;
    try { ws = this.makeSocket(this.url()); } catch (e) { console.warn('[vscode] connect failed:', e.message); return; }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    const timer = setTimeout(() => { if (!this.open) { try { ws.close(); } catch { /* */ } } }, 15_000);
    ws.onopen = () => {
      clearTimeout(timer);
      this.open = true;
      this.pingTimer = setInterval(() => { try { ws.send('ping'); } catch { /* */ } }, 30_000);
      this.pingTimer.unref?.();
      if (!this.idleTimer) {
        this.idleTimer = setInterval(() => this._idleCheck(), 60_000);
        this.idleTimer.unref?.();
      }
      // Warm up while the browser is still loading the page.
      this.cs.ensure().catch(() => {});
    };
    ws.onmessage = (ev) => { if (typeof ev.data !== 'string') this._frame(ev.data); };
    ws.onclose = ws.onerror = () => {
      clearTimeout(timer);
      if (this.ws !== ws) return;
      this.ws = null;
      this.open = false;
      clearInterval(this.pingTimer);
      for (const id of [...this.streams.keys()]) this._drop(id);
    };
  }

  stop() {
    clearInterval(this.idleTimer); this.idleTimer = null;
    clearInterval(this.pingTimer);
    try { this.ws?.close(); } catch { /* */ }
    this.ws = null;
  }

  _idleCheck() {
    const hasWs = [...this.streams.values()].some(s => s.kind === 'ws');
    if (hasWs || Date.now() - this.lastUse < IDLE_STOP_MS) return;
    console.log('[vscode] idle — stopping code-server');
    this.cs.stop();
    this.stop();
  }

  _send(h, payload) {
    const ws = this.ws;
    if (!ws || !this.open) return false;
    try { ws.send(encodeFrame(h, payload)); return true; } catch { return false; }
  }

  _drop(id) {
    const s = this.streams.get(id);
    if (!s) return;
    this.streams.delete(id);
    if (s.kind === 'http') { s.req?.destroy(); s.res?.destroy(); }
    else if (s.kind === 'ws') s.up?.close(1001, 'tunnel closed');
  }

  _frame(data) {
    const f = decodeFrame(data);
    if (!f) return;
    const { h, body } = f;
    this.lastUse = Date.now();
    const s = this.streams.get(h.id);
    switch (h.t) {
      case 'req': this._request(h); break;
      case 'body': if (s?.kind === 'http') { if (s.req) s.req.write(Buffer.from(body)); else s.queued.push(Buffer.from(body)); } break;
      case 'end': if (s?.kind === 'http') { if (s.req) s.req.end(); else s.ended = true; } break;
      case 'abort': this._drop(h.id); break;
      case 'wo': this._wsOpen(h); break;
      case 'wm': if (s?.kind === 'ws' && s.up) s.up.send(Buffer.from(body), h.b === 1); break;
      case 'wc': if (s?.kind === 'ws') { this.streams.delete(h.id); s.up?.close(h.code || 1000, h.reason || ''); s.cancelled = true; } break;
    }
  }

  async _request(h) {
    const { id } = h;
    const s = { kind: 'http', req: null, res: null, queued: [], ended: false };
    this.streams.set(id, s);
    const reply = (status, headers, text) => {
      this.streams.delete(id);
      this._send({ t: 'res', id, s: status, h: headers });
      if (text) this._send({ t: 'data', id }, text);
      this._send({ t: 'end', id });
    };
    const url = new URL(h.p, 'http://x');
    // Landing from AgentHub: open the conversation's directory.
    if (url.pathname === '/' && url.searchParams.has('ahtask') && !url.searchParams.has('folder')) {
      const dir = existingDir(this.resolveTaskDir(url.searchParams.get('ahtask')))
        || existingDir(url.searchParams.get('ahcwd')) || os.homedir();
      reply(302, { location: `./?folder=${encodeURIComponent(dir)}`, 'cache-control': 'no-store' });
      return;
    }
    const navigation = (h.h?.['sec-fetch-dest'] === 'document') || /text\/html/.test(h.h?.accept || '');
    if (this.cs.state !== 'ready') {
      const starting = this.cs.ensure();
      starting.catch(() => {});
      // A page load waits for a quick start; an install shows progress.
      const ready = await Promise.race([starting.then(() => true, () => false), new Promise(r => setTimeout(() => r(false), navigation ? 8000 : 30_000))]);
      if (!this.streams.has(id)) return;
      if (!ready) {
        if (navigation) reply(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, progressPage(this.cs));
        else reply(503, { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '3' }, this.cs.error || 'code-server is starting');
        return;
      }
    }
    const headers = forwardableHeaders(Object.entries(h.h || {}));
    // gzip passes through the relay untouched; anything else we'd have to
    // re-encode, so don't ask for it.
    headers['accept-encoding'] = /gzip/.test(headers['accept-encoding'] || '') ? 'gzip' : 'identity';
    const req = http.request({ socketPath: this.cs.socketPath, method: h.m, path: h.p, headers }, (res) => {
      s.res = res;
      const out = {};
      for (const [k, v] of Object.entries(forwardableHeaders(Object.entries(res.headers)))) out[k] = Array.isArray(v) ? v.join(', ') : v;
      if (res.headers['set-cookie']) out['set-cookie'] = [].concat(res.headers['set-cookie']);
      this._send({ t: 'res', id, s: res.statusCode, h: out });
      res.on('data', (chunk) => {
        for (let i = 0; i < chunk.length; i += CHUNK) this._send({ t: 'data', id }, chunk.subarray(i, i + CHUNK));
        if ((this.ws?.bufferedAmount || 0) > SEND_HIGH_WATER) {
          res.pause();
          const t = setInterval(() => {
            if (!this.streams.has(id) || (this.ws?.bufferedAmount || 0) < SEND_HIGH_WATER / 2) { clearInterval(t); res.resume(); }
          }, 20);
        }
      });
      res.on('end', () => { if (this.streams.get(id) === s) { this.streams.delete(id); this._send({ t: 'end', id }); } });
      res.on('error', () => this._fail(id, s, 'upstream response error'));
    });
    req.on('error', (e) => this._fail(id, s, e.message));
    s.req = req;
    for (const b of s.queued) req.write(b);
    s.queued = [];
    if (s.ended) req.end();
  }

  _fail(id, s, msg) {
    if (this.streams.get(id) !== s) return;
    this.streams.delete(id);
    if (s.res) this._send({ t: 'end', id });
    else this._send({ t: 'err', id, msg });
  }

  async _wsOpen(h) {
    const { id } = h;
    const s = { kind: 'ws', up: null, cancelled: false };
    this.streams.set(id, s);
    try { await this.cs.ensure(); } catch (e) {
      this.streams.delete(id);
      this._send({ t: 'wc', id, code: 1011, reason: String(e.message).slice(0, 100) });
      return;
    }
    if (s.cancelled) return;
    const headers = forwardableHeaders(Object.entries(h.h || {}));
    delete headers['accept-encoding'];
    Object.assign(headers, {
      connection: 'Upgrade', upgrade: 'websocket',
      'sec-websocket-key': crypto.randomBytes(16).toString('base64'), 'sec-websocket-version': '13',
    });
    const req = http.request({ socketPath: this.cs.socketPath, method: 'GET', path: h.p, headers });
    const fail = (reason) => {
      if (this.streams.get(id) !== s) return;
      this.streams.delete(id);
      this._send({ t: 'wc', id, code: 1011, reason });
    };
    req.on('response', (res) => { res.resume(); fail(`upstream HTTP ${res.statusCode}`); });
    req.on('error', (e) => fail(e.message.slice(0, 100)));
    req.on('upgrade', (res, socket, head) => {
      if (this.streams.get(id) !== s) { socket.destroy(); return; }
      s.up = new UpstreamWs(socket, head, {
        onMessage: (data, binary) => { this.lastUse = Date.now(); this._send({ t: 'wm', id, b: binary ? 1 : 0 }, data); },
        onClose: (code, reason) => {
          if (this.streams.get(id) !== s) return;
          this.streams.delete(id);
          this._send({ t: 'wc', id, code, reason });
        },
      });
      this._send({ t: 'wr', id, proto: res.headers['sec-websocket-protocol'] || '' });
    });
    req.end();
  }
}

function runAsync(cmd, args, { env, timeoutMs = 600_000 } = {}) {
  return new Promise((resolve) => {
    let output = '';
    let child;
    try { child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { resolve({ status: -1, output: e.message }); return; }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    child.on('error', e => { output += e.message; });
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code ?? -1, output }); });
  });
}

function existingDir(p) {
  if (!p || !path.isAbsolute(p)) return null;
  try { return fs.statSync(p).isDirectory() ? p : null; } catch { return null; }
}

const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const mb = (n) => (n / 1048576).toFixed(0);

function progressPage(cs) {
  let line;
  if (cs.state === 'installing') {
    const { got, total, via } = cs.progress;
    const pct = total ? Math.floor(got * 100 / total) : 0;
    line = `第一次使用:正在给这台机器下载 VS Code(code-server ${esc(cs.version)},经 ${esc(via || '…')})<br><b>${total ? `${pct}%  ${mb(got)} / ${mb(total)} MB` : `${mb(got)} MB`}</b>`;
  } else if (cs.state === 'error') {
    line = `启动失败:${esc(cs.error)}<br>刷新页面会重试。`;
  } else {
    line = '正在启动 VS Code…';
  }
  const refresh = cs.state === 'error' ? '' : '<meta http-equiv="refresh" content="2">';
  return `<!doctype html><html><head><meta charset="utf-8">${refresh}<title>VS Code · AgentHub</title>
<style>body{font:15px/1.7 -apple-system,system-ui,sans-serif;background:#1e1e1e;color:#ccc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}div{max-width:560px;text-align:center}</style>
</head><body><div>${line}</div></body></html>`;
}
