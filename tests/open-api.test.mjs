import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeD1 } from './d1-shim.mjs';
import * as core from '../packages/worker/src/hub-core.mjs';
import * as apiKeys from '../packages/worker/src/api-keys.mjs';
import * as nodeAuth from '../packages/worker/src/node-auth.mjs';
import * as openApi from '../packages/worker/src/open-api.mjs';
import { aiGuide } from '../packages/worker/src/ai-guide.mjs';
import { EXECUTOR_FEATURES, PROTOCOL_VERSION } from '../packages/shared/protocol.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = path.join(here, '../packages/worker/schema.sql');
const run = (db, sql, ...args) => db.prepare(sql).bind(...args).run();

async function setup() {
  const db = makeD1(SCHEMA);
  const sent = [];
  for (const [id, name] of [['u1', 'alice'], ['u2', 'bob']]) {
    await run(db, 'INSERT INTO users (id, username, password_hash, is_admin, created_at) VALUES (?, ?, ?, 1, 1)', id, name, 'x');
  }
  const ctxFor = (userId) => (teamId) => ({
    db, userId, teamId: teamId ?? null, now: () => Date.now(), broadcast() {}, push() {},
    sendToNode: (nodeId, msg) => { sent.push({ nodeId, ...msg }); return true; },
  });
  const addNode = async (id, owner, name = null) => {
    await run(db, "INSERT INTO nodes (id, name, token_hash, owner_user_id, labels, status, created_at) VALUES (?, ?, 'h', ?, '[]', 'offline', 1)", id, name, owner);
    await core.handleHello(ctxFor(owner)(), id, { t: 'hello', nodeId: id, protocolVersion: PROTOCOL_VERSION, backends: ['claude'], features: EXECUTOR_FEATURES, tasks: [] });
  };
  const as = (userId, scope = 'manage') => (method, p, body, opts = {}) => {
    const [pathname, query] = p.split('?');
    return openApi.handle({ ctxFor: ctxFor(userId), key: { id: 'k', scope, userId }, origin: 'https://hub.test', ...opts },
      method, `/api/v1/${pathname}`, method === 'GET' ? Object.fromEntries(new URLSearchParams(query)) : body);
  };
  const addTask = async (id, owner, over = {}) => {
    const t = { title: id, status: 'review', node_id: 'n1', pending_request: null, ...over };
    await run(db, 'INSERT INTO tasks (id, title, spec, node_id, owner_user_id, status, pending_request, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)',
      id, t.title, 'spec', t.node_id, owner, t.status, t.pending_request);
  };
  const addMsg = (task, seq, role, content) => run(db, 'INSERT INTO messages (task_id, seq, role, content, created_at) VALUES (?, ?, ?, ?, 1)', task, seq, role, JSON.stringify(content));
  return { db, sent, addNode, addTask, addMsg, as, ctxFor };
}

test('api keys: shown once, stored hashed, own keys only, stop on expiry / disable / delete', async () => {
  const { db } = await setup();
  const now = 1_000_000;
  assert.equal((await apiKeys.create(db, 'u1', { name: '', scope: 'read', days: 7 }, now)).status, 400);
  assert.equal((await apiKeys.create(db, 'u1', { name: 'x', scope: 'admin', days: 7 }, now)).status, 400);
  assert.equal((await apiKeys.create(db, 'u1', { name: 'x', scope: 'read', days: 5000 }, now)).status, 400);
  assert.equal((await apiKeys.create(db, 'u1', { name: 'x', scope: 'read' }, now)).status, 400, 'forever has to be asked for');
  const { body: { key, info } } = await apiKeys.create(db, 'u1', { name: '给 Claude', scope: 'manage', days: 7 }, now);
  assert.match(key, /^ahk_[0-9a-f]{64}$/);
  const listed = (await apiKeys.list(db, 'u1')).body.keys;
  assert.equal(listed.length, 1);
  assert.ok(!JSON.stringify(listed).includes(key) && !JSON.stringify((await db.prepare('SELECT * FROM api_keys').bind().all()).results).includes(key));
  assert.deepEqual((await apiKeys.list(db, 'u2')).body.keys, []);

  assert.deepEqual(await apiKeys.resolve(db, key, now), { id: info.id, userId: 'u1', scope: 'manage' });
  assert.equal((await apiKeys.list(db, 'u1')).body.keys[0].lastUsedAt, now);
  assert.equal(await apiKeys.resolve(db, `${key}0`, now), null);
  assert.equal(await apiKeys.resolve(db, key, now + 8 * 86400_000), null);
  await run(db, "UPDATE users SET disabled = 1 WHERE id = 'u1'");
  assert.equal(await apiKeys.resolve(db, key, now), null);
  await run(db, "UPDATE users SET disabled = 0 WHERE id = 'u1'");
  assert.equal((await apiKeys.remove(db, 'u2', info.id)).status, 404);
  assert.equal((await apiKeys.remove(db, 'u1', info.id)).status, 200);
  assert.equal(await apiKeys.resolve(db, key, now), null);
});

test('open api: only listed operations exist, a read key changes nothing, and no secret comes out', async () => {
  const { as, db, addNode, addTask, sent } = await setup();
  await addNode('n1', 'u1');
  await addTask('T1', 'u1');
  await run(db, "INSERT INTO model_profiles (id, owner_user_id, name, base_url, api_key, model, is_default, created_at) VALUES ('p1','u1','relay','https://relay.secret','sk-secret','m',1,1)");
  const me = as('u1');
  for (const p of ['settings', 'model-profiles', 'api-keys', 'admin/users', 'admin/overview', 'nodes/n1/file', 'nodes/n1/cli-login', '', 'tasks']) {
    assert.equal((await me('GET', p)).status, 404, p);
  }
  assert.equal((await me('POST', 'me', {})).status, 405);
  const models = await me('GET', 'models');
  assert.deepEqual(models.body.models, [{ id: 'p1', name: 'relay', model: 'm', cli: 'claude', default: true }]);

  const ro = as('u1', 'read');
  sent.length = 0;
  assert.equal((await ro('GET', 'conversations')).body.conversations.length, 1);
  for (const [m, p, b] of [['POST', 'conversations', { message: 'x', node: 'n1' }], ['POST', 'conversations/T1/messages', { text: 'x' }],
    ['POST', 'conversations/T1/stop', {}], ['POST', 'conversations/T1/archive', {}], ['POST', 'projects', { name: 'x' }], ['POST', 'nodes/n1/rename', { name: 'x' }]]) {
    assert.equal((await ro(m, p, b)).status, 403, p);
  }
  assert.equal(sent.length, 0);
});

test('open api: another account sees and touches only what is shared with it', async () => {
  const { as, addNode, addTask } = await setup();
  await addNode('n1', 'u1', '训练机');
  await addTask('T1', 'u1');
  const [alice, bob] = [as('u1'), as('u2')];
  assert.deepEqual((await bob('GET', 'conversations')).body.conversations, []);
  assert.deepEqual((await bob('GET', 'nodes')).body.nodes, []);
  for (const p of ['conversations/T1', 'conversations/T1/messages', 'conversations/T1/wait?timeout=0']) assert.equal((await bob('GET', p)).status, 404);
  assert.equal((await bob('POST', 'conversations/T1/messages', { text: 'hi' })).status, 404);
  const { project } = (await alice('POST', 'projects', { name: 'Lab' })).body;
  assert.equal((await bob('GET', 'conversations?project=Lab')).status, 404);
  assert.equal((await alice('POST', `projects/Lab/conversations/T1`, {})).status, 200);
  assert.equal((await alice('POST', `projects/lab/nodes/${'训练机'}`, {})).status, 200);
  assert.equal((await alice('GET', 'conversations?project=personal')).body.conversations.length, 0);
  assert.deepEqual((await alice('GET', 'conversations?project=Lab')).body.conversations[0].projects, [project]);
});

test('open api: a project member can talk in a shared conversation but not run its lifecycle', async () => {
  const { as, addNode, addTask, db, sent } = await setup();
  await addNode('n1', 'u1');
  await addTask('T1', 'u1');
  const [alice, bob] = [as('u1'), as('u2')];
  const { project } = (await alice('POST', 'projects', { name: 'Lab' })).body;
  await alice('POST', 'projects/Lab/conversations/T1', {});
  await run(db, "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES (?, 'u2', 'member', 1)", project.id);
  assert.equal((await bob('GET', 'conversations')).body.conversations[0].mine, false);
  sent.length = 0;
  assert.equal((await bob('POST', 'conversations/T1/messages', { text: 'hi' })).status, 200);
  assert.equal(sent.filter(m => m.t === 'user_message').length, 1);
  assert.equal((await bob('POST', 'conversations/T1/archive', {})).status, 403);
});

test('open api: start a conversation by names, then wait for the turn to end', async () => {
  const { as, addNode, addMsg, db, sent } = await setup();
  await addNode('n1', 'u1', '训练机');
  await addNode('n2', 'u1');
  const me = as('u1');
  const which = await me('POST', 'conversations', { message: 'hi' });
  assert.equal(which.status, 400);
  assert.equal(which.body.options.length, 2, 'says which machines there are');
  assert.equal((await me('POST', 'conversations', { message: 'hi', node: '训练机', permission_mode: 'yolo' })).status, 400);
  const r = await me('POST', 'conversations', { message: '跑测试\n细节', node: '训练机', dir: '/repo' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { conversation: conv, wait } = r.body;
  assert.equal(conv.title, '跑测试');
  assert.equal(conv.node_name, '训练机');
  assert.equal(conv.url, `https://hub.test/#/task/${conv.id}`);
  const start = sent.find(m => m.t === 'start_task');
  assert.equal(start.task.repoUrl, '/repo');
  assert.equal(start.nodeId, 'n1');

  const w = wait.replace('/api/v1/', '');
  assert.equal((await me('GET', `${w}&timeout=0`)).body.done, false, 'queued');
  const status = (s) => run(db, 'UPDATE tasks SET status = ? WHERE id = ?', s, conv.id);
  let polls = 0;
  const done = await me('GET', w, null, { sleep: async () => {
    polls += 1;
    if (polls === 1) { await status('running'); await addMsg(conv.id, 1, 'user', { text: '跑测试' }); }
    if (polls === 2) await addMsg(conv.id, 2, 'tool_result', { content: 'x'.repeat(500_000) });
    if (polls === 3) { await addMsg(conv.id, 3, 'assistant', { text: '全过了' }); await addMsg(conv.id, 4, 'result', {}); await status('review'); }
  } });
  assert.equal(polls, 3);
  assert.equal(done.body.done, true);
  assert.deepEqual(done.body.messages.map(m => [m.role, m.text]), [['user', '跑测试'], ['assistant', '全过了']]);

  // A follow-up: 'review' is still the previous turn until this one shows up.
  const s = await me('POST', `conversations/${conv.id}/messages`, { text: '再跑一遍' });
  const w2 = s.body.wait.replace('/api/v1/', '');
  assert.match(w2, /after=4/);
  assert.equal((await me('GET', `${w2}&timeout=0`)).body.done, false);
  await run(db, 'DELETE FROM outbound_messages');
  await addMsg(conv.id, 5, 'user', { text: '再跑一遍' });
  assert.equal((await me('GET', `${w2}&timeout=0`)).body.done, false, 'delivered, not answered');
  await addMsg(conv.id, 6, 'result', {});
  assert.equal((await me('GET', `${w2}&timeout=0`)).body.done, true);

  const tools = (await me('GET', `conversations/${conv.id}/messages?tools=1`)).body.messages.find(m => m.role === 'tool_result');
  assert.ok(tools.content.length < 2100);
  const older = (await me('GET', `conversations/${conv.id}/messages?before=5&limit=1`)).body;
  assert.deepEqual([older.messages[0].seq, older.has_more], [3, true]);
});

test('open api: decisions — high risk needs the user, questions need answers, stale requests are refused', async () => {
  const { as, addNode, addTask, sent, db } = await setup();
  await addNode('n1', 'u1');
  const me = as('u1');
  const pend = (requestId, toolName, input) => JSON.stringify({ requestId, toolName, input });
  await addTask('T1', 'u1', { status: 'waiting_human', pending_request: pend('r1', 'Bash', { command: 'rm -rf build' }) });
  const p = (await me('GET', 'conversations?status=waiting_human,failed')).body.conversations[0].pending;
  assert.equal(p.risk, 'high');
  assert.match(p.input, /rm -rf build/);
  sent.length = 0;
  const decide = (b) => me('POST', 'conversations/T1/decision', b);
  assert.equal((await decide({ request_id: 'old', behavior: 'allow' })).status, 409);
  assert.equal((await decide({ request_id: 'r1', behavior: 'allow' })).status, 409);
  assert.equal(sent.length, 0);
  const yes = await decide({ request_id: 'r1', behavior: 'allow', confirmed_by_user: true, autoApprove: 'account', forceAll: 'account' });
  assert.equal(yes.status, 200);
  const d = sent.filter(m => m.t !== 'cli_policy');
  assert.deepEqual(d.map(m => [m.t, m.requestId, m.behavior]), [['decision', 'r1', 'allow']], 'never switches approvals off');
  assert.equal((await me('GET', `${yes.body.wait.replace('/api/v1/', '')}&timeout=0`)).body.done, false, 'the answered request is not a new one');

  const q = { questions: [{ question: '哪个?', options: [{ label: 'A' }] }] };
  await run(db, 'UPDATE tasks SET pending_request = ? WHERE id = ?', pend('r2', 'AskUserQuestion', q), 'T1');
  const ask = await decide({ request_id: 'r2', behavior: 'allow' });
  assert.deepEqual([ask.status, ask.body.missing], [400, ['哪个?']]);
  sent.length = 0;
  assert.equal((await decide({ request_id: 'r2', behavior: 'allow', answers: { '哪个?': 'A' } })).status, 200);
  assert.deepEqual(sent[0].updatedInput, { ...q, answers: { '哪个?': 'A' } });
});

test('open api: connects a new machine from the link its installer printed', async () => {
  const { as, db } = await setup();
  const start = async (hostname) => (await nodeAuth.start(db, { tokenHash: 'a'.repeat(64), id: `${hostname}-admin`, hostname, user: 'admin', labels: [] }, 'https://hub.test', Date.now())).body;
  const a = await start('win-1');
  assert.ok(a.url, JSON.stringify(a));
  const me = as('u1');
  assert.equal((await as('u1', 'read')('POST', 'nodes/connect', { link: a.url })).status, 403);
  assert.equal((await me('POST', 'nodes/connect', {})).status, 400);
  assert.equal((await me('POST', 'nodes/connect', { code: 'ZZZZ-ZZZZ' })).status, 404);
  await me('POST', 'projects', { name: 'Lab' });
  assert.equal((await as('u2')('POST', 'nodes/connect', { link: a.url, project: 'Lab' })).status, 404, 'not their project');
  const r = await me('POST', 'nodes/connect', { link: a.url, project: 'Lab' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.hostname, r.body.reconnected], ['win-1', false]);
  assert.equal((await nodeAuth.status(db, a.code, Date.now())).body.nodeId, r.body.node, 'the waiting installer is let through');
  assert.deepEqual((await me('GET', 'nodes?project=Lab')).body.nodes.map(n => n.id), [r.body.node]);
  assert.equal((await me('POST', 'nodes/connect', { link: a.url })).status, 410, 'once only');
  assert.equal((await me('POST', 'nodes/connect', { code: (await start('win-2')).code })).status, 200, 'a bare code works too');
});

test('ai guide: documents every operation there is', () => {
  const guide = aiGuide('https://hub.test');
  const src = fs.readFileSync(path.join(here, '../packages/worker/src/open-api.mjs'), 'utf8');
  const patterns = [...src.matchAll(/'((?:me|projects|nodes|models|conversations)(?:\/[:\w]+)*)', '(?:read|manage)'/g)].map(m => m[1]);
  assert.ok(patterns.length > 12);
  for (const p of [...patterns, ...['stop', 'retry', 'archive', 'unarchive'].map(x => `conversations/:id/${x}`)]) assert.ok(guide.includes(`/${p}`), p);
  assert.match(guide, /https:\/\/hub\.test\/api\/v1\/me/);
});
