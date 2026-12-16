// One terminal's byte stream, relayed close to the machine the shell runs
// on. The Hub DO lives wherever it was first created (measured: Denver), so
// a keystroke routed through it from Asia crossed the Pacific twice each way
// — ~500ms from key to echo. Here only the two WebSockets meet: a browser
// (or several) and the node's own connection for this terminal, both handed
// in by the worker (src/index.mjs) after it authorized them, in a DO the
// worker created with a locationHint for the node's region. Nothing here
// touches D1; the Hub is only asked to wake the node up (term-open).
//
// Wire shapes are the Hub path's own: the browser speaks {t:'in'|'resize'|
// 'kill'|'attach'}, the node speaks term_out/term_state/term_exit, and to the
// node we send term_input/term_resize/term_detach/term_kill/term_attach.

const RETRY_MS = 5000;

// Cloudflare data centers (IATA codes, as in request.cf.colo) by Durable
// Object region — the common ones; anything else falls back to the client's
// continent below.
const COLO_REGIONS = {
  apac: 'HKG SIN NRT KIX ICN TPE BKK KUL MNL SGN HAN CGK BOM DEL MAA BLR HYD CCU DAC CMB KHI ISB FUK OKA',
  oc: 'SYD MEL BNE PER ADL AKL CHC',
  wnam: 'SEA SJC LAX SFO PDX PHX LAS SLC DEN YVR SAN',
  enam: 'IAD EWR JFK ATL ORD DFW IAH MIA BOS CLT MSP DTW PHL YYZ YUL MCI',
  weur: 'AMS LHR FRA CDG MAD MRS BRU DUB ZRH MXP MAN LIS BCN MUC DUS HAM CPH ARN OSL',
  eeur: 'WAW PRG VIE BUD OTP SOF HEL ATH IST KBP RIX VNO TLL',
  sam: 'GRU GIG EZE SCL BOG LIM',
  afr: 'JNB CPT NBO LOS CAI',
  me: 'DXB DOH BAH TLV RUH JED KWI MCT AMM',
};
const REGION_BY_COLO = new Map(Object.entries(COLO_REGIONS).flatMap(([r, list]) => list.split(' ').map(c => [c, r])));

// request.cf → Durable Object location hint. The data center the node's
// traffic actually enters Cloudflare at wins over where its IP is: found
// live, mainland-China nodes geolocate to Asia but connect through Seattle,
// and a relay put "in Asia" for them would add a Pacific round trip.
export function locationHintFor(cf) {
  const byColo = REGION_BY_COLO.get(String(cf?.colo || '').toUpperCase());
  if (byColo) return byColo;
  switch (cf?.continent) {
    case 'AS': return 'apac';
    case 'OC': return 'oc';
    case 'EU': return 'weur';
    case 'SA': return 'sam';
    case 'AF': return 'afr';
    case 'NA': return Number(cf.longitude) < -100 ? 'wnam' : 'enam';
    default: return null;
  }
}

const clamp = (n, lo, hi, dflt) => Math.max(lo, Math.min(Number(n) || dflt, hi));

export class TermRelay {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  nodeSocket() { return this.state.getWebSockets('node')[0] || null; }
  browsers() { return this.state.getWebSockets('b'); }

  toNode(msg) {
    const node = this.nodeSocket();
    if (!node) return false;
    try { node.send(JSON.stringify(msg)); return true; } catch { return false; }
  }

  toBrowsers(data) {
    for (const s of this.browsers()) { try { s.send(data); } catch { /* closing */ } }
  }

  async fetch(request) {
    if (request.headers.get('upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const role = request.headers.get('x-term-role');
    const meta = JSON.parse(request.headers.get('x-term-meta') || '{}');
    const pair = new WebSocketPair();
    if (role === 'node') {
      // One live node connection per terminal; a reconnect replaces it.
      for (const s of this.state.getWebSockets('node')) { try { s.close(4000, 'replaced'); } catch { /* gone */ } }
      this.state.acceptWebSocket(pair[1], ['node']);
      pair[1].serializeAttachment({ role: 'node' });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (role !== 'browser' || !meta.taskId || !meta.nodeId) return new Response('bad relay request', { status: 400 });
    const url = new URL(request.url);
    const cols = clamp(url.searchParams.get('cols'), 10, 500, 80);
    const rows = clamp(url.searchParams.get('rows'), 4, 300, 24);
    const info = { taskId: meta.taskId, nodeId: meta.nodeId, cwd: meta.cwd ?? null, cols, rows };
    this.state.acceptWebSocket(pair[1], ['b']);
    pair[1].serializeAttachment({ role: 'b' });
    await this.state.storage.put('info', info);
    // Node already streaming: just have it resend the screen for this viewer.
    if (!this.toNode({ t: 'term_attach', cwd: info.cwd, cols, rows })) await this.wakeNode(info);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  // Ask the Hub to tell the node (over its main connection) to open its
  // relay connection for this terminal. Retried while viewers wait — the
  // node may be offline, restarting, or reconnecting.
  async wakeNode(info) {
    info ??= await this.state.storage.get('info');
    if (!info) return;
    let sent = false;
    try {
      const hub = this.env.HUB.get(this.env.HUB.idFromName('hub'));
      const r = await hub.fetch('https://hub.internal/internal/term-open', { method: 'POST', body: JSON.stringify(info) });
      sent = !!(await r.json()).sent;
    } catch { /* hub unreachable: treat as offline */ }
    if (!sent) this.toBrowsers(JSON.stringify({ t: 'term_state', taskId: info.taskId, offline: true }));
    await this.state.storage.setAlarm(Date.now() + RETRY_MS);
  }

  async alarm() {
    if (!this.browsers().length || this.nodeSocket()) return;
    await this.wakeNode();
  }

  async webSocketMessage(ws, data) {
    const att = ws.deserializeAttachment() || {};
    if (att.role === 'node') { this.toBrowsers(typeof data === 'string' ? data : new TextDecoder().decode(data)); return; }
    let msg;
    try { msg = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)); } catch { return; }
    if (msg.t === 'in' && typeof msg.d === 'string' && msg.d.length <= 64 * 1024) {
      if (!this.toNode({ t: 'term_input', data: msg.d })) await this.wakeNode();
    } else if (msg.t === 'resize') {
      const info = (await this.state.storage.get('info')) || {};
      info.cols = clamp(msg.cols, 10, 500, 80);
      info.rows = clamp(msg.rows, 4, 300, 24);
      await this.state.storage.put('info', info);
      this.toNode({ t: 'term_resize', cols: info.cols, rows: info.rows });
    } else if (msg.t === 'kill') {
      this.toNode({ t: 'term_kill' });
    } else if (msg.t === 'attach') {
      const info = await this.state.storage.get('info');
      if (!info || !this.toNode({ t: 'term_attach', cwd: info.cwd, cols: info.cols, rows: info.rows })) await this.wakeNode(info);
    }
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment() || {};
    if (att.role === 'b') {
      // Last viewer gone: the node can stop streaming (the shell stays) and
      // drop its relay connection.
      if (!this.browsers().some(s => s !== ws)) this.toNode({ t: 'term_detach' });
    } else if (att.role === 'node' && this.browsers().length && !this.state.getWebSockets('node').some(s => s !== ws)) {
      await this.wakeNode();
    }
  }

  async webSocketError(ws) { await this.webSocketClose(ws); }
}
