// One node's 「VS Code」: the browser tab on vs.<site>/n/<nodeId>/ meets the
// node's tunnel connection here (executor/src/vscode.mjs; frame format in
// shared/vscode-tunnel.mjs). One instance per node, created by the worker
// with a locationHint for where the node is, so the tab's many small
// requests don't each cross an ocean to the Hub.
//
// Auth is the relay's own: the worker (having checked the user owns the
// node) hands in a one-time ticket; the tab trades it for an HttpOnly
// session cookie scoped to /n/<nodeId>/ on the vs. host — a different origin
// from the board, so nothing there can read the board's token, nor the
// reverse.
import { encodeFrame, decodeFrame, forwardableHeaders, CHUNK } from '../../shared/vscode-tunnel.mjs';

const TICKET_TTL_MS = 60_000;
const SESSION_TTL_MS = 12 * 3600_000;
const NODE_WAIT_MS = 20_000;
const COOKIE = 'ahvs';

const rid = () => crypto.randomUUID().replace(/-/g, '').slice(0, 16);
const html = (status, body) => new Response(
  `<!doctype html><html><head><meta charset="utf-8"><title>VS Code · AgentHub</title><style>body{font:15px/1.7 -apple-system,system-ui,sans-serif;background:#1e1e1e;color:#ccc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}div{max-width:560px;text-align:center}</style></head><body><div>${body}</div></body></html>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });

export function cookieValue(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

function withoutOurCookie(header) {
  return String(header || '').split(';').map(s => s.trim()).filter(s => s && !s.startsWith(`${COOKIE}=`)).join('; ');
}

export class VscodeRelay {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.pending = new Map();       // http stream id -> { resolve, writer, done }
    this.wsWaiters = new Map();     // ws stream id -> resolve({ok, proto, code, reason})
    this.nodeWaiters = new Set();
    this.sessions = new Map();      // sid -> exp (cache of storage)
    try { state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); } catch { /* older runtime */ }
  }

  nodeSocket() { return this.state.getWebSockets('node')[0] || null; }

  toNode(h, payload) {
    const n = this.nodeSocket();
    if (!n) return false;
    try { n.send(encodeFrame(h, payload)); return true; } catch { return false; }
  }

  async fetch(request) {
    const role = request.headers.get('x-vs-role');
    if (role === 'ticket') return this.addTicket(request);
    if (role === 'node') return this.acceptNode(request);
    if (role === 'browser') return this.browser(request);
    return new Response('bad relay request', { status: 400 });
  }

  async addTicket(request) {
    const t = await request.json();
    await this.state.storage.put(`t:${t.ticket}`, { userId: t.userId, taskId: t.taskId || '', cwd: t.cwd || '', nodeId: t.nodeId, exp: Date.now() + TICKET_TTL_MS });
    await this.state.storage.put('nodeId', t.nodeId);
    return Response.json({ ok: true });
  }

  acceptNode(request) {
    if (request.headers.get('upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    for (const s of this.state.getWebSockets('node')) { try { s.close(4000, 'replaced'); } catch { /* gone */ } }
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1], ['node']);
    pair[1].serializeAttachment({ role: 'node' });
    for (const w of this.nodeWaiters) w();
    this.nodeWaiters.clear();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async validSession(sid) {
    if (!sid || sid.length > 64) return false;
    let exp = this.sessions.get(sid);
    if (exp === undefined) {
      exp = (await this.state.storage.get(`s:${sid}`))?.exp || 0;
      this.sessions.set(sid, exp);
    }
    return exp > Date.now();
  }

  async browser(request) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/n\/([^/]+)(\/.*)?$/);
    if (!m) return new Response('not found', { status: 404 });
    const nodeId = decodeURIComponent(m[1]);
    const base = `/n/${m[1]}/`;
    if (!m[2]) return Response.redirect(`${url.origin}${base}${url.search}`, 302);

    // Ticket from the board: trade it for a session cookie and land.
    const ticket = url.searchParams.get('tkt');
    if (ticket) {
      const t = await this.state.storage.get(`t:${ticket}`);
      await this.state.storage.delete(`t:${ticket}`);
      if (!t || t.exp < Date.now() || t.nodeId !== nodeId) return html(401, '链接已失效,请回到 AgentHub 重新点「VS Code」。');
      const sid = crypto.randomUUID().replace(/-/g, '');
      const exp = Date.now() + SESSION_TTL_MS;
      await this.state.storage.put(`s:${sid}`, { userId: t.userId, exp });
      this.sessions.set(sid, exp);
      const land = new URLSearchParams();
      land.set('ahtask', t.taskId || '');
      if (t.cwd) land.set('ahcwd', t.cwd);
      return new Response(null, {
        status: 302,
        headers: {
          location: `${base}?${land}`,
          'set-cookie': `${COOKIE}=${sid}; Path=${base}; Max-Age=${SESSION_TTL_MS / 1000}; HttpOnly; Secure; SameSite=Lax`,
          'cache-control': 'no-store',
        },
      });
    }
    if (!(await this.validSession(cookieValue(request.headers.get('cookie'), COOKIE)))) {
      return html(401, '请从 AgentHub 打开:在对话页点「VS Code」。');
    }

    if (!this.nodeSocket() && !(await this.wakeNode(nodeId))) {
      if (request.headers.get('upgrade') === 'websocket') return new Response('node offline', { status: 503 });
      return html(503, `节点 ${nodeId.replace(/[<>&"]/g, '')} 不在线,或者它的 executor 版本太旧还不支持 VS Code。<br>稍后刷新重试。`);
    }

    const path = (m[2] || '/') + url.search;
    const headers = forwardableHeaders(request.headers);
    const cookie = withoutOurCookie(request.headers.get('cookie'));
    if (cookie) headers.cookie = cookie; else delete headers.cookie;
    // code-server checks Origin against Host.
    headers.host = url.host;

    if (request.headers.get('upgrade') === 'websocket') return this.openWs(path, headers);
    return this.proxyHttp(request, path, headers);
  }

  async wakeNode(nodeId) {
    const arrived = new Promise((resolve) => {
      const w = () => resolve(true);
      this.nodeWaiters.add(w);
      setTimeout(() => { this.nodeWaiters.delete(w); resolve(false); }, NODE_WAIT_MS);
    });
    try {
      const hub = this.env.HUB.get(this.env.HUB.idFromName('hub'));
      const r = await hub.fetch('https://hub.internal/internal/vscode-wake', { method: 'POST', body: JSON.stringify({ nodeId }) });
      if (!(await r.json()).sent) return false;
    } catch { return false; }
    return arrived;
  }

  async proxyHttp(request, path, headers) {
    const id = rid();
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const head = new Promise((resolve) => this.pending.set(id, { resolve, writer, done: false }));
    if (!this.toNode({ t: 'req', id, m: request.method, p: path, h: headers })) {
      this.pending.delete(id);
      return new Response('tunnel down', { status: 502 });
    }
    // Request body, if any, streamed in chunks.
    (async () => {
      try {
        if (request.body) {
          const reader = request.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            for (let i = 0; i < value.length; i += CHUNK) this.toNode({ t: 'body', id }, value.subarray(i, i + CHUNK));
          }
        }
        this.toNode({ t: 'end', id });
      } catch { this.toNode({ t: 'abort', id }); }
    })();
    const res = await head;
    if (res.error) return new Response(`upstream error: ${res.error}`, { status: 502 });
    const out = new Headers();
    for (const [k, v] of Object.entries(res.headers || {})) {
      if (k === 'set-cookie') for (const c of [].concat(v)) out.append(k, c);
      else out.set(k, v);
    }
    const nullBody = res.status === 101 || res.status === 204 || res.status === 304 || request.method === 'HEAD';
    if (nullBody) { this.finish(id); return new Response(null, { status: res.status, headers: out }); }
    return new Response(readable, { status: res.status, headers: out, encodeBody: out.get('content-encoding') ? 'manual' : 'automatic' });
  }

  finish(id) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    p.done = true;
    p.writer.close().catch(() => {});
  }

  async openWs(path, headers) {
    const id = rid();
    const ready = new Promise((resolve) => {
      this.wsWaiters.set(id, resolve);
      setTimeout(() => { if (this.wsWaiters.delete(id)) resolve({ ok: false, reason: 'timeout' }); }, 30_000);
    });
    if (!this.toNode({ t: 'wo', id, p: path, h: headers })) return new Response('tunnel down', { status: 502 });
    const r = await ready;
    if (!r.ok) return new Response(`upstream refused: ${r.reason || ''}`, { status: 502 });
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1], [`w:${id}`]);
    pair[1].serializeAttachment({ role: 'b', id });
    const resHeaders = r.proto ? { 'sec-websocket-protocol': r.proto } : undefined;
    return new Response(null, { status: 101, webSocket: pair[0], headers: resHeaders });
  }

  async webSocketMessage(ws, data) {
    const att = ws.deserializeAttachment() || {};
    if (att.role === 'b') {
      const bin = typeof data !== 'string';
      if (!this.toNode({ t: 'wm', id: att.id, b: bin ? 1 : 0 }, data)) { try { ws.close(1011, 'tunnel down'); } catch { /* */ } }
      return;
    }
    if (att.role !== 'node' || typeof data === 'string') return;
    const f = decodeFrame(data);
    if (!f) return;
    const { h, body } = f;
    switch (h.t) {
      case 'res': { const p = this.pending.get(h.id); if (p) p.resolve({ status: h.s, headers: h.h }); break; }
      case 'data': {
        const p = this.pending.get(h.id);
        if (p) p.writer.write(body.slice()).catch(() => { this.pending.delete(h.id); this.toNode({ t: 'abort', id: h.id }); });
        break;
      }
      case 'end': this.finish(h.id); break;
      case 'err': { const p = this.pending.get(h.id); if (p) { this.pending.delete(h.id); p.resolve({ error: h.msg || 'failed' }); p.writer.abort().catch(() => {}); } break; }
      case 'wr': { const w = this.wsWaiters.get(h.id); if (w) { this.wsWaiters.delete(h.id); w({ ok: true, proto: h.proto }); } break; }
      case 'wm': {
        const b = this.state.getWebSockets(`w:${h.id}`)[0];
        if (b) { try { b.send(h.b === 1 ? body.slice() : new TextDecoder().decode(body)); } catch { /* closing */ } }
        break;
      }
      case 'wc': {
        const w = this.wsWaiters.get(h.id);
        if (w) { this.wsWaiters.delete(h.id); w({ ok: false, reason: h.reason }); break; }
        const b = this.state.getWebSockets(`w:${h.id}`)[0];
        if (b) { try { b.close(safeCode(h.code), String(h.reason || '').slice(0, 100)); } catch { /* */ } }
        break;
      }
    }
  }

  async webSocketClose(ws, code, reason) {
    const att = ws.deserializeAttachment() || {};
    if (att.role === 'b') { this.toNode({ t: 'wc', id: att.id, code, reason }); return; }
    if (att.role === 'node' && !this.state.getWebSockets('node').some(s => s !== ws)) {
      // Tunnel gone: fail everything riding on it. Tabs reconnect (VS Code
      // retries its sockets), which wakes the node again.
      for (const [id, p] of this.pending) { this.pending.delete(id); p.resolve({ error: 'tunnel closed' }); p.writer.abort().catch(() => {}); }
      for (const [id, w] of this.wsWaiters) { this.wsWaiters.delete(id); w({ ok: false, reason: 'tunnel closed' }); }
      for (const b of this.state.getWebSockets()) {
        if ((b.deserializeAttachment() || {}).role === 'b') { try { b.close(1012, 'tunnel closed'); } catch { /* */ } }
      }
    }
  }

  async webSocketError(ws) { await this.webSocketClose(ws, 1006, ''); }
}

function safeCode(code) {
  return (code >= 3000 && code < 5000) || (code >= 1000 && code < 1015 && code !== 1004 && code !== 1005 && code !== 1006) ? code : 1000;
}
