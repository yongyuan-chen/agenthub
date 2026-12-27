// /api/v1 — what an account API key can do. Written for another AI to drive
// (the manual it reads is ai-guide.mjs), so it is its own small surface
// rather than the board's /api with a filter on top:
//   - an operation exists here only because it is in ROUTES below; a new
//     board route never becomes reachable by key by accident;
//   - answers are trimmed for a context window (a single tool_result in the
//     log can be 600KB);
//   - names work wherever ids do, and errors say what to do next.
// Mutations go through core.api with the key owner's identity, so every
// ownership and membership rule stays in one place.
import * as core from './hub-core.mjs';
import * as nodeAuth from './node-auth.mjs';
import { classifyRisk, parsePendingRequest } from './supervisor-core.mjs';
import { ulid } from '../../shared/protocol.mjs';

const q = (db, sql, ...params) => db.prepare(sql).bind(...params);
const all = async (stmt) => { const r = await stmt.all(); return r.results ?? r; };
const ok = (body) => ({ status: 200, body: { ok: true, ...body } });
const err = (status, message, extra = {}) => ({ status, body: { ok: false, error: message, ...extra } });
class Refuse extends Error {
  constructor(status, message, extra) { super(message); this.result = err(status, message, extra); }
}

const PERMISSION_MODES = ['bypassPermissions', 'acceptEdits', 'default'];
const BUSY = new Set(['queued', 'starting', 'running']);
const TEXT_MAX = 20_000;
const TOOL_MAX = 2_000;
const WAIT_MAX_S = 50;
const WAIT_POLL_MS = 2_000;

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const clip = (s, max) => (s.length > max ? `${s.slice(0, max)}…[truncated, ${s.length} chars]` : s);
const asText = (v) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v));
const intIn = (v, def, min, max) => {
  const n = Number(v);
  return v === undefined || v === '' || !Number.isFinite(n) ? def : Math.min(Math.max(Math.trunc(n), min), max);
};

// ---------- lookups ----------

const myProjects = (c) => all(q(c.db,
  `SELECT teams.id, teams.name, team_members.role FROM team_members
   JOIN teams ON teams.id = team_members.team_id WHERE team_members.user_id = ? ORDER BY teams.name`, c.userId));

// By id, else by exact name (case-insensitive); a name two things share is
// refused with both ids rather than guessed at.
function pick(list, wanted, what) {
  const w = String(wanted);
  const byId = list.find(x => x.id === w);
  if (byId) return byId;
  const named = list.filter(x => String(x.name || '').toLowerCase() === w.toLowerCase());
  if (named.length === 1) return named[0];
  const options = (named.length ? named : list).slice(0, 50).map(x => ({ id: x.id, name: x.name || x.id }));
  throw new Refuse(named.length ? 409 : 404, named.length ? `more than one ${what} is called "${w}", use the id` : `no such ${what}: ${w}`, { options });
}

// undefined = every scope, null = personal, else a project row.
async function projectScope(c, wanted) {
  if (wanted === undefined || wanted === null || wanted === '') return undefined;
  if (wanted === 'personal') return null;
  return pick(await myProjects(c), wanted, 'project');
}

async function visibleNodes(c, scope) {
  const cols = 'nodes.id, nodes.name, nodes.owner_user_id, nodes.status, nodes.last_heartbeat_at';
  const nodes = scope
    ? await all(q(c.db, `SELECT ${cols} FROM nodes WHERE id IN (SELECT node_id FROM node_teams WHERE team_id = ?) ORDER BY id`, scope.id))
    : scope === null
      ? await all(q(c.db, `SELECT ${cols} FROM nodes WHERE owner_user_id = ? ORDER BY id`, c.userId))
      : await all(q(c.db,
          `SELECT ${cols} FROM nodes WHERE owner_user_id = ? OR id IN (SELECT node_id FROM node_teams
             WHERE team_id IN (SELECT team_id FROM team_members WHERE user_id = ?)) ORDER BY id`, c.userId, c.userId));
  await core.attachNodeCliInfo(c.ctx(), nodes);
  return nodes;
}

const VISIBLE = `(tasks.owner_user_id = ? OR tasks.id IN (SELECT task_id FROM task_teams
  WHERE team_id IN (SELECT team_id FROM team_members WHERE user_id = ?)))`;
const CONVERSATION = `SELECT tasks.*, nodes.name AS node_name, users.username AS owner_username,
    (SELECT mode FROM task_agent_modes m WHERE m.task_id = tasks.id) AS agent_mode
  FROM tasks LEFT JOIN nodes ON nodes.id = tasks.node_id LEFT JOIN users ON users.id = tasks.owner_user_id`;

async function projectsOf(c, taskIds) {
  const rows = await all(q(c.db,
    `SELECT tt.task_id, teams.id, teams.name FROM task_teams tt
     JOIN teams ON teams.id = tt.team_id JOIN team_members m ON m.team_id = tt.team_id AND m.user_id = ?
     WHERE tt.task_id IN (SELECT value FROM json_each(?))`, c.userId, JSON.stringify(taskIds)));
  const by = new Map();
  for (const r of rows) by.set(r.task_id, [...(by.get(r.task_id) || []), { id: r.id, name: r.name }]);
  return by;
}

function pendingOf(task) {
  if (task.status !== 'waiting_human') return null;
  const p = parsePendingRequest(task.pending_request);
  if (!p) return null;
  const isQuestion = p.toolName === 'AskUserQuestion';
  const risk = isQuestion ? null : classifyRisk(p);
  return {
    request_id: p.requestId, tool: p.toolName,
    ...(isQuestion ? { questions: p.input?.questions || [] } : { input: clip(asText(p.input), TEXT_MAX), risk: risk.tier, risk_reason: risk.reason }),
  };
}

const conversationOut = (c, t, projects) => ({
  id: t.id, title: t.title, status: t.status, busy: BUSY.has(t.status),
  projects: projects || [], owner: t.owner_username, mine: t.owner_user_id === c.userId,
  node: t.node_id, node_name: t.node_name || t.node_id, dir: t.repo_url || null,
  created_at: iso(t.created_at), updated_at: iso(t.updated_at), archived: !!t.archived_at,
  ...(t.agent_mode === 'terminal' ? { terminal_only: true } : {}),
  ...(t.last_error && ['failed', 'unknown'].includes(t.status) ? { error: clip(String(t.last_error), 1000) } : {}),
  ...(t.status === 'waiting_human' ? { pending: pendingOf(t) } : {}),
  url: `${c.origin}/#/task/${t.id}`,
});

async function conversation(c, id) {
  const task = await q(c.db, `${CONVERSATION} WHERE tasks.id = ? AND ${VISIBLE}`, id, c.userId, c.userId).first();
  if (!task) throw new Refuse(404, 'no such conversation (or this account cannot see it)');
  const projects = (await projectsOf(c, [id])).get(id) || [];
  // core only lets a non-creator in through a project they share it with.
  const teamId = task.owner_user_id === c.userId ? null : projects[0]?.id ?? null;
  return { task, projects, out: conversationOut(c, task, projects), act: (method, path, body) => core.api(c.ctx(teamId), method, `/api/tasks/${id}${path}`, body) };
}

const waitUrl = (id, params) => `/api/v1/conversations/${id}/wait?${new URLSearchParams(params)}`;

// ---------- messages ----------

const TEXT_ROLES = ['user', 'assistant', 'system', 'perm_request'];
const TOOL_ROLES = [...TEXT_ROLES, 'tool_use', 'tool_result'];

function messageOut(r) {
  const m = JSON.parse(r.content);
  const base = { seq: r.seq, role: r.role, at: iso(r.created_at) };
  if (r.role === 'tool_use') return { ...base, tool: m.name, input: clip(asText(m.input), TOOL_MAX) };
  if (r.role === 'tool_result') return { ...base, ...(m.is_error ? { is_error: true } : {}), content: clip(asText(m.content), TOOL_MAX) };
  if (r.role === 'perm_request') return { ...base, tool: m.toolName, input: clip(asText(m.input), TOOL_MAX) };
  return { ...base, text: clip(asText(m.text), TEXT_MAX), ...(m.images?.length ? { images: m.images.length } : {}) };
}

// newest: with `after`, the last page of what came since rather than the first.
async function readMessages(c, id, { after, before, limit, tools, newest }) {
  const roles = (tools ? TOOL_ROLES : TEXT_ROLES).map(r => `'${r}'`).join(',');
  const forward = after !== undefined && !newest;
  const rows = await all(q(c.db,
    `SELECT seq, role, content, created_at FROM messages
     WHERE task_id = ? AND role IN (${roles}) AND json_extract(content, '$.parentToolUseId') IS NULL
       AND seq > ? AND seq < ? ORDER BY seq ${forward ? 'ASC' : 'DESC'} LIMIT ?`,
    id, after ?? 0, before ?? Number.MAX_SAFE_INTEGER, limit + 1));
  const page = rows.slice(0, limit);
  if (!forward) page.reverse();
  return { messages: page.map(messageOut), has_more: rows.length > limit };
}

const lastSeq = async (c, id) => (await q(c.db, 'SELECT MAX(seq) AS s FROM messages WHERE task_id = ?', id).first())?.s ?? 0;

// Is there nothing more to wait for? `after` is the log position before the
// message was sent: a status read right after a send can still be the
// previous turn's, so the turn has to have visibly happened first.
async function settled(c, task, { after, answered }) {
  if (task.status === 'waiting_human') return parsePendingRequest(task.pending_request)?.requestId !== answered;
  if (BUSY.has(task.status)) return false;
  const unsent = await q(c.db, "SELECT 1 FROM outbound_messages WHERE task_id = ? AND state IN ('pending','queued') LIMIT 1", task.id).first();
  if (unsent) return false;
  if (after === undefined) return true;
  const s = await q(c.db,
    `SELECT MAX(CASE WHEN role = 'user' AND json_extract(content, '$.parentToolUseId') IS NULL THEN seq END) AS u,
            MAX(CASE WHEN role = 'result' THEN seq END) AS e FROM messages WHERE task_id = ? AND seq > ?`, task.id, after).first();
  if (s?.u == null && s?.e == null) return false;
  return (s.e ?? 0) > (s.u ?? 0) || ['failed', 'cancelled'].includes(task.status);
}

// ---------- operations ----------

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function modelChoice(c, body, node) {
  if (body.account !== undefined && body.account !== null) {
    if (!['claude', 'codex'].includes(body.account)) throw new Refuse(400, 'account must be "claude" or "codex"');
    return { native: { backend: body.account, model: body.model || '' } };
  }
  if (body.model) {
    const profiles = await all(q(c.db, 'SELECT id, name FROM model_profiles WHERE owner_user_id = ?', c.userId));
    return { modelProfileId: pick(profiles, body.model, 'model profile').id };
  }
  // Same default the new-chat pane has: a machine signed in to an account of
  // its own runs on that.
  if (node && node.owner_user_id === c.userId) {
    const backend = ['claude', 'codex'].find(b => node.nativeAuth?.[b]?.loggedIn);
    if (backend) return { native: { backend, model: '' } };
  }
  return {};
}

const ROUTES = [
  ['GET', 'me', 'read', async (c) => {
    const user = await q(c.db, 'SELECT username FROM users WHERE id = ?', c.userId).first();
    return ok({ user: user?.username, key: { scope: c.key.scope }, docs: `${c.origin}/ai` });
  }],
  ['GET', 'projects', 'read', async (c) => ok({ projects: await myProjects(c) })],
  ['POST', 'projects', 'manage', async (c, p, body) => {
    const r = await core.api(c.ctx(), 'POST', '/api/teams', { name: body.name });
    return r.status === 200 ? ok({ project: { id: r.body.team.id, name: r.body.team.name } }) : r;
  }],
  ...['POST', 'DELETE'].flatMap(method => [
    [method, 'projects/:project/nodes/:node', 'manage', async (c, p) => {
      const team = pick(await myProjects(c), p.project, 'project');
      const node = pick(await visibleNodes(c), p.node, 'node');
      return core.api(c.ctx(), method, `/api/nodes/${node.id}/teams/${team.id}`);
    }],
    [method, 'projects/:project/conversations/:id', 'manage', async (c, p) => {
      const team = pick(await myProjects(c), p.project, 'project');
      return (await conversation(c, p.id)).act(method, `/teams/${team.id}`);
    }],
  ]),

  ['GET', 'nodes', 'read', async (c, p, body) => {
    const nodes = await visibleNodes(c, await projectScope(c, body.project));
    return ok({
      nodes: nodes.map(n => ({
        id: n.id, name: n.name || n.id, online: n.status === 'online', mine: n.owner_user_id === c.userId,
        last_seen_at: iso(n.last_heartbeat_at), cli_versions: n.cliVersions,
        accounts: Object.fromEntries(['claude', 'codex'].map(b => [b, !!n.nativeAuth?.[b]?.loggedIn])),
      })),
    });
  }],
  // The 「连接」 click for a machine running the installer: whoever drives the
  // install on that machine can finish it without a person at a browser.
  ['POST', 'nodes/connect', 'manage', async (c, p, body) => {
    const raw = String(body.link || body.code || '').trim();
    const code = raw.match(/\/connect\/([A-Za-z0-9-]+)/)?.[1] ?? raw;
    if (!/^[A-Za-z0-9-]{4,20}$/.test(code)) return err(400, 'link required: the .../connect/XXXX-XXXX link the installer printed');
    const team = (await projectScope(c, body.project)) ?? null;
    const req = await nodeAuth.status(c.db, code, Date.now());
    if (req.status !== 200) return err(404, 'no such connect link; check it was copied whole, or run the installer again for a new one');
    const r = await core.api(c.ctx(), 'POST', `/api/node-auth/${encodeURIComponent(code)}/approve`, { teamId: team?.id ?? null });
    if (r.status !== 200) return r;
    return ok({
      node: r.body.id, reconnected: r.body.reused, hostname: req.body.hostname, os_user: req.body.user,
      note: 'the installer on that machine now finishes by itself; the node shows online:true in GET /nodes within a minute or two',
    });
  }],
  ['POST', 'nodes/:node/rename', 'manage', async (c, p, body) => {
    const node = pick(await visibleNodes(c), p.node, 'node');
    return core.api(c.ctx(), 'POST', `/api/nodes/${node.id}/rename`, { name: String(body.name || '') });
  }],
  // Names only: the relay's address and key stay in the settings page.
  ['GET', 'models', 'read', async (c) => {
    const rows = await all(q(c.db,
      `SELECT p.id, p.name, p.model, p.is_default, b.backend, k.kind FROM model_profiles p
       LEFT JOIN model_profile_backends b ON b.profile_id = p.id LEFT JOIN model_profile_kinds k ON k.profile_id = p.id
       WHERE p.owner_user_id = ? ORDER BY p.created_at`, c.userId));
    return ok({
      models: rows.filter(r => r.kind !== 'native')
        .map(r => ({ id: r.id, name: r.name, model: r.model, cli: r.backend || 'claude', default: !!r.is_default })),
    });
  }],

  ['GET', 'conversations', 'read', async (c, p, body) => {
    const scope = await projectScope(c, body.project);
    const where = []; const args = [];
    if (scope) { where.push('tasks.id IN (SELECT task_id FROM task_teams WHERE team_id = ?)'); args.push(scope.id); }
    else if (scope === null) { where.push('tasks.owner_user_id = ? AND tasks.id NOT IN (SELECT task_id FROM task_teams)'); args.push(c.userId); }
    else { where.push(VISIBLE); args.push(c.userId, c.userId); }
    where.push(`tasks.archived_at IS ${body.archived === '1' ? 'NOT NULL' : 'NULL'}`);
    if (body.status) { where.push('tasks.status IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(String(body.status).split(','))); }
    if (body.node) { where.push('tasks.node_id = ?'); args.push(pick(await visibleNodes(c), body.node, 'node').id); }
    if (body.q) { where.push('instr(lower(tasks.title), lower(?)) > 0'); args.push(String(body.q)); }
    const limit = intIn(body.limit, 50, 1, 200);
    const rows = await all(q(c.db, `${CONVERSATION} WHERE ${where.join(' AND ')} ORDER BY tasks.updated_at DESC LIMIT ?`, ...args, limit + 1));
    const page = rows.slice(0, limit);
    const projects = await projectsOf(c, page.map(t => t.id));
    return ok({ conversations: page.map(t => conversationOut(c, t, projects.get(t.id))), has_more: rows.length > limit });
  }],
  ['POST', 'conversations', 'manage', async (c, p, body) => {
    const message = String(body.message || '').trim();
    if (!message) return err(400, 'message required: the first thing to tell the agent');
    if (body.permission_mode && !PERMISSION_MODES.includes(body.permission_mode)) return err(400, `permission_mode must be one of ${PERMISSION_MODES.join(', ')}`);
    const scope = (await projectScope(c, body.project)) ?? null;
    const nodes = await visibleNodes(c, scope);
    const online = nodes.filter(n => n.status === 'online');
    let node;
    if (body.node) node = pick(nodes, body.node, 'node');
    else if (online.length === 1) [node] = online;
    else return err(400, 'node required: which machine to run on', { options: nodes.map(n => ({ id: n.id, name: n.name || n.id, online: n.status === 'online' })) });
    const line = message.split('\n')[0];
    const r = await core.api(c.ctx(scope?.id ?? null), 'POST', '/api/tasks', {
      title: String(body.title || '').trim() || (line.length > 60 ? `${line.slice(0, 60)}…` : line),
      spec: message, nodeId: node.id, repoUrl: body.dir || null,
      ...(body.permission_mode ? { permissionMode: body.permission_mode } : {}),
      ...(await modelChoice(c, body, node)),
    });
    if (r.status !== 200) return r;
    const id = r.body.task.id;
    return ok({ conversation: (await conversation(c, id)).out, wait: waitUrl(id, { after: 0 }) });
  }],
  ['GET', 'conversations/:id', 'read', async (c, p) => ok({ conversation: (await conversation(c, p.id)).out })],
  ['GET', 'conversations/:id/messages', 'read', async (c, p, body) => {
    await conversation(c, p.id);
    return ok(await readMessages(c, p.id, {
      after: body.after === undefined ? undefined : intIn(body.after, 0, 0, Number.MAX_SAFE_INTEGER),
      before: body.before === undefined ? undefined : intIn(body.before, undefined, 0, Number.MAX_SAFE_INTEGER),
      limit: intIn(body.limit, 20, 1, 100), tools: body.tools === '1',
    }));
  }],
  ['GET', 'conversations/:id/wait', 'read', async (c, p, body) => {
    const after = body.after === undefined ? undefined : intIn(body.after, 0, 0, Number.MAX_SAFE_INTEGER);
    const until = Date.now() + intIn(body.timeout, 45, 0, WAIT_MAX_S) * 1000;
    for (;;) {
      const { task, out } = await conversation(c, p.id);
      const done = await settled(c, task, { after, answered: body.answered });
      if (done || Date.now() >= until) {
        const news = done ? await readMessages(c, p.id, { after, newest: true, limit: after === undefined ? 3 : 20 }) : { messages: [] };
        return ok({ done, conversation: out, messages: news.messages, ...(done ? {} : { hint: 'still working — call the same URL again' }) });
      }
      await (c.sleep || sleep)(WAIT_POLL_MS);
    }
  }],
  ['POST', 'conversations/:id/messages', 'manage', async (c, p, body) => {
    const conv = await conversation(c, p.id);
    if (!String(body.text || '').trim()) return err(400, 'text required');
    const after = await lastSeq(c, p.id);
    const r = await conv.act('POST', '/message', {
      text: String(body.text), queue: body.interrupt !== true, clientMessageId: ulid(),
    });
    if (r.status !== 200) return r;
    const { delivery } = r.body;
    const note = { held: 'the agent is mid-turn; this is delivered when the turn ends', queued: 'the node is offline; this is delivered when it reconnects' }[delivery];
    return ok({ delivery, ...(note ? { note } : {}), wait: waitUrl(p.id, { after }) });
  }],
  ['POST', 'conversations/:id/decision', 'manage', async (c, p, body) => {
    const conv = await conversation(c, p.id);
    const pending = conv.out.pending;
    if (!pending) return err(409, 'nothing is waiting for a decision in this conversation');
    if (body.request_id !== pending.request_id) return err(409, 'request_id is not the one waiting now; read the conversation again', { pending });
    if (!['allow', 'deny'].includes(body.behavior)) return err(400, 'behavior must be "allow" or "deny"');
    let updatedInput;
    if (body.behavior === 'allow' && pending.questions) {
      const missing = pending.questions.map(x => x.question).filter(x => !body.answers?.[x]?.length);
      if (missing.length) return err(400, 'this is a question, not a permission: pass answers = {"<question text>": "<option label or free text>"} (a list for multiSelect)', { missing });
      updatedInput = { ...parsePendingRequest(conv.task.pending_request).input, answers: body.answers };
    } else if (body.behavior === 'allow' && pending.risk === 'high' && body.confirmed_by_user !== true) {
      return err(409, `high risk (${pending.risk_reason}). Show the user exactly what will run and ask; only if they agree, send this again with "confirmed_by_user": true`, { pending });
    }
    const after = await lastSeq(c, p.id);
    const r = await conv.act('POST', '/decision', { requestId: pending.request_id, behavior: body.behavior, message: body.message, updatedInput });
    return r.status === 200 ? ok({ wait: waitUrl(p.id, { after, answered: pending.request_id }) }) : r;
  }],
  ['POST', 'conversations/:id/model', 'manage', async (c, p, body) => {
    if (!body.account && !body.model) return err(400, 'model (a name from /models) or account required');
    return (await conversation(c, p.id)).act('POST', '/switch-model', await modelChoice(c, body));
  }],
  ['POST', 'conversations/:id/rename', 'manage', async (c, p, body) => (await conversation(c, p.id)).act('POST', '/rename', { title: body.title })],
  ...[['stop', 'cancel'], ['retry', 'retry'], ['archive', 'archive'], ['unarchive', 'unarchive']].map(([name, action]) => (
    ['POST', `conversations/:id/${name}`, 'manage', async (c, p) => (await conversation(c, p.id)).act('POST', `/${action}`, {})]
  )),
];

const compiled = ROUTES.map(([method, pattern, scope, run]) => ({ method, parts: pattern.split('/'), scope, run }));

function match(method, segs) {
  let otherMethod = false;
  for (const r of compiled) {
    if (r.parts.length !== segs.length) continue;
    const params = {};
    if (!r.parts.every((part, i) => (part[0] === ':' ? (params[part.slice(1)] = segs[i], true) : part === segs[i]))) continue;
    if (r.method === method) return { ...r, params };
    otherMethod = true;
  }
  return { otherMethod };
}

// ctxFor(teamId) -> a hub-core ctx for the key's owner in that scope.
export async function handle({ ctxFor, key, origin, sleep: sleepImpl }, method, pathname, body) {
  const docs = `${origin}/ai`;
  let segs;
  try { segs = pathname.split('/').filter(Boolean).slice(2).map(decodeURIComponent); } catch { return err(400, 'bad path', { docs }); }
  const route = match(method, segs);
  if (!route.run) return err(route.otherMethod ? 405 : 404, `no such operation: ${method} ${pathname}`, { docs });
  if (route.scope === 'manage' && key.scope !== 'manage') {
    return err(403, 'this key is read-only. Ask the user for one with 管理 (manage) permission: AgentHub → 设置 → API Key');
  }
  const ctx = (teamId = null) => ctxFor(teamId);
  const c = { key, origin, userId: key.userId, ctx, db: ctx().db, sleep: sleepImpl };
  try { return await route.run(c, route.params, body && typeof body === 'object' ? body : {}); }
  catch (e) { if (e instanceof Refuse) return e.result; throw e; }
}
