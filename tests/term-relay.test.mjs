import test from 'node:test';
import assert from 'node:assert/strict';
import { locationHintFor, TermRelay } from '../packages/worker/src/term-relay.mjs';
import { CloudLink } from '../packages/executor/src/cloudlink.mjs';

test('locationHintFor: the node region picks the relay DO placement', () => {
  assert.equal(locationHintFor({ continent: 'AS' }), 'apac');
  assert.equal(locationHintFor({ continent: 'EU' }), 'weur');
  assert.equal(locationHintFor({ continent: 'NA', longitude: '-122.4' }), 'wnam');
  assert.equal(locationHintFor({ continent: 'NA', longitude: '-74' }), 'enam');
  assert.equal(locationHintFor({ continent: 'T1' }), null);
  assert.equal(locationHintFor(undefined), null);
  // The entry data center wins over IP location: a mainland-China node
  // whose traffic enters at Seattle gets its relay on the US west coast.
  assert.equal(locationHintFor({ colo: 'SEA', continent: 'AS' }), 'wnam');
  assert.equal(locationHintFor({ colo: 'HKG', continent: 'AS' }), 'apac');
  assert.equal(locationHintFor({ colo: 'ZZZ', continent: 'EU' }), 'weur', 'unknown colo: continent');
});

test('executor: a relay term_attach opens its own socket, streams that terminal over it, and drops it on detach', async () => {
  const calls = [];
  let termSend;
  const Orig = CloudLink.TerminalManager;
  CloudLink.TerminalManager = class { constructor(send) { termSend = send; } attach(m) { calls.push(['attach', m]); } input(m) { calls.push(['input', m]); } resize(m) { calls.push(['resize', m]); } detach(m) { calls.push(['detach', m]); } kill(m) { calls.push(['kill', m]); } shutdown() {} };
  try {
    const sockets = [];
    const makeSocket = (url) => { const s = { url, sent: [], closed: false, send(d) { this.sent.push(JSON.parse(d)); }, close() { this.closed = true; this.onclose?.(); } }; sockets.push(s); return s; };
    const link = new CloudLink({ cloudUrl: 'https://hub.example', nodeId: 'n1', nodeToken: 'tok' }, { getTask: () => null }, () => {}, makeSocket);
    await link._onCloudMessage({ t: 'term_attach', taskId: 't1', relay: true, cols: 90, rows: 30, cwd: '/w' });
    const relay = sockets.at(-1);
    assert.equal(relay.url, 'wss://hub.example/ws/term-node?node=n1&token=tok&task=t1');
    assert.equal(calls.length, 0, 'attach waits for the relay connection');
    relay.onopen();
    assert.deepEqual(calls.shift(), ['attach', { t: 'term_attach', taskId: 't1', relay: true, cols: 90, rows: 30, cwd: '/w' }]);
    assert.equal(termSend({ t: 'term_out', taskId: 't1', data: 'aGk=' }), true);
    assert.deepEqual(relay.sent, [{ t: 'term_out', taskId: 't1', data: 'aGk=' }], 'output goes over the relay, not the Hub link');
    relay.onmessage({ data: JSON.stringify({ t: 'term_input', data: 'eA==' }) });
    assert.deepEqual(calls.shift(), ['input', { t: 'term_input', data: 'eA==', taskId: 't1' }]);
    relay.onmessage({ data: JSON.stringify({ t: 'term_detach' }) });
    assert.equal(calls.shift()[0], 'detach');
    assert.equal(relay.closed, true);
    assert.equal(termSend({ t: 'term_out', taskId: 't1', data: 'aGk=' }), false, 'no relay any more: back to the (here disconnected) Hub link');
    link.stop();
  } finally { CloudLink.TerminalManager = Orig; }
});

function fakeRelay({ hubSent = true } = {}) {
  const sockets = [];
  const store = new Map();
  let alarm = null;
  const hubCalls = [];
  const state = {
    getWebSockets: (tag) => sockets.filter(s => s.tags.includes(tag) && !s.closed),
    storage: { get: async k => store.get(k), put: async (k, v) => store.set(k, v), setAlarm: async t => { alarm = t; } },
  };
  const env = { HUB: { idFromName: () => 'hub', get: () => ({ fetch: async (url, init) => { hubCalls.push(JSON.parse(init.body)); return Response.json({ sent: hubSent }); } }) } };
  const relay = new TermRelay(state, env);
  const sock = (role) => { const s = { tags: [role === 'node' ? 'node' : 'b'], sent: [], closed: false, att: { role }, send(d) { this.sent.push(typeof d === 'string' ? d : String(d)); }, deserializeAttachment() { return this.att; } }; sockets.push(s); return s; };
  return { relay, sock, store, hubCalls, alarm: () => alarm };
}

test('relay DO: keystrokes to the node, output to every viewer, node woken through the Hub when absent, detach when the last viewer leaves', async () => {
  const f = fakeRelay();
  f.store.set('info', { taskId: 't1', nodeId: 'n1', cwd: null, cols: 80, rows: 24 });
  const b1 = f.sock('b'), b2 = f.sock('b');
  // No node connection yet: typing asks the Hub to wake the node.
  await f.relay.webSocketMessage(b1, JSON.stringify({ t: 'in', d: 'YQ==' }));
  assert.deepEqual(f.hubCalls, [{ taskId: 't1', nodeId: 'n1', cwd: null, cols: 80, rows: 24 }]);
  assert.ok(f.alarm(), 'keeps retrying while viewers wait');
  const node = f.sock('node');
  await f.relay.webSocketMessage(b1, JSON.stringify({ t: 'in', d: 'YQ==' }));
  assert.deepEqual(JSON.parse(node.sent.at(-1)), { t: 'term_input', data: 'YQ==' });
  await f.relay.webSocketMessage(b2, JSON.stringify({ t: 'resize', cols: 120, rows: 40 }));
  assert.deepEqual(JSON.parse(node.sent.at(-1)), { t: 'term_resize', cols: 120, rows: 40 });
  assert.equal(f.store.get('info').cols, 120, 'new size remembered for the next attach');
  await f.relay.webSocketMessage(node, JSON.stringify({ t: 'term_out', taskId: 't1', data: 'aGk=' }));
  assert.equal(b1.sent.at(-1), b2.sent.at(-1));
  assert.deepEqual(JSON.parse(b1.sent.at(-1)), { t: 'term_out', taskId: 't1', data: 'aGk=' });
  b1.closed = true; await f.relay.webSocketClose(b1);
  assert.notEqual(JSON.parse(node.sent.at(-1)).t, 'term_detach', 'one viewer still there');
  b2.closed = true; await f.relay.webSocketClose(b2);
  assert.deepEqual(JSON.parse(node.sent.at(-1)), { t: 'term_detach' });
});

test('relay DO: an offline node is reported to the viewer and retried by alarm', async () => {
  const f = fakeRelay({ hubSent: false });
  f.store.set('info', { taskId: 't1', nodeId: 'n1', cwd: null, cols: 80, rows: 24 });
  const b = f.sock('b');
  await f.relay.webSocketMessage(b, JSON.stringify({ t: 'attach' }));
  assert.deepEqual(JSON.parse(b.sent.at(-1)), { t: 'term_state', taskId: 't1', offline: true });
  await f.relay.alarm();
  assert.equal(f.hubCalls.length, 2, 'alarm asks again while someone is waiting');
  b.closed = true;
  await f.relay.alarm();
  assert.equal(f.hubCalls.length, 2, 'and stops once nobody is');
});
