// Worker entry: auth gate + routing. All /api and /ws traffic funnels into the
// single Hub Durable Object; everything else is served from static assets.
export { Hub } from './hub.mjs';
export { SupervisorAgent } from './supervisor.mjs';
export { TermRelay } from './term-relay.mjs';
export { VscodeRelay } from './vscode-relay.mjs';
import { cookieValue } from './vscode-relay.mjs';
import { distSource } from '../../shared/vscode-tunnel.mjs';
import { locationHintFor } from './term-relay.mjs';
import { sha256Hex } from '../../shared/protocol.mjs';
import { getAgentByName } from 'agents';
import * as accounts from './accounts.mjs';
import * as nodeAuth from './node-auth.mjs';
import * as apiKeys from './api-keys.mjs';
import { aiGuide } from './ai-guide.mjs';

async function resolveUser(request, url, env) {
  const header = request.headers.get('authorization') || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
  const token = bearer || url.searchParams.get('token') || '';
  if (!token) return null;
  return accounts.resolveSession(env.DB, token);
}

// Stamps the resolved user id onto the request so the Hub DO (which only
// trusts this header, never re-verifies the bearer token itself) knows who's
// calling. Without this every /api/* call reaches hub-core with userId=null.
function withUser(request, userId) {
  const headers = new Headers(request.headers);
  headers.set('x-agenthub-user', userId);
  headers.delete('x-agenthub-key');   // ours to say, never the caller's
  return new Request(request, { headers });
}

// A bare host typed without https:// arrives over http; the commands and
// links in the text pages should still be the https ones.
const publicOrigin = (url) => (url.protocol === 'http:' && !/^(localhost|127\.|\[::1\])/.test(url.hostname) ? `https://${url.host}` : url.origin);

// /api/v1: account API keys only, and only in a header — a key in a URL ends
// up in logs and browser histories.
async function openApi(request, env, url) {
  if (publicOrigin(url) !== url.origin) {
    return Response.json({ ok: false, error: `use https: ${publicOrigin(url)}${url.pathname}` }, { status: 400 });
  }
  const bearer = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const key = await apiKeys.resolve(env.DB, bearer || request.headers.get('x-api-key') || '');
  if (!key) {
    return Response.json({ ok: false, error: 'missing, wrong or expired API key: send it as "Authorization: Bearer ahk_..."', docs: `${publicOrigin(url)}/ai` }, { status: 401 });
  }
  const headers = new Headers(request.headers);
  headers.set('x-agenthub-user', key.userId);
  headers.set('x-agenthub-key', JSON.stringify({ id: key.id, scope: key.scope }));
  return env.HUB.get(env.HUB.idFromName('hub')).fetch(new Request(request, { headers }));
}

async function nodeTokenOk(env, nodeId, token) {
  const node = nodeId && await env.DB.prepare('SELECT token_hash FROM nodes WHERE id = ?').bind(nodeId).first();
  return !!node && node.token_hash === await sha256Hex(token || '');
}

const vscodeRelay = (env, nodeId, locationHint) =>
  env.VSCODE_RELAY.get(env.VSCODE_RELAY.idFromName(`vs:${nodeId}`), locationHint ? { locationHint } : undefined);

// The 「VS Code」 host (vs.<site>): nothing but code-server tabs, each
// /n/<nodeId>/... handed to that node's relay DO. Its own origin, so the
// editor (which runs extensions and arbitrary webviews) can't touch the
// board's token in localStorage, nor the board the editor's cookie.
const STATIC_RE = /^\/n\/[^/]+\/(stable-[0-9a-f]{40}\/static\/.+|_static\/.+)$/;
async function vscodeHost(request, env, url) {
  const m = url.pathname.match(/^\/n\/([^/]+)/);
  if (!m) return new Response('AgentHub VS Code: open it from a conversation on the board.', { status: 404 });
  const hasCookie = !!cookieValue(request.headers.get('cookie'), 'ahvs');
  if (!hasCookie && !url.searchParams.has('tkt')) {
    return new Response('<!doctype html><meta charset="utf-8"><body style="font:15px system-ui;background:#1e1e1e;color:#ccc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">请从 AgentHub 打开:在对话页点「VS Code」。</body>', { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
  // code-server's own static files are identical for every node of a version
  // and never change under a versioned path: serve them from the edge cache
  // instead of pulling ~10MB through the node's uplink on every page load.
  const st = request.method === 'GET' && url.pathname.match(STATIC_RE);
  const cache = caches.default;
  const key = st && new Request(`https://vscode-static.cache/v2/${st[1]}${url.search}`);
  if (key) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  const relay = vscodeRelay(env, decodeURIComponent(m[1]));
  const headers = new Headers(request.headers);
  headers.set('x-vs-role', 'browser');
  const res = await relay.fetch(new Request(request, { headers }));
  if (key && res.status === 200 && res.body) {
    const [a, b] = res.body.tee();
    // Reading the body here decodes it (the relay passes code-server's gzip
    // through untouched), so it's stored plain; the edge compresses again on
    // the way out.
    const h = new Headers(res.headers);
    h.set('cache-control', 'public, max-age=31536000, immutable');
    h.delete('set-cookie');
    h.delete('content-encoding');
    await cache.put(key, new Response(b, { status: 200, headers: h })).catch(() => {});
    return new Response(a, { status: 200, headers: h });
  }
  return res;
}

// 「VS Code」: authorize (Hub: node owner, node supports it), then leave a
// one-time ticket with the node's relay for the new tab to redeem.
async function openVscode(request, env, url) {
  const hub = () => env.HUB.get(env.HUB.idFromName('hub'));
  const userId = await resolveUser(request, url, env);
  if (!userId) return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  let body = {};
  try { body = await request.json(); } catch { /* empty */ }
  const q = new URLSearchParams({ task: body.taskId || '', node: body.nodeId || '' });
  if (body.agents) {
    q.set('claude', String(body.agents.claude || 'native'));
    q.set('codex', String(body.agents.codex || 'native'));
  }
  const authRes = await hub().fetch(new Request(`${url.origin}/internal/vscode-auth?${q}`, { headers: { 'x-agenthub-user': userId } }));
  const authText = await authRes.text();
  let auth;
  try { auth = JSON.parse(authText); } catch { throw new Error(`hub ${authRes.status} ${url.origin}/internal/vscode-auth?${q}: ${authText.slice(0, 100)}`); }
  if (auth.error) return Response.json({ ok: false, error: auth.error }, { status: 403 });
  const ticket = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
  await vscodeRelay(env, auth.nodeId, auth.locationHint).fetch('https://relay/ticket', {
    method: 'POST', headers: { 'x-vs-role': 'ticket' },
    body: JSON.stringify({ ticket, userId, nodeId: auth.nodeId, taskId: body.taskId || '', cwd: auth.cwd || '' }),
  });
  const origin = env.VSCODE_ORIGIN || `${url.protocol}//vs.${url.host}`;
  return Response.json({ ok: true, url: `${origin}/n/${encodeURIComponent(auth.nodeId)}/?tkt=${ticket}`, agentsSent: auth.agentsSent ?? null });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (url.hostname.startsWith('vs.')) return vscodeHost(request, env, url);

    if (pathname === '/api/health') {
      return Response.json({ ok: true, ts: Date.now() });
    }

    if (pathname === '/api/register/status' && request.method === 'GET') {
      const { open, hasUsers } = await accounts.registrationStatus(env.DB);
      return Response.json({ ok: true, open, hasUsers });
    }

    if (pathname === '/api/register' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch { /* empty */ }
      const { status, body: resBody } = await accounts.register(env.DB, body, Date.now());
      return Response.json(resBody, { status });
    }

    if (pathname === '/api/login' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch { /* empty */ }
      const { status, body: resBody } = await accounts.login(env.DB, body, Date.now());
      return Response.json(resBody, { status });
    }

    if (pathname === '/api/logout' && request.method === 'POST') {
      const header = request.headers.get('authorization') || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      const { status, body: resBody } = await accounts.logout(env.DB, token);
      return Response.json(resBody, { status });
    }

    if (pathname === '/api/node-auth/start' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch { /* empty */ }
      const { status, body: resBody } = await nodeAuth.start(env.DB, body, url.origin, Date.now());
      return Response.json(resBody, { status });
    }

    // GET only: POST /api/node-auth/<code>/approve is the authenticated half
    // and falls through to the Hub below like any other /api route.
    const authMatch = pathname.match(/^\/api\/node-auth\/([A-Za-z0-9-]+)$/);
    if (authMatch && request.method === 'GET') {
      const { status, body: resBody } = await nodeAuth.status(env.DB, authMatch[1], Date.now());
      return Response.json(resBody, { status });
    }

    // The home page, for a terminal: how to add a node, as text.
    if (pathname === '/' && request.method === 'GET' && nodeAuth.isCliClient(request.headers.get('user-agent') || '')) {
      let registrationOpen = true;
      try { registrationOpen = (await accounts.registrationStatus(env.DB)).open; } catch { /* default open */ }
      return new Response(nodeAuth.cliGuide(publicOrigin(url), { registrationOpen }), {
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', vary: 'user-agent' },
      });
    }

    // The manual a user hands to another AI together with an API key.
    if (pathname === '/ai' && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(aiGuide(publicOrigin(url)), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' } });
    }

    // The installers are static assets, but the one-liner shouldn't have to
    // tell them where they came from — fill in this site's origin so
    // `curl -fsSL <site>/i | bash` is the whole command.
    const installer = request.method === 'GET' && nodeAuth.installerAsset(pathname, request.headers.get('user-agent') || '');
    if (installer) {
      const asset = await env.ASSETS.fetch(new URL(installer, url.origin));
      if (!asset.ok) return asset;
      const text = (await asset.text()).replaceAll('__AGENTHUB_ORIGIN__', url.origin);
      return new Response(text, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache', vary: 'user-agent' } });
    }

    if (pathname === '/api/vapid') {
      const userId = await resolveUser(request, url, env);
      if (!userId) return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
      return Response.json({ ok: true, publicKey: env.VAPID_PUBLIC_KEY || null });
    }

    const hub = () => env.HUB.get(env.HUB.idFromName('hub'));

    if (pathname === '/ws/executor') {
      // node token is verified inside the DO against the nodes table
      return hub().fetch(request);
    }

    // One per open terminal (the 终端 tab / a terminal-only conversation).
    // Access is decided inside the DO, per task — see core.terminalAccess.
    if (pathname === '/ws/term') {
      const userId = await resolveUser(request, url, env);
      if (!userId) return new Response('unauthorized', { status: 401 });
      // Authorized once by the Hub; then, if the node can, the stream itself
      // goes through a relay DO near the node (term-relay.mjs) instead of
      // the Hub — measured ~500ms per keystroke from Asia via the Hub.
      // Anything else (refused, an older node) takes the Hub path, which
      // also reports the refusal to the browser.
      const taskId = url.searchParams.get('task') || '';
      let auth = { relay: false };
      try {
        const r = await hub().fetch(new Request(`${url.origin}/internal/term-auth?task=${encodeURIComponent(taskId)}`, { headers: { 'x-agenthub-user': userId } }));
        auth = await r.json();
      } catch { /* fall back to the Hub path */ }
      if (!auth.relay) return hub().fetch(withUser(request, userId));
      const relay = env.TERM_RELAY.get(env.TERM_RELAY.idFromName(taskId), auth.locationHint ? { locationHint: auth.locationHint } : undefined);
      const headers = new Headers(request.headers);
      headers.set('x-term-role', 'browser');
      headers.set('x-term-meta', JSON.stringify({ taskId, nodeId: auth.nodeId, cwd: auth.cwd ?? null }));
      return relay.fetch(new Request(request, { headers }));
    }

    // The node's own connection for one terminal (it opens it on a
    // term_attach with relay:true). Same token check as /ws/executor, plus:
    // the terminal's conversation must be on this node.
    if (pathname === '/ws/term-node') {
      const nodeId = url.searchParams.get('node') || '';
      const token = url.searchParams.get('token') || '';
      const taskId = url.searchParams.get('task') || '';
      const node = await env.DB.prepare('SELECT token_hash FROM nodes WHERE id = ?').bind(nodeId).first();
      if (!node || node.token_hash !== await sha256Hex(token)) return new Response('unauthorized node', { status: 401 });
      const task = await env.DB.prepare('SELECT node_id FROM tasks WHERE id = ?').bind(taskId).first();
      if (!task || task.node_id !== nodeId) return new Response('not this node\'s terminal', { status: 403 });
      const hint = locationHintFor(request.cf);
      const relay = env.TERM_RELAY.get(env.TERM_RELAY.idFromName(taskId), hint ? { locationHint: hint } : undefined);
      const headers = new Headers(request.headers);
      headers.set('x-term-role', 'node');
      headers.set('x-term-meta', JSON.stringify({ taskId, nodeId }));
      return relay.fetch(new Request(request, { headers }));
    }

    if (pathname === '/api/vscode/open' && request.method === 'POST') {
      return openVscode(request, env, url).catch(e => Response.json({ ok: false, error: `VS Code: ${e?.message || e}` }, { status: 500 }));
    }
    // The node's tunnel for its 「VS Code」 (it opens it on vscode_connect).
    if (pathname === '/ws/vscode-node') {
      const nodeId = url.searchParams.get('node') || '';
      if (!(await nodeTokenOk(env, nodeId, url.searchParams.get('token')))) return new Response('unauthorized node', { status: 401 });
      const headers = new Headers(request.headers);
      headers.set('x-vs-role', 'node');
      return vscodeRelay(env, nodeId, locationHintFor(request.cf)).fetch(new Request(request, { headers }));
    }

    // code-server release tarballs and the pinned extensions, for nodes that
    // can't reach GitHub / Open VSX at a usable speed (mainland China).
    // Nodes only, and only those files.
    const dist = pathname.match(/^\/vscode-dist\/([A-Za-z0-9._@-]+)$/);
    if (dist && request.method === 'GET') {
      if (!(await nodeTokenOk(env, url.searchParams.get('node'), url.searchParams.get('token')))) return new Response('unauthorized node', { status: 401 });
      const source = distSource(dist[1]);
      if (!source) return new Response('not found', { status: 404 });
      return fetch(source, { cf: { cacheEverything: true, cacheTtl: 30 * 86400 } });
    }

    if (pathname === '/ws/frontend') {
      const userId = await resolveUser(request, url, env);
      if (!userId) return new Response('unauthorized', { status: 401 });
      return hub().fetch(withUser(request, userId));
    }

    // Supervisor agent. Routed by hand rather than with routeAgentRequest so
    // the Durable Object instance name is ALWAYS the authenticated user id —
    // the agents SDK's default /agents/:agent/:instance routing would let a
    // client name any instance it likes, i.e. read someone else's supervisor.
    // The client connects to this fixed path via useAgent({ basePath }).
    if (pathname === '/supervisor' || pathname.startsWith('/supervisor/')) {
      const userId = await resolveUser(request, url, env);
      if (!userId) return new Response('unauthorized', { status: 401 });
      const agent = await getAgentByName(env.SUPERVISOR, userId);
      return agent.fetch(request);
    }

    if (/^\/api\/v1(\/|$)/.test(pathname)) return openApi(request, env, url);

    if (pathname.startsWith('/api/')) {
      const userId = await resolveUser(request, url, env);
      if (!userId) {
        return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
      }
      return hub().fetch(withUser(request, userId));
    }

    return env.ASSETS.fetch(request);
  },
};
