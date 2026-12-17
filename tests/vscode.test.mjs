import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { encodeFrame, decodeFrame, forwardableHeaders } from '../packages/shared/vscode-tunnel.mjs';
import { VscodeLink, UpstreamWs, codeServerPlatform, tarballName } from '../packages/executor/src/vscode.mjs';
import { VscodeRelay, cookieValue } from '../packages/worker/src/vscode-relay.mjs';

test('vscode tunnel: frames round-trip header and payload', () => {
  const f = decodeFrame(encodeFrame({ t: 'data', id: 'x1' }, new Uint8Array([1, 2, 255])));
  assert.deepEqual(f.h, { t: 'data', id: 'x1' });
  assert.deepEqual([...f.body], [1, 2, 255]);
  assert.equal(decodeFrame(encodeFrame({ t: 'end', id: 'x' })).body.length, 0);
  assert.equal(decodeFrame(new Uint8Array([0, 0, 0, 9, 1])), null, 'truncated');
  assert.deepEqual(forwardableHeaders([['Host', 'a'], ['Connection', 'Upgrade'], ['cf-ray', '1'], ['Cookie', 'c=1']]), { host: 'a', cookie: 'c=1' });
});

test('vscode: platform mapping and tarball names', () => {
  assert.equal(codeServerPlatform('linux', 'x64'), 'linux-amd64');
  assert.equal(codeServerPlatform('darwin', 'arm64'), 'macos-arm64');
  assert.equal(codeServerPlatform('win32', 'x64'), null);
  assert.equal(tarballName('4.151.0', 'linux-arm64'), 'code-server-4.151.0-linux-arm64.tar.gz');
  assert.equal(cookieValue('a=1; ahvs=abc; b=2', 'ahvs'), 'abc');
  assert.equal(cookieValue('xahvs=1', 'ahvs'), '');
});

// A stand-in code-server on a unix socket: HTTP echo + a WebSocket echo.
async function fakeCodeServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ahvs-'));
  const sock = path.join(dir, 's.sock');
  const seen = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (req.url.startsWith('/big')) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(Buffer.alloc(700_000, 7)); return; }
      res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': ['k1=v1', 'k2=v2'] });
      res.end(`${req.method} ${req.url} ${Buffer.concat(chunks).toString()}`);
    });
  });
  srv.on('upgrade', (req, socket, head) => {
    seen.push({ upgrade: req.url, headers: req.headers });
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    // Server side of the echo: UpstreamWs parses masked frames fine and its
    // (masked) replies parse just as well on the client side.
    const ws = new UpstreamWs(socket, head, { onMessage: (d, bin) => ws.send(bin ? d : `echo:${d}`, bin), onClose: () => {} });
  });
  await new Promise(r => srv.listen(sock, r));
  return { sock, seen, close: () => { srv.close(); srv.closeAllConnections?.(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

// The relay DO with fake state, wired to a VscodeLink through an in-memory
// "WebSocket" pair.
function wire(cs, { resolveTaskDir = () => null } = {}) {
  const sockets = [];
  const store = new Map();
  const state = {
    getWebSockets: (tag) => sockets.filter(s => (tag === undefined || s.tags.includes(tag)) && !s.closed),
    acceptWebSocket: () => {},
    storage: { get: async k => store.get(k), put: async (k, v) => store.set(k, v), delete: async k => store.delete(k) },
  };
  let linkWs;
  const env = { HUB: { idFromName: () => 'hub', get: () => ({ fetch: async () => { linkWs = null; link.connect(); linkWs.onopen(); for (const fn of relay.nodeWaiters) fn(); return Response.json({ sent: true }); } }) } };
  const relay = new VscodeRelay(state, env);
  const nodeSock = { tags: ['node'], closed: false, deserializeAttachment: () => ({ role: 'node' }), send(d) { setImmediate(() => linkWs.onmessage({ data: d })); } };
  const link = new VscodeLink({
    config: { cloudUrl: 'https://hub.example', nodeId: 'n1', nodeToken: 't' },
    codeServer: { state: 'ready', socketPath: cs.sock, ensure: async () => {}, stop() {} },
    resolveTaskDir,
    makeSocket: (url) => {
      linkWs = { url, bufferedAmount: 0, send(d) { if (typeof d !== 'string') setImmediate(() => relay.webSocketMessage(nodeSock, d)); }, close() {} };
      sockets.push(nodeSock);
      return linkWs;
    },
  });
  const browserSock = (id) => { const s = { tags: [`w:${id}`], sent: [], closed: false, deserializeAttachment: () => ({ role: 'b', id }), send(d) { this.sent.push(d); }, close(code) { this.closed = code; } }; sockets.push(s); return s; };
  return { relay, link, store, browserSock, state };
}

const browserReq = (url, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set('x-vs-role', 'browser');
  return new Request(url, { ...init, headers });
};

test('vscode relay: ticket → cookie → landing in the task dir; no cookie, no entry', async () => {
  const cs = await fakeCodeServer();
  const w = wire(cs, { resolveTaskDir: (id) => id === 'task1' ? os.tmpdir() : null });
  try {
    await w.relay.fetch(new Request('https://relay/ticket', { method: 'POST', headers: { 'x-vs-role': 'ticket' }, body: JSON.stringify({ ticket: 'TK', userId: 'u1', nodeId: 'n1', taskId: 'task1', cwd: '' }) }));
    const noCookie = await w.relay.fetch(browserReq('https://vs.x/n/n1/'));
    assert.equal(noCookie.status, 401);
    const wrongNode = await w.relay.fetch(browserReq('https://vs.x/n/n2/?tkt=TK'));
    assert.equal(wrongNode.status, 401, 'ticket is for n1 only — and now spent');
    await w.relay.fetch(new Request('https://relay/ticket', { method: 'POST', headers: { 'x-vs-role': 'ticket' }, body: JSON.stringify({ ticket: 'TK2', userId: 'u1', nodeId: 'n1', taskId: 'task1', cwd: '' }) }));
    const land = await w.relay.fetch(browserReq('https://vs.x/n/n1/?tkt=TK2'));
    assert.equal(land.status, 302);
    const cookie = land.headers.get('set-cookie');
    assert.match(cookie, /^ahvs=[0-9a-f]{32}; Path=\/n\/n1\/; .*HttpOnly; Secure; SameSite=Lax/);
    assert.equal(land.headers.get('location'), '/n/n1/?ahtask=task1');
    const again = await w.relay.fetch(browserReq('https://vs.x/n/n1/?tkt=TK2'));
    assert.equal(again.status, 401, 'one-time');
    const sid = cookie.split(';')[0];
    // The landing URL goes through the tunnel; the node redirects to the folder.
    const r = await w.relay.fetch(browserReq('https://vs.x/n/n1/?ahtask=task1', { headers: { cookie: sid } }));
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), `./?folder=${encodeURIComponent(os.tmpdir())}`);
  } finally { w.link.stop(); cs.close(); }
});

test('vscode relay: HTTP requests (with bodies, cookies, big responses) and WebSockets through the tunnel', async () => {
  const cs = await fakeCodeServer();
  const w = wire(cs);
  try {
    w.store.set('s:abc', { userId: 'u1', exp: Date.now() + 60_000 });
    const get = await w.relay.fetch(browserReq('https://vs.x/n/n1/stable-1/x?y=1', { headers: { cookie: 'ahvs=abc; other=1', origin: 'https://vs.x' } }));
    assert.equal(get.status, 200);
    assert.equal(await get.text(), 'GET /stable-1/x?y=1 ');
    assert.deepEqual(get.headers.getSetCookie(), ['k1=v1', 'k2=v2']);
    const seen = cs.seen.at(-1);
    assert.equal(seen.headers.cookie, 'other=1', 'our session cookie stays with the relay');
    assert.equal(seen.headers.host, 'vs.x', 'code-server compares Origin with Host');
    assert.equal(seen.headers.origin, 'https://vs.x');

    const post = await w.relay.fetch(browserReq('https://vs.x/n/n1/api', { method: 'POST', body: 'hello body', headers: { cookie: 'ahvs=abc' } }));
    assert.equal(await post.text(), 'POST /api hello body');

    const big = await w.relay.fetch(browserReq('https://vs.x/n/n1/big', { headers: { cookie: 'ahvs=abc' } }));
    const buf = new Uint8Array(await big.arrayBuffer());
    assert.equal(buf.length, 700_000);
    assert.ok(buf.every(b => b === 7));

    // WebSocket: drive the relay's side by hand (Node can't build a 101
    // Response), the node side for real.
    const id = 'ws1';
    const opened = new Promise(r => w.relay.wsWaiters.set(id, r));
    w.relay.toNode({ t: 'wo', id, p: '/stable-1?reconnectionToken=r', h: { host: 'vs.x', origin: 'https://vs.x' } });
    assert.deepEqual(await opened, { ok: true, proto: '' });
    assert.equal(cs.seen.at(-1).upgrade, '/stable-1?reconnectionToken=r');
    const b = w.browserSock(id);
    await w.relay.webSocketMessage(b, 'hi');
    await w.relay.webSocketMessage(b, new Uint8Array([1, 2, 3]).buffer);
    const big2 = 'z'.repeat(70_000);
    await w.relay.webSocketMessage(b, big2);
    for (let i = 0; i < 100 && b.sent.length < 3; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(b.sent[0], 'echo:hi');
    assert.deepEqual([...new Uint8Array(b.sent[1])], [1, 2, 3]);
    assert.equal(b.sent[2], `echo:${big2}`);
    // Browser closes: upstream closes.
    b.closed = true;
    await w.relay.webSocketClose(b, 1000, 'bye');
    for (let i = 0; i < 50 && w.link.streams.size; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(w.link.streams.size, 0);
  } finally { w.link.stop(); cs.close(); }
});

test('vscode: side-bar agents switch between the node\'s own config and an AgentHub relay', async () => {
  const { CodeServer, parseJsonc } = await import('../packages/executor/src/vscode.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ahvs-cfg-'));
  try {
    const cs = new CodeServer({ config: { workRoot: '/w' }, home });
    const file = path.join(home, 'user-data', 'User', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // The user's own settings, comments and all, survive.
    fs.writeFileSync(file, '{\n  // mine\n  "editor.fontSize": 15,\n  "terminal.integrated.env.linux": {"FOO": "1"},\n  "terminal.integrated.env.osx": {"FOO": "1"},\n}\n');
    cs.applyAgentConfig({ claude: { baseUrl: 'https://relay.x', apiKey: "k'1", model: 'opus' }, codex: { baseUrl: 'https://cx.x/v1', apiKey: 'ck', model: 'gpt-5.6' } });
    let s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(s['editor.fontSize'], 15);
    const env = Object.fromEntries(s['claudeCode.environmentVariables'].map(e => [e.name, e.value]));
    assert.equal(env.ANTHROPIC_BASE_URL, 'https://relay.x');
    assert.equal(env.ANTHROPIC_API_KEY, "k'1");
    assert.equal(env.ANTHROPIC_MODEL, 'opus');
    assert.equal(env.CLAUDE_CONFIG_DIR, '/w/claude-config');
    assert.equal(s['claudeCode.disableLoginPrompt'], true);
    const wrapper = s['chatgpt.cliExecutable'];
    assert.equal(wrapper, path.join(home, 'codex-relay'));
    assert.match(fs.readFileSync(path.join(home, 'codex-home', 'config.toml'), 'utf8'), /model_provider = "agenthub"[\s\S]*base_url = "https:\/\/cx.x\/v1"[\s\S]*env_key = "AGENTHUB_RELAY_KEY"/);
    const term = s[process.platform === 'darwin' ? 'terminal.integrated.env.osx' : 'terminal.integrated.env.linux'];
    assert.equal(term.FOO, '1');
    assert.equal(term.AGENTHUB_RELAY_KEY, 'ck');
    assert.equal(term.ANTHROPIC_BASE_URL, 'https://relay.x');
    // The wrapper hands the relay home and key to whatever codex it runs.
    fs.mkdirSync(path.join(home, 'extensions', 'openai.chatgpt-1', 'bin', 'x'), { recursive: true });
    const fake = path.join(home, 'extensions', 'openai.chatgpt-1', 'bin', 'x', 'codex');
    fs.writeFileSync(fake, '#!/bin/sh\necho "$CODEX_HOME|$AGENTHUB_RELAY_KEY|$1"\n', { mode: 0o755 });
    const { execFileSync } = await import('node:child_process');
    assert.equal(execFileSync(wrapper, ['app-server']).toString().trim(), `${path.join(home, 'codex-home')}|ck|app-server`);

    // Back to the node's own config: everything AgentHub put there goes.
    cs.applyAgentConfig({ claude: null, codex: null });
    s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(s['claudeCode.environmentVariables'], undefined);
    assert.equal(s['chatgpt.cliExecutable'], undefined);
    assert.deepEqual(s[process.platform === 'darwin' ? 'terminal.integrated.env.osx' : 'terminal.integrated.env.linux'], { FOO: '1' });
    assert.equal(fs.existsSync(wrapper), false);
    assert.deepEqual(parseJsonc('{"a": "x // not a comment", /* c */ "b": [1,],}'), { a: 'x // not a comment', b: [1] });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('vscode: dist proxy serves only the pinned files', async () => {
  const { distSource, VSCODE_EXTENSIONS } = await import('../packages/shared/vscode-tunnel.mjs');
  assert.equal(distSource('code-server-4.151.0-linux-amd64.tar.gz'), 'https://github.com/coder/code-server/releases/download/v4.151.0/code-server-4.151.0-linux-amd64.tar.gz');
  const cc = VSCODE_EXTENSIONS[0];
  assert.equal(distSource(`Anthropic.claude-code-${cc.version}@linux-x64.vsix`), `https://open-vsx.org/api/Anthropic/claude-code/linux-x64/${cc.version}/file/Anthropic.claude-code-${cc.version}@linux-x64.vsix`);
  assert.equal(distSource('Anthropic.claude-code-0.0.1@linux-x64.vsix'), null);
  assert.equal(distSource('evil.tar.gz'), null);
});

test('vscode link: a connect request replaces a socket that died without saying so', () => {
  const made = [];
  const link = new VscodeLink({
    config: { cloudUrl: 'https://hub.example', nodeId: 'n1', nodeToken: 't' },
    codeServer: { state: 'ready', ensure: async () => {}, stop() {} },
    makeSocket: (url) => { const s = { url, closed: false, send() {}, close() { this.closed = true; } }; made.push(s); return s; },
  });
  link.connect();
  link.connect();
  assert.equal(made.length, 1, 'still connecting: left alone');
  made[0].onopen();
  link.streams.set('x', { kind: 'http', req: null, res: null });
  // The relay asks again: it has no connection from us, so ours is dead.
  link.connect();
  assert.equal(made.length, 2);
  assert.equal(made[0].closed, true);
  assert.equal(link.streams.size, 0, 'streams on the dead socket are dropped');
  made[0].onclose?.();
  assert.equal(link.ws, made[1], 'a late close from the old socket changes nothing');
  link.stop();
});
