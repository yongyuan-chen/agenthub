// Outbound-only WebSocket to the Cloudflare Hub, with reconnect + outbox replay.
// The socket is injectable for in-process tests (makeSocket).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { externalSessionHistoryPage, listExternalSessions, listExternalSessionsForPaths } from './sessions.mjs';
import { backendFor, backendByName } from './backends.mjs';
import { cliState, cliVersions, refreshCliState } from './cli-upgrade.mjs';
import { listDir, readFile, writeFile } from './files.mjs';
import { PROTOCOL_VERSION, EXECUTOR_FEATURES, FEATURE_VSCODE } from '../../shared/protocol.mjs';
import { detectNativeAuth, resetShellEnvCache } from './native-auth.mjs';
import { TerminalManager } from './terminal.mjs';
import { CliLogin } from './cli-login.mjs';
import { VscodeLink, codeServerPlatform } from './vscode.mjs';

// Which agent CLIs this machine can actually run. The probe itself (and its
// process-level cache) lives in cli-upgrade.mjs, since the same single
// `--version` spawn answers both questions this node has to report: whether
// a CLI is installed at all, and which version of it.
export function availableBackends(config) {
  // An empty list is meaningful: this daemon cannot safely spawn either CLI.
  // Advertising Claude as a fallback made an unconfigured node accept work
  // only to fail later with ENOENT.
  return Object.entries(cliState(config))
    .filter(([, info]) => info.installed)
    .map(([name]) => name);
}

// Prefix-completes a path into matching subdirectories, e.g. '/ho' -> ['/home'].
// Only reachable by the node's owner (ownership-checked cloud-side), who by
// definition already controls this machine (they installed the executor
// daemon on it themselves) — no extra sandboxing beyond OS file permissions,
// same trust boundary the agent itself already operates under once running.
export function listDirs(requestedPath) {
  const raw = String(requestedPath || '').trim();
  let abs;
  if (!raw) abs = os.homedir();
  else if (raw.startsWith('~')) abs = path.join(os.homedir(), raw.slice(1));
  else if (path.isAbsolute(raw)) abs = raw;
  else abs = path.join(os.homedir(), raw);
  abs = path.resolve(abs);

  let dir = abs;
  let prefix = '';
  let isDir = false;
  try { isDir = fs.statSync(abs).isDirectory(); } catch { /* doesn't exist yet / mid-typing */ }
  if (!isDir) { dir = path.dirname(abs); prefix = path.basename(abs); }

  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name.startsWith(prefix))
      .map(e => path.join(dir, e.name))
      .sort()
      .slice(0, 50);
  } catch {
    return [];
  }
}

export class CloudLink {
  /**
   * @param {object} config
   * @param {import('./db.mjs').LocalDb} db
   * @param {(cmd: object) => void} onCommand
   * @param {(url: string) => WebSocket=} makeSocket
   */
  constructor(config, db, onCommand, makeSocket) {
    this.config = config;
    this.db = db;
    this.onCommand = onCommand;
    this.makeSocket = makeSocket || ((url) => new WebSocket(url));
    this.ws = null;
    this.connected = false;
    this.backoff = 1000;
    this.stopped = false;
    this.hbTimer = null;
    this.reconnectTimer = null;   // pending backoff timer, if any
    this.handshakeTimer = null;   // per-attempt open-or-die watchdog
    this._attemptFailLogged = 0;
    this._nativeAuthJson = null;  // last 本机账号 report the cloud accepted
    this.nativeAuthTimer = null;
    // Set from hello_ok.cloudFeatures: the cloud takes {t:'evs'} frames.
    this.cloudEvBatch = false;
    this._evQueue = [];
    this._evFlushScheduled = false;
    this._terminals = null;
    this._termRelays = new Map();   // taskId -> { ws, open, pending }
    this._vscode = null;
    this._cliLogin = null;
  }

  // 「VS Code」 tunnel, created the first time the relay asks for it.
  get vscode() {
    if (!this._vscode) {
      this._vscode = new VscodeLink({
        config: this.config,
        makeSocket: this.makeSocket,
        resolveTaskDir: (taskId) => (taskId && this.db.getTask(taskId)?.dir) || null,
      });
    }
    return this._vscode;
  }

  // 「登录」 on the board: this machine's own claude/codex account.
  get cliLogin() {
    if (!this._cliLogin) {
      this._cliLogin = new CliLogin({
        config: this.config,
        onChange: async ({ installed }) => {
          // A new CLI changes what this node can run at all, which only the
          // hello says.
          if (installed) { refreshCliState(this.config); this._sendHello(); }
          await this._reportNativeAuth({ force: true });
        },
      });
    }
    return this._cliLogin;
  }

  // Created on first use: probing for tmux/python3/systemd-run spawns a few
  // processes, which a node nobody opens a terminal on never needs to pay.
  get terminals() {
    if (!this._terminals) {
      // A terminal with an open relay connection streams over that;
      // anything else goes the classic way, through the Hub.
      this._terminals = new (CloudLink.TerminalManager)((m) => this._termSend(m), {
        resolveTaskCwd: (taskId) => this.db.getTask(taskId)?.dir || null,
      });
    }
    return this._terminals;
  }

  _termSend(m) {
    const r = m.taskId && this._termRelays.get(m.taskId);
    if (r?.open) {
      try { r.ws.send(JSON.stringify(m)); return true; } catch { /* fall through */ }
    }
    return this._send(m);
  }

  // term_attach with relay:true — open (or reuse) this terminal's own
  // connection to its relay DO near this machine (worker /ws/term-node), and
  // attach once it's up. Keystrokes then never touch the Hub, which may be
  // on another continent (measured ~500ms per keystroke from Asia).
  _termAttachViaRelay(msg) {
    const { taskId } = msg;
    const existing = this._termRelays.get(taskId);
    if (existing?.open) { this.terminals.attach(msg); return; }
    if (existing) { existing.pending = msg; return; }
    const base = this.config.cloudUrl.replace(/^http/, 'ws').replace(/\/$/, '');
    const url = `${base}/ws/term-node?node=${encodeURIComponent(this.config.nodeId)}&token=${encodeURIComponent(this.config.nodeToken)}&task=${encodeURIComponent(taskId)}`;
    let ws;
    try { ws = this.makeSocket(url); } catch { this.terminals.attach(msg); return; }
    const r = { ws, open: false, pending: msg };
    this._termRelays.set(taskId, r);
    const gone = () => {
      clearTimeout(r.timer);
      if (this._termRelays.get(taskId) === r) this._termRelays.delete(taskId);
    };
    // The relay keeps asking while a viewer waits, so a connection that never
    // comes up is simply dropped and retried on its next term_attach.
    r.timer = setTimeout(() => { if (!r.open) { try { ws.close(); } catch { /* */ } gone(); } }, 10_000);
    ws.onopen = () => { r.open = true; clearTimeout(r.timer); this.terminals.attach(r.pending); };
    ws.onmessage = (e) => {
      let m; try { m = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data)); } catch { return; }
      const withTask = { ...m, taskId };
      switch (m.t) {
        case 'term_input': this.terminals.input(withTask); break;
        case 'term_resize': this.terminals.resize(withTask); break;
        case 'term_kill': this.terminals.kill(withTask); break;
        case 'term_attach': this.terminals.attach(withTask); break;
        case 'term_detach':
          // Nobody watching: the shell stays, the relay connection goes.
          this.terminals.detach(withTask);
          gone();
          try { ws.close(); } catch { /* */ }
          break;
      }
    };
    ws.onclose = gone;
    ws.onerror = () => { try { ws.close(); } catch { /* */ } gone(); };
  }

  // Which CLIs on this machine are already logged in / configured on their
  // own, so the board can offer 「本机账号」 without anyone typing a key.
  // Async and after hello, never inside it: the probe spawns both CLIs and a
  // login shell, which can take seconds. Re-sent only when it changes, and
  // re-checked on a timer because people run `claude login` long after the
  // node was installed.
  async _reportNativeAuth({ force = false } = {}) {
    let info;
    try {
      const state = cliState(this.config);
      info = await CloudLink.nativeAuthProbe(this.config, {
        installed: { claude: !!state.claude?.installed, codex: !!state.codex?.installed },
      });
    } catch { return; }
    const { checkedAt, ...comparable } = info;
    const json = JSON.stringify(comparable);
    if (!force && json === this._nativeAuthJson) return;
    if (this._send({ t: 'native_auth', info })) this._nativeAuthJson = json;
  }

  wsUrl() {
    const base = this.config.cloudUrl.replace(/^http/, 'ws').replace(/\/$/, '');
    return `${base}/ws/executor?node=${encodeURIComponent(this.config.nodeId)}&token=${encodeURIComponent(this.config.nodeToken)}`;
  }

  start() {
    this.stopped = false;
    // Last-resort supervisor, never cleared while running: if we're not
    // connected AND nothing is scheduled to try (no backoff timer pending,
    // no handshake in flight), the reconnect loop has stalled — force it
    // back to life. This exists because the loop's liveness used to depend
    // entirely on the WebSocket implementation always delivering a
    // close/error event for every failed attempt, and undici doesn't
    // guarantee that on every path — found live: gpu31's executor sat
    // healthy for 5+ hours with zero TCP sockets, zero pending retries and
    // zero log lines, permanently "offline" while the box was fine. Same
    // philosophy as hello_ok's re-assertion: don't trust a one-shot signal
    // chain, re-check the invariant on a timer.
    this.supervisorTimer = setInterval(() => {
      if (this.stopped || this.connected) return;
      if (this.reconnectTimer || this.handshakeTimer) return; // an attempt is in flight/scheduled
      console.warn('[link] reconnect loop stalled — forcing a reconnect');
      this._connect();
    }, this.config.wsSupervisorIntervalMs ?? 60_000);
    // Deliberately NOT unref'd: when disconnected with no socket and no
    // pending retry (the exact stall this heals), this interval may be the
    // only live handle — unref'ing it would let the event loop exit instead.
    this._connect();
    this.nativeAuthTimer = setInterval(() => { if (this.connected) this._reportNativeAuth(); }, 5 * 60_000);
    this.nativeAuthTimer.unref?.();
  }

  stop() {
    this.stopped = true;
    for (const r of this._termRelays.values()) { try { r.ws.close(); } catch { /* */ } }
    this._termRelays.clear();
    this._terminals?.shutdown();
    this._vscode?.stop();
    this._cliLogin?.stop();
    clearInterval(this.nativeAuthTimer);
    clearInterval(this.hbTimer);
    clearInterval(this.supervisorTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.handshakeTimer);
    this.reconnectTimer = null;
    this.handshakeTimer = null;
    try { this.ws?.close(); } catch { /* noop */ }
  }

  _connect() {
    if (this.stopped) return;
    let ws;
    try { ws = this.makeSocket(this.wsUrl()); } catch (e) { return this._scheduleReconnect(e); }
    this.ws = ws;
    // Open-or-die: an attempt that never fires open/close/error (hung
    // handshake, or an implementation path that drops the socket without
    // emitting anything) must not stall the loop forever — see the
    // supervisor comment in start().
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.connected || this.ws !== ws) return;
      try { ws.close(); } catch { /* never opened */ }
      this._dropped();
    }, this.config.wsHandshakeTimeoutMs ?? 30_000);
    ws.onopen = () => {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
      this.connected = true;
      this.backoff = 1000;
      this._attemptFailLogged = 0;
      console.log('[link] connected to', this.config.cloudUrl);
      this.lastServerContactAt = Date.now();
      this._sendHello();
      // A fresh connection may be a fresh Hub instance: always resend.
      this._reportNativeAuth({ force: true });
      clearInterval(this.hbTimer);
      // Sending a heartbeat only proves *this side* still thinks the socket
      // is open — a half-open TCP connection (a middlebox/NAT silently
      // drops it without either end getting a close/error event, observed
      // directly: gpu31 sat "connected" for 15+ minutes with the cloud
      // showing it offline the whole time, self.send() never throwing)
      // leaves onclose/onerror never firing, so reconnect never kicks in on
      // its own. The cloud now acks every 'hb' (see hub.mjs) specifically so
      // this side has a real round-trip signal — if nothing at all has been
      // heard back in several heartbeat cycles, force-close and let the
      // existing backoff reconnect actually run.
      this.hbTimer = setInterval(() => {
        this._send({ t: 'hb' });
        if (Date.now() - this.lastServerContactAt > 75_000) {
          try { this.ws?.close(); } catch { /* already dead either way */ }
          this._dropped();
        }
      }, 20_000);
      if (this.hbTimer.unref) this.hbTimer.unref();
    };
    ws.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(typeof evt.data === 'string' ? evt.data : new TextDecoder().decode(evt.data)); } catch { return; }
      this.lastServerContactAt = Date.now();
      if (msg.t === 'hb_ack') return; // pure liveness signal, nothing to act on
      this._onCloudMessage(msg);
    };
    // Guarded on `this.ws === ws`: a stale attempt's late close/error event
    // must never tear down a newer socket. onerror no longer assumes a
    // close event follows — that assumption is exactly what stalled gpu31
    // (undici skipped close on some failure path); _dropped is idempotent,
    // so when both DO fire the second is a no-op.
    ws.onclose = () => { if (this.ws === ws) this._dropped(); };
    ws.onerror = () => { if (this.ws === ws) this._dropped(); };
  }

  _dropped() {
    if (!this.ws) return;
    this.ws = null;
    const wasConnected = this.connected;
    this.connected = false;
    // Whatever was queued is still in the outbox unacked; the next hello_ok
    // replays it. And the next cloud may not be the same build.
    this._evQueue = [];
    this.cloudEvBatch = false;
    clearInterval(this.hbTimer);
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    // One line on the transition, then only every ~10th failed attempt —
    // enough journal evidence to diagnose an outage (the gpu31 stall was
    // invisible precisely because nothing here ever logged) without
    // spamming a line per minute for the whole outage.
    if (wasConnected) console.warn('[link] connection lost — reconnecting');
    else if (this._attemptFailLogged++ % 10 === 0) console.warn('[link] still reconnecting…');
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this.stopped) return;
    const delay = this.backoff + Math.random() * 500;
    this.backoff = Math.min(this.backoff * 2, 60_000);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this._connect(); }, delay);
  }

  _send(obj) {
    if (!this.connected || !this.ws) return false;
    try { this.ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  _sendHello() {
    const tasks = this.db.allTasks().map(t => ({
      taskId: t.task_id, status: t.status, lastSeq: this.db.lastSeq(t.task_id),
      sessionId: t.session_id, costUsd: t.cost_usd, lease: t.lease, contextTokens: t.context_tokens,
    }));
    // protocolVersion + backends let the cloud refuse to dispatch work this
    // node would mis-handle rather than dispatch it and get a confusing
    // failure: a pre-rename node silently ignores `provider` and falls back to
    // the node-wide relay, and a node without the codex CLI can't run a codex
    // profile at all. Both are answered here, once, instead of being
    // discovered per-task.
    this._send({
      t: 'hello', nodeId: this.config.nodeId, tasks,
      protocolVersion: PROTOCOL_VERSION,
      backends: availableBackends(this.config),
      // Same probe as `backends`, finer answer: which version of each. This
      // is the durable path for version reporting — the live 'cli_versions'
      // message below is only the fast one, and is simply lost if the socket
      // is down when an upgrade finishes.
      cliVersions: cliVersions(this.config),
      // Fine-grained capabilities the coarse protocol version can't express —
      // see EXECUTOR_FEATURES. Absent = an older node, which the cloud then
      // treats conservatively rather than refusing outright.
      features: codeServerPlatform() ? EXECUTOR_FEATURES : EXECUTOR_FEATURES.filter(f => f !== FEATURE_VSCODE),
    });
  }

  // CLI inventory changed (an upgrade started, finished, or failed). Best
  // effort: _send drops it when offline, and the next hello carries the same
  // information anyway.
  sendCliVersions({ versions, upgrades }) {
    this._send({ t: 'cli_versions', versions, upgrades });
  }

  async _onCloudMessage(msg) {
    switch (msg.t) {
      case 'hello_ok': {
        // The cloud speaks a newer protocol than this daemon and has refused to
        // hand it work rather than let it run against the wrong relay. Nothing
        // this process can do about it, so say so loudly on every reconnect —
        // the alternative is a node that looks connected and never picks
        // anything up, with no explanation anywhere.
        if (msg.upgradeRequired) {
          console.error(`[link] 这个 executor 太旧了(协议 v${PROTOCOL_VERSION},云端要求 v${msg.upgradeRequired}),云端不会向它派发任务。请升级本机的 AgentHub daemon。`);
        }
        this.cloudEvBatch = Array.isArray(msg.cloudFeatures) && msg.cloudFeatures.includes('ev-batch');
        // Replay everything the cloud hasn't absorbed yet, oldest first.
        const known = new Map((msg.tasks || []).map(x => [x.taskId, x.lastSeq]));
        const taskIds = new Set(this.db.allTasks().map(t => t.task_id));
        for (const taskId of taskIds) {
          const after = known.get(taskId) ?? 0;
          for (const row of this.db.unackedAfter(taskId, after, 2000)) {
            this.notifyEvent(row.task_id, row.seq, JSON.parse(row.payload));
          }
        }
        // Cloud is authoritative for these settings (see hub-core.mjs's
        // handleHello comment) — reassert on every reconnect rather than
        // trusting the one-shot push from whenever they were originally
        // set. All handlers already no-op if the value already matches.
        // providerOverride is only present when the cloud has an explicit
        // stance (pinned profile, or explicit revert-to-default) — absent
        // for legacy tasks, whose executor-side override must be left alone.
        // A checkout node can restart into newer executor code before the
        // Worker is deployed; accept v1's anthropicOverride spelling too.
        for (const x of msg.tasks || []) {
          if (x.permissionMode) this.onCommand({ t: 'set_permission_mode', taskId: x.taskId, permissionMode: x.permissionMode });
          if ('autoDecideAll' in x) this.onCommand({ t: 'set_auto_decide_all', taskId: x.taskId, autoDecideAll: x.autoDecideAll });
          if ('providerOverride' in x) this.onCommand({ t: 'set_provider_override', taskId: x.taskId, provider: x.providerOverride, backend: x.backend ?? null });
          else if ('anthropicOverride' in x) this.onCommand({ t: 'set_provider_override', taskId: x.taskId, provider: x.anthropicOverride, backend: null });
        }
        // Every hello carries the owning user's current relay credentials —
        // route it through the same path a live {t:'config'} push uses. The
        // stable production Worker still calls this field `anthropic`, so the
        // rename must be backward-compatible rather than silently dropping it.
        const provider = msg.provider ?? msg.anthropic;
        if (provider) this.onCommand({ t: 'config', provider });
        // Cloud-owned CLI policy, re-asserted on every reconnect for the same
        // reason as the settings above: a one-shot push has no way to
        // self-heal if it was missed. Absent for a not-yet-redeployed Worker,
        // and an absent target upgrades nothing.
        if (msg.cliLatest || 'cliAutoUpgrade' in msg) {
          this.onCommand({ t: 'cli_policy', latest: msg.cliLatest ?? null, autoUpgrade: msg.cliAutoUpgrade });
        }
        break;
      }
      case 'ack':
        this.db.ack(msg.taskId, msg.seq);
        break;
      case 'resync':
        this._sendHello();
        this._reportNativeAuth({ force: true });
        break;
      // 「重新检测」 on the board — someone just ran `claude login` (or edited
      // their shell profile) and doesn't want to wait for the timer.
      case 'probe_native_auth':
        resetShellEnvCache();
        this._reportNativeAuth({ force: true });
        break;
      case 'cli_login':
        this.cliLogin.handle(msg)
          .catch(e => ({ phase: 'failed', error: e.message }))
          .then(state => this._send({ t: 'cli_login_result', requestId: msg.requestId, state }));
        break;
      case 'browse':
        this._send({ t: 'browse_result', requestId: msg.requestId, entries: listDirs(msg.path) });
        break;
      // File browser. Separate from 'browse' above, which answers the
      // path-autocomplete question (directories only) — see files.mjs.
      case 'list_dir': {
        // No path + a taskId means "start where this task works". Only the
        // node knows that path (it's the worktree it created), so resolving
        // it here is what saves the browser from having to guess.
        let target = msg.path;
        if (!target && msg.taskId) target = this.db.getTask(msg.taskId)?.dir || '';
        this._send({ t: 'list_dir_result', requestId: msg.requestId, ...listDir(target) });
        break;
      }
      case 'read_file':
        this._send({ t: 'read_file_result', requestId: msg.requestId, ...readFile(msg.path) });
        break;
      case 'write_file':
        this._send({
          t: 'write_file_result', requestId: msg.requestId,
          ...writeFile(msg.path, msg.content, msg.expectedMtime ?? null),
        });
        break;
      case 'list_sessions':
        this._send({ t: 'list_sessions_result', requestId: msg.requestId, sessions: listExternalSessions(msg.path) });
        break;
      case 'list_project_sessions':
        this._send({
          t: 'list_project_sessions_result', requestId: msg.requestId,
          sessions: listExternalSessionsForPaths(msg.paths, this.config.claudeProjectsRoot),
        });
        break;
      // Every session on this machine, both CLIs, any directory — newest
      // first. Unlike the per-path lists above this one tags each entry with
      // its backend: the cloud has to refuse adopting a codex session with a
      // claude profile (session ids aren't portable between the two).
      case 'list_node_sessions': {
        const limit = Math.min(Math.max(Number(msg.limit) || 200, 1), 500);
        const sessions = [];
        for (const name of ['claude', 'codex']) {
          let found = [];
          try { found = backendByName(name).listAllSessions(this.config, limit); } catch { /* one CLI's store unreadable: still answer with the other */ }
          for (const s of found) sessions.push({ ...s, backend: name });
        }
        sessions.sort((a, b) => b.mtime - a.mtime);
        this._send({ t: 'list_node_sessions_result', requestId: msg.requestId, sessions: sessions.slice(0, limit) });
        break;
      }
      // Terminal traffic. Fire-and-forget both ways: output streams back as
      // term_out, and a lost keystroke is retyped, not replayed.
      case 'term_attach': if (msg.relay) this._termAttachViaRelay(msg); else this.terminals.attach(msg); break;
      case 'term_input': this.terminals.input(msg); break;
      case 'vscode_connect': this.vscode.connect(); break;
      case 'vscode_config':
        try { this.vscode.cs.applyAgentConfig({ claude: msg.claude ?? null, codex: msg.codex ?? null }); }
        catch (e) { console.warn('[vscode] applying agent config failed:', e.message); }
        break;
      case 'term_resize': this.terminals.resize(msg); break;
      case 'term_detach': this.terminals.detach(msg); break;
      case 'term_kill': this.terminals.kill(msg); break;
      case 'read_project_session': {
        const page = externalSessionHistoryPage(msg.sessionId, msg.cwd, this.config.claudeProjectsRoot, {
          before: msg.before == null ? null : {
            offset: msg.before, boundaryHash: msg.boundaryHash, fileSize: msg.fileSize, fileMtime: msg.fileMtime,
          },
          turns: msg.turns === 1 ? 1 : 10,
          maxBytes: msg.turns === 1 ? 256_000 : 1_000_000,
          maxEvents: msg.turns === 1 ? 200 : 800,
          includeTools: msg.includeTools !== false,
        });
        this._send({ t: 'read_project_session_result', requestId: msg.requestId, ...page });
        break;
      }
      // Branching a conversation. Answered here rather than in manager.mjs
      // because it touches no live process: it's a pure read of the source
      // task's transcript plus a write of the truncated copy. The cloud
      // creates the actual task only after this succeeds, so a failure here
      // must be reported rather than swallowed — otherwise it would create a
      // conversation pointing at a session file that doesn't exist.
      case 'edit_message': {
        try {
          const result = await this.onCommand(msg);
          this._send({ t: 'edit_message_result', requestId: msg.requestId, ...result });
        } catch (e) {
          this._send({ t: 'edit_message_result', requestId: msg.requestId, ok: false, error: e.message });
        }
        break;
      }
      case 'fork_session': {
        const task = this.db.getTask(msg.taskId);
        try {
          if (!task) throw new Error('这个节点上找不到源会话');
          if (task.session_id !== msg.sessionId) throw new Error('源会话的 ID 已经变了,请刷新后重试');
          const fork = backendFor(task).forkSession(this.config, task, {
            dropTrailingTurns: msg.dropTrailingTurns ?? 0,
            newSessionId: msg.newSessionId,
          });
          this._send({
            t: 'fork_session_result', requestId: msg.requestId, ok: true,
            sessionId: fork.sessionId, cwd: fork.cwd, keptTurns: fork.keptTurns, anchorText: fork.anchorText,
          });
        } catch (e) {
          this._send({ t: 'fork_session_result', requestId: msg.requestId, ok: false, error: e.message });
        }
        break;
      }
      default:
        this.onCommand(msg);
        if (msg.commandKey) this._send({ t: 'durable_cmd_ack', commandKey: msg.commandKey });
    }
  }

  // Called by the manager whenever a new event lands in the outbox.
  //
  // Against a cloud that takes batches, events emitted in the same tick go
  // out as one {t:'evs'} frame — an adopted session's history is hundreds of
  // emits in a single synchronous loop (manager.mjs _importHistory), and one
  // frame per event made the cloud absorb them one D1 round trip at a time
  // (see hub-core.mjs absorbEvents). A microtask, not a timer: that loop is
  // synchronous, so everything it emits is queued before the flush runs, and
  // a lone live event goes out with no added latency at all.
  notifyEvent(taskId, seq, ev) {
    if (!this.cloudEvBatch) { this._send({ t: 'ev', taskId, seq, ev }); return; }
    this._evQueue.push({ taskId, seq, ev });
    if (this._evFlushScheduled) return;
    this._evFlushScheduled = true;
    queueMicrotask(() => { this._evFlushScheduled = false; this._flushEvents(); });
  }

  _flushEvents() {
    const queue = this._evQueue;
    this._evQueue = [];
    let items = [];
    let bytes = 0;
    const sendItems = () => {
      if (!items.length) return;
      if (items.length === 1) this._send({ t: 'ev', ...items[0].item });
      else this._send({ t: 'evs', items: items.map(x => x.item) });
      items = []; bytes = 0;
    };
    for (const item of queue) {
      const size = JSON.stringify(item).length;
      if (items.length && (items.length >= CloudLink.EV_BATCH_MAX_ITEMS || bytes + size > CloudLink.EV_BATCH_MAX_BYTES)) sendItems();
      items.push({ item }); bytes += size;
    }
    sendItems();
  }
}

// Overridable so tests never spawn the real CLIs or a login shell.
CloudLink.nativeAuthProbe = detectNativeAuth;
CloudLink.TerminalManager = TerminalManager;
// Per {t:'evs'} frame. Well under the WebSocket message cap, and small enough
// that one batch of D1 writes stays quick on the cloud side.
CloudLink.EV_BATCH_MAX_ITEMS = 200;
CloudLink.EV_BATCH_MAX_BYTES = 256 * 1024;
