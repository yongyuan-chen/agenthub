// Wire format of the VS Code tunnel: the node's single WebSocket to its
// VscodeRelay DO (worker/src/vscode-relay.mjs) multiplexes every HTTP request
// and WebSocket the browser's code-server tab makes. Each message is one
// binary frame:
//
//   [u32 big-endian header length][header JSON][payload bytes]
//
// Header `t` (relay → node):
//   req  {id, m, p, h}        start an HTTP request (method, path+query, headers)
//   body {id}                 request body chunk (payload)
//   end  {id}                 request body complete
//   abort {id}                browser went away; drop the request
//   wo   {id, p, h}           open a WebSocket to code-server
//   wm   {id, b}              WebSocket message (b: 1 = binary, else text)
//   wc   {id, code, reason}   WebSocket closed by the browser
// Header `t` (node → relay):
//   res  {id, s, h}           response head (status, headers)
//   data {id}                 response body chunk (payload)
//   end  {id}                 response complete
//   err  {id, msg}            request failed before a response head
//   wr   {id, proto}          WebSocket accepted upstream
//   wm   {id, b} / wc {id, code, reason}   as above, the other way
// The text frame 'ping' (node → relay) is answered 'pong' by the runtime
// without waking the DO; it keeps idle connections from being reaped.

const enc = new TextEncoder();
const dec = new TextDecoder();

export const CHUNK = 256 * 1024;

export function encodeFrame(header, payload) {
  const h = enc.encode(JSON.stringify(header));
  const body = payload == null ? new Uint8Array(0)
    : typeof payload === 'string' ? enc.encode(payload)
    : payload instanceof Uint8Array ? payload
    : new Uint8Array(payload);
  const out = new Uint8Array(4 + h.length + body.length);
  new DataView(out.buffer).setUint32(0, h.length);
  out.set(h, 4);
  out.set(body, 4 + h.length);
  return out;
}

export function decodeFrame(data) {
  const buf = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (buf.length < 4) return null;
  const n = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(0);
  if (4 + n > buf.length) return null;
  let header;
  try { header = JSON.parse(dec.decode(buf.subarray(4, 4 + n))); } catch { return null; }
  return { h: header, body: buf.subarray(4 + n) };
}

// Request headers never worth forwarding to code-server: hop-by-hop ones,
// and Cloudflare's own.
export function forwardableHeaders(entries) {
  const out = {};
  for (const [k0, v] of entries) {
    const k = k0.toLowerCase();
    if (HOP.has(k) || k.startsWith('cf-') || k.startsWith('x-vs-')) continue;
    out[k] = v;
  }
  return out;
}
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer',
  'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-accept', 'content-length']);

export const tarballName = (version, plat) => `code-server-${version}-${plat}.tar.gz`;
