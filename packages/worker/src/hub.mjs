// Hub Durable Object: terminates executor + frontend WebSockets (hibernation
// API), serializes all D1 writes, runs the heartbeat alarm. Logic lives in
// hub-core.mjs; this class only binds infrastructure.
import * as core from './hub-core.mjs';
import * as openApi from './open-api.mjs';
import { refreshCliVersions } from './cli-releases.mjs';
import { pushAll } from './push.mjs';
import { sha256Hex, ulid, FEATURE_TERMINAL_RELAY } from '../../shared/protocol.mjs';
import { locationHintFor } from './term-relay.mjs';

const HEARTBEAT_TIMEOUT_MS = 60_000;
const ALARM_PERIOD_MS = 30_000;
const ASK_TIMEOUT_MS = 4_000;
// Don't re-push a send that was handed to a socket moments ago — give the
// node a heartbeat cycle to actually confirm it first.
const OUTBOUND_RETRY_MIN_AGE_MS = 45_000;

export class Hub {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    // requestId -> {resolve, timer}. In-memory only: if the DO hibernates
    // mid-round-trip a pending ask just times out, which is fine for the
    // autocomplete-shaped features built on this (no results, not an error).
    this.pendingAsks = new Map();
    // webSocketMessage is async and awaits D1 (a real network round trip);
    // the DO's event loop is free to start handling the *next* incoming
    // message before that await resolves, so back-to-back events for the
    // same task (e.g. a retry's queued -> starting -> idle burst, all within
    // ~10ms) can run absorbEvent() concurrently, each reading the row before
    // the other's write commits — whichever write lands last wins, even if
    // its seq is actually older, silently reverting a newer status. Chaining
    // every message through this promise enforces the strict in-order
    // processing the class comment already promised but never enforced.
    this._processing = Promise.resolve();
  }

  ctx(userId, teamId = null) {
    return {
      db: this.env.DB,
      userId: userId ?? null,
      teamId: teamId ?? null,
      now: () => Date.now(),
      // A resource (task/node) is either personal or bound to exactly one
      // team (see tasks.team_id / nodes.team_id) — so it only ever needs to
      // reach ONE channel: the owner's personal tag when unbound, or that
      // team's tag when bound. No D1 lookup needed here anymore (an earlier
      // version fanned out to every team the owner happened to belong to,
      // which is exactly what leaked personal data into unrelated teams).
      broadcast: (msg, ownerUserId, teamId = null) => {
        if (!ownerUserId) return;
        const data = JSON.stringify(msg);
        const tag = teamId ? `fe:team:${teamId}` : `fe:${ownerUserId}`;
        for (const ws of this.state.getWebSockets(tag)) {
          try { ws.send(data); } catch { /* dying socket */ }
        }
      },
      sendToNode: (nodeId, msg) => {
        const sockets = this.state.getWebSockets(`node:${nodeId}`);
        let sent = false;
        for (const ws of sockets) {
          try { ws.send(JSON.stringify(msg)); sent = true; } catch { /* dying socket */ }
        }
        return sent;
      },
      push: (payload, ownerUserId) => {
        const vapid = this.vapid();
        if (vapid && ownerUserId) this.state.waitUntil(pushAll(this.env.DB, payload, vapid, ownerUserId));
      },
      browseNode: (nodeId, path) => this.askNode(nodeId, { t: 'browse', path }).then(r => (r ? { entries: r.entries || [] } : null)),
      listSessions: (nodeId, path) => this.askNode(nodeId, { t: 'list_sessions', path }).then(r => (r ? { sessions: r.sessions || [] } : null)),
      // File browser. Longer timeouts than browse: a cold directory on a
      // network mount, or a megabyte of file bytes, is legitimately slower
      // than the autocomplete round trip these sit next to.
      listDir: (nodeId, path, taskId) => this.askNode(nodeId, { t: 'list_dir', path, taskId }, 12_000),
      readFile: (nodeId, path) => this.askNode(nodeId, { t: 'read_file', path }, 20_000),
      writeFile: (nodeId, path, content, expectedMtime) =>
        this.askNode(nodeId, { t: 'write_file', path, content, expectedMtime }, 20_000),
      // Whole machine, both CLIs — has to stat every transcript on the box.
      // `start` answers once the CLI has printed its link (up to 10s).
      cliLogin: (nodeId, cmd) => this.askNode(nodeId, { t: 'cli_login', ...cmd }, 20_000).then(r => r?.state ?? null),
      listNodeSessions: (nodeId) => this.askNode(nodeId, { t: 'list_node_sessions' }, 15_000)
        .then(r => (r ? { sessions: r.sessions || [] } : null)),
      listProjectSessions: (nodeId, paths) => this.askNode(nodeId, { t: 'list_project_sessions', paths }, 12_000)
        .then(r => (r ? { sessions: r.sessions || [] } : null)),
      readProjectSession: (nodeId, sessionId, cwd, options = {}) => this.askNode(nodeId, {
        t: 'read_project_session', sessionId, cwd, before: options.before ?? null,
        boundaryHash: options.boundaryHash ?? null, fileSize: options.fileSize ?? null,
        fileMtime: options.fileMtime ?? null, turns: options.turns ?? 1,
        includeTools: options.includeTools !== false,
      }, 12_000).then(r => (r ? {
        events: r.events || [], nextBefore: r.nextBefore ?? null, nextBoundaryHash: r.nextBoundaryHash ?? null,
        fileSize: r.fileSize ?? null, fileMtime: r.fileMtime ?? null,
        hiddenDetailCount: r.hiddenDetailCount ?? 0, hasMore: !!r.hasMore, stale: !!r.stale,
      } : null)),
      // Same generous timeout as readFile, and for the same reason: this
      // reads a transcript that can run to tens of megabytes.
      editMessage: async (nodeId, command) => {
        const result = await this.askNode(nodeId, { t: 'edit_message', ...command }, 30_000);
        // The executor sends durable events before the RPC reply. Let the
        // serialized event pump finish before the HTTP client reloads.
        await this._processing;
        return result;
      },
      forkSession: (nodeId, taskId, sessionId, dropTrailingTurns, newSessionId) => this.askNode(nodeId, {
        t: 'fork_session', taskId, sessionId, dropTrailingTurns, newSessionId,
      }, 20_000),
    };
  }

  // Cloud-initiated request/response over a node's WS: ask a connected node
  // something and wait for its reply, correlated by requestId. Resolves to
  // null if the node is offline or doesn't answer in time — callers treat
  // that the same as "no results", not an error.
  askNode(nodeId, cmd, timeoutMs = ASK_TIMEOUT_MS) {
    const ctx = this.ctx();
    const requestId = ulid();
    const sent = ctx.sendToNode(nodeId, { ...cmd, requestId });
    if (!sent) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAsks.delete(requestId);
        resolve(null);
      }, timeoutMs);
      this.pendingAsks.set(requestId, { resolve, timer, nodeId });
    });
  }

  vapid() {
    if (!this.env.VAPID_PRIVATE_KEY || !this.env.VAPID_PUBLIC_KEY) return null;
    return {
      publicKey: this.env.VAPID_PUBLIC_KEY,
      privateJwk: JSON.parse(this.env.VAPID_PRIVATE_KEY),
      subject: this.env.VAPID_SUBJECT || 'mailto:admin@code-me.app',
    };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const userId = request.headers.get('x-agenthub-user') || null;

    if (url.pathname === '/ws/frontend') {
      // user token already validated by the worker
      const teamId = url.searchParams.get('teamId') || null;
      if (teamId) {
        const member = await this.env.DB.prepare('SELECT 1 FROM team_members WHERE team_id = ? AND user_id = ?').bind(teamId, userId).first();
        if (!member) return new Response('not a team member', { status: 403 });
      }
      const pair = new WebSocketPair();
      // Personal mode keeps the per-user tag (unchanged behavior); team mode
      // tags by team instead — the viewer's own tasks still reach them
      // through that tag too, since they're a team member by definition to
      // have gotten past the check above.
      const tags = teamId ? ['fe', `fe:team:${teamId}`] : ['fe', `fe:${userId}`];
      this.state.acceptWebSocket(pair[1], tags);
      pair[1].serializeAttachment({ kind: 'fe', userId, teamId });
      this.state.waitUntil((async () => {
        try { pair[1].send(JSON.stringify(await core.snapshot(this.ctx(userId, teamId)))); } catch { /* raced close */ }
      })());
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // A browser terminal. Authorized once, here: the task must be visible to
    // this user and run on a node they own — the shell runs as that machine's
    // OS user, so a teammate's node never hands out a shell, whatever project
    // the conversation is shared with.
    if (url.pathname === '/ws/term') {
      const taskId = url.searchParams.get('task') || '';
      const cols = Number(url.searchParams.get('cols')) || 80;
      const rows = Number(url.searchParams.get('rows')) || 24;
      const access = await core.terminalAccess(this.ctx(userId), userId, taskId);
      const pair = new WebSocketPair();
      if (access.error) {
        // Accepted only to say why, then closed: a refused upgrade gives the
        // browser nothing but a generic failure.
        pair[1].accept();
        pair[1].send(JSON.stringify({ t: 'term_state', error: access.error }));
        pair[1].close(4003, 'denied');
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      this.state.acceptWebSocket(pair[1], [`term:${taskId}`, 'term']);
      pair[1].serializeAttachment({ kind: 'term', userId, taskId, nodeId: access.nodeId, cwd: access.cwd, cols, rows });
      const sent = this.ctx().sendToNode(access.nodeId, { t: 'term_attach', taskId, cwd: access.cwd, cols, rows });
      if (!sent) pair[1].send(JSON.stringify({ t: 'term_state', offline: true }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // Internal (worker → Hub, and TermRelay → Hub stub calls only: the worker
    // never forwards an outside request to an /internal path).
    if (url.pathname === '/internal/term-auth') {
      // Can this user open this task's terminal, and through a relay?
      const taskId = url.searchParams.get('task') || '';
      const access = await core.terminalAccess(this.ctx(userId), userId, taskId);
      if (access.error) return Response.json({ relay: false });
      const relay = await core.nodeSupports(this.env.DB, access.nodeId, FEATURE_TERMINAL_RELAY);
      const nodeWs = this.state.getWebSockets(`node:${access.nodeId}`)[0];
      const locationHint = (nodeWs?.deserializeAttachment() || {}).locationHint || null;
      return Response.json({ relay, nodeId: access.nodeId, cwd: access.cwd, locationHint });
    }
    if (url.pathname === '/internal/vscode-auth') {
      const access = await core.vscodeAccess(this.ctx(userId), userId, {
        taskId: url.searchParams.get('task') || '', nodeId: url.searchParams.get('node') || '',
      });
      if (access.error) return Response.json(access);
      const nodeWs = this.state.getWebSockets(`node:${access.nodeId}`)[0];
      if (!nodeWs) return Response.json({ error: `节点 ${access.nodeId} 不在线` });
      const locationHint = (nodeWs.deserializeAttachment() || {}).locationHint || null;
      // The side-bar agents' credentials, as chosen in the board's dialog.
      // Ahead of vscode_connect on the same socket, so they're in place
      // before the editor starts.
      if (url.searchParams.has('claude') || url.searchParams.has('codex')) {
        const agents = await core.vscodeAgentConfig(this.env.DB, userId, {
          claudeProfileId: url.searchParams.get('claude'), codexProfileId: url.searchParams.get('codex'),
        });
        access.agentsSent = this.ctx().sendToNode(access.nodeId, { t: 'vscode_config', ...agents });
      }
      return Response.json({ ...access, locationHint });
    }
    if (url.pathname === '/internal/vscode-wake' && request.method === 'POST') {
      const { nodeId } = await request.json();
      return Response.json({ sent: this.ctx().sendToNode(nodeId, { t: 'vscode_connect' }) });
    }
    if (url.pathname === '/internal/term-open' && request.method === 'POST') {
      const info = await request.json();
      const sent = this.ctx().sendToNode(info.nodeId, {
        t: 'term_attach', taskId: info.taskId, cwd: info.cwd ?? null, cols: info.cols, rows: info.rows, relay: true,
      });
      return Response.json({ sent });
    }

    if (url.pathname === '/ws/executor') {
      const nodeId = url.searchParams.get('node') || '';
      const token = url.searchParams.get('token') || '';
      const node = await this.env.DB.prepare('SELECT id, token_hash FROM nodes WHERE id = ?').bind(nodeId).first();
      if (!node || node.token_hash !== await sha256Hex(token)) {
        return new Response('unauthorized node', { status: 401 });
      }
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1], [`node:${nodeId}`, 'node']);
      // Where the node is, for placing its terminals' relay DOs near it.
      pair[1].serializeAttachment({ kind: 'node', nodeId, locationHint: locationHintFor(request.cf) });
      await this.ensureAlarm();
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (url.pathname.startsWith('/api/')) {
      let body = null;
      if (request.method === 'POST' || request.method === 'PUT') {
        try { body = await request.json(); } catch { body = null; }
      } else {
        body = Object.fromEntries(url.searchParams);
      }
      const teamId = request.headers.get('x-team-id') || null;
      // An account API key instead of a login (index.mjs verified it and is
      // the only one who can set this header): its own, smaller API.
      const key = request.headers.get('x-agenthub-key');
      const v1 = /^\/api\/v1(\/|$)/.test(url.pathname);
      if (v1 !== !!key) return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
      const invoke = v1
        ? () => openApi.handle({ ctxFor: (t) => this.ctx(userId, t), key: { ...JSON.parse(key), userId }, origin: url.origin }, request.method, url.pathname, body)
        : () => core.api(this.ctx(userId, teamId), request.method, url.pathname, body);
      let result;
      const taskMutation = request.method !== 'GET' && url.pathname.match(/^\/api\/(?:tasks|v1\/conversations)\/([^/]+)/);
      this._editingTasks ??= new Set();
      if (taskMutation && this._editingTasks.has(taskMutation[1])) return Response.json({ error: 'message edit in progress' }, { status: 409 });
      if (request.method === 'POST' && url.pathname.endsWith('/edit-message') && taskMutation) {
        // Never await an executor RPC inside the D1 event chain: its reset
        // must be absorbed by that very chain before the RPC can complete.
        this._editingTasks.add(taskMutation[1]);
        try { await this._processing; result = await invoke(); }
        finally { this._editingTasks.delete(taskMutation[1]); }
      } else if (request.method === 'GET') {
        result = await invoke();
      } else {
        const run = this._processing.then(invoke, invoke);
        this._processing = run.catch(() => {});
        result = await run;
      }
      // A send accepted for a node that isn't reachable right now needs the
      // alarm running to be retried (and, eventually, to time out) — without
      // this it would only move again if some node happened to reconnect.
      if (result.body?.delivery === 'queued') await this.ensureAlarm();
      return Response.json(result.body, { status: result.status });
    }

    return new Response('not found', { status: 404 });
  }

  async webSocketMessage(ws, data) {
    let msg;
    try { msg = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)); } catch { return; }
    const att = ws.deserializeAttachment() || {};
    if (att.kind === 'term') { this.termFromBrowser(ws, att, msg); return; }
    if (att.kind !== 'node') return; // frontends are receive-only
    // Terminal output: straight through to whoever is watching, no D1 and no
    // place in the serialized chain below (a busy shell must not queue behind
    // event absorption, nor the other way round).
    if (msg.t === 'term_out' || msg.t === 'term_state' || msg.t === 'term_exit') {
      const data = JSON.stringify(msg);
      for (const s of this.state.getWebSockets(`term:${msg.taskId}`)) {
        if ((s.deserializeAttachment() || {}).nodeId !== att.nodeId) continue;
        try { s.send(data); } catch { /* closing */ }
      }
      return;
    }
    if (msg.t === 'durable_cmd_ack' && msg.commandKey) {
      await core.ackDurableCommand(this.ctx(), att.nodeId, msg.commandKey);
      return;
    }
    if (msg.requestId && this.pendingAsks.has(msg.requestId)) {
      const pending = this.pendingAsks.get(msg.requestId);
      if (pending.nodeId !== att.nodeId) return;
      clearTimeout(pending.timer);
      this.pendingAsks.delete(msg.requestId);
      pending.resolve(msg);
      return;
    }
    // Chained (not fired independently) so D1-writing handlers never run
    // concurrently with each other, however fast messages arrive — see the
    // constructor comment. The .then() callback has its own try/catch, so a
    // single bad message can't reject the chain and wedge every message
    // after it.
    this._processing = this._processing.then(async () => {
      const ctx = this.ctx();
      try {
        if (msg.t === 'hello') {
          await core.handleHello(ctx, att.nodeId, msg);
          // A node that just (re)connected lost its terminal streams with the
          // old socket, and maybe restarted outright: re-attach every open
          // terminal on it, which also resends each one's screen.
          this.reattachTerminals(att.nodeId);
        }
        else if (msg.t === 'hb') {
          await core.handleHeartbeat(ctx, att.nodeId);
          // A real round-trip signal, not just "I sent something" — a
          // half-open connection can let send() succeed silently forever on
          // the executor side with nothing ever arriving here to prove it.
          try { ws.send(JSON.stringify({ t: 'hb_ack' })); } catch { /* socket's already dead, next hb cycle's watchdog will catch it */ }
        }
        else if (msg.t === 'ev') await core.absorbEvent(ctx, att.nodeId, msg);
        else if (msg.t === 'evs') await core.absorbEvents(ctx, att.nodeId, msg.items);
        else if (msg.t === 'cli_versions') await core.handleCliVersions(ctx, att.nodeId, msg);
        else if (msg.t === 'native_auth') await core.handleNativeAuth(ctx, att.nodeId, msg);
      } catch (e) {
        console.error('hub message error:', e.stack || e.message);
      }
    });
    await this._processing;
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment() || {};
    if (att.kind === 'term') {
      // Last viewer gone: the node can stop streaming. The shell stays.
      const remaining = this.state.getWebSockets(`term:${att.taskId}`).filter(s => s !== ws);
      if (!remaining.length) this.ctx().sendToNode(att.nodeId, { t: 'term_detach', taskId: att.taskId });
      return;
    }
    if (att.kind === 'node') {
      const others = this.state.getWebSockets(`node:${att.nodeId}`).filter(s => s !== ws);
      if (!others.length) {
        for (const s of this.state.getWebSockets('term')) {
          if ((s.deserializeAttachment() || {}).nodeId !== att.nodeId) continue;
          try { s.send(JSON.stringify({ t: 'term_state', offline: true })); } catch { /* closing */ }
        }
      }
      // Only mark offline if this was the last socket for that node.
      const remaining = this.state.getWebSockets(`node:${att.nodeId}`).filter(s => s !== ws);
      if (remaining.length === 0) await core.markNodeOffline(this.ctx(), att.nodeId);
    }
  }

  termFromBrowser(ws, att, msg) {
    const ctx = this.ctx();
    if (msg.t === 'in' && typeof msg.d === 'string' && msg.d.length <= 64 * 1024) {
      ctx.sendToNode(att.nodeId, { t: 'term_input', taskId: att.taskId, data: msg.d });
    } else if (msg.t === 'resize') {
      const cols = Math.max(10, Math.min(Number(msg.cols) || 80, 500));
      const rows = Math.max(4, Math.min(Number(msg.rows) || 24, 300));
      ws.serializeAttachment({ ...att, cols, rows });
      ctx.sendToNode(att.nodeId, { t: 'term_resize', taskId: att.taskId, cols, rows });
    } else if (msg.t === 'kill') {
      ctx.sendToNode(att.nodeId, { t: 'term_kill', taskId: att.taskId });
    } else if (msg.t === 'attach') {
      // The shell exited and the viewer asked for a fresh one, or wants its
      // screen resent.
      ctx.sendToNode(att.nodeId, { t: 'term_attach', taskId: att.taskId, cwd: att.cwd, cols: att.cols, rows: att.rows });
    }
  }

  reattachTerminals(nodeId) {
    const seen = new Set();
    for (const s of this.state.getWebSockets('term')) {
      const a = s.deserializeAttachment() || {};
      if (a.nodeId !== nodeId || seen.has(a.taskId)) continue;
      seen.add(a.taskId);
      this.ctx().sendToNode(nodeId, { t: 'term_attach', taskId: a.taskId, cwd: a.cwd, cols: a.cols, rows: a.rows });
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  async ensureAlarm() {
    const current = await this.state.storage.getAlarm();
    if (current === null) await this.state.storage.setAlarm(Date.now() + ALARM_PERIOD_MS);
  }

  async alarm() {
    await core.checkHeartbeats(this.ctx(), HEARTBEAT_TIMEOUT_MS);
    // Redeliver user sends the node hasn't confirmed yet. Reconnects already
    // flush (see handleHello), but a message can also be lost into a socket
    // that stays "open" while delivering nothing — that case produces no
    // reconnect to hang the retry off, so the timer is what makes delivery
    // eventually happen instead of eventually not.
    await core.flushOutboundMessages(this.ctx(), null, { minAgeMs: OUTBOUND_RETRY_MIN_AGE_MS });
    // Where the fleet learns that a new agent-CLI release exists. This runs on
    // the 30s alarm but refreshCliVersions rate-limits itself to once an hour,
    // so the usual cost is one D1 read; only a real change pushes anything.
    // Wrapped because a registry hiccup must not skip the alarm reschedule
    // below — losing the alarm would stop heartbeat checks and redelivery too.
    const nodeIds = [...new Set(this.state.getWebSockets('node')
      .map(ws => (ws.deserializeAttachment() || {}).nodeId).filter(Boolean))];
    if (nodeIds.length) {
      try {
        const { versions, changed } = await refreshCliVersions(this.env.DB);
        if (changed) await core.pushCliPolicy(this.ctx(), nodeIds, versions);
      } catch (e) {
        console.error('cli release refresh failed:', e.stack || e.message);
      }
    }
    // Keep ticking while anything is still undelivered even if no node is
    // connected — otherwise a message queued for an offline node would sit
    // untouched (never retried, never timed out) until unrelated traffic
    // happened to restart the alarm.
    if (this.state.getWebSockets('node').length > 0 || await core.hasPendingOutboundMessages(this.ctx())) {
      await this.state.storage.setAlarm(Date.now() + ALARM_PERIOD_MS);
    }
  }
}
