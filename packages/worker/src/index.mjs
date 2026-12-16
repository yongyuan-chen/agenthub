// Worker entry: auth gate + routing. All /api and /ws traffic funnels into the
// single Hub Durable Object; everything else is served from static assets.
export { Hub } from './hub.mjs';
export { SupervisorAgent } from './supervisor.mjs';
import { getAgentByName } from 'agents';
import * as accounts from './accounts.mjs';
import * as nodeAuth from './node-auth.mjs';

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
  return new Request(request, { headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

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
      return hub().fetch(withUser(request, userId));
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
