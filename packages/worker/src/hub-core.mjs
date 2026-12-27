// Hub coordination logic, decoupled from Durable Object infrastructure so the
// reconciliation/idempotency paths run in plain Node tests.
//
// ctx contract:
//   db          D1-compatible: prepare(sql).bind(...).run()/first()/all()->{results}
//   userId      resolved caller identity for /api/* calls (null for executor uplink)
//   teamId      active team the caller is viewing (X-Team-Id header / WS ?teamId=), null = personal
//   broadcast(msgObj, ownerUserId, teamId) -> void   (frontend sockets viewing that exact team,
//                                                      or the owner's personal channel if teamId is null)
//   sendToNode(nodeId, msgObj)    -> boolean (true if delivered to a live socket)
//   browseNode(nodeId, path)      -> Promise<{entries}|null> (cloud-initiated round trip; null on timeout/offline)
//   listNodeSessions(nodeId)      -> Promise<{sessions}|null> (every claude/codex session on the node, tagged with backend)
//   listSessions(nodeId, path)    -> Promise<{sessions}|null> (same shape, lists existing claude sessions for a path)
//   push(payload, ownerUserId)    -> void    (web push fan-out, fire and forget)
//   now()                         -> epoch ms
import { userCanTransition, ulid, sha256Hex, MAX_IMAGES_PER_MESSAGE, MAX_ATTACHMENT_TOTAL_RAW_BYTES, ALLOWED_IMAGE_MIME_TYPES, PROTOCOL_VERSION, BACKENDS, DEFAULT_BACKEND, isValidClientMessageId, OUTBOUND_MESSAGE_TTL_MS, FEATURE_MESSAGE_ACK, FEATURE_TASK_IMAGES, FEATURE_FILE_IO, FEATURE_SESSION_FORK, FEATURE_MESSAGE_REWIND, FEATURE_CLI_UPGRADE, FEATURE_MULTI_AGENT, FEATURE_NATIVE_AUTH, FEATURE_CLI_LOGIN, FEATURE_NODE_SESSIONS, FEATURE_TERMINAL, FEATURE_VSCODE, PROJECT_KINDS, DEFAULT_PROJECT_KIND, MAX_FILE_READ_BYTES } from '../../shared/protocol.mjs';
import * as accounts from './accounts.mjs';
import * as apiKeys from './api-keys.mjs';
import { hashPassword } from './auth.mjs';
import { cachedCliVersions } from './cli-releases.mjs';
import { normalizeAuthCode } from './node-auth.mjs';

const q = (db, sql, ...params) => db.prepare(sql).bind(...params);
const SOURCE_CACHE_TTL_MS = 10 * 60_000;

export async function ackDurableCommand(ctx, nodeId, commandKey) {
  await q(ctx.db, 'DELETE FROM durable_cmds WHERE command_key = ? AND node_id = ?', commandKey, nodeId).run();
}

export async function getTask(ctx, taskId) {
  return await q(ctx.db, 'SELECT * FROM tasks WHERE id = ?', taskId).first();
}

// "Am I allowed to view this team right now?" — a falsy teamId (personal
// mode) always passes; a real one requires actual membership, so a caller
// passing an arbitrary team id they're not in gets rejected rather than
// silently scoped to nothing (or, worse, to everything).
//
// This is deliberately NOT "which users' data can I see" — an earlier
// version resolved a team header into every member's owner_user_id and
// shared anything any of them owned, which meant a user's purely personal
// tasks/nodes leaked into every team they happened to belong to (found
// live: "我现在个人的对话和节点，在每一个团队都能看见"). Sharing now hangs
// off an explicit team_id on the task/node itself (stamped once at creation
// time), never inferred from who's a member of what — see api()'s task/node
// routes below.
async function assertTeamMember(ctx, teamId) {
  if (!teamId) return true;
  const member = await q(ctx.db, 'SELECT 1 FROM team_members WHERE team_id = ? AND user_id = ?', teamId, ctx.userId).first();
  return !!member;
}

// Shared by both the admin-panel add-member route and the self-service one
// below — same upsert-by-username logic either way, just gated differently.
async function addTeamMember(ctx, teamId, username, role) {
  const team = await q(ctx.db, 'SELECT id FROM teams WHERE id = ?', teamId).first();
  if (!team) return err(404, 'team not found');
  const target = await q(ctx.db, 'SELECT id FROM users WHERE username = ?', username).first();
  if (!target) return err(404, 'user not found');
  await q(ctx.db,
    `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(team_id, user_id) DO UPDATE SET role = excluded.role`,
    teamId, target.id, role, ctx.now()).run();
  return ok({});
}

async function getProviderConfig(db, userId) {
  const u = await q(db, 'SELECT api_base_url, api_key, api_model FROM users WHERE id = ?', userId).first();
  if (!u?.api_base_url || !u?.api_key) return null;
  return { baseUrl: u.api_base_url, apiKey: u.api_key, model: u.api_model || 'gpt-5.6' };
}

// Which agent CLI a model profile drives. Kept in a side table rather than as
// a model_profiles column because schema.sql is entirely
// CREATE TABLE IF NOT EXISTS and deploy/setup-all.sh re-runs the whole file on
// every deploy — a bare ALTER would abort the script the second time round
// (duplicate column) and block every later deploy. Same pattern the repo
// already uses for conversation_claims_v2 / task_teams / node_teams.
// No row = 'claude', which is what every profile predating this is.
async function profileBackend(db, profileId) {
  if (!profileId) return DEFAULT_BACKEND;
  const row = await q(db, 'SELECT backend FROM model_profile_backends WHERE profile_id = ?', profileId).first();
  return row?.backend || DEFAULT_BACKEND;
}

async function setProfileBackend(db, profileId, backend) {
  const value = BACKENDS.includes(backend) ? backend : DEFAULT_BACKEND;
  await q(db,
    `INSERT INTO model_profile_backends (profile_id, backend) VALUES (?, ?)
     ON CONFLICT(profile_id) DO UPDATE SET backend = excluded.backend`,
    profileId, value).run();
}

// 'relay' | 'native' — see model_profile_kinds. No row = relay.
async function profileKind(db, profileId) {
  if (!profileId) return 'relay';
  const row = await q(db, 'SELECT kind FROM model_profile_kinds WHERE profile_id = ?', profileId).first();
  return row?.kind === 'native' ? 'native' : 'relay';
}

async function profileKinds(db, userId) {
  const rows = await q(db,
    `SELECT k.profile_id, k.kind FROM model_profile_kinds k
     JOIN model_profiles p ON p.id = k.profile_id
     WHERE p.owner_user_id = ?`, userId).all();
  return new Map((rows.results ?? rows).map(r => [r.profile_id, r.kind]));
}

// Everything a node needs to run a profile, in one place — every route that
// hands a profile to a node (start, switch, the hello re-assertion, the
// push after an edit) goes through here so a 本机账号 profile can't be
// half-understood by one of them. A native provider carries no credentials
// at all, just the flag and an optional model; the node's own CLI config
// does the rest (executor native-auth.mjs). null = not this user's profile.
async function resolveProfile(db, profileId, userId) {
  const profile = await q(db,
    'SELECT base_url, api_key, model FROM model_profiles WHERE id = ? AND owner_user_id = ?', profileId, userId).first();
  if (!profile) return null;
  const [backend, kind] = await Promise.all([profileBackend(db, profileId), profileKind(db, profileId)]);
  const provider = kind === 'native'
    ? { native: true, ...(profile.model ? { model: profile.model } : {}) }
    : { baseUrl: profile.base_url, apiKey: profile.api_key, model: profile.model };
  return { provider, backend, kind };
}

// 「账号直连」 picked straight from the new-chat pane: the account's native
// profile for that CLI, created on first use — there's nothing to configure
// in one, so making someone visit Settings first would be pure friction.
async function ensureNativeProfile(db, userId, backend, now) {
  const row = await q(db,
    `SELECT p.id FROM model_profiles p
     JOIN model_profile_kinds k ON k.profile_id = p.id AND k.kind = 'native'
     LEFT JOIN model_profile_backends b ON b.profile_id = p.id
     WHERE p.owner_user_id = ? AND COALESCE(b.backend, ?) = ?
     ORDER BY p.created_at LIMIT 1`, userId, DEFAULT_BACKEND, backend).first();
  if (row) return row.id;
  const id = ulid(now);
  await q(db,
    'INSERT INTO model_profiles (id, owner_user_id, name, base_url, api_key, model, is_default, created_at) VALUES (?, ?, ?, NULL, NULL, NULL, 0, ?)',
    id, userId, `本机 ${backend === 'codex' ? 'Codex' : 'Claude Code'}`, now).run();
  await q(db, 'INSERT INTO model_profile_kinds (profile_id, kind) VALUES (?, ?)', id, 'native').run();
  if (backend !== DEFAULT_BACKEND) await setProfileBackend(db, id, backend);
  return id;
}

// A model name as the CLI would accept it ("claude-opus-5-5", "opus",
// "claude-sonnet-5-5[1m]"); anything else is dropped rather than passed on
// into an env var.
function cleanModelName(model) {
  const m = String(model ?? '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,99}$/.test(m) ? m : null;
}

async function taskModelOverride(db, taskId) {
  const row = await q(db, 'SELECT model FROM task_model_overrides WHERE task_id = ?', taskId).first();
  return row?.model || null;
}

// A native provider with this conversation's own model choice applied.
function withTaskModel(provider, model) {
  return provider?.native && model ? { ...provider, model } : provider;
}

// 本机账号 spends the node owner's own login — their subscription, their
// key. A teammate the node is shared with must not be able to run on it.
async function nativeRefusal(db, nodeId, userId) {
  const node = await q(db, 'SELECT owner_user_id FROM nodes WHERE id = ?', nodeId).first();
  if (node?.owner_user_id !== userId) return '「账号直连」只能在你自己的节点上用:它用的是这台机器主人登录的账号。请选一个中转站档案。';
  if (!(await nodeSupports(db, nodeId, FEATURE_NATIVE_AUTH))) return `节点 ${nodeId} 的 executor 还不支持「账号直连」,请等它自动升级(约 2-3 分钟)后重试`;
  return null;
}

// What a node last told us it can do. `known` is the important part: handleHello
// writes this row on every connect, so a node with no row has simply never been
// seen by this version of the cloud — which is *not* the same as a node that
// told us it's old. The callers below only refuse on positive evidence, so a
// freshly-registered node whose daemon hasn't started yet can still be given
// work, exactly as before; the authoritative refusal happens in handleHello,
// where the connecting node's real version is in hand.
async function nodeCapabilities(db, nodeId) {
  const row = await q(db, 'SELECT protocol_version, backends FROM node_capabilities WHERE node_id = ?', nodeId).first();
  let backends = [DEFAULT_BACKEND];
  try {
    const p = JSON.parse(row?.backends ?? '[]');
    if (Array.isArray(p)) backends = p.filter(b => BACKENDS.includes(b));
  } catch { /* corrupt -> default */ }
  return { known: !!row, protocolVersion: row?.protocol_version ?? 1, backends };
}

// Client already downscales/validates before ever sending (see
// attachments.js) — this is the independent server-side backstop so a
// modified/bypassed client can't smuggle a bigger or unsupported payload
// through. Same MAX_* constants both sides share, from shared/protocol.mjs,
// sized to stay well under D1's 2,000,000-byte per-value cap once this lands
// in messages.content / pending_cmds.payload. Returns an error string, or null
// when the batch is acceptable. Shared by the two routes that accept images:
// sending into an existing conversation, and creating a new one (whose first
// message is the task's spec).
function imageBatchError(images) {
  if (images.length > MAX_IMAGES_PER_MESSAGE) return `too many images (max ${MAX_IMAGES_PER_MESSAGE})`;
  let totalRawBytes = 0;
  for (const img of images) {
    if (!ALLOWED_IMAGE_MIME_TYPES.includes(img?.mediaType)) return `unsupported image type: ${img?.mediaType}`;
    if (typeof img?.data !== 'string' || !img.data) return 'invalid image data';
    totalRawBytes += Math.floor(img.data.length * 0.75); // base64 -> raw byte estimate
  }
  if (totalRawBytes > MAX_ATTACHMENT_TOTAL_RAW_BYTES) return '图片总大小超出限制,请压缩后重试';
  return null;
}

// Whether a node has told us it supports a given fine-grained feature. No row
// (or a node that predates the feature) answers false — every caller treats
// that as "do the older, safer thing", never as a reason to refuse work.
export async function nodeSupports(db, nodeId, feature) {
  const row = await q(db, 'SELECT features FROM node_features WHERE node_id = ?', nodeId).first();
  if (!row) return false;
  try {
    const parsed = JSON.parse(row.features ?? '[]');
    return Array.isArray(parsed) && parsed.includes(feature);
  } catch { return false; }
}

// The backend a task is currently running on. Cloud stores only the profile
// reference (credentials stay executor-side), so this resolves through it; a
// task with no profile is on the default, same as one created before profiles
// carried a backend at all.
async function taskBackend(db, task) {
  return task?.model_profile_id ? await profileBackend(db, task.model_profile_id) : DEFAULT_BACKEND;
}

async function attachTaskBackends(db, tasks) {
  const profileIds = [...new Set(tasks.map(t => t.model_profile_id).filter(Boolean))];
  const byProfile = new Map();
  if (profileIds.length) {
    const rows = await q(db,
      `SELECT profile_id, backend FROM model_profile_backends WHERE profile_id IN (${inClause(profileIds)})`,
      ...profileIds).all();
    for (const row of (rows.results ?? rows)) byProfile.set(row.profile_id, row.backend);
  }
  for (const task of tasks) task.backend = byProfile.get(task.model_profile_id) || DEFAULT_BACKEND;
  await attachModelOverrides(db, tasks);
}

async function attachModelOverrides(db, tasks) {
  const ids = tasks.map(t => t.id);
  const byTask = new Map();
  if (ids.length) {
    const rows = await q(db, `SELECT task_id, model FROM task_model_overrides WHERE task_id IN (${inClause(ids)})`, ...ids).all();
    for (const r of (rows.results ?? rows)) byTask.set(r.task_id, r.model);
  }
  for (const task of tasks) task.model_override = byTask.get(task.id) || null;
}

// profileId -> backend for a whole list, in one query (the settings page lists
// every profile; N round-trips would be N D1 calls).
async function profileBackends(db, userId) {
  const rows = await q(db,
    `SELECT b.profile_id, b.backend FROM model_profile_backends b
     JOIN model_profiles p ON p.id = b.profile_id
     WHERE p.owner_user_id = ?`, userId).all();
  return new Map((rows.results ?? rows).map(r => [r.profile_id, r.backend]));
}

// A project's type — see team_kinds in schema.sql. Personal scope (no
// teamId) is always single-agent.
async function teamKind(db, teamId) {
  if (!teamId) return DEFAULT_PROJECT_KIND;
  const row = await q(db, 'SELECT kind FROM team_kinds WHERE team_id = ?', teamId).first();
  return PROJECT_KINDS.includes(row?.kind) ? row.kind : DEFAULT_PROJECT_KIND;
}

// Batch-attaches `kind` to a list of team rows, same shape as attachTeamIds.
async function attachTeamKinds(db, teams) {
  if (!teams.length) return;
  const ids = teams.map(t => t.id);
  const rows = await q(db, `SELECT team_id, kind FROM team_kinds WHERE team_id IN (${inClause(ids)})`, ...ids).all();
  const byTeam = new Map((rows.results ?? rows).map(r => [r.team_id, r.kind]));
  for (const t of teams) t.kind = PROJECT_KINDS.includes(byTeam.get(t.id)) ? byTeam.get(t.id) : DEFAULT_PROJECT_KIND;
}

// Validated project type from a create request; anything unknown is 'single'
// rather than an error, so an older client that never sends it still works.
const requestedKind = (raw) => (PROJECT_KINDS.includes(raw) ? raw : DEFAULT_PROJECT_KIND);

async function insertTeamKind(db, teamId, kind) {
  if (kind === DEFAULT_PROJECT_KIND) return;   // no row = single, see schema.sql
  await q(db, 'INSERT INTO team_kinds (team_id, kind) VALUES (?, ?) ON CONFLICT(team_id) DO UPDATE SET kind = excluded.kind', teamId, kind).run();
}

async function taskAgentMode(db, taskId) {
  const row = await q(db, 'SELECT mode FROM task_agent_modes WHERE task_id = ?', taskId).first();
  return row?.mode === 'multi' ? 'multi' : 'single';
}

// Batch-attaches `agent_mode` ('single'|'multi'|'terminal') to each task in a list. Every
// task payload the frontend receives needs it: the store replaces task
// objects wholesale (see broadcastTask's comment), so one path missing it
// would make the 子代理 tab flicker away.
async function attachAgentModes(db, tasks) {
  if (!tasks.length) return;
  const ids = tasks.map(t => t.id);
  const rows = await q(db, `SELECT task_id, mode FROM task_agent_modes WHERE task_id IN (${inClause(ids)}) AND mode IN ('multi', 'terminal')`, ...ids).all();
  const modes = new Map((rows.results ?? rows).map(r => [r.task_id, r.mode]));
  for (const t of tasks) t.agent_mode = modes.get(t.id) || 'single';
}

// Upper bound on one subagent-messages answer. A busy multiagent
// conversation is mostly subagent steps, and each step's tool output can be
// sizable; beyond this the oldest are left out (the response says so).
const SUBAGENT_MESSAGES_LIMIT = 3000;

// start_task.task fields for a conversation in a multiagent project — {} for
// a single-agent one, so older nodes and payloads are byte-for-byte unchanged.
const agentModeField = (mode) => (mode === 'multi' ? { agentMode: 'multi' } : {});

// Why a conversation of this mode can't be created on/with this node+backend,
// or null. Shared by every path that creates a conversation inside a project.
async function multiAgentRefusal(db, nodeId, mode, backend) {
  if (mode !== 'multi') return null;
  if (backend !== 'claude') return 'multiagent 项目只支持 Claude Code:Codex 没有 subagent,请换一个 Claude 模型档案';
  if (!(await nodeSupports(db, nodeId, FEATURE_MULTI_AGENT))) {
    return `节点 ${nodeId} 的 executor 还不支持 multiagent 项目,请等它自动升级(约 2-3 分钟)后重试`;
  }
  return null;
}

async function taskTeamIds(ctx, taskId) {
  const rows = await q(ctx.db, 'SELECT team_id FROM task_teams WHERE task_id = ?', taskId).all();
  return (rows.results ?? rows).map(r => r.team_id);
}

// Batch-attaches `teamIds: string[]` to each task in a list — done in JS
// (one extra query + a grouping pass) rather than SQL json aggregation, so
// this stays portable with the node:sqlite-backed test shim, which may not
// support the same JSON functions D1's real SQLite build does.
async function scopedTasks(ctx, userId) {
  const rows = ctx.teamId
    ? await q(ctx.db,
        `SELECT tasks.*, users.username AS owner_username FROM tasks
         LEFT JOIN users ON users.id = tasks.owner_user_id
         WHERE tasks.id IN (SELECT task_id FROM task_teams WHERE team_id = ?)
         ORDER BY tasks.created_at DESC LIMIT 500`, ctx.teamId).all()
    : await q(ctx.db,
        `SELECT tasks.*, users.username AS owner_username FROM tasks
         LEFT JOIN users ON users.id = tasks.owner_user_id
         WHERE tasks.owner_user_id = ? AND tasks.id NOT IN (SELECT task_id FROM task_teams)
         ORDER BY tasks.created_at DESC LIMIT 500`, userId).all();
  return rows.results ?? rows;
}

async function authorizedConversationRoots(ctx, userId) {
  const rows = ctx.teamId
    ? await q(ctx.db,
        `SELECT DISTINCT tasks.node_id, tasks.repo_url FROM tasks
         JOIN task_teams ON task_teams.task_id = tasks.id AND task_teams.team_id = ?
         JOIN nodes ON nodes.id = tasks.node_id AND nodes.owner_user_id = tasks.owner_user_id
         JOIN node_teams ON node_teams.node_id = nodes.id AND node_teams.team_id = ?
         WHERE tasks.repo_url IS NOT NULL`, ctx.teamId, ctx.teamId).all()
    : await q(ctx.db,
        `SELECT DISTINCT tasks.node_id, tasks.repo_url FROM tasks
         JOIN nodes ON nodes.id = tasks.node_id AND nodes.owner_user_id = tasks.owner_user_id
         WHERE tasks.owner_user_id = ? AND tasks.id NOT IN (SELECT task_id FROM task_teams)
           AND tasks.repo_url IS NOT NULL`, userId).all();
  return (rows.results ?? rows).filter(row => isLocalTaskPath(String(row.repo_url || '')));
}

function rootsByNode(rows) {
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.node_id)) grouped.set(row.node_id, new Set());
    grouped.get(row.node_id).add(row.repo_url);
  }
  return grouped;
}

async function existingTaskInScope(ctx, task, userId) {
  if (!task) return null;
  const teamIds = await taskTeamIds(ctx, task.id);
  const visible = ctx.teamId ? teamIds.includes(ctx.teamId) : task.owner_user_id === userId && teamIds.length === 0;
  if (!visible) return null;
  task.teamIds = teamIds;
  return task;
}

async function attachTeamIds(ctx, tasks) {
  if (!tasks.length) return;
  const ids = tasks.map(t => t.id);
  const rows = await q(ctx.db, `SELECT task_id, team_id FROM task_teams WHERE task_id IN (${inClause(ids)})`, ...ids).all();
  const byTask = new Map();
  for (const r of (rows.results ?? rows)) {
    if (!byTask.has(r.task_id)) byTask.set(r.task_id, []);
    byTask.get(r.task_id).push(r.team_id);
  }
  for (const t of tasks) t.teamIds = byTask.get(t.id) ?? [];
}

// `col IN (?,?,...)` placeholder string for a dynamic-length id list.
const inClause = (ids) => ids.map(() => '?').join(',');
const isLocalTaskPath = (value) => /^\//.test(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value);

// Shared by every broadcast that needs to reach "wherever this resource is
// currently shared" — zero associations means personal (owner's own
// channel only), one or more means every one of those, not just the first.
function fanOutToTeamsOrOwner(ctx, msg, ownerUserId, teamIds) {
  if (teamIds.length) {
    for (const teamId of teamIds) ctx.broadcast(msg, ownerUserId, teamId);
  } else {
    ctx.broadcast(msg, ownerUserId, null);
  }
}

async function broadcastTask(ctx, taskId) {
  // Joined (not the plain getTask() used for internal permission checks)
  // so a live update never wipes out owner_username on the client — the
  // frontend's store replaces the whole task object per update (see
  // store.js's upsertTask), it doesn't merge, so a broadcast missing this
  // field would make the "谁创建的" indicator vanish after the first
  // status change.
  // LEFT JOIN, not JOIN — a task must still be returned even if its owner's
  // users row is somehow missing (e.g. test fixtures that only ever insert
  // enough to exercise a specific path never bother with a full users row).
  const task = await q(ctx.db,
    `SELECT tasks.*, users.username AS owner_username FROM tasks
     LEFT JOIN users ON users.id = tasks.owner_user_id WHERE tasks.id = ?`, taskId).first();
  if (task) {
    const teamIds = await taskTeamIds(ctx, taskId);
    task.teamIds = teamIds;
    task.backend = await taskBackend(ctx.db, task);
    await attachModelOverrides(ctx.db, [task]);
    await attachAgentModes(ctx.db, [task]);
    // No seen_at here on purpose: this payload goes to every member of every
    // project the task is in, and read state is per-user. The client keeps
    // its own seen map (store.js) and compares it against attention_at.
    await attachActivity(ctx, [task]);
    fanOutToTeamsOrOwner(ctx, { t: 'task', task }, task.owner_user_id, teamIds);
  }
  return task;
}

async function nodeTeamIds(ctx, nodeId) {
  const rows = await q(ctx.db, 'SELECT team_id FROM node_teams WHERE node_id = ?', nodeId).all();
  return (rows.results ?? rows).map(r => r.team_id);
}

async function attachNodeTeamIds(ctx, nodes) {
  if (!nodes.length) return;
  const ids = nodes.map(n => n.id);
  const rows = await q(ctx.db, `SELECT node_id, team_id FROM node_teams WHERE node_id IN (${inClause(ids)})`, ...ids).all();
  const byNode = new Map();
  for (const r of (rows.results ?? rows)) {
    if (!byNode.has(r.node_id)) byNode.set(r.node_id, []);
    byNode.get(r.node_id).push(r.team_id);
  }
  for (const n of nodes) n.teamIds = byNode.get(n.id) ?? [];
}

function parseJsonObject(text, fallback = {}) {
  try {
    const parsed = JSON.parse(text ?? '');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch { return fallback; }
}

// The node is authenticated, but what it reports still lands in D1 and then in
// everyone's DOM, so both CLI payloads are narrowed to a known shape before
// they're stored: known backends only, bounded strings, no extra keys.
const CLI_UPGRADE_STATES = ['pending', 'running', 'ok', 'failed'];

function sanitizeCliVersions(raw) {
  const out = {};
  for (const backend of BACKENDS) {
    if (!(backend in (raw ?? {}))) continue;
    const v = raw[backend];
    // null is meaningful: installed, but its --version output didn't parse.
    out[backend] = typeof v === 'string' ? v.slice(0, 64) : null;
  }
  return out;
}

function sanitizeCliUpgrades(raw) {
  const out = {};
  for (const backend of BACKENDS) {
    const u = (raw ?? {})[backend];
    if (!u || typeof u !== 'object') continue;
    if (!CLI_UPGRADE_STATES.includes(u.state)) continue;
    const entry = { state: u.state, at: Number(u.at) || null };
    if (typeof u.from === 'string') entry.from = u.from.slice(0, 64);
    if (typeof u.to === 'string') entry.to = u.to.slice(0, 64);
    if (typeof u.error === 'string') entry.error = u.error.slice(0, 500);
    out[backend] = entry;
  }
  return out;
}

// Installed CLI versions, last upgrade outcome, and whether this machine is
// allowed to upgrade itself. Missing rows are the normal case, not an error:
// node_cli_versions fills in on the node's next hello, and a missing
// node_settings row means auto-upgrade is ON (see schema.sql — that default is
// what lets every pre-existing node start upgrading with no backfill).
export async function attachNodeCliInfo(ctx, nodes) {
  if (!nodes.length) return;
  const ids = nodes.map(n => n.id);
  const [verRows, setRows, authRows] = await Promise.all([
    q(ctx.db, `SELECT node_id, versions, upgrades FROM node_cli_versions WHERE node_id IN (${inClause(ids)})`, ...ids).all(),
    q(ctx.db, `SELECT node_id, auto_upgrade_cli FROM node_settings WHERE node_id IN (${inClause(ids)})`, ...ids).all(),
    q(ctx.db, `SELECT node_id, info FROM node_native_auth WHERE node_id IN (${inClause(ids)})`, ...ids).all(),
  ]);
  const authByNode = new Map((authRows.results ?? authRows).map(r => [r.node_id, parseJsonObject(r.info)]));
  const byNode = new Map();
  for (const r of (verRows.results ?? verRows)) byNode.set(r.node_id, r);
  const autoOff = new Set();
  for (const r of (setRows.results ?? setRows)) if (!r.auto_upgrade_cli) autoOff.add(r.node_id);
  for (const n of nodes) {
    const row = byNode.get(n.id);
    n.cliVersions = parseJsonObject(row?.versions);
    n.cliUpgrades = parseJsonObject(row?.upgrades);
    n.autoUpgradeCli = !autoOff.has(n.id);
    // null = this node never reported (older executor, or not yet probed).
    n.nativeAuth = authByNode.get(n.id) ?? null;
  }
}

async function autoUpgradeEnabled(db, nodeId) {
  const row = await q(db, 'SELECT auto_upgrade_cli FROM node_settings WHERE node_id = ?', nodeId).first();
  return row ? !!row.auto_upgrade_cli : true;   // no row = on
}

// Same reasoning as broadcastTask's join above — store.js's upsertNode also
// replaces (not merges) per update, so every 'node' broadcast needs
// owner_username (and now teamIds, and the CLI fields) or it
// disappears/reverts from the client after the first heartbeat.
async function nodePub(ctx, nodeId) {
  const node = await q(ctx.db,
    `SELECT nodes.id, nodes.name, nodes.owner_user_id, users.username AS owner_username, nodes.labels, nodes.status, nodes.last_heartbeat_at
     FROM nodes LEFT JOIN users ON users.id = nodes.owner_user_id WHERE nodes.id = ?`, nodeId).first();
  if (node) {
    node.teamIds = await nodeTeamIds(ctx, nodeId);
    await attachNodeCliInfo(ctx, [node]);
  }
  return node;
}

// broadcastNode() is nodePub()'s broadcast counterpart, mirroring
// broadcastTask() — every node status change (hello/heartbeat/offline/team
// add-remove) needs to reach every project it's currently shared with, not
// just its personal channel or a single stale team_id.
async function broadcastNode(ctx, nodeId, ownerUserId) {
  const node = await nodePub(ctx, nodeId);
  if (node) fanOutToTeamsOrOwner(ctx, { t: 'node', node }, ownerUserId, node.teamIds);
  return node;
}

// ---------- executor uplink ----------

export const CLOUD_FEATURE_EV_BATCH = 'ev-batch';
const EV_BATCH_INSERT_CHUNK = 50;

// Several events in one frame — what a node sends when it emits a burst, the
// big one being an adopted session's imported history (up to ~800 messages).
// One at a time, each message cost five serialized D1 round trips plus its
// own ack and its own broadcast frame; found live: adopting a conversation
// sat on 「加载历史」 for well over ten seconds while that trickled in.
//
// Plain messages are the whole cost, so only they take the fast path: one
// task lookup, one reset-fence read and one project lookup per run, inserts
// in D1 batches, one broadcast, one last_seq bump, one (cumulative — see the
// executor's db.ack) ack. Anything with side effects beyond "store and show
// this" — status, session, cost, a rewind, a user send that settles a
// pending bubble — goes through absorbEvent unchanged, in order.
export async function absorbEvents(ctx, nodeId, items) {
  if (!Array.isArray(items)) return;
  let i = 0;
  while (i < items.length) {
    const taskId = items[i]?.taskId;
    let j = i;
    while (j < items.length && items[j]?.taskId === taskId) j++;
    await absorbTaskRun(ctx, nodeId, taskId, items.slice(i, j));
    i = j;
  }
}

const plainMsg = (ev) => ev?.k === 'msg' && !(ev.role === 'user' && ev.content?.clientMessageId);

async function absorbTaskRun(ctx, nodeId, taskId, run) {
  const task = await getTask(ctx, taskId);
  if (!task || task.node_id !== nodeId) return; // stray events
  let fence = null;      // reset_seq, read lazily once per stretch of plain messages
  let teamIds = null;
  let pending = [];
  const flush = async () => {
    if (!pending.length) return;
    const batch = pending; pending = [];
    if (fence === null) fence = (await q(ctx.db, 'SELECT reset_seq FROM task_message_resets WHERE task_id = ?', taskId).first())?.reset_seq ?? 0;
    const now = ctx.now();
    const rows = batch.filter(({ seq }) => seq > fence).map(({ seq, ev }) => ({ seq, role: ev.role, content: ev.content ?? {}, ts: ev.ts ?? now }));
    const inserted = [];
    for (let k = 0; k < rows.length; k += EV_BATCH_INSERT_CHUNK) {
      const chunk = rows.slice(k, k + EV_BATCH_INSERT_CHUNK);
      const results = await ctx.db.batch(chunk.map(r => q(ctx.db,
        'INSERT OR IGNORE INTO messages (id, task_id, seq, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        `${taskId}:${r.seq}`, taskId, r.seq, r.role, JSON.stringify(r.content), r.ts)));
      chunk.forEach((r, n) => { const res = results?.[n]; if ((res?.meta?.changes ?? res?.changes ?? 1) > 0) inserted.push(r); });
    }
    if (inserted.length) {
      if (!teamIds) teamIds = await taskTeamIds(ctx, taskId);
      fanOutToTeamsOrOwner(ctx, { t: 'msgs', taskId, messages: inserted }, task.owner_user_id, teamIds);
    }
    const maxSeq = Math.max(...batch.map(x => x.seq));
    await q(ctx.db, 'UPDATE tasks SET last_seq = MAX(last_seq, ?) WHERE id = ?', maxSeq, taskId).run();
    ctx.sendToNode(nodeId, { t: 'ack', taskId, seq: maxSeq });
  };
  for (const item of run) {
    if (!Number.isSafeInteger(item?.seq)) continue;
    if (plainMsg(item.ev)) { pending.push(item); continue; }
    await flush();
    await absorbEvent(ctx, nodeId, item);
    fence = null;   // a messages_reset may just have moved it
  }
  await flush();
}

export async function absorbEvent(ctx, nodeId, { taskId, seq, ev }) {
  const task = await getTask(ctx, taskId);
  if (!task || task.node_id !== nodeId) return; // stray event
  const now = ctx.now();
  // Replay can interleave with live events; task-level fields only ever move
  // forward (message inserts are idempotent by (task_id, seq) regardless).
  const fresh = seq > (task.last_seq ?? 0);

  const resetWatermark = ['msg','messages_reset'].includes(ev.k) ? await q(ctx.db, 'SELECT reset_seq FROM task_message_resets WHERE task_id = ?', taskId).first() : null;
  // An old message can legitimately fill a gap below last_seq, but never
  // cross a durable reset fence. Ack it without inserting/settling anything.
  if (seq <= (resetWatermark?.reset_seq ?? 0)) {
    ctx.sendToNode(nodeId, { t: 'ack', taskId, seq });
    return;
  }

  if (ev.k === 'messages_reset') {
    if (!Number.isSafeInteger(ev.targetSeq) || ev.targetSeq < 1 || ev.targetSeq >= seq) return;
    const payload = JSON.stringify(ev.editPayload ?? {});
    const statements = [
      q(ctx.db, 'DELETE FROM messages WHERE task_id = ? AND seq >= ? AND seq < ?', taskId, ev.targetSeq, seq),
      q(ctx.db, `INSERT INTO task_message_resets VALUES (?,?) ON CONFLICT(task_id) DO UPDATE SET reset_seq = MAX(reset_seq,excluded.reset_seq)`, taskId, seq),
      q(ctx.db, 'INSERT OR IGNORE INTO task_message_edits VALUES (?,?,?,?,?)', taskId, ev.clientMessageId, ev.targetSeq, payload, seq),
      q(ctx.db, 'UPDATE tasks SET session_id = ?, context_tokens = NULL, pending_request = NULL, last_error = NULL, last_seq = MAX(last_seq,?), updated_at = ? WHERE id = ?', ev.sessionId, seq, now, taskId),
      q(ctx.db, "UPDATE outbound_messages SET state = 'cancelled', updated_at = ? WHERE task_id = ? AND state IN ('pending','queued')", now, taskId),
      q(ctx.db, 'DELETE FROM conversation_claims_v2 WHERE task_id = ?', taskId),
    ];
    if (ev.sessionId) statements.push(q(ctx.db,
      'INSERT INTO conversation_claims_v2 (node_id,session_id,source_id,task_id,source_cwd,immutable,claimed_at) VALUES (?,?,?,?,?,0,?)',
      nodeId, ev.sessionId, `rewind:${taskId}:${seq}`, taskId, ev.cwd || task.repo_url || '', now));
    await ctx.db.batch(statements);
    fanOutToTeamsOrOwner(ctx, { t: 'messages_reset', taskId, resetSeq: seq }, task.owner_user_id, await taskTeamIds(ctx, taskId));
    await broadcastTask(ctx, taskId);
  } else if (ev.k === 'msg') {
    // Attribute browser sends from the durable cloud record, not from a
    // caller-controlled event field. Native/imported historical turns remain
    // unattributed; they can only be edited by the task creator.
    if (ev.role === 'user' && ev.content?.clientMessageId) {
      const sent = await q(ctx.db, 'SELECT sender_user_id FROM outbound_messages WHERE task_id = ? AND client_message_id = ?', taskId, ev.content.clientMessageId).first();
      if (sent?.sender_user_id) ev = { ...ev, content: { ...ev.content, senderUserId: sent.sender_user_id } };
    }
    const res = await q(ctx.db,
      'INSERT OR IGNORE INTO messages (id, task_id, seq, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      `${taskId}:${seq}`, taskId, seq, ev.role, JSON.stringify(ev.content ?? {}), ev.ts ?? now,
    ).run();
    const inserted = (res.meta?.changes ?? res.changes ?? 0) > 0;
    const teamIds = inserted || ev.role === 'user' ? await taskTeamIds(ctx, taskId) : null;
    if (inserted) {
      fanOutToTeamsOrOwner(ctx, { t: 'msg', taskId, seq, role: ev.role, content: ev.content, ts: ev.ts ?? now },
        task.owner_user_id, teamIds);
    }
    // The node has now told us this exact send is in the conversation, and
    // the INSERT above (or a previous one, on a replayed event) proves it's
    // stored — only now is the pending bubble retired. Ordering matters:
    // settling first would leave a window where the message exists nowhere
    // at all. Deliberately not gated on `inserted`: a replay whose insert was
    // a no-op still has to clear a pending row left behind by a settle that
    // didn't complete last time.
    if (ev.role === 'user' && ev.content?.clientMessageId) {
      await settleOutboundMessage(ctx, task, ev.content.clientMessageId, teamIds);
    }
  } else if (ev.k === 'status' && fresh) {
    const extra = ev.extra || {};
    const prev = task.status;
    // pending_request only changes when the executor says so — a lease toggle
    // or cost-fuse status event must not wipe an open approval prompt. Same
    // idea for last_error: most status events don't mention it and should
    // leave whatever's there alone, but a retry needs to actually clear a
    // stale error rather than just silently keeping it around once the task
    // is running again — same explicit-clear-flag pattern as clearPending.
    const pending = extra.pendingRequest ? JSON.stringify(extra.pendingRequest)
      : (extra.clearPending ? null : task.pending_request);
    const lastError = extra.error !== undefined ? extra.error : (extra.clearError ? null : task.last_error);
    await q(ctx.db,
      `UPDATE tasks SET status = ?, pending_request = ?, last_error = ?,
         lease = COALESCE(?, lease), updated_at = ? WHERE id = ?`,
      ev.status, pending, lastError, extra.lease ?? null, now, taskId,
    ).run();
    // Stamped before the broadcast so the update the client renders already
    // carries the new timer origin / unread marker, instead of the frontend
    // briefly showing a running task with no elapsed time.
    // A turn that settled with background work still out (extra.background,
    // see the executor's 'result' handler) isn't finished: the agent wakes
    // itself up again when that work reports. No "待 Review" push and no
    // unread marker for it — only the turn that settles with nothing left
    // running gets those.
    const interim = ev.status === 'review' && extra.background > 0;
    if (prev !== ev.status && !interim) await recordActivity(ctx, taskId, prev, ev.status, now);
    await broadcastTask(ctx, taskId);
    if (prev !== ev.status && !interim) {
      notifyStatus(ctx, { ...task, status: ev.status, last_error: extra.error }, extra);
    }
    // The turn just ended — hand the agent whatever the human queued while it
    // was busy. Keyed on the transition, not the new status alone, so a
    // repeated 'running' heartbeat can't release anything mid-turn. Pausing
    // for a human decision is not an ending either (see cannotTakeMessage),
    // which is why this compares the pending request before and after, not
    // just the status. A stop counts as an ending too: 停止 means "drop this
    // turn", not "drop what I queued after it" — and a message sent between
    // the click and the node's 'cancelled' was held, so skipping the release
    // here would strand it as 排队中 forever.
    if (cannotTakeMessage(prev, task.pending_request) && !cannotTakeMessage(ev.status, pending)) {
      await releaseNextQueuedMessage(ctx, { ...task, status: ev.status });
    }
  } else if (ev.k === 'session' && fresh) {
    // A first-turn edit intentionally starts without a resumable session.
    // Claim the actual CLI-generated id when its init event arrives (and
    // likewise track any backend-issued replacement id after a rewind).
    const rewound = await q(ctx.db, 'SELECT reset_seq FROM task_message_resets WHERE task_id = ?', taskId).first();
    if (rewound && ev.sessionId) await ctx.db.batch([
      q(ctx.db, 'DELETE FROM conversation_claims_v2 WHERE task_id = ?', taskId),
      q(ctx.db, 'INSERT INTO conversation_claims_v2 (node_id,session_id,source_id,task_id,source_cwd,immutable,claimed_at) VALUES (?,?,?,?,?,0,?)',
        nodeId, ev.sessionId, `rewind:${taskId}:${rewound.reset_seq}`, taskId, task.repo_url || '', now),
    ]);
    await q(ctx.db, 'UPDATE tasks SET session_id = ?, updated_at = ? WHERE id = ?', ev.sessionId, now, taskId).run();
    await broadcastTask(ctx, taskId);
  } else if (ev.k === 'cost' && fresh) {
    await q(ctx.db, 'UPDATE tasks SET cost_usd = ?, updated_at = ? WHERE id = ?', ev.costUsd, now, taskId).run();
    await broadcastTask(ctx, taskId);
  } else if (ev.k === 'usage' && fresh) {
    await q(ctx.db, 'UPDATE tasks SET context_tokens = ?, updated_at = ? WHERE id = ?', ev.contextTokens, now, taskId).run();
    const contextWindow = Number(ev.contextWindow);
    if (Number.isInteger(contextWindow) && contextWindow > 0) {
      await q(ctx.db,
        `INSERT INTO task_context (task_id, context_window) VALUES (?, ?)
         ON CONFLICT(task_id) DO UPDATE SET context_window = excluded.context_window`,
        taskId, contextWindow).run();
    }
    await broadcastTask(ctx, taskId);
  }

  await q(ctx.db, 'UPDATE tasks SET last_seq = MAX(last_seq, ?) WHERE id = ?', seq, taskId).run();
  ctx.sendToNode(nodeId, { t: 'ack', taskId, seq });
}

// Statuses meaning "the agent stopped, it's the human's move" — the same set
// that already sends a push. Landing on one stamps attention_at, which is what
// puts the unread dot on the conversation (and on its project tab) until
// someone actually looks at it.
const ATTENTION_STATUSES = new Set(['review', 'waiting_human', 'failed']);

// Two timestamps the tasks table can't hold (schema.sql is re-run verbatim on
// every deploy, so no ALTER TABLE — see task_activity's comment there).
// COALESCE on update: each transition only ever sets the one it's about and
// leaves the other's previous value alone.
async function recordActivity(ctx, taskId, prevStatus, nextStatus, now) {
  const runStartedAt = BUSY_STATUSES.has(nextStatus) && !BUSY_STATUSES.has(prevStatus) ? now : null;
  const attentionAt = ATTENTION_STATUSES.has(nextStatus) ? now : null;
  if (!runStartedAt && !attentionAt) return;
  await q(ctx.db,
    `INSERT INTO task_activity (task_id, run_started_at, attention_at) VALUES (?, ?, ?)
     ON CONFLICT(task_id) DO UPDATE SET
       run_started_at = COALESCE(excluded.run_started_at, task_activity.run_started_at),
       attention_at = COALESCE(excluded.attention_at, task_activity.attention_at)`,
    taskId, runStartedAt, attentionAt).run();
}

// run_started_at / attention_at for a list of task rows, in one query (same
// batching approach as attachTeamIds). `seenAtByTask` is the caller's own
// read state — per-user, so it can only ever be attached for a specific
// requester, never to a broadcast that fans out to a whole project.
async function attachActivity(ctx, tasks, seenAtByTask = null) {
  if (!tasks.length) return;
  const ids = tasks.map(t => t.id);
  const [rows, windows] = await Promise.all([
    q(ctx.db, `SELECT task_id, run_started_at, attention_at FROM task_activity WHERE task_id IN (${inClause(ids)})`, ...ids).all(),
    q(ctx.db, `SELECT task_id, context_window FROM task_context WHERE task_id IN (${inClause(ids)})`, ...ids).all(),
  ]);
  const byTask = new Map((rows.results ?? rows).map(r => [r.task_id, r]));
  const windowByTask = new Map((windows.results ?? windows).map(r => [r.task_id, r.context_window]));
  for (const t of tasks) {
    const row = byTask.get(t.id);
    t.run_started_at = row?.run_started_at ?? null;
    t.attention_at = row?.attention_at ?? null;
    t.context_window = windowByTask.get(t.id) ?? null;
    if (seenAtByTask) t.seen_at = seenAtByTask.get(t.id) ?? null;
  }
}

async function seenAtFor(ctx, userId, taskIds) {
  if (!taskIds.length) return new Map();
  const rows = await q(ctx.db,
    `SELECT task_id, seen_at FROM task_reads WHERE user_id = ? AND task_id IN (${inClause(taskIds)})`,
    userId, ...taskIds).all();
  return new Map((rows.results ?? rows).map(r => [r.task_id, r.seen_at]));
}

function notifyStatus(ctx, task, extra = {}) {
  const title = task.title || task.id;
  if (task.status === 'waiting_human') {
    const tool = extra.pendingRequest?.toolName;
    ctx.push({ title: '⏸ 等你决策', body: tool ? `「${title}」请求使用:${tool}` : `「${title}」${extra.note || '在等你回复'}`, taskId: task.id }, task.owner_user_id);
  } else if (task.status === 'review') {
    ctx.push({ title: '✅ 待 Review', body: `「${title}」已完成,等待你审阅`, taskId: task.id }, task.owner_user_id);
  } else if (task.status === 'failed') {
    ctx.push({ title: '❌ 任务失败', body: `「${title}」${(task.last_error || '').slice(0, 120)}`, taskId: task.id }, task.owner_user_id);
  }
}

export async function handleHello(ctx, nodeId, msg) {
  const now = ctx.now();
  const nodeRow = await q(ctx.db, 'SELECT owner_user_id FROM nodes WHERE id = ?', nodeId).first();
  const ownerId = nodeRow?.owner_user_id ?? null;
  await q(ctx.db, "UPDATE nodes SET status = 'online', last_heartbeat_at = ? WHERE id = ?", now, nodeId).run();
  // Recorded before anything is dispatched: task creation reads this back to
  // decide whether this node can run the requested backend at all. A node that
  // predates the version field reports nothing and lands on the v1 default.
  const backends = Array.isArray(msg.backends) ? msg.backends.filter(b => BACKENDS.includes(b)) : [];
  const nodeProtocol = Number(msg.protocolVersion) || 1;
  await q(ctx.db,
    `INSERT INTO node_capabilities (node_id, protocol_version, backends, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET protocol_version = excluded.protocol_version,
       backends = excluded.backends, updated_at = excluded.updated_at`,
    nodeId, nodeProtocol,
    JSON.stringify(Array.isArray(msg.backends) ? backends : [DEFAULT_BACKEND]), now).run();
  // Recorded on every hello so an upgrade is picked up the moment the daemon
  // reconnects — and, just as importantly, so a *downgrade* (a node rolled
  // back to older code) stops the cloud from relying on a capability that's
  // no longer there.
  const features = Array.isArray(msg.features) ? msg.features.filter(f => typeof f === 'string') : [];
  await q(ctx.db,
    `INSERT INTO node_features (node_id, features, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET features = excluded.features, updated_at = excluded.updated_at`,
    nodeId, JSON.stringify(features), now).run();
  // Which agent CLIs this machine actually has, and at what version. Only
  // `versions` is written here: the node reboots with an empty upgrade history
  // (it lives in the daemon's memory), and blanking the column on every hello
  // would throw away the one thing the owner needs after a failed upgrade —
  // the reason it failed. A node too old to report versions at all leaves the
  // row untouched rather than clearing it.
  if (msg.cliVersions && typeof msg.cliVersions === 'object') {
    await q(ctx.db,
      `INSERT INTO node_cli_versions (node_id, versions, upgrades, updated_at) VALUES (?, ?, '{}', ?)
       ON CONFLICT(node_id) DO UPDATE SET versions = excluded.versions, updated_at = excluded.updated_at`,
      nodeId, JSON.stringify(sanitizeCliVersions(msg.cliVersions)), now).run();
  }
  await broadcastNode(ctx, nodeId, ownerId);

  // Reconciliation: the execution site is the truth — its reported state
  // overwrites whatever the cloud thought (including 'unknown').
  const replay = [];
  for (const lt of msg.tasks || []) {
    const cloud = await getTask(ctx, lt.taskId);
    if (!cloud || cloud.node_id !== nodeId) continue;
    if (cloud.status !== lt.status || (cloud.session_id ?? null) !== (lt.sessionId ?? null)
      || cloud.cost_usd !== lt.costUsd || cloud.lease !== lt.lease
      || (cloud.context_tokens ?? null) !== (lt.contextTokens ?? null)) {
      await q(ctx.db,
        'UPDATE tasks SET status = ?, session_id = ?, cost_usd = ?, lease = ?, context_tokens = ?, updated_at = ? WHERE id = ?',
        lt.status, lt.sessionId ?? null, lt.costUsd ?? 0, lt.lease ?? 'daemon', lt.contextTokens ?? null, now, lt.taskId,
      ).run();
      await broadcastTask(ctx, lt.taskId);
    }
    // Opposite direction from the reconciliation above: permission_mode,
    // auto_decide_all and the model-profile override are cloud-issued
    // settings (set via the decision/switch-model routes, pushed to the
    // node as one-shot 'set_permission_mode'/'set_auto_decide_all'/
    // 'set_provider_override' commands) — the node has no way to
    // independently arrive at a different value the way it does for live
    // execution state, so cloud is authoritative for these, not the node.
    // A one-shot push has no way to self-heal if it's ever missed or the
    // node's local write doesn't stick for any reason — found live: a
    // task's auto_decide_all silently drifted back to 0 locally more than
    // once with nothing to notice or correct it, leaving "自动授权所有请求"
    // quietly not actually in effect. Re-asserting on every reconnect
    // closes that gap.
    const entry = {
      taskId: lt.taskId, lastSeq: cloud.last_seq ?? 0,
      permissionMode: cloud.permission_mode, autoDecideAll: !!cloud.auto_decide_all,
    };
    // NULL = legacy/never-switched — assert nothing (tasks created before
    // this column existed can carry a real executor-side override from
    // their original start_task; blindly asserting null would wipe it).
    // '' = explicitly reverted to 默认配置 via switch-model — assert null.
    // Non-empty = pinned to that profile — resolve and assert it.
    if (cloud.model_profile_id && ownerId) {
      const resolved = await resolveProfile(ctx.db, cloud.model_profile_id, ownerId);
      // Profile deleted since -> nothing to re-assert; the executor keeps
      // whatever override it already has (same as before this existed).
      if (resolved) {
        entry.providerOverride = resolved.kind === 'native'
          ? withTaskModel(resolved.provider, await taskModelOverride(ctx.db, lt.taskId))
          : resolved.provider;
        entry.backend = resolved.backend;
      }
    } else if (cloud.model_profile_id === '') {
      entry.providerOverride = null;
    }
    replay.push(entry);
  }
  // This is the one place the node's real protocol version is in hand, so it's
  // where an outdated node actually gets stopped. Everything above still ran:
  // the board stays truthful about what that node is doing. What it does not
  // get is *work* — `provider` and `start_task.provider` were called
  // `anthropic` in v1 with no compatibility layer, so a v1 node would drop
  // them and run against the wrong relay while looking perfectly healthy.
  // Queued work simply stays queued until the daemon is upgraded.
  if (nodeProtocol < PROTOCOL_VERSION) {
    ctx.sendToNode(nodeId, { t: 'hello_ok', tasks: replay, provider: null, upgradeRequired: PROTOCOL_VERSION });
    return;
  }

  // The node always leaves with fresh relay credentials — no local config editing ever needed.
  const provider = ownerId ? await getProviderConfig(ctx.db, ownerId) : null;
  // CLI-upgrade policy rides along for the same reason permission_mode does
  // above: cloud is authoritative, so re-assert it on every connect instead of
  // hoping the one-shot push landed. Cache read only — a node handshake must
  // never wait on registry.npmjs.org; alarm() keeps the cache warm.
  const cliLatest = await cachedCliVersions(ctx.db);
  ctx.sendToNode(nodeId, {
    t: 'hello_ok', tasks: replay, provider,
    cliLatest, cliAutoUpgrade: await autoUpgradeEnabled(ctx.db, nodeId),
    // What this cloud accepts beyond the baseline protocol, so a newer node
    // can use it without the cloud having to be deployed first (or the
    // other way round). 'ev-batch': {t:'evs', items:[{taskId,seq,ev}...]}.
    cloudFeatures: [CLOUD_FEATURE_EV_BATCH],
  });

  // Durable commands are persisted before first delivery and removed only
  // after the executor has written them to local SQLite. Reconnect replay is
  // therefore safe even if a socket accepted send() but died before handling.
  const durable = await q(ctx.db, 'SELECT command_key, payload FROM durable_cmds WHERE node_id = ? ORDER BY created_at', nodeId).all();
  for (const row of durable.results ?? durable) {
    if (!ctx.sendToNode(nodeId, { ...JSON.parse(row.payload), commandKey: row.command_key })) break;
  }

  // Legacy pending commands (created while offline before durable outbox).
  const pend = await q(ctx.db, 'SELECT id, payload FROM pending_cmds WHERE node_id = ? ORDER BY id', nodeId).all();
  for (const row of pend.results ?? pend) {
    if (!ctx.sendToNode(nodeId, JSON.parse(row.payload))) break; // socket died: keep for next hello
    await q(ctx.db, 'DELETE FROM pending_cmds WHERE id = ?', row.id).run();
  }

  // Anything the user sent while this node was away (or into a socket that
  // silently swallowed it) goes out again now. Idempotent at the executor by
  // clientMessageId, so redelivering one that actually did land is a no-op
  // rather than a duplicate turn.
  await flushOutboundMessages(ctx, nodeId);
}

// A node reporting its CLI state out of band — sent whenever an upgrade
// changes state, so "升级中…" and a failure reason reach the open modal
// immediately instead of waiting for the next reconnect. Unlike hello this
// writes both columns: the node is the authority on its own upgrade attempt.
export async function handleCliVersions(ctx, nodeId, msg) {
  const node = await q(ctx.db, 'SELECT owner_user_id FROM nodes WHERE id = ?', nodeId).first();
  if (!node) return;
  await q(ctx.db,
    `INSERT INTO node_cli_versions (node_id, versions, upgrades, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET versions = excluded.versions,
       upgrades = excluded.upgrades, updated_at = excluded.updated_at`,
    nodeId,
    JSON.stringify(sanitizeCliVersions(msg.versions)),
    JSON.stringify(sanitizeCliUpgrades(msg.upgrades)),
    ctx.now()).run();
  await broadcastNode(ctx, nodeId, node.owner_user_id);
}

// Only whitelisted, short, non-secret fields survive — the node already
// strips anything sensitive (native-auth.mjs), this is the cloud refusing to
// store whatever a buggy or hostile executor might send anyway.
function sanitizeNativeAuth(info) {
  const out = {};
  for (const backend of BACKENDS) {
    const v = info?.[backend];
    if (!v || typeof v !== 'object') { out[backend] = null; continue; }
    const clean = { loggedIn: v.loggedIn === true, ...(v.customEndpoint === true ? { customEndpoint: true } : {}) };
    for (const key of ['method', 'provider', 'source', 'customProvider']) {
      if (typeof v[key] === 'string' && v[key]) clean[key] = v[key].slice(0, 64);
    }
    out[backend] = clean;
  }
  return out;
}

// {t:'native_auth', info} — what this node's CLIs are logged in with on
// their own. Drives the 「账号直连」 hints on the board.
export async function handleNativeAuth(ctx, nodeId, msg) {
  const node = await q(ctx.db, 'SELECT owner_user_id FROM nodes WHERE id = ?', nodeId).first();
  if (!node) return;
  await q(ctx.db,
    `INSERT INTO node_native_auth (node_id, info, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET info = excluded.info, updated_at = excluded.updated_at`,
    nodeId, JSON.stringify(sanitizeNativeAuth(msg.info)), ctx.now()).run();
  await broadcastNode(ctx, nodeId, node.owner_user_id);
}

// Push a (usually newly raised) upgrade target to nodes that are already
// connected. hello_ok covers reconnects, but these sockets stay up for days
// at a time — without this, a node would learn about a release only when its
// daemon happened to restart for some other reason, which on a stable box is
// "never". Each node gets its own autoUpgrade flag in the same message so the
// two halves of the policy can't drift apart.
export async function pushCliPolicy(ctx, nodeIds, latest) {
  if (!nodeIds.length) return;
  const rows = await q(ctx.db,
    `SELECT node_id FROM node_settings WHERE auto_upgrade_cli = 0 AND node_id IN (${inClause(nodeIds)})`,
    ...nodeIds).all();
  const off = new Set((rows.results ?? rows).map(r => r.node_id));
  for (const nodeId of nodeIds) {
    ctx.sendToNode(nodeId, { t: 'cli_policy', latest, autoUpgrade: !off.has(nodeId) });
  }
}

export async function handleHeartbeat(ctx, nodeId) {
  const node = await q(ctx.db, 'SELECT status, owner_user_id FROM nodes WHERE id = ?', nodeId).first();
  await q(ctx.db, "UPDATE nodes SET status = 'online', last_heartbeat_at = ? WHERE id = ?", ctx.now(), nodeId).run();
  if (node && node.status === 'offline') {
    // We marked it dead (e.g. its event loop was busy cloning) but the socket
    // survived — ask for a fresh hello so tasks leave 'unknown'.
    await broadcastNode(ctx, nodeId, node.owner_user_id);
    ctx.sendToNode(nodeId, { t: 'resync' });
  }
}

export async function markNodeOffline(ctx, nodeId) {
  const node = await q(ctx.db, 'SELECT owner_user_id, status FROM nodes WHERE id = ?', nodeId).first();
  if (!node || node.status === 'offline') return;
  await q(ctx.db, "UPDATE nodes SET status = 'offline' WHERE id = ?", nodeId).run();
  await broadcastNode(ctx, nodeId, node.owner_user_id);
  const active = await q(ctx.db,
    "SELECT id FROM tasks WHERE node_id = ? AND status IN ('queued','starting','running','waiting_human','idle')", nodeId).all();
  for (const row of active.results ?? active) {
    await q(ctx.db, "UPDATE tasks SET status = 'unknown', updated_at = ? WHERE id = ?", ctx.now(), row.id).run();
    await broadcastTask(ctx, row.id);
  }
  ctx.push({ title: '⚠️ 节点失联', body: `节点「${nodeId}」离线,其任务状态未知`, nodeId }, node.owner_user_id);
}

export async function checkHeartbeats(ctx, timeoutMs = 60_000) {
  const rows = await q(ctx.db, "SELECT id, last_heartbeat_at FROM nodes WHERE status = 'online'").all();
  for (const n of rows.results ?? rows) {
    if ((ctx.now() - (n.last_heartbeat_at ?? 0)) > timeoutMs) await markNodeOffline(ctx, n.id);
  }
}

// ---------- commands to nodes ----------

async function dispatch(ctx, nodeId, cmd) {
  if (!ctx.sendToNode(nodeId, cmd)) {
    await q(ctx.db, 'INSERT INTO pending_cmds (node_id, payload, created_at) VALUES (?, ?, ?)',
      nodeId, JSON.stringify(cmd), ctx.now()).run();
  }
}

// ---------- outbound user messages ----------
// A chat send is the one command whose loss is silent *and* destroys user
// content: every other command can be re-issued by clicking the button again,
// but a message the user already typed is gone with nothing left on screen to
// retry (reported live: "发了一个消息后，直接永久消失"). So a send is not
// fire-and-forget — it is persisted here first, dispatched as a durable
// command, redelivered on every reconnect, and only retired once the node
// echoes it back as its own {k:'msg', role:'user'} event.

const pendingRowToWire = (row) => {
  const payload = JSON.parse(row.payload);
  return {
    clientMessageId: row.client_message_id,
    text: payload.text ?? '',
    images: payload.images ?? [],
    state: row.state,
    attempts: row.attempts,
    createdAt: row.created_at,
    senderUserId: row.sender_user_id ?? null,
  };
};

export async function pendingMessagesFor(ctx, taskId) {
  const rows = await q(ctx.db,
    'SELECT * FROM outbound_messages WHERE task_id = ? ORDER BY created_at', taskId).all();
  return (rows.results ?? rows).map(pendingRowToWire);
}

// Whether any send is still waiting to be delivered anywhere — the Hub uses
// this to keep its alarm alive while nothing else needs it, so a message
// queued for an offline node still gets retried (and eventually times out)
// instead of freezing until some unrelated node reconnects.
export async function hasPendingOutboundMessages(ctx) {
  const row = await q(ctx.db, "SELECT 1 FROM outbound_messages WHERE state = 'pending' LIMIT 1").first();
  return !!row;
}

function userMessagePayload(row) {
  const payload = JSON.parse(row.payload);
  return {
    t: 'user_message', taskId: row.task_id, text: payload.text ?? '',
    images: payload.images ?? [], clientMessageId: row.client_message_id,
  };
}

// Accept-then-deliver: the row is written *before* anything goes on the wire,
// so a send that returns 200 is already recoverable even if the DO dies on
// the very next line. outbound_messages is the only queue for a send —
// deliberately not also durable_cmds, whose ack means "the node wrote it
// down", a weaker signal than the one used here ("the node put it in the
// conversation") and one that would double-send on every reconnect.
// A turn is in flight. Sending into one isn't an error — the CLI accepts the
// write — but the human loses all control of it: it's already gone by the time
// they realise the agent was about to do the thing they were trying to
// redirect, and there's nothing left to edit or take back. Holding it here
// instead keeps it editable and cancellable until the turn actually ends.
const BUSY_STATUSES = new Set(['running', 'starting']);

// Waiting on a permission decision is *not* the end of a turn, even though it
// isn't "running" either: the CLI is still inside the tool call it asked
// about, and a plain message can't reach it at all — a decision travels on a
// different channel (control_request/can_use_tool), so the executor records
// such a message and refuses to deliver it, telling the human to decide and
// re-send (see manager.mjs). Treating it as "turn over" flushed the queue
// straight into that refusal: found live, a message the human had queued
// during the turn was released the moment the agent asked for permission, and
// they were told to send it again by hand.
// Keyed on the pending request itself, not on the status alone: a task left
// in waiting_human with nothing actually pending (a CLI that died mid-prompt)
// must not strand messages in the queue forever.
const cannotTakeMessage = (status, pendingRequest) =>
  BUSY_STATUSES.has(status) || (status === 'waiting_human' && !!pendingRequest);
const isTaskBusy = (task) => cannotTakeMessage(task?.status, task?.pending_request);

// Exactly one, deliberately: delivering it puts the task straight back into
// 'running', so anything else still queued has to wait for *that* turn to end
// too. Draining the whole queue at once would dump every held message into a
// single turn, which is the opposite of what queueing them was for.
// clientMessageId picks a specific held message instead of the oldest — that's
// 直接发送, the per-message "don't wait for the turn to end, send this one
// now". Everything after the lookup is identical: releasing early and
// releasing on schedule are the same operation, they just differ on which row
// and when.
async function releaseNextQueuedMessage(ctx, task, clientMessageId = null) {
  const row = clientMessageId
    ? await q(ctx.db,
      "SELECT * FROM outbound_messages WHERE task_id = ? AND client_message_id = ? AND state = 'queued'",
      task.id, clientMessageId).first()
    : await q(ctx.db,
      "SELECT * FROM outbound_messages WHERE task_id = ? AND state = 'queued' ORDER BY created_at LIMIT 1",
      task.id).first();
  if (!row) return false;
  const now = ctx.now();
  await q(ctx.db,
    "UPDATE outbound_messages SET state = 'pending', updated_at = ? WHERE task_id = ? AND client_message_id = ?",
    now, task.id, row.client_message_id).run();
  const released = { ...row, state: 'pending', updated_at: now };
  const teamIds = await taskTeamIds(ctx, task.id);
  fanOutToTeamsOrOwner(ctx, { t: 'pending_msg', taskId: task.id, pending: pendingRowToWire(released) },
    task.owner_user_id, teamIds);
  await deliverPendingMessage(ctx, released);
  return true;
}

async function acceptUserMessage(ctx, task, clientMessageId, text, images, senderUserId, { queue = false } = {}) {
  const now = ctx.now();
  const existing = await q(ctx.db,
    'SELECT * FROM outbound_messages WHERE task_id = ? AND client_message_id = ?',
    task.id, clientMessageId).first();
  // Same id arriving twice is a retry of one send (a re-sent fetch, an
  // impatient second click), not two messages — keep the original row so the
  // text can never be queued, and therefore answered, twice.
  const hold = queue && isTaskBusy(task);
  if (!existing) {
    await q(ctx.db,
      `INSERT INTO outbound_messages (task_id, client_message_id, node_id, sender_user_id, payload, state, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      task.id, clientMessageId, task.node_id, senderUserId ?? null,
      JSON.stringify({ text, images }), hold ? 'queued' : 'pending', now, now).run();
  }
  const row = existing ?? await q(ctx.db,
    'SELECT * FROM outbound_messages WHERE task_id = ? AND client_message_id = ?',
    task.id, clientMessageId).first();
  const teamIds = await taskTeamIds(ctx, task.id);
  // Visible everywhere immediately — not just in the tab that sent it. A
  // second device (or the same one after a refresh) reads the same row back
  // via GET /messages, so an in-flight message is never invisible content.
  fanOutToTeamsOrOwner(ctx, { t: 'pending_msg', taskId: task.id, pending: pendingRowToWire(row) },
    task.owner_user_id, teamIds);
  // Held for the current turn — nothing goes on the wire, and the row stays
  // editable until releaseNextQueuedMessage picks it up.
  if (row.state === 'queued') return { queued: true, held: true };
  const delivered = await deliverPendingMessage(ctx, row);
  // A node that can't echo the id back can never settle this row, and
  // retrying it would make that node re-run the turn for real — burning relay
  // tokens on a duplicate. So for such a node, delivery is best-effort
  // exactly as it was before this mechanism existed: hand it over once, then
  // settle optimistically. Only matters during an upgrade window; every node
  // that reconnects on current code gets the real guarantee.
  if (delivered && !(await nodeSupports(ctx.db, task.node_id, FEATURE_MESSAGE_ACK))) {
    await settleOutboundMessage(ctx, task, clientMessageId, teamIds);
    return { queued: false };
  }
  return { queued: !delivered };
}

// Best-effort push of one pending row. Returns whether the socket accepted it
// — which is explicitly NOT "delivered": only the node's own echoed event
// settles the row (see settleOutboundMessage), because a half-open socket
// accepts writes that never arrive.
async function deliverPendingMessage(ctx, row) {
  const sent = ctx.sendToNode(row.node_id, userMessagePayload(row));
  await q(ctx.db,
    'UPDATE outbound_messages SET attempts = attempts + 1, updated_at = ? WHERE task_id = ? AND client_message_id = ?',
    ctx.now(), row.task_id, row.client_message_id).run();
  return sent;
}

// The node reported the user message as its own event: the send has landed in
// the conversation for real, so the pending bubble (and its durable command)
// can go. Called from absorbEvent, i.e. only after the message row itself is
// safely in D1.
async function settleOutboundMessage(ctx, task, clientMessageId, teamIds) {
  const row = await q(ctx.db,
    'SELECT 1 FROM outbound_messages WHERE task_id = ? AND client_message_id = ?',
    task.id, clientMessageId).first();
  if (!row) return;
  await q(ctx.db, 'DELETE FROM outbound_messages WHERE task_id = ? AND client_message_id = ?',
    task.id, clientMessageId).run();
  fanOutToTeamsOrOwner(ctx, { t: 'pending_settled', taskId: task.id, clientMessageId, state: 'delivered' },
    task.owner_user_id, teamIds ?? await taskTeamIds(ctx, task.id));
}

// Redelivery pass, run on every hello and from the Hub's alarm: anything
// still pending gets pushed again, and anything that has been pending past
// the TTL is marked failed so the sender sees a retryable bubble instead of
// a message quietly stuck forever. minAgeMs keeps the timer pass from
// re-sending something that was handed to a healthy socket seconds ago —
// a redelivery is harmless (the executor dedupes by id) but pointless.
export async function flushOutboundMessages(ctx, nodeId = null, { minAgeMs = 0 } = {}) {
  const rows = nodeId
    ? await q(ctx.db, "SELECT * FROM outbound_messages WHERE state = 'pending' AND node_id = ? ORDER BY created_at", nodeId).all()
    : await q(ctx.db, "SELECT * FROM outbound_messages WHERE state = 'pending' ORDER BY created_at").all();
  const now = ctx.now();
  for (const row of (rows.results ?? rows)) {
    if (now - row.created_at > OUTBOUND_MESSAGE_TTL_MS) {
      await q(ctx.db,
        "UPDATE outbound_messages SET state = 'failed', updated_at = ? WHERE task_id = ? AND client_message_id = ?",
        now, row.task_id, row.client_message_id).run();
      const task = await getTask(ctx, row.task_id);
      if (task) {
        fanOutToTeamsOrOwner(ctx,
          { t: 'pending_settled', taskId: row.task_id, clientMessageId: row.client_message_id, state: 'failed' },
          task.owner_user_id, await taskTeamIds(ctx, row.task_id));
      }
      continue;
    }
    if (now - (row.updated_at ?? row.created_at) < minAgeMs) continue;
    const sent = await deliverPendingMessage(ctx, row);
    // Same reasoning as acceptUserMessage: a node that can't confirm must be
    // handed a message once, not repeatedly — each redelivery would be a real
    // duplicate turn there. Settle optimistically so it stops being retried.
    if (sent && !(await nodeSupports(ctx.db, row.node_id, FEATURE_MESSAGE_ACK))) {
      const task = await getTask(ctx, row.task_id);
      if (task) await settleOutboundMessage(ctx, task, row.client_message_id);
    }
  }
}

// Explicit user-driven retry of a message the cloud gave up on. Resets the
// clock rather than creating a new row, so the conversation still shows one
// bubble for one thing the user typed.
async function retryOutboundMessage(ctx, task, clientMessageId) {
  const row = await q(ctx.db,
    'SELECT * FROM outbound_messages WHERE task_id = ? AND client_message_id = ?',
    task.id, clientMessageId).first();
  if (!row) return false;
  const now = ctx.now();
  await q(ctx.db,
    "UPDATE outbound_messages SET state = 'pending', node_id = ?, created_at = ?, updated_at = ? WHERE task_id = ? AND client_message_id = ?",
    task.node_id, now, now, task.id, clientMessageId).run();
  const fresh = await q(ctx.db,
    'SELECT * FROM outbound_messages WHERE task_id = ? AND client_message_id = ?',
    task.id, clientMessageId).first();
  fanOutToTeamsOrOwner(ctx, { t: 'pending_msg', taskId: task.id, pending: pendingRowToWire(fresh) },
    task.owner_user_id, await taskTeamIds(ctx, task.id));
  await deliverPendingMessage(ctx, fresh);
  return true;
}

// Push fresh relay credentials to every currently-connected node of a user —
// called right after they save new API settings, so already-running nodes
// pick it up without a restart (offline nodes get it for free via hello_ok).
export async function pushConfigToUser(ctx, userId) {
  const provider = await getProviderConfig(ctx.db, userId);
  if (!provider) return;
  const rows = await q(ctx.db, "SELECT id FROM nodes WHERE owner_user_id = ? AND status = 'online'", userId).all();
  for (const n of rows.results ?? rows) ctx.sendToNode(n.id, { t: 'config', provider });
}

// The pinned-task counterpart to pushConfigToUser. A card that picked a
// profile reads its relay through its own provider_override, not through the
// users.* mirror — so pushConfigToUser never reaches it, and hello_ok's
// re-resolution (see handleHello) only runs when a node reconnects. Until
// then the card keeps spawning its CLI against the profile's *old* base_url,
// which reads to the user as "I changed the URL in Settings and nothing
// happened" — found live: cards on one node kept hitting a relay that had
// been switched away days earlier. Offline nodes still get it for free on
// their next hello, exactly like pushConfigToUser.
export async function pushProfileToPinnedTasks(ctx, userId, profileId) {
  const resolved = await resolveProfile(ctx.db, profileId, userId);
  if (!resolved) return;
  const { provider, backend, kind } = resolved;
  const rows = await q(ctx.db,
    'SELECT id, node_id FROM tasks WHERE model_profile_id = ? AND owner_user_id = ?', profileId, userId).all();
  for (const t of rows.results ?? rows) {
    const taskProvider = kind === 'native' ? withTaskModel(provider, await taskModelOverride(ctx.db, t.id)) : provider;
    ctx.sendToNode(t.node_id, { t: 'set_provider_override', taskId: t.id, provider: taskProvider, backend });
  }
}

async function rowsForNodeChunks(ctx, sqlTemplate, nodeIds) {
  const rows = [];
  for (let offset = 0; offset < nodeIds.length; offset += 90) {
    const chunk = nodeIds.slice(offset, offset + 90);
    const result = await q(ctx.db, sqlTemplate.replace('NODE_IDS', inClause(chunk)), ...chunk).all();
    rows.push(...(result.results ?? result));
  }
  return rows;
}

async function discoverConversationSources(ctx, userId) {
  if (!(await assertTeamMember(ctx, ctx.teamId))) return { denied: true, sources: [], unavailableNodeIds: [] };
  await ctx.db.batch([
    q(ctx.db, 'DELETE FROM conversation_source_cache WHERE expires_at <= ?', ctx.now()),
    q(ctx.db, 'DELETE FROM conversation_history_cursors_v3 WHERE expires_at <= ?', ctx.now()),
    q(ctx.db, 'DELETE FROM conversation_history_cursors_v2 WHERE expires_at <= ?', ctx.now()),
    q(ctx.db, 'DELETE FROM conversation_history_cursors WHERE expires_at <= ?', ctx.now()),
  ]);
  const roots = await authorizedConversationRoots(ctx, userId);
  const grouped = rootsByNode(roots);
  if (!grouped.size) return { denied: false, sources: [], unavailableNodeIds: [] };
  const groupedEntries = [...grouped];
  const scannedGroups = new Map(groupedEntries.slice(0, 90));
  const nodeIds = [...scannedGroups.keys()];
  const [legacyRows, oldClaimRows, claimRows] = await Promise.all([
    rowsForNodeChunks(ctx, 'SELECT node_id,session_id,repo_url AS source_cwd FROM tasks WHERE session_id IS NOT NULL AND node_id IN (NODE_IDS)', nodeIds),
    rowsForNodeChunks(ctx, 'SELECT node_id,session_id,source_cwd FROM conversation_claims WHERE node_id IN (NODE_IDS)', nodeIds),
    rowsForNodeChunks(ctx, 'SELECT node_id,session_id,source_cwd FROM conversation_claims_v2 WHERE node_id IN (NODE_IDS)', nodeIds),
  ]);
  const represented = new Set([...legacyRows, ...oldClaimRows, ...claimRows]
    .map(row => `${row.node_id}\0${row.session_id}\0${row.source_cwd || ''}`));
  const sources = [];
  const unavailableNodeIds = groupedEntries.slice(90).map(([nodeId]) => nodeId);
  await Promise.all([...scannedGroups].map(async ([nodeId, pathSet]) => {
    const result = await ctx.listProjectSessions?.(nodeId, [...pathSet]);
    if (!result) { unavailableNodeIds.push(nodeId); return; }
    for (const session of result.sessions || []) {
      if (!session?.sessionId || !session?.cwd || represented.has(`${nodeId}\0${session.sessionId}\0${session.cwd}`)) continue;
      const id = (await sha256Hex(`${nodeId}\0${session.sessionId}\0${session.cwd}`)).slice(0, 32);
      sources.push({ id, nodeId, sessionId: session.sessionId, cwd: session.cwd, path: session.path || session.cwd, preview: session.preview || '(空会话)', mtime: session.mtime || 0 });
    }
  }));
  sources.sort((a, b) => b.mtime - a.mtime);
  if (sources.length > 500) sources.length = 500;
  if (sources.length) {
    const expiresAt = ctx.now() + SOURCE_CACHE_TTL_MS;
    const statements = [];
    for (let offset = 0; offset < sources.length; offset += 14) {
      const chunk = sources.slice(offset, offset + 14);
      const values = chunk.map(() => '(?,?,?,?,?,?,?)').join(',');
      const params = chunk.flatMap(source => [source.id, source.nodeId, source.sessionId, source.cwd, source.preview, source.mtime, expiresAt]);
      statements.push(q(ctx.db,
        `INSERT INTO conversation_source_cache (source_id,node_id,session_id,source_cwd,preview,mtime,expires_at)
         VALUES ${values} ON CONFLICT(source_id) DO UPDATE SET node_id=excluded.node_id,session_id=excluded.session_id,
         source_cwd=excluded.source_cwd,preview=excluded.preview,mtime=excluded.mtime,expires_at=excluded.expires_at`, ...params));
    }
    await ctx.db.batch(statements);
  }
  return { denied: false, sources, unavailableNodeIds };
}

async function invalidateConversationSource(ctx, nodeId, sessionId, sourceId, taskId, ownerUserId) {
  await ctx.db.batch([
    q(ctx.db, 'DELETE FROM conversation_source_cache WHERE source_id = ?', sourceId),
    q(ctx.db, 'DELETE FROM conversation_history_cursors_v3 WHERE source_id = ?', sourceId),
    q(ctx.db, 'DELETE FROM conversation_history_cursors_v2 WHERE source_id = ?', sourceId),
  ]);
  const roots = await q(ctx.db,
    `SELECT DISTINCT task_teams.team_id FROM tasks
     JOIN task_teams ON task_teams.task_id = tasks.id
     JOIN nodes ON nodes.id = tasks.node_id AND nodes.owner_user_id = tasks.owner_user_id
     JOIN node_teams ON node_teams.node_id = nodes.id AND node_teams.team_id = task_teams.team_id
     WHERE tasks.node_id = ? AND tasks.repo_url IS NOT NULL`, nodeId).all();
  for (const row of roots.results ?? roots) ctx.broadcast({ t: 'conversation_source_claimed', sourceId, taskId }, ownerUserId, row.team_id);
  const node = await q(ctx.db, 'SELECT owner_user_id FROM nodes WHERE id = ?', nodeId).first();
  const personalRoot = node && await q(ctx.db,
    `SELECT 1 FROM tasks WHERE node_id = ? AND owner_user_id = ?
     AND id NOT IN (SELECT task_id FROM task_teams) AND repo_url IS NOT NULL LIMIT 1`, nodeId, node.owner_user_id).first();
  if (personalRoot) ctx.broadcast({ t: 'conversation_source_claimed', sourceId, taskId }, node.owner_user_id, null);
}

// Body of POST /api/tasks, lifted out so the branch route can reuse it — a
// branch is an ordinary task that happens to be born with a session id, so
// every check, insert and dispatch below applies to it unchanged.
//
// `adopting` is the one real difference. Adoption attaches a task to a session
// that already exists in the user's home (only ever a claude one, see below);
// branching *creates* the session first and then hands it here, so it can be
// either backend and must not be refused for not being claude.
// Who may open a terminal on a conversation: anyone who can see it AND owns
// the node it runs on. The second half is the real gate — the shell runs as
// that machine's OS user, so sharing a conversation (or a node) with a
// project must never be read as handing out shell access to its members.
export async function terminalAccess(ctx, userId, taskId) {
  const task = taskId && await getTask(ctx, taskId);
  if (!task) return { error: '对话不存在' };
  const node = await q(ctx.db, 'SELECT id, owner_user_id FROM nodes WHERE id = ?', task.node_id).first();
  if (!node) return { error: '这个对话所在的节点已经不存在了' };
  if (node.owner_user_id !== userId) return { error: '终端只对节点主人开放:shell 以这台机器上的系统用户身份运行' };
  if (task.owner_user_id !== userId) {
    const shared = await q(ctx.db,
      'SELECT 1 FROM task_teams JOIN team_members ON team_members.team_id = task_teams.team_id WHERE task_teams.task_id = ? AND team_members.user_id = ? LIMIT 1',
      taskId, userId).first();
    if (!shared) return { error: '对话不存在' };
  }
  if (!(await nodeSupports(ctx.db, node.id, FEATURE_TERMINAL))) {
    return { error: `节点 ${node.id} 的 executor 还不支持终端,请等它自动升级(约 2-3 分钟)后重试` };
  }
  return { nodeId: node.id, cwd: task.repo_url && isLocalTaskPath(String(task.repo_url)) ? task.repo_url : null };
}

// 「VS Code」 on a node — for a conversation (opens in its directory) or the
// node itself. Same rule as the terminal: the editor runs as the node's
// system user, so only the node's owner gets it.
export async function vscodeAccess(ctx, userId, { taskId, nodeId }) {
  let cwd = null;
  if (taskId) {
    const access = await terminalAccess(ctx, userId, taskId);
    if (access.error) return { error: access.error.replace('终端只对', 'VS Code 只对').replace('shell 以', '编辑器以') };
    nodeId = access.nodeId;
    cwd = access.cwd;
  } else {
    const node = nodeId && await q(ctx.db, 'SELECT owner_user_id FROM nodes WHERE id = ?', nodeId).first();
    if (!node) return { error: '节点不存在' };
    if (node.owner_user_id !== userId) return { error: 'VS Code 只对节点主人开放' };
  }
  if (!(await nodeSupports(ctx.db, nodeId, FEATURE_VSCODE))) {
    return { error: `节点 ${nodeId} 还不支持 VS Code:Windows 节点暂不支持(code-server 没有 Windows 版);其他系统请等 executor 自动升级(约 2-3 分钟)后重试` };
  }
  return { nodeId, cwd };
}

// What the editor's side-bar Claude Code / Codex should run on, from the
// choice the user made when opening it: 'native' (or nothing) = the node's
// own login and config; a profile id = that relay profile — only the user's
// own, only a relay one (a 本机账号 profile *is* the native choice), and
// only for its own CLI.
export async function vscodeAgentConfig(db, userId, { claudeProfileId, codexProfileId }) {
  const pick = async (profileId, backend) => {
    if (!profileId || profileId === 'native') return null;
    const r = await resolveProfile(db, profileId, userId);
    if (!r || r.kind === 'native' || r.backend !== backend) return null;
    return r.provider;
  };
  return { claude: await pick(claudeProfileId, 'claude'), codex: await pick(codexProfileId, 'codex') };
}

// A terminal-only conversation: no agent, no model, nothing dispatched — the
// node only ever hears about it when its terminal is opened. Same node rules
// as any conversation, plus the terminal's own (node owner only).
async function createTerminalTask(ctx, body, userId) {
  const { title, nodeId, repoUrl } = body || {};
  if (!nodeId) return err(400, 'nodeId required');
  if (!(await assertTeamMember(ctx, ctx.teamId))) return err(403, 'not a member of that team');
  const node = ctx.teamId
    ? await q(ctx.db, 'SELECT id, owner_user_id FROM nodes WHERE id = ? AND id IN (SELECT node_id FROM node_teams WHERE team_id = ?)', nodeId, ctx.teamId).first()
    : await q(ctx.db, 'SELECT id, owner_user_id FROM nodes WHERE id = ? AND owner_user_id = ?', nodeId, userId).first();
  if (!node) return err(400, `unknown node: ${nodeId}`);
  if (node.owner_user_id !== userId) return err(403, '终端只对节点主人开放:shell 以这台机器上的系统用户身份运行');
  if (!(await nodeSupports(ctx.db, nodeId, FEATURE_TERMINAL))) {
    return err(409, `节点 ${nodeId} 的 executor 还不支持终端,请等它自动升级(约 2-3 分钟)后重试`);
  }
  const id = ulid();
  const now = ctx.now();
  const cwd = repoUrl && isLocalTaskPath(String(repoUrl)) ? String(repoUrl) : null;
  const statements = [
    q(ctx.db, `INSERT INTO tasks (id, title, spec, repo_url, node_id, owner_user_id, team_id, status, permission_mode, created_at, updated_at)
      VALUES (?, ?, '', ?, ?, ?, ?, 'idle', 'default', ?, ?)`, id, String(title || '').trim() || `终端 · ${nodeId}`, cwd, nodeId, userId, ctx.teamId || null, now, now),
    q(ctx.db, "INSERT INTO task_agent_modes (task_id, mode) VALUES (?, 'terminal')", id),
  ];
  if (ctx.teamId) statements.push(q(ctx.db, 'INSERT INTO task_teams (task_id, team_id) VALUES (?, ?)', id, ctx.teamId));
  await ctx.db.batch(statements);
  const task = await broadcastTask(ctx, id);
  return ok({ task });
}

async function createTask(ctx, body, userId, { adopting = true } = {}) {
  if (body?.terminal === true) return createTerminalTask(ctx, body, userId);
  const { title, spec, repoUrl, baseBranch, nodeId, permissionMode, resumeSessionId } = body || {};
  // Which CLI's store the adopted session lives in. Absent = claude, which is
  // all the per-path picker ever offered; the node-wide list (GET
  // /api/nodes/:id/inheritable) reports codex ones too, tagged.
  const resumeBackend = BACKENDS.includes(body?.resumeBackend) ? body.resumeBackend : DEFAULT_BACKEND;
  let { modelProfileId } = body || {};
  // The first message of a new conversation can carry attachments exactly
  // like any later one (draftpane.jsx's composer is the same composer) —
  // they ride along with spec rather than as a separate follow-up send, so
  // the agent sees text and image in one turn.
  const images = Array.isArray(body?.images) ? body.images : [];
  // spec (the first message) is normally required, but images alone are a
  // complete message too ("what's wrong with this screenshot?"), and
  // resuming an existing external session already has content to pick up
  // from — the task can be created and its history imported immediately,
  // with the CLI left idle until the user actually sends something.
  if (!title || (!spec && !images.length && !resumeSessionId) || !nodeId) return err(400, 'title, nodeId required (spec or images required unless resumeSessionId is set)');
  const imageError = imageBatchError(images);
  if (imageError) return err(400, imageError);
  if (!(await assertTeamMember(ctx, ctx.teamId))) return err(403, 'not a member of that team');
  // The node must be usable from the scope the task is being created in —
  // a node shared with this project for a project task, or a node you
  // personally own for a personal task (yours stays usable from personal
  // scope even once you've also shared it with a project — see the node
  // list route's comment; ownership isn't exclusive the way task sharing
  // is). No more "any teammate's node is fair game because we're both on
  // some team together," though — team scope still requires the explicit
  // node_teams binding.
  const node = ctx.teamId
    ? await q(ctx.db, `SELECT id FROM nodes WHERE id = ? AND id IN (SELECT node_id FROM node_teams WHERE team_id = ?)`, nodeId, ctx.teamId).first()
    : await q(ctx.db, `SELECT id FROM nodes WHERE id = ? AND owner_user_id = ?`, nodeId, userId).first();
  if (!node) return err(400, `unknown node: ${nodeId}`);
  if (resumeSessionId) {
    const occupiedTask = await q(ctx.db, 'SELECT id FROM tasks WHERE node_id = ? AND session_id = ? AND COALESCE(repo_url,\'\') = ? LIMIT 1', nodeId, resumeSessionId, repoUrl || '').first();
    const occupiedClaim = await q(ctx.db, 'SELECT task_id FROM conversation_claims_v2 WHERE node_id = ? AND session_id = ? AND source_cwd = ?', nodeId, resumeSessionId, repoUrl || '').first();
    if (occupiedTask || occupiedClaim) return err(409, '这个会话已经接到另一个 AgentHub 对话上了,刷新后打开那个对话即可');
  }
  // {native:{backend, model}}: the official login on that node with a model
  // picked in the pane — resolves to the account's native profile for that
  // CLI (created on first use) plus a per-conversation model.
  let nativeModel = null;
  if (body?.native) {
    const nativeBackend = body.native.backend || DEFAULT_BACKEND;
    if (!BACKENDS.includes(nativeBackend)) return err(400, `unknown backend: ${nativeBackend}`);
    const refusal = await nativeRefusal(ctx.db, nodeId, userId);
    if (refusal) return err(409, refusal);
    modelProfileId = await ensureNativeProfile(ctx.db, userId, nativeBackend, ctx.now());
    nativeModel = cleanModelName(body.native.model);
  }
  let provider;
  let backend = DEFAULT_BACKEND;
  let kind = 'relay';
  if (modelProfileId) {
    const resolved = await resolveProfile(ctx.db, modelProfileId, userId);
    if (!resolved) return err(404, `unknown model profile: ${modelProfileId}`);
    ({ provider, backend, kind } = resolved);
  }
  // An older executor reads a native provider as "no relay configured" and
  // fails the task with advice about Settings that doesn't apply; and a
  // native profile is the node owner's own account, not a teammate's.
  if (kind === 'native') {
    const refusal = await nativeRefusal(ctx.db, nodeId, userId);
    if (refusal) return err(409, refusal);
    provider = withTaskModel(provider, nativeModel);
  }
  // Refuse up-front rather than dispatching work the node can't do — the
  // spawn would go wrong in some backend-specific way and the resulting
  // error would say nothing about the actual cause. Only on evidence the
  // node itself supplied (cap.known): a node that has never connected to
  // this cloud version stays dispatchable, and its task simply queues, which
  // is what happened before backends existed.
  const cap = await nodeCapabilities(ctx.db, nodeId);
  if (cap.known && cap.protocolVersion < PROTOCOL_VERSION) {
    return err(409, `节点 ${nodeId} 运行的是旧版 executor(协议 v${cap.protocolVersion},当前 v${PROTOCOL_VERSION}),请先升级该节点再派单`);
  }
  if (cap.known && !cap.backends.includes(backend)) {
    return err(409, `节点 ${nodeId} 上没有安装 ${backend} CLI,无法运行这个模型档案`);
  }
  // A node that predates start_task.images would drop them and answer about
  // a picture it never got — a wrong answer that looks like a working one.
  // Refuse instead; nodes self-update within a couple of minutes, so this
  // only ever shows up in the window right after a cloud deploy.
  if (images.length && !(await nodeSupports(ctx.db, nodeId, FEATURE_TASK_IMAGES))) {
    return err(409, `节点 ${nodeId} 的 executor 还不支持在新对话的第一条消息里带图片,请等它自动升级(约 2-3 分钟)后重试`);
  }
  // Session adoption only discovers claude histories today (see
  // list_project_sessions), so a resumeSessionId is always a claude session
  // id — and a session id belongs to exactly one agent CLI's on-disk store.
  // The frontend filters the choices; reaching here means a stale page or a
  // direct API call.
  if (adopting && resumeSessionId && backend !== resumeBackend) {
    return err(409, `无法用 ${backend} 接管一个 ${resumeBackend} 会话:会话 ID 不通用,请先把模型切到 ${resumeBackend}`);
  }
  // Fixed here, from the project the conversation is created in — see
  // task_agent_modes in schema.sql.
  const agentMode = (await teamKind(ctx.db, ctx.teamId)) === 'multi' ? 'multi' : 'single';
  const modeRefusal = await multiAgentRefusal(ctx.db, nodeId, agentMode, backend);
  if (modeRefusal) return err(409, modeRefusal);
  const id = ulid();
  const now = ctx.now();
  // No hardcoded 'main' fallback here — many repos default to 'master' or
  // something else. Leaving base_branch unset when the caller didn't pick
  // one lets the executor detect the clone's actual default branch.
  const createStatements = [q(ctx.db,
    `INSERT INTO tasks (id, title, spec, repo_url, base_branch, node_id, owner_user_id, team_id, status, permission_mode, session_id, model_profile_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
    id, title, spec || '', repoUrl ?? null, baseBranch || null, nodeId, userId, ctx.teamId || null, permissionMode ?? 'bypassPermissions', resumeSessionId || null, modelProfileId || null, now, now,
  )];
  if (resumeSessionId) {
    const sourceId = (await sha256Hex(`${nodeId}\0${resumeSessionId}\0${repoUrl || ''}`)).slice(0, 32);
    createStatements.push(q(ctx.db,
      'INSERT INTO conversation_claims_v2 (node_id,session_id,source_id,task_id,source_cwd,immutable,claimed_at) VALUES (?,?,?,?,?,0,?)',
      nodeId, resumeSessionId, sourceId, id, repoUrl || '', now,
    ));
  }
  if (ctx.teamId) createStatements.push(q(ctx.db, 'INSERT INTO task_teams (task_id, team_id) VALUES (?, ?)', id, ctx.teamId));
  if (agentMode === 'multi') createStatements.push(q(ctx.db, 'INSERT INTO task_agent_modes (task_id, mode) VALUES (?, ?)', id, agentMode));
  if (kind === 'native' && nativeModel) createStatements.push(q(ctx.db, 'INSERT INTO task_model_overrides (task_id, model) VALUES (?, ?)', id, nativeModel));
  try { await ctx.db.batch(createStatements); }
  catch { return err(409, 'this Claude session was connected concurrently; refresh and open the existing conversation'); }
  // Creating a task while viewing a project starts it shared with that
  // project (same UX as before) — more can be added/removed afterward via
  // POST/DELETE /api/tasks/:id/teams/:teamId. tasks.team_id above is now
  // unused legacy; task_teams is the actual source of truth.
  await dispatch(ctx, nodeId, {
    t: 'start_task',
    task: {
      id, title, spec: spec || '', repoUrl: repoUrl ?? null, baseBranch: baseBranch || null,
      permissionMode: permissionMode ?? 'bypassPermissions', sessionId: resumeSessionId || null,
      // Deliberately not persisted in tasks.spec: that column is the
      // human-readable original ask shown in the 信息 tab, and the images
      // are already durable either on the socket or in pending_cmds (see
      // dispatch), then in messages.content once the node echoes the turn.
      ...(images.length ? { images } : {}),
      ...(provider ? { provider } : {}),
      ...(backend !== DEFAULT_BACKEND ? { backend } : {}),
      ...agentModeField(agentMode),
    },
  });
  if (repoUrl) {
    await q(ctx.db,
      `INSERT INTO recent_repos (owner_user_id, repo_url, last_used_at) VALUES (?, ?, ?)
       ON CONFLICT(owner_user_id, repo_url) DO UPDATE SET last_used_at = excluded.last_used_at`,
      userId, repoUrl, now).run();
  }
  // Whatever model was picked for this task becomes the sticky default for
  // the next new-task draft (draftpane.jsx reads this back via GET
  // /api/model-profiles) — "changed once, defaults to that from now on."
  await q(ctx.db, 'UPDATE users SET last_model_profile_id = ? WHERE id = ?', modelProfileId || null, userId).run();
  const task = await broadcastTask(ctx, id);
  return ok({ task });
}

// ---------- user-facing API (returns {status, body}) ----------
// ctx.userId must be set by the caller for every route below.

// Shared by POST /api/nodes (installer holding a session token) and the
// /connect approval (installer holding nothing). teamId is explicit rather
// than read off ctx so the approval can bind to the project picked on the page.
async function enrollNode(ctx, { id, tokenHash, labels, autoName, teamId }) {
  const userId = ctx.userId;
  // Two enrollment intents share this route, and they want opposite things
  // when the id is already in use:
  //
  //   autoName=true  — "add a machine". The installer derived the id from
  //     hostname+username without anyone choosing it, so a collision is an
  //     accident, and the ON CONFLICT below would silently rotate the token
  //     of whatever machine already holds that id, knocking it offline for
  //     good (it can't re-auth, and nothing tells its owner why). Step to
  //     the next free suffix instead and hand the real id back so the
  //     installer writes *that* into its config.
  //   autoName=false — "repair / re-enroll this exact node" (the offline
  //     repair one-liner, which passes the existing id deliberately).
  //     Rotating the token is the entire point there, so it is left alone.
  let assignedId = id;
  if (autoName) {
    for (let suffix = 2; await q(ctx.db, 'SELECT 1 FROM nodes WHERE id = ?', assignedId).first(); suffix++) {
      assignedId = `${id}-${suffix}`;
    }
  } else {
    const existing = await q(ctx.db, 'SELECT owner_user_id FROM nodes WHERE id = ?', id).first();
    if (existing && existing.owner_user_id !== userId) return err(409, 'node id already taken');
  }
  const registeredId = assignedId;
  await q(ctx.db,
    `INSERT INTO nodes (id, token_hash, owner_user_id, labels, status, created_at) VALUES (?, ?, ?, ?, 'offline', ?)
     ON CONFLICT(id) DO UPDATE SET token_hash = excluded.token_hash, labels = excluded.labels`,
    registeredId, tokenHash, userId, JSON.stringify(labels ?? []), ctx.now()).run();
  // The team active in the browser when "添加节点" generated this install
  // command (see board.jsx) becomes this node's initial project — same
  // starting-point UX as before, but now additive rather than exclusive:
  // re-running install against an existing node id doesn't remove any
  // project associations it already picked up since then.
  if (teamId) {
    await q(ctx.db, 'INSERT OR IGNORE INTO node_teams (node_id, team_id) VALUES (?, ?)', registeredId, teamId).run();
  }
  // Tell any open browser about it right away. Enrollment used to be silent,
  // so a freshly installed machine only showed up once its daemon connected
  // and markNodeOnline() broadcast — leaving the first-run wizard, which
  // promises the machine "will appear here automatically", staring at an
  // empty list for however long the daemon took to start.
  await broadcastNode(ctx, registeredId, userId);
  // The installer must use the id we actually registered, not the one it
  // asked for — under autoName they differ whenever there was a collision.
  return ok({ id: registeredId });
}

export async function api(ctx, method, pathname, body) {
  const seg = pathname.split('/').filter(Boolean); // ['api', ...]
  const route = seg.slice(1);
  const userId = ctx.userId;
  if (!userId) return err(401, 'unauthorized');

  if (method === 'GET' && route[0] === 'tasks' && route.length === 1) {
    // assertTeamMember and the main list query don't depend on each other
    // (the WHERE clause below already scopes correctly on its own) — running
    // them concurrently instead of sequentially awaiting one after the other
    // saves a full D1 round trip on every load, which matters most exactly
    // when it's felt: switching between personal/project views (reported
    // live as noticeably sluggish).
    // owner_username only actually differs from "me" in team view, but it's
    // cheap to always include — lets the UI show "谁创建的" without a
    // separate round trip once more than one person's tasks are in the list.
    const [isMember, tasks] = await Promise.all([
      assertTeamMember(ctx, ctx.teamId), scopedTasks(ctx, userId),
    ]);
    if (!isMember) return err(403, 'not a member of that team');
    const seen = await seenAtFor(ctx, userId, tasks.map(t => t.id));
    await Promise.all([
      attachTeamIds(ctx, tasks), attachTaskBackends(ctx.db, tasks), attachActivity(ctx, tasks, seen),
      attachAgentModes(ctx.db, tasks),
    ]);
    return ok({ tasks });
  }

  if (method === 'GET' && route[0] === 'conversation-sources' && route.length === 1) {
    const discovered = await discoverConversationSources(ctx, userId);
    if (discovered.denied) return err(403, 'not a member of that team');
    // Revalidate after the node round trip so a removed membership/node/root
    // cannot leak a preview from stale authority.
    if (!(await assertTeamMember(ctx, ctx.teamId))) return err(403, 'not a member of that team');
    const stillAuthorized = rootsByNode(await authorizedConversationRoots(ctx, userId));
    discovered.sources = discovered.sources.filter(source => stillAuthorized.get(source.nodeId)?.has(source.cwd));
    return ok({
      sources: discovered.sources.map(({ sessionId, ...source }) => source),
      unavailableNodeIds: discovered.unavailableNodeIds,
    });
  }

  if (method === 'GET' && route[0] === 'conversation-sources' && route.length === 3 && route[2] === 'history') {
    const sourceId = route[1];
    const now = ctx.now();
    let source = await q(ctx.db,
      'SELECT node_id AS nodeId,session_id AS sessionId,source_cwd AS cwd,preview,mtime FROM conversation_source_cache WHERE source_id = ? AND expires_at > ?',
      sourceId, now).first();
    if (!source) {
      const discovered = await discoverConversationSources(ctx, userId);
      if (discovered.denied) return err(403, 'not a member of that team');
      source = discovered.sources.find(item => item.id === sourceId);
    }
    if (!source) {
      if (await q(ctx.db, 'SELECT 1 FROM conversation_claims_v2 WHERE source_id = ?', sourceId).first()) {
        return err(409, 'conversation source has already been activated; refresh the conversation list');
      }
      return err(404, 'conversation source not found or node unavailable');
    }
    const cursorId = String(body?.cursor || '');
    const [claimedBefore, rootRowsBefore, memberBefore, cursor] = await Promise.all([
      q(ctx.db, 'SELECT 1 FROM conversation_claims_v2 WHERE node_id = ? AND session_id = ? AND source_cwd = ?', source.nodeId, source.sessionId, source.cwd).first(),
      authorizedConversationRoots(ctx, userId),
      assertTeamMember(ctx, ctx.teamId),
      cursorId ? q(ctx.db,
        `DELETE FROM conversation_history_cursors_v3 WHERE id = ? AND source_id = ? AND expires_at > ?
         RETURNING before_offset,boundary_hash,file_size,file_mtime`, cursorId, sourceId, now).first() : Promise.resolve(null),
    ]);
    if (claimedBefore) return err(409, 'conversation source has already been activated; refresh the conversation list');
    if (!memberBefore || !rootsByNode(rootRowsBefore).get(source.nodeId)?.has(source.cwd)) {
      return err(403, 'conversation source is no longer available in this scope');
    }
    if (cursorId && !cursor) return err(400, 'history cursor expired or already used; reopen the conversation');
    const before = cursor?.before_offset ?? null;
    const cursorBoundaryHash = cursor?.boundary_hash ?? null;
    const cursorFileSize = cursor?.file_size ?? null;
    const cursorFileMtime = cursor?.file_mtime ?? null;
    const details = body?.details === '1' || body?.details === 1 || body?.details === true;
    const result = await ctx.readProjectSession?.(source.nodeId, source.sessionId, source.cwd, {
      before, boundaryHash: cursorBoundaryHash, fileSize: cursorFileSize,
      fileMtime: cursorFileMtime, turns: cursorId ? 10 : 1, includeTools: !!cursorId || details,
    });
    if (!result) return err(503, 'node unavailable while reading conversation history');
    if (result.stale) return err(409, 'conversation history changed; reopen it to load the latest turn');
    const [claimedAfter, rootRowsAfter, memberAfter] = await Promise.all([
      q(ctx.db, 'SELECT 1 FROM conversation_claims_v2 WHERE node_id = ? AND session_id = ? AND source_cwd = ?', source.nodeId, source.sessionId, source.cwd).first(),
      authorizedConversationRoots(ctx, userId), assertTeamMember(ctx, ctx.teamId),
    ]);
    if (claimedAfter) return err(409, 'conversation source was activated while loading; open the normal conversation');
    const finalRoots = rootsByNode(rootRowsAfter);
    if (!memberAfter || !finalRoots.get(source.nodeId)?.has(source.cwd)) {
      return err(403, 'conversation source is no longer available in this scope');
    }
    let nextCursor = null;
    const canPage = result.hasMore && result.nextBefore != null && result.nextBoundaryHash
      && Number.isFinite(Number(result.fileSize)) && Number.isFinite(Number(result.fileMtime));
    if (canPage) {
      const proposedCursor = ulid();
      const cursor = await q(ctx.db,
        `INSERT INTO conversation_history_cursors_v3 (id,source_id,before_offset,boundary_hash,file_size,file_mtime,expires_at) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(source_id,before_offset) DO UPDATE SET boundary_hash=excluded.boundary_hash,file_size=excluded.file_size,
         file_mtime=excluded.file_mtime,expires_at=excluded.expires_at RETURNING id`,
        proposedCursor, sourceId, result.nextBefore, result.nextBoundaryHash, result.fileSize, result.fileMtime, now + SOURCE_CACHE_TTL_MS).first();
      nextCursor = cursor.id;
    }
    const pageKey = cursorId || 'latest';
    const messages = (result.events || []).map((event, index) => ({
      seq: index + 1, historyKey: `${pageKey}:${index}`, role: event.role, content: event.content, created_at: source.mtime,
    }));
    return ok({ messages, hiddenDetailCount: result.hiddenDetailCount || 0, hasMore: !!nextCursor, nextCursor });
  }

  if (method === 'POST' && route[0] === 'conversation-sources' && route.length === 3 && route[2] === 'activate') {
    const sourceId = route[1];
    const text = String(body?.text || '').trim();
    if (!text) return err(400, 'text required');
    const discovered = await discoverConversationSources(ctx, userId);
    if (discovered.denied) return err(403, 'not a member of that team');
    const source = discovered.sources.find(item => item.id === sourceId);
    if (!source) {
      const claim = await q(ctx.db, 'SELECT node_id,session_id,task_id FROM conversation_claims_v2 WHERE source_id = ?', sourceId).first();
      const existing = claim && await existingTaskInScope(ctx, await getTask(ctx, claim.task_id), userId);
      if (!existing) return err(404, 'conversation source not found or node unavailable');
      await dispatch(ctx, existing.node_id, { t: 'user_message', taskId: existing.id, text });
      await invalidateConversationSource(ctx, claim.node_id, claim.session_id, sourceId, existing.id, existing.owner_user_id);
      return ok({ task: existing, reused: true, messageForwarded: true });
    }
    const postRoots = rootsByNode(await authorizedConversationRoots(ctx, userId));
    if (!(await assertTeamMember(ctx, ctx.teamId)) || !postRoots.get(source.nodeId)?.has(source.cwd)) {
      return err(403, 'conversation source is no longer available in this scope');
    }

    const existingClaim = await q(ctx.db, 'SELECT task_id FROM conversation_claims_v2 WHERE node_id = ? AND session_id = ? AND source_cwd = ?', source.nodeId, source.sessionId, source.cwd).first();
    if (existingClaim) {
      const existing = await existingTaskInScope(ctx, await getTask(ctx, existingClaim.task_id), userId);
      if (!existing) return err(409, 'conversation was already activated in another scope');
      if (existing.status === 'queued') {
        const commandKey = `start:${existing.id}`;
        const payload = { t: 'start_task', task: { id: existing.id, title: existing.title, spec: existing.spec, repoUrl: existing.repo_url, baseBranch: null, permissionMode: existing.permission_mode, sessionId: existing.session_id, sourceCwd: source.cwd, ...agentModeField(await taskAgentMode(ctx.db, existing.id)) } };
        await q(ctx.db, 'INSERT OR IGNORE INTO durable_cmds (command_key,node_id,payload,created_at) VALUES (?,?,?,?)', commandKey, existing.node_id, JSON.stringify(payload), ctx.now()).run();
        ctx.sendToNode(existing.node_id, { ...payload, commandKey });
      }
      await dispatch(ctx, existing.node_id, { t: 'user_message', taskId: existing.id, text });
      await invalidateConversationSource(ctx, source.nodeId, source.sessionId, sourceId, existing.id, existing.owner_user_id);
      return ok({ task: existing, reused: true, messageForwarded: true });
    }

    // Continuing an external session inside a multiagent project hands it to
    // the orchestrator from here on, same as any conversation created there.
    // Claimed sessions are always claude ones (see createTask), so only the
    // node needs checking.
    const agentMode = (await teamKind(ctx.db, ctx.teamId)) === 'multi' ? 'multi' : 'single';
    const modeRefusal = await multiAgentRefusal(ctx.db, source.nodeId, agentMode, 'claude');
    if (modeRefusal) return err(409, modeRefusal);
    const taskId = `S${sourceId.slice(0, 25)}`;
    const now = ctx.now();
    const titleLine = (source.preview || text).split('\n')[0].trim();
    const title = titleLine.length > 40 ? titleLine.slice(0, 40) + '…' : (titleLine || '历史对话');
    const commandKey = `start:${taskId}`;
    const payload = { t: 'start_task', task: { id: taskId, title, spec: text, repoUrl: source.cwd, baseBranch: null, permissionMode: 'bypassPermissions', sessionId: source.sessionId, sourceCwd: source.cwd, ...agentModeField(agentMode) } };
    const statements = [
      q(ctx.db, 'INSERT INTO conversation_claims_v2 (node_id,session_id,source_id,task_id,source_cwd,immutable,claimed_at) VALUES (?,?,?,?,?,1,?)', source.nodeId, source.sessionId, sourceId, taskId, source.cwd, now),
      q(ctx.db, `INSERT INTO tasks (id,title,spec,repo_url,node_id,owner_user_id,team_id,status,permission_mode,session_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'queued','bypassPermissions',?,?,?)`, taskId, title, text, source.cwd, source.nodeId, userId, ctx.teamId || null, source.sessionId, now, now),
      ...(ctx.teamId ? [q(ctx.db, 'INSERT INTO task_teams (task_id,team_id) VALUES (?,?)', taskId, ctx.teamId)] : []),
      ...(agentMode === 'multi' ? [q(ctx.db, 'INSERT INTO task_agent_modes (task_id,mode) VALUES (?,?)', taskId, agentMode)] : []),
      q(ctx.db, 'INSERT INTO durable_cmds (command_key,node_id,payload,created_at) VALUES (?,?,?,?)', commandKey, source.nodeId, JSON.stringify(payload), now),
    ];
    try { await ctx.db.batch(statements); }
    catch {
      const winner = await q(ctx.db, 'SELECT task_id FROM conversation_claims_v2 WHERE node_id = ? AND session_id = ? AND source_cwd = ?', source.nodeId, source.sessionId, source.cwd).first();
      const task = winner && await existingTaskInScope(ctx, await getTask(ctx, winner.task_id), userId);
      if (!task) return err(409, 'conversation was already activated in another scope');
      await dispatch(ctx, task.node_id, { t: 'user_message', taskId: task.id, text });
      return ok({ task, reused: true, messageForwarded: true });
    }
    ctx.sendToNode(source.nodeId, { ...payload, commandKey });
    const task = await broadcastTask(ctx, taskId);
    await invalidateConversationSource(ctx, source.nodeId, source.sessionId, sourceId, taskId, userId);
    return ok({ task, reused: false, messageForwarded: true });
  }

  if (method === 'POST' && route[0] === 'tasks' && route.length === 1) {
    return createTask(ctx, body, userId);
  }

  // Deep-link support: a task URL (#/task/<id>) can reference a task that
  // isn't part of whichever scope (personal/project) happens to be active
  // in the sidebar right now — most commonly a project task opened from a
  // notification or shared link while still viewing "个人". The scoped list
  // endpoint above deliberately excludes it (that's correct for the list),
  // but the creator or any member of one of its projects should still be
  // able to open it directly — this is the one route that resolves a task
  // by id independent of ctx.teamId, so the frontend can fetch-and-render
  // it even when it's outside the currently active scope.
  if (method === 'GET' && route[0] === 'tasks' && route.length === 2) {
    const taskId = route[1];
    const task = await q(ctx.db,
      `SELECT tasks.*, users.username AS owner_username FROM tasks
       LEFT JOIN users ON users.id = tasks.owner_user_id WHERE tasks.id = ?`, taskId).first();
    if (!task) return err(404, 'task not found');
    const teamIds = await taskTeamIds(ctx, taskId);
    if (task.owner_user_id !== userId) {
      const rows = await q(ctx.db, 'SELECT team_id FROM team_members WHERE user_id = ?', userId).all();
      const myTeamIds = new Set((rows.results ?? rows).map(r => r.team_id));
      if (!teamIds.some(t => myTeamIds.has(t))) return err(404, 'task not found');
    }
    task.teamIds = teamIds;
    task.backend = await taskBackend(ctx.db, task);
    await attachModelOverrides(ctx.db, [task]);
    await attachAgentModes(ctx.db, [task]);
    await attachActivity(ctx, [task], await seenAtFor(ctx, userId, [taskId]));
    return ok({ task });
  }

  if (route[0] === 'tasks' && route.length >= 3) {
    const taskId = route[1];
    const task = await getTask(ctx, taskId);
    if (!task) return err(404, 'task not found');
    const action = route[2];
    const isCreator = task.owner_user_id === userId;
    if (!isCreator) {
      // Any other team route (GET messages, below) only needs *visibility* —
      // team sharing widens who can see a task, but almost every mutating
      // action stays creator-only regardless of team, on purpose (see the
      // team-sharing plan's "design decisions" note). Visible to a non-creator
      // only when they're currently viewing one of the (possibly several)
      // projects this task is actually shared with.
      const shared = ctx.teamId && await q(ctx.db, 'SELECT 1 FROM task_teams WHERE task_id = ? AND team_id = ?', taskId, ctx.teamId).first();
      if (!shared || !(await assertTeamMember(ctx, ctx.teamId))) return err(404, 'task not found');
      // Sending a message is the one exception, opened up to every member of
      // a shared project — a shared conversation is pointless if only
      // whoever happened to create it can actually talk to it. Everything
      // else that touches the task's lifecycle (deciding a permission
      // request, cancel/retry/rename/archive, switching lease) stays
      // creator-only — those can redirect or disrupt a conversation the
      // creator is actively driving in ways a plain message can't.
      // Retrying an undelivered send of your own is part of sending, not a
      // separate power: refusing it would strand a member's message with no
      // way to get it through.
      // Marking a conversation read is the other exception: it writes only
      // this member's own read state (task_reads is keyed by user), touches
      // nothing about the task itself, and a member who can see a project
      // conversation is exactly who needs to clear their own unread dot on it.
      // 停止 is part of talking to it too: a member can already interrupt a
      // running turn with 关闭排队, and one who can't stop it can't take back
      // what they just set going. Their own held messages are theirs to edit,
      // cancel or send now — the queued-message route checks the sender.
      const messageAllowed = (method === 'POST' && ['message', 'retry-message', 'seen', 'cancel', 'queued-message'].includes(action))
        || (method === 'DELETE' && action === 'queued-message');
      if (method !== 'GET' && !messageAllowed) return err(403, 'only the task creator can do this');
    }

    // A terminal-only conversation has no agent behind it: anything that
    // would drive one is refused rather than queued for a node that will
    // never answer it.
    if (method === 'POST' && ['message', 'retry', 'retry-message', 'branch', 'switch-session', 'edit-message'].includes(action)
      && (await q(ctx.db, "SELECT 1 FROM task_agent_modes WHERE task_id = ? AND mode = 'terminal'", taskId).first())) {
      return err(409, '这是纯终端对话,没有 agent 可以对话');
    }

    // "The user looked at it" — clears this conversation's unread mark (and
    // its contribution to the project's dot) for this user only.
    if (method === 'POST' && action === 'seen') {
      const now = ctx.now();
      await q(ctx.db,
        `INSERT INTO task_reads (user_id, task_id, seen_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id, task_id) DO UPDATE SET seen_at = excluded.seen_at`,
        userId, taskId, now).run();
      return ok({ seenAt: now });
    }

    // Two directions, because the two callers want opposite ends of the log.
    // Forward (`after_seq`, the default) is the reconnect backfill: "everything
    // I haven't seen yet". Backward (`before_seq`) is what opening a
    // conversation uses — the newest page first, then older pages as you
    // scroll up. Opening used to mean fetching the whole history (a long
    // autonomous run is thousands of messages, three 1000-row round trips)
    // before the first bubble could render.
    // Everything the 子代理 tab needs, regardless of how much of the chat is
    // loaded: the spawn/continue calls and their results, lifecycle events,
    // and every subagent's own steps. The chat pages from the newest end
    // (60 rows), and in a multiagent conversation those rows are mostly
    // subagent internals — after a reload the tree only ever saw the latest
    // subagent. Filtered by JSON fields in SQL so a long conversation's
    // main-thread chatter never crosses the wire for this.
    if (method === 'GET' && action === 'subagent-messages') {
      const limit = Math.min(Number(body?.limit ?? SUBAGENT_MESSAGES_LIMIT), SUBAGENT_MESSAGES_LIMIT);
      const spawnNames = `('Agent','Task','SendMessage')`;
      const rows = await q(ctx.db,
        `SELECT seq, role, content, created_at FROM messages WHERE task_id = ? AND (
           role = 'agent_event'
           OR json_extract(content, '$.parentToolUseId') IS NOT NULL
           OR (role = 'tool_use' AND json_extract(content, '$.name') IN ${spawnNames})
           OR (role = 'tool_result' AND json_extract(content, '$.tool_use_id') IN (
             SELECT json_extract(content, '$.id') FROM messages
             WHERE task_id = ? AND role = 'tool_use' AND json_extract(content, '$.name') IN ${spawnNames}))
         ) ORDER BY seq DESC LIMIT ?`,
        taskId, taskId, limit + 1).all();
      const list = rows.results ?? rows;
      const hasMore = list.length > limit;
      return ok({
        // Newest kept when capped: the subagents still at work matter most.
        messages: (hasMore ? list.slice(0, limit) : list).reverse().map(r => ({ ...r, content: JSON.parse(r.content) })),
        hasMore,
      });
    }
    if (method === 'GET' && action === 'messages') {
      const reset = await q(ctx.db, 'SELECT reset_seq FROM task_message_resets WHERE task_id = ?', taskId).first();
      const resetSeq = reset?.reset_seq ?? 0;
      const limit = Math.min(Number(body?.limit ?? 300), 1000);
      const decode = rows => (rows.results ?? rows).map(r => ({ ...r, content: JSON.parse(r.content) }));
      // Both directions answer with `pending` — sends the cloud has accepted
      // but no node has echoed back yet ride along on every page so a
      // reload/second device shows in-flight text too, the whole point of
      // persisting them. They are not messages yet (no seq), so they're a
      // separate field the client renders after the real log rather than
      // something that could collide with a real seq.
      if (body?.before_seq !== undefined) {
        // No/zero before_seq means "start at the newest". One extra row is
        // read purely to answer hasMore, so the client knows whether scrolling
        // up has anything left to reach without a probe request.
        const before = Number(body.before_seq) || Number.MAX_SAFE_INTEGER;
        // chat=1: the chat pane never renders agent_event rows (the 子代理 tab
        // has its own subagent-messages history), and a multiagent run can be
        // ~90% of them — paging through those made "加载更早消息" look dead.
        // Same for subagent internals of a multiagent conversation (see
        // ConversationMessages' filter, which this mirrors).
        let skipEvents = '';
        if (body.chat === '1') {
          skipEvents = " AND role != 'agent_event'";
          const multi = await q(ctx.db, "SELECT 1 FROM task_agent_modes WHERE task_id = ? AND mode = 'multi'", taskId).first();
          if (multi) skipEvents += " AND json_extract(content, '$.parentToolUseId') IS NULL";
        }
        const rows = decode(await q(ctx.db,
          `SELECT seq, role, content, created_at FROM messages WHERE task_id = ? AND seq < ?${skipEvents} ORDER BY seq DESC LIMIT ?`,
          taskId, before, limit + 1).all());
        const hasMore = rows.length > limit;
        return ok({
          messages: (hasMore ? rows.slice(0, limit) : rows).reverse(), // always oldest-first for the client
          hasMore,
          resetSeq, pending: await pendingMessagesFor(ctx, taskId),
        });
      }
      const after = Number(body?.after_seq ?? 0);
      const rows = await q(ctx.db,
        'SELECT seq, role, content, created_at FROM messages WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?',
        taskId, after, limit).all();
      return ok({
        messages: decode(rows),
        resetSeq, pending: await pendingMessagesFor(ctx, taskId),
      });
    }
    if (method === 'POST' && action === 'edit-message') {
      if (!isCreator) return err(403, 'only the task creator can edit messages');
      if (task.lease !== 'daemon') return err(409, 'task is leased to IDE');
      const { seq, text, clientMessageId } = body ?? {};
      const images = body?.images ?? [];
      if (!Number.isSafeInteger(seq) || seq < 1) return err(400, 'invalid message seq');
      if (typeof text !== 'string' || (!text.trim() && !images.length)) return err(400, 'text or images required');
      if (!Array.isArray(images)) return err(400, 'invalid images');
      const imageError = imageBatchError(images);
      if (imageError) return err(400, imageError);
      if (!isValidClientMessageId(clientMessageId)) return err(400, 'invalid clientMessageId');
      if (!(await nodeSupports(ctx.db, task.node_id, FEATURE_MESSAGE_REWIND))) return err(409, '节点尚不支持安全编辑消息,请先升级 executor');
      const payload = JSON.stringify({ seq, text, images });
      const edited = await q(ctx.db, 'SELECT payload,reset_seq FROM task_message_edits WHERE task_id = ? AND client_message_id = ?', taskId, clientMessageId).first();
      if (edited) return edited.payload === payload ? ok({ edited: true, clientMessageId, resetSeq: edited.reset_seq }) : err(409, 'clientMessageId already used for another edit');
      const latest = await q(ctx.db, `SELECT seq,content FROM messages WHERE task_id = ? AND role = 'user' AND json_extract(content,'$.parentToolUseId') IS NULL ORDER BY seq DESC LIMIT 1`, taskId).first();
      if (!latest || latest.seq !== seq) return err(409, '只能编辑最新的用户消息,请刷新');
      const content = JSON.parse(latest.content);
      if (content.senderUserId && content.senderUserId !== userId) return err(403, 'cannot edit another member’s message');
      const pending = await q(ctx.db, "SELECT 1 FROM outbound_messages WHERE task_id = ? AND state = 'pending' LIMIT 1", taskId).first();
      if (pending) return err(409, '消息仍在发送,请等待节点确认后再编辑');
      const result = await ctx.editMessage?.(task.node_id, { taskId, sessionId: task.session_id,
        seq, expectedText: content.text ?? '', expectedImages: content.images ?? [], text, images, clientMessageId, senderUserId: userId });
      if (!result) return err(503, '节点离线或未确认编辑;历史未由云端删除,请刷新后用相同请求重试');
      if (!result.ok) return err(409, result.error || '无法安全回退原生会话');
      return ok({ edited: true, clientMessageId, resetSeq: result.resetSeq });
    }
    if (method === 'POST' && action === 'message') {
      const images = Array.isArray(body?.images) ? body.images : [];
      if (!body?.text && !images.length) return err(400, 'text or images required');
      const imageError = imageBatchError(images);
      if (imageError) return err(400, imageError);
      // No status gate here on purpose: the executor's userMessage() already
      // (re)spawns a session on demand regardless of prior status (failed,
      // done, cancelled, unknown, ...) — every conversation should stay
      // immediately continuable without an extra manual "retry" step first.
      // The only real block is an active IDE takeover, which owns the CLI's
      // stdin directly.
      if (task.lease === 'human') return err(409, 'task is leased to IDE');
      // clientMessageId is what makes a send durable and idempotent (see
      // acceptUserMessage). It's optional only so an older cached frontend
      // keeps working — such a client falls back to the original
      // fire-and-forget dispatch, which is exactly the path that could lose a
      // message, so the browser always sends one.
      const clientMessageId = body?.clientMessageId;
      if (clientMessageId !== undefined && !isValidClientMessageId(clientMessageId)) {
        return err(400, 'invalid clientMessageId');
      }
      if (!clientMessageId) {
        await dispatch(ctx, task.node_id, { t: 'user_message', taskId, text: body.text || '', images });
        return ok({ delivery: 'dispatched' });
      }
      // queue=true asks for the message to be held if a turn is already in
      // flight (the default the composer sends). An explicit false is "send it
      // into the running turn anyway", which is the old behaviour and what
      // 关闭排队 falls back to.
      const { queued, held } = await acceptUserMessage(
        ctx, task, clientMessageId, body.text || '', images, userId,
        { queue: body?.queue !== false },
      );
      // 'queued' is an honest answer, not a failure: the message is durable
      // and will be delivered when the node comes back. The frontend shows it
      // as a still-in-flight bubble rather than pretending it's been answered.
      // 'held' distinguishes "waiting for this turn to finish" from "waiting
      // for the node to come back" — same row, very different explanation.
      return ok({ delivery: held ? 'held' : queued ? 'queued' : 'sent', clientMessageId });
    }
    if (method === 'POST' && action === 'retry-message') {
      // Same creator/member gate as sending (see messageAllowed above) — a
      // retry is just the same send again.
      if (task.lease === 'human') return err(409, 'task is leased to IDE');
      const clientMessageId = body?.clientMessageId;
      if (!isValidClientMessageId(clientMessageId)) return err(400, 'invalid clientMessageId');
      const retried = await retryOutboundMessage(ctx, task, clientMessageId);
      if (!retried) return err(404, 'no pending message with that id');
      return ok({});
    }
    // Editing and cancelling only ever apply to a message still held for the
    // current turn. The state check is the whole guarantee: once a row has
    // been released it is on its way to the node (or already answered), and
    // rewriting it then would change a message the agent has arguably already
    // read. Racing the release simply loses — the row is no longer 'queued',
    // so both routes 404 rather than silently doing nothing.
    if ((method === 'POST' || method === 'DELETE') && action === 'queued-message') {
      const clientMessageId = body?.clientMessageId ?? route[3];
      if (!isValidClientMessageId(clientMessageId)) return err(400, 'invalid clientMessageId');
      const row = await q(ctx.db,
        "SELECT * FROM outbound_messages WHERE task_id = ? AND client_message_id = ? AND state = 'queued'",
        taskId, clientMessageId).first();
      if (!row) return err(404, 'no queued message with that id');
      if (!isCreator && row.sender_user_id !== userId) return err(403, 'only the sender or creator can change a queued message');
      const teamIds = await taskTeamIds(ctx, taskId);
      if (method === 'DELETE') {
        await q(ctx.db, 'DELETE FROM outbound_messages WHERE task_id = ? AND client_message_id = ?',
          taskId, clientMessageId).run();
        // Same removal channel the delivery path uses, so every viewer drops
        // the bubble the same way; 'cancelled' only distinguishes why.
        fanOutToTeamsOrOwner(ctx, { t: 'pending_settled', taskId, clientMessageId, state: 'cancelled' },
          task.owner_user_id, teamIds);
        return ok({});
      }
      // 直接发送: hand this one to the agent right now, mid-turn. Same thing
      // the release-on-turn-end path does, just triggered by the human instead
      // of by the status transition.
      if (body?.sendNow) {
        await releaseNextQueuedMessage(ctx, task, clientMessageId);
        return ok({ delivery: 'sent' });
      }
      const text = typeof body?.text === 'string' ? body.text : null;
      if (text === null || !text.trim()) return err(400, 'text required');
      const payload = { ...JSON.parse(row.payload), text };
      await q(ctx.db, 'UPDATE outbound_messages SET payload = ?, updated_at = ? WHERE task_id = ? AND client_message_id = ?',
        JSON.stringify(payload), ctx.now(), taskId, clientMessageId).run();
      fanOutToTeamsOrOwner(ctx,
        { t: 'pending_msg', taskId, pending: pendingRowToWire({ ...row, payload: JSON.stringify(payload) }) },
        task.owner_user_id, teamIds);
      return ok({});
    }
    if (method === 'POST' && action === 'decision') {
      // updatedInput lets an 'allow' carry a modified version of the tool's
      // input back to the CLI (e.g. AskUserQuestion needs the user's actual
      // picks, not just a bare approval — see session.mjs's `updatedInput:
      // decision.updatedInput ?? req.input`, already wired to accept this).
      const { requestId, behavior, message, updatedInput, autoApprove, forceAll } = body || {};
      if (!requestId || !['allow', 'deny'].includes(behavior)) return err(400, 'requestId + behavior required');
      await dispatch(ctx, task.node_id, { t: 'decision', taskId, requestId, behavior, message, updatedInput });
      // "Auto-approve from here on" — switches permission_mode to
      // bypassPermissions so future requests on this task (or, for
      // 'account', every task this user owns — including ones already
      // running right now) never reach this prompt again. Only takes effect
      // from the *next* spawn onward (permission mode is a CLI startup
      // flag, not something a live process can be told to change
      // mid-session) — same one-way switch as the existing retry-recovery
      // "downgrade" option, just triggered from the decision itself instead
      // of a failed-task banner. Deliberately only on 'allow': auto-approving
      // future requests makes no sense as a side effect of denying this one.
      if (behavior === 'allow' && (autoApprove === 'this' || autoApprove === 'account')) {
        if (task.permission_mode !== 'bypassPermissions') {
          await q(ctx.db, 'UPDATE tasks SET permission_mode = ? WHERE id = ?', 'bypassPermissions', taskId).run();
          await dispatch(ctx, task.node_id, { t: 'set_permission_mode', taskId, permissionMode: 'bypassPermissions' });
          await broadcastTask(ctx, taskId);
        }
        if (autoApprove === 'account') {
          const rows = await q(ctx.db,
            `SELECT id, node_id FROM tasks WHERE owner_user_id = ? AND id != ? AND permission_mode != 'bypassPermissions'`,
            userId, taskId).all();
          const others = rows.results ?? rows;
          if (others.length) {
            await q(ctx.db, `UPDATE tasks SET permission_mode = 'bypassPermissions' WHERE owner_user_id = ? AND id != ?`, userId, taskId).run();
            for (const t of others) {
              await dispatch(ctx, t.node_id, { t: 'set_permission_mode', taskId: t.id, permissionMode: 'bypassPermissions' });
              await broadcastTask(ctx, t.id);
            }
          }
        }
      }
      // "Auto-approve even claude's own hard-coded confirmations" (e.g. the
      // rm-pattern circuit breaker) — qualitatively different from the
      // bypassPermissions switch above: that one only reaches parity with
      // Anthropic's own most-permissive mode, this one goes further and
      // turns off the one guardrail that mode deliberately can't skip. The
      // executor auto-decides 'allow' for every future request on the task
      // the moment it arrives, never surfacing it as a card at all —
      // explicit, separately-confirmed opt-in (see task.jsx's confirm()
      // dialog), not a side effect of the bypassPermissions switch.
      if (behavior === 'allow' && (forceAll === 'this' || forceAll === 'account')) {
        if (!task.auto_decide_all) {
          await q(ctx.db, 'UPDATE tasks SET auto_decide_all = 1 WHERE id = ?', taskId).run();
          await dispatch(ctx, task.node_id, { t: 'set_auto_decide_all', taskId, autoDecideAll: true });
          await broadcastTask(ctx, taskId);
        }
        if (forceAll === 'account') {
          const rows = await q(ctx.db,
            `SELECT id, node_id FROM tasks WHERE owner_user_id = ? AND id != ? AND (auto_decide_all IS NULL OR auto_decide_all = 0)`,
            userId, taskId).all();
          const others = rows.results ?? rows;
          if (others.length) {
            await q(ctx.db, `UPDATE tasks SET auto_decide_all = 1 WHERE owner_user_id = ? AND id != ?`, userId, taskId).run();
            for (const t of others) {
              await dispatch(ctx, t.node_id, { t: 'set_auto_decide_all', taskId: t.id, autoDecideAll: true });
              await broadcastTask(ctx, t.id);
            }
          }
        }
      }
      return ok({});
    }
    if (method === 'POST' && action === 'cancel') {
      const pendingSend = await q(ctx.db, "SELECT 1 FROM outbound_messages WHERE task_id = ? AND state = 'pending' LIMIT 1", taskId).first();
      if (!userCanTransition(task.status, 'cancelled') && !pendingSend && !['idle','review'].includes(task.status)) return err(409, `cannot cancel from ${task.status}`);
      // A just-sent turn can still look idle/review before its status event
      // lands. Cancel pending redelivery too, or the next sweep restarts it.
      // Held ('queued') messages are left alone: they're the human's next
      // instruction, released once the node reports the turn cancelled.
      const cancelledRows = await q(ctx.db, "SELECT client_message_id FROM outbound_messages WHERE task_id = ? AND state = 'pending'", taskId).all();
      await q(ctx.db, "UPDATE outbound_messages SET state = 'cancelled', updated_at = ? WHERE task_id = ? AND state = 'pending'", ctx.now(), taskId).run();
      const teams = await taskTeamIds(ctx, taskId);
      for (const row of cancelledRows.results ?? cancelledRows) fanOutToTeamsOrOwner(ctx,
        { t: 'pending_settled', taskId, clientMessageId: row.client_message_id, state: 'cancelled' }, task.owner_user_id, teams);
      await dispatch(ctx, task.node_id, { t: 'cancel', taskId });
      return ok({});
    }
    // Sending a message already respawns a failed task's session on its own
    // (see the 'message' route above) — this manual retry is for when there's
    // nothing new to say yet, just a stuck session to clear (e.g. a task that
    // failed under an old bug can recover once the fix lands, without losing
    // the pane/its prior messages, before the user has anything to type).
    if (method === 'POST' && action === 'retry') {
      if (task.status !== 'failed') return err(409, `cannot retry from ${task.status}`);
      // Two optional, explicit recovery choices surfaced by the UI when a
      // task fails specifically because claude CLI refuses bypassPermissions
      // as root — see task.jsx's review-bar. permissionMode downgrades the
      // task off bypassPermissions (so the CLI no longer needs the refused
      // flag at all); allowRootBypass instead sets IS_SANDBOX for this
      // node's future spawns of this task, an undocumented but
      // Anthropic-tooling-sanctioned escape hatch that skips the root check
      // — only ever applied when the user has explicitly opted in here,
      // never silently.
      const opts = {};
      if (['default', 'acceptEdits', 'bypassPermissions'].includes(body?.permissionMode)) {
        opts.permissionMode = body.permissionMode;
        await q(ctx.db, 'UPDATE tasks SET permission_mode = ? WHERE id = ?', body.permissionMode, taskId).run();
      }
      if (body?.allowRootBypass === true) opts.allowRootBypass = true;
      await dispatch(ctx, task.node_id, { t: 'retry_task', taskId, opts });
      if (opts.permissionMode) await broadcastTask(ctx, taskId);
      return ok({});
    }
    // Manual "pull in anything that happened outside AgentHub" for an idle
    // resumed session (e.g. the user kept talking to the same claude --resume
    // session directly in a terminal). Distinct from the IDE-takeover auto
    // resync — this reads the ORIGINAL external transcript file, not the
    // isolated claude-config copy, since there was never a lease to return from.
    if (method === 'POST' && action === 'resync') {
      if (task.status !== 'idle') return err(409, `cannot resync from ${task.status}`);
      await dispatch(ctx, task.node_id, { t: 'resync_session', taskId });
      return ok({});
    }
    if (method === 'POST' && action === 'done') {
      if (!userCanTransition(task.status, 'done')) return err(409, `cannot mark done from ${task.status}`);
      await q(ctx.db, "UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?", ctx.now(), taskId).run();
      await broadcastTask(ctx, taskId);
      return ok({});
    }
    if (method === 'POST' && action === 'lease') {
      const lease = body?.lease === 'human' ? 'human' : 'daemon';
      await q(ctx.db, 'UPDATE tasks SET lease = ?, updated_at = ? WHERE id = ?', lease, ctx.now(), taskId).run();
      await dispatch(ctx, task.node_id, { t: 'lease', taskId, lease });
      await broadcastTask(ctx, taskId);
      return ok({ lease, sessionId: task.session_id, nodeId: task.node_id });
    }
    if (method === 'POST' && action === 'switch-session') {
      if ((await taskBackend(ctx.db, task)) !== 'claude') {
        return err(409, 'Codex 对话暂不支持从 Claude Code 历史中切换会话');
      }
      const sessionId = body?.sessionId;
      if (!sessionId) return err(400, 'sessionId required');
      const currentClaim = await q(ctx.db, 'SELECT immutable FROM conversation_claims_v2 WHERE task_id = ?', taskId).first();
      if (currentClaim?.immutable) return err(409, 'discovered-history conversations cannot switch their underlying Claude session');
      const occupied = await q(ctx.db, 'SELECT id FROM tasks WHERE node_id = ? AND session_id = ? AND id <> ? LIMIT 1', task.node_id, sessionId, taskId).first();
      const claimed = await q(ctx.db, 'SELECT task_id FROM conversation_claims_v2 WHERE node_id = ? AND session_id = ? AND source_cwd = ? AND task_id <> ?', task.node_id, sessionId, task.repo_url || '', taskId).first();
      if (occupied || claimed) return err(409, 'this Claude session is already connected to another AgentHub conversation');
      const now = ctx.now();
      const sourceId = (await sha256Hex(`${task.node_id}\0${sessionId}\0${task.repo_url || ''}`)).slice(0, 32);
      const statements = [
        ...(currentClaim ? [q(ctx.db, 'DELETE FROM conversation_claims_v2 WHERE task_id = ?', taskId)] : []),
        q(ctx.db, 'INSERT INTO conversation_claims_v2 (node_id,session_id,source_id,task_id,source_cwd,immutable,claimed_at) VALUES (?,?,?,?,?,0,?)', task.node_id, sessionId, sourceId, taskId, task.repo_url || '', now),
        q(ctx.db, 'UPDATE tasks SET session_id = ?, updated_at = ? WHERE id = ?', sessionId, now, taskId),
      ];
      try { await ctx.db.batch(statements); }
      catch { return err(409, 'this Claude session was connected concurrently'); }
      await dispatch(ctx, task.node_id, { t: 'switch_session', taskId, sessionId });
      await broadcastTask(ctx, taskId);
      return ok({});
    }
    // Branch off an assistant reply into a fresh conversation that remembers
    // everything up to it. The agent's memory is the CLI's own transcript file,
    // not the messages table, so this has to physically fork that file on the
    // node — copying rows here would produce a conversation that looks right
    // and remembers nothing.
    if (method === 'POST' && action === 'branch') {
      // whole: copy the entire conversation (「复制到本项目」 in the new-chat
      // pane) rather than branch under one reply. The copy lands in the scope
      // the request is made from — createTask files it under ctx.teamId.
      const whole = body?.whole === true;
      const seq = Number(body?.seq);
      if (!whole && (!Number.isFinite(seq) || seq <= 0)) return err(400, 'seq required');
      if (!task.session_id) return err(409, '这个对话还没有会话记录,跑完第一个回合后才能分支');
      if (!(await nodeSupports(ctx.db, task.node_id, FEATURE_SESSION_FORK))) {
        return err(409, `节点 ${task.node_id} 的 executor 还不支持分支,请等它自动升级(约 2-3 分钟)后重试`);
      }
      // Count from the tail, not the head: _importHistory caps an adopted
      // conversation at its last 50 turns, so a D1 message's seq says nothing
      // about its position in the transcript — but "how many user turns came
      // after this point" is the same number on both sides.
      const after = whole ? { n: 0 } : await q(ctx.db,
        "SELECT COUNT(*) AS n FROM messages WHERE task_id = ? AND role = 'user' AND seq > ?", taskId, seq).first();
      const newSessionId = crypto.randomUUID();
      const fork = await ctx.forkSession?.(task.node_id, taskId, task.session_id, after?.n ?? 0, newSessionId);
      if (!fork) return err(504, '节点没有响应');
      if (!fork.ok) return err(409, fork.error || '分支失败');
      // Created only after the fork succeeded: a task whose session_id points
      // at a transcript that doesn't exist is a conversation that can never be
      // resumed and can only be deleted.
      const created = await createTask(ctx, {
        title: `${task.title} ${whole ? '(副本)' : '(分支)'}`,
        spec: '',
        repoUrl: fork.cwd,
        nodeId: task.node_id,
        permissionMode: task.permission_mode,
        modelProfileId: task.model_profile_id,
        resumeSessionId: newSessionId,
      }, userId, { adopting: false });
      if (created.status !== 200) return created;
      // The branch works in the same directory as its parent, so uncommitted
      // changes come along — and both conversations editing at once will
      // collide. Reported rather than silently accepted; the frontend says so
      // before it navigates.
      const warnings = [`${whole ? '副本' : '分支'}与原对话共用工作目录 ${fork.cwd},两边同时干活会改到同一批文件。`];
      if (whole) return ok({ task: created.body.task, warnings });
      // The turn we actually cut at, echoed back from the transcript. If it
      // doesn't match the user message the UI branched under, the two sides
      // disagree about turn counts (a retry, an unsent queued message) and the
      // branch point is off — better said out loud than discovered later.
      const anchor = await q(ctx.db,
        "SELECT content FROM messages WHERE task_id = ? AND role = 'user' AND seq <= ? ORDER BY seq DESC LIMIT 1", taskId, seq).first();
      const expected = anchor && (JSON.parse(anchor.content)?.text ?? '');
      if (expected && fork.anchorText && !fork.anchorText.includes(expected.trim().slice(0, 200))) {
        warnings.push(`分支点可能有偏差:实际切在「${fork.anchorText.trim().slice(0, 60)}」这一轮之后。`);
      }
      return ok({ task: created.body.task, warnings });
    }
    if (method === 'POST' && action === 'rename') {
      const title = String(body?.title || '').trim();
      if (!title) return err(400, 'title required');
      await q(ctx.db, 'UPDATE tasks SET title = ? WHERE id = ?', title, taskId).run();
      await broadcastTask(ctx, taskId);
      return ok({});
    }
    // Switch which model profile an ongoing conversation uses. Like
    // permission_mode, the model is a spawn-time env var on the CLI child —
    // the switch takes effect from the next turn's (re)spawn, never
    // mid-generation. modelProfileId null/'' = revert to the node-shared
    // default config from the owner's Settings.
    if (method === 'POST' && action === 'switch-model') {
      let profileId = body?.modelProfileId || null;
      // Same {native:{backend, model}} shape as task creation: switch to (or
      // between models of) the node owner's official login.
      let nativeModel = null;
      if (body?.native) {
        const nativeBackend = body.native.backend || DEFAULT_BACKEND;
        if (!BACKENDS.includes(nativeBackend)) return err(400, `unknown backend: ${nativeBackend}`);
        const refusal = await nativeRefusal(ctx.db, task.node_id, userId);
        if (refusal) return err(409, refusal);
        profileId = await ensureNativeProfile(ctx.db, userId, nativeBackend, ctx.now());
        nativeModel = cleanModelName(body.native.model);
      }
      let provider = null;
      let backend = DEFAULT_BACKEND;
      let kind = 'relay';
      if (profileId) {
        const resolved = await resolveProfile(ctx.db, profileId, userId);
        if (!resolved) return err(404, `unknown model profile: ${profileId}`);
        ({ provider, backend, kind } = resolved);
      }
      // 本机账号 runs in the node's real ~/.claude / ~/.codex; a session that
      // was started against a relay lives in AgentHub's isolated home and
      // can't follow it there (the node refuses too — see setProviderOverride).
      // The other direction is fine: a relay runs against the real home as well.
      if (kind === 'native' && task.session_id && (await profileKind(ctx.db, task.model_profile_id)) !== 'native') {
        return err(409, '这个对话已经用中转站跑过,不能中途改用「账号直连」(会话记录不在同一个位置)。请新建一张卡。');
      }
      if (kind === 'native') {
        const refusal = await nativeRefusal(ctx.db, task.node_id, userId);
        if (refusal) return err(409, refusal);
        provider = withTaskModel(provider, nativeModel);
      }
      // Switching model profile now also switches agent CLI, and a session id
      // is not portable between them — `codex resume <claude-uuid>` can only
      // fail, and the task would be left pointing at a session its new backend
      // has never heard of. Refuse instead: this is a new conversation, not a
      // model change. (A task with no session yet hasn't spawned anything, so
      // it can still move freely.)
      if (backend !== 'claude' && (await taskAgentMode(ctx.db, taskId)) === 'multi') {
        return err(409, 'multiagent 对话只能用 Claude 模型档案:Codex 没有 subagent');
      }
      const currentBackend = await taskBackend(ctx.db, task);
      if (task.session_id && backend !== currentBackend) {
        return err(409, `这个对话已经在 ${currentBackend} 上有会话记录,不能改用 ${backend} 档案(会话 ID 不通用)。请新建一张卡。`);
      }
      if (backend !== currentBackend) {
        const cap = await nodeCapabilities(ctx.db, task.node_id);
        if (cap.known && !cap.backends.includes(backend)) return err(409, `节点 ${task.node_id} 上没有安装 ${backend} CLI`);
      }
      // '' (not NULL) for an explicit revert-to-default — NULL is reserved
      // for legacy/never-switched tasks, which hello_ok's re-assertion must
      // leave alone (see handleHello's comment).
      await q(ctx.db, 'UPDATE tasks SET model_profile_id = ?, updated_at = ? WHERE id = ?', profileId ?? '', ctx.now(), taskId).run();
      if (kind === 'native' && nativeModel) {
        await q(ctx.db,
          `INSERT INTO task_model_overrides (task_id, model) VALUES (?, ?)
           ON CONFLICT(task_id) DO UPDATE SET model = excluded.model`, taskId, nativeModel).run();
      } else {
        await q(ctx.db, 'DELETE FROM task_model_overrides WHERE task_id = ?', taskId).run();
      }
      await dispatch(ctx, task.node_id, { t: 'set_provider_override', taskId, provider, backend });
      await broadcastTask(ctx, taskId);
      return ok({});
    }
    // Archiving is pure cloud-side bookkeeping (hide from the sidebar) —
    // orthogonal to status, never touches the executor/running session.
    if (method === 'POST' && action === 'archive') {
      await q(ctx.db, 'UPDATE tasks SET archived_at = ? WHERE id = ?', ctx.now(), taskId).run();
      await broadcastTask(ctx, taskId);
      return ok({});
    }
    if (method === 'POST' && action === 'unarchive') {
      await q(ctx.db, 'UPDATE tasks SET archived_at = NULL WHERE id = ?', taskId).run();
      await broadcastTask(ctx, taskId);
      return ok({});
    }
    // Add/remove this conversation to/from a project — reaches here only if
    // isCreator (the guard above 403s any non-GET action for anyone else).
    // A task can be shared with several projects at once, so this is
    // additive/subtractive rather than a single-slot "move." Never touches
    // task.node_id — the node keeps executing it regardless of which
    // project(s) the conversation is visible under.
    if (action === 'teams' && route.length === 4) {
      const targetTeamId = route[3];
      if (!(await assertTeamMember(ctx, targetTeamId))) return err(403, 'not a member of that team');
      if (method === 'POST') {
        await q(ctx.db, 'INSERT OR IGNORE INTO task_teams (task_id, team_id) VALUES (?, ?)', taskId, targetTeamId).run();
        await broadcastTask(ctx, taskId);
        return ok({});
      }
      if (method === 'DELETE') {
        await q(ctx.db, 'DELETE FROM task_teams WHERE task_id = ? AND team_id = ?', taskId, targetTeamId).run();
        await broadcastTask(ctx, taskId);
        return ok({});
      }
    }
  }

  if (method === 'GET' && route[0] === 'nodes' && route.length === 1) {
    // Same reasoning as GET /api/tasks above: assertTeamMember doesn't
    // depend on the list query's result, so run them concurrently instead
    // of paying two sequential D1 round trips on every scope switch.
    // owner_username lets the frontend show whose node it's looking at in
    // team view, and gate the "manage projects" control to nodes you own.
    const [isMember, rows] = await Promise.all([
      assertTeamMember(ctx, ctx.teamId),
      ctx.teamId
        ? q(ctx.db,
            `SELECT nodes.id, nodes.name, nodes.owner_user_id, users.username AS owner_username, nodes.labels, nodes.status, nodes.last_heartbeat_at, nodes.created_at
             FROM nodes LEFT JOIN users ON users.id = nodes.owner_user_id
             WHERE nodes.id IN (SELECT node_id FROM node_teams WHERE team_id = ?)`, ctx.teamId).all()
        // Unlike tasks (a conversation is exclusively personal or shared —
        // moving it to a project removes it from personal view on purpose,
        // see the team-sharing plan), a node is a machine you personally
        // administer — assigning it to a project doesn't stop being true
        // just because other people can now also run tasks on it. Personal
        // view is every node you own, full stop; project bindings are
        // additive labels on top, not an exclusive move. Found live:
        // reported as "我归属节点到别的项目，个人视角就看不见了" — an owner
        // losing sight of their own machine after sharing it was surprising,
        // not desired.
        : q(ctx.db,
            `SELECT nodes.id, nodes.name, nodes.owner_user_id, users.username AS owner_username, nodes.labels, nodes.status, nodes.last_heartbeat_at, nodes.created_at
             FROM nodes LEFT JOIN users ON users.id = nodes.owner_user_id
             WHERE nodes.owner_user_id = ?`, userId).all(),
    ]);
    if (!isMember) return err(403, 'not a member of that team');
    const nodes = rows.results ?? rows;
    await attachNodeTeamIds(ctx, nodes);
    await attachNodeCliInfo(ctx, nodes);
    // One target for the whole fleet, so it sits at the top level rather than
    // being copied onto every node. Cache read — see cli-releases.mjs.
    return ok({ nodes, cliLatest: await cachedCliVersions(ctx.db) });
  }
  if (method === 'POST' && route[0] === 'nodes' && route.length === 1) {
    const { id, tokenHash, labels, autoName } = body || {};
    if (!id || !tokenHash) return err(400, 'id + tokenHash required');
    if (!(await assertTeamMember(ctx, ctx.teamId))) return err(403, 'not a member of that team');
    return enrollNode(ctx, { id, tokenHash, labels, autoName, teamId: ctx.teamId });
  }
  // The browser half of the "run one command, click Connect" flow (see
  // node-auth.mjs for the installer half). Turns a pending request into a
  // node under whoever clicked, bound to the project they picked on the
  // /connect page — not to whichever tab happened to be active.
  if (method === 'POST' && route[0] === 'node-auth' && route.length === 3 && route[2] === 'approve') {
    const teamId = body?.teamId || null;
    if (!(await assertTeamMember(ctx, teamId))) return err(403, 'not a member of that team');
    const code = normalizeAuthCode(route[1]);
    const now = ctx.now();
    // Claim first, enroll second: the conditional UPDATE is the one atomic
    // step, so two tabs clicking 连接 at once can't both register a node.
    const claimed = await q(ctx.db,
      `UPDATE node_auth_requests SET approved_by = ?, approved_at = ?
       WHERE code = ? AND approved_at IS NULL AND expires_at > ?`, userId, now, code, now).run();
    if (!claimed.meta?.changes) {
      const row = await q(ctx.db, 'SELECT approved_at, expires_at FROM node_auth_requests WHERE code = ?', code).first();
      if (!row) return err(404, 'connect request not found');
      return err(410, row.approved_at ? 'this machine has already been connected' : 'connect request expired — re-run the install command');
    }
    const req = await q(ctx.db, 'SELECT * FROM node_auth_requests WHERE code = ?', code).first();
    // Re-running the installer on a box that's already one of YOUR nodes
    // re-enrolls that node in place (fresh token, same id, same projects),
    // like the repair one-liner. Someone else's id falls back to a new name.
    const existing = req.existing_id
      ? await q(ctx.db, 'SELECT owner_user_id FROM nodes WHERE id = ?', req.existing_id).first()
      : null;
    const reuse = existing?.owner_user_id === userId;
    let labels = [];
    try { labels = JSON.parse(req.labels || '[]'); } catch { /* keep [] */ }
    const res = await enrollNode(ctx, {
      id: reuse ? req.existing_id : req.suggested_id, tokenHash: req.token_hash, labels, autoName: !reuse, teamId,
    });
    if (res.status !== 200) {
      // Hand the request back so the installer (still polling) isn't stuck
      // on 'approving' forever and someone can retry the click.
      await q(ctx.db, 'UPDATE node_auth_requests SET approved_by = NULL, approved_at = NULL WHERE code = ?', code).run();
      return res;
    }
    await q(ctx.db, 'UPDATE node_auth_requests SET node_id = ? WHERE code = ?', res.body.id, code).run();
    return ok({ id: res.body.id, reused: reuse });
  }
  // Add/remove an EXISTING node to/from a project after the fact — a node
  // can be shared with several projects at once, same as tasks. Owner-only;
  // teamId in the route is explicit, independent of ctx.teamId/X-Team-Id, so
  // this doesn't require first switching your own view to match.
  if (route[0] === 'nodes' && route.length === 4 && route[2] === 'teams') {
    const nodeId = route[1];
    const targetTeamId = route[3];
    const node = await q(ctx.db, 'SELECT owner_user_id FROM nodes WHERE id = ?', nodeId).first();
    if (!node || node.owner_user_id !== userId) return err(404, 'node not found');
    if (!(await assertTeamMember(ctx, targetTeamId))) return err(403, 'not a member of that team');
    if (method === 'POST') {
      await q(ctx.db, 'INSERT OR IGNORE INTO node_teams (node_id, team_id) VALUES (?, ?)', nodeId, targetTeamId).run();
      await broadcastNode(ctx, nodeId, userId);
      return ok({});
    }
    if (method === 'DELETE') {
      await q(ctx.db, 'DELETE FROM node_teams WHERE node_id = ? AND team_id = ?', nodeId, targetTeamId).run();
      await broadcastNode(ctx, nodeId, userId);
      return ok({});
    }
  }
  // A node's id defaults to its hostname slug at enrollment (see
  // setup-node.sh), which is often ugly or ambiguous (several VMs named
  // "vm-xxxx") — name is a purely cosmetic owner-only override, id itself
  // never changes (it's the WS/token identity).
  // 「重新检测」: ask a node to re-probe its CLIs' own login state now
  // (someone just ran `claude login` there). The answer arrives as a normal
  // native_auth message and a 'node' broadcast.
  if (method === 'POST' && route[0] === 'nodes' && route.length === 3 && route[2] === 'probe-native-auth') {
    const node = await q(ctx.db, 'SELECT owner_user_id FROM nodes WHERE id = ?', route[1]).first();
    if (!node || node.owner_user_id !== userId) return err(404, 'node not found');
    if (!ctx.sendToNode(route[1], { t: 'probe_native_auth' })) return err(409, '节点不在线');
    return ok({});
  }
  // Signing a node's own claude/codex in from the board. Owner only: the
  // account ends up on their machine. The pasted authorization code passes
  // straight through to the node and is never written anywhere here.
  if (method === 'POST' && route[0] === 'nodes' && route.length === 3 && route[2] === 'cli-login') {
    const nodeId = route[1];
    const { action, backend } = body || {};
    if (!BACKENDS.includes(backend)) return err(400, 'unknown backend');
    if (!['install', 'start', 'code', 'status', 'cancel'].includes(action)) return err(400, 'unknown action');
    const node = await q(ctx.db, 'SELECT owner_user_id FROM nodes WHERE id = ?', nodeId).first();
    if (!node || node.owner_user_id !== userId) return err(404, 'node not found');
    if (!(await nodeSupports(ctx.db, nodeId, FEATURE_CLI_LOGIN))) {
      return err(409, '这个节点的 AgentHub 版本还不支持在网页里登录,等它自动升级(约 2-3 分钟)后再试;也可以在它的终端里运行 claude auth login / codex login');
    }
    const login = await ctx.cliLogin(nodeId, {
      action, backend,
      method: body.method === 'console' ? 'console' : null,
      ...(action === 'code' ? { code: String(body.code || '').slice(0, 2000) } : {}),
    });
    if (!login) return err(504, '节点没有响应,可能已离线');
    return ok({ login });
  }
  if (method === 'POST' && route[0] === 'nodes' && route.length === 3 && route[2] === 'rename') {
    const nodeId = route[1];
    const name = (body?.name || '').trim().slice(0, 200);
    if (!name) return err(400, 'name required');
    const node = await q(ctx.db, 'SELECT owner_user_id FROM nodes WHERE id = ?', nodeId).first();
    if (!node || node.owner_user_id !== userId) return err(404, 'node not found');
    await q(ctx.db, 'UPDATE nodes SET name = ? WHERE id = ?', name, nodeId).run();
    await broadcastNode(ctx, nodeId, userId);
    return ok({});
  }

  // 「立即升级」— owner-only like rename: upgrading a CLI mutates someone's
  // machine, so being able to *use* a shared node isn't enough.
  if (method === 'POST' && route[0] === 'nodes' && route.length === 3 && route[2] === 'cli-upgrade') {
    const nodeId = route[1];
    const backend = body?.backend ?? null;
    if (backend && !BACKENDS.includes(backend)) return err(400, 'unknown backend');
    const node = await q(ctx.db, 'SELECT owner_user_id, status FROM nodes WHERE id = ?', nodeId).first();
    if (!node || node.owner_user_id !== userId) return err(404, 'node not found');
    if (!(await nodeSupports(ctx.db, nodeId, FEATURE_CLI_UPGRADE))) {
      return err(409, '这个节点的 AgentHub 版本还不支持 CLI 升级,等它自更新后再试');
    }
    // Deliberately not queued as a durable command: "upgrade now" is about
    // this moment. By the time an offline node comes back, auto-upgrade has
    // almost certainly already done it, and replaying a button press from
    // hours ago would run an installer nobody is watching.
    if (!ctx.sendToNode(nodeId, { t: 'upgrade_cli', backend })) return err(409, '节点当前离线');
    return ok({});
  }

  // Per-node auto-upgrade switch. Writing the row is what opts a machine
  // *out* — absence means on (schema.sql), which is how every node that
  // predates this feature ended up enabled without a backfill.
  if (method === 'POST' && route[0] === 'nodes' && route.length === 3 && route[2] === 'auto-upgrade') {
    const nodeId = route[1];
    const enabled = body?.enabled !== false;
    const node = await q(ctx.db, 'SELECT owner_user_id FROM nodes WHERE id = ?', nodeId).first();
    if (!node || node.owner_user_id !== userId) return err(404, 'node not found');
    await q(ctx.db,
      `INSERT INTO node_settings (node_id, auto_upgrade_cli, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET auto_upgrade_cli = excluded.auto_upgrade_cli,
         updated_at = excluded.updated_at`,
      nodeId, enabled ? 1 : 0, ctx.now()).run();
    // Live push so turning it off stops an upgrade the node was about to
    // start; if it's offline the next hello_ok carries the same value, which
    // is why this isn't a durable command either.
    ctx.sendToNode(nodeId, { t: 'cli_policy', latest: await cachedCliVersions(ctx.db), autoUpgrade: enabled });
    await broadcastNode(ctx, nodeId, userId);
    return ok({ enabled });
  }

  if (method === 'GET' && route[0] === 'me' && route.length === 1) {
    const user = await accounts.getUser(ctx.db, userId);
    if (!user) return err(404, 'user not found');
    return ok({ user });
  }

  // Keys for other AIs / scripts. Only reachable with a real login: a key
  // itself never gets past /api/v1 (see index.mjs).
  if (route[0] === 'api-keys') {
    if (method === 'GET' && route.length === 1) return apiKeys.list(ctx.db, userId);
    if (method === 'POST' && route.length === 1) return apiKeys.create(ctx.db, userId, body || {}, ctx.now());
    if (method === 'DELETE' && route.length === 2) return apiKeys.remove(ctx.db, userId, route[1]);
  }

  if (route[0] === 'settings' && route.length === 1) {
    if (method === 'GET') {
      const u = await q(ctx.db, 'SELECT api_base_url, api_key, api_model, default_repo_url FROM users WHERE id = ?', userId).first();
      return ok({
        baseUrl: u?.api_base_url || '', apiKey: u?.api_key || '', model: u?.api_model || 'gpt-5.6',
        defaultRepoUrl: u?.default_repo_url || '',
      });
    }
    if (method === 'POST') {
      // Relay credentials (api_base_url/api_key/api_model) are exclusively
      // managed through model-profiles' set-default route now — this route
      // only ever touches default_repo_url, so saving it never clobbers
      // whichever profile is currently mirrored into those columns.
      const { defaultRepoUrl } = body || {};
      await q(ctx.db, 'UPDATE users SET default_repo_url = ? WHERE id = ?', defaultRepoUrl || null, userId).run();
      return ok({});
    }
  }

  // Repo paths to offer in a new conversation's path picker. Two sources,
  // in this order:
  //  1. paths actually used by the conversations *in the current scope*
  //     (this project, or personal), most-used first — `top` is that winner
  //     and is what the draft pane pre-fills, since a project is almost
  //     always about one checkout and re-picking it every time is friction;
  //  2. the account-wide recent list, so paths from other scopes are still
  //     one click away.
  if (method === 'GET' && route[0] === 'recent-repos' && route.length === 1) {
    // ?nodeId= narrows everything to paths used on that machine. A local
    // path only exists on the box it was typed on, so "this project's most
    // used path" from some other node is a guaranteed-broken default — found
    // live: switching node in the new-chat pane kept the old node's path.
    const nodeId = body?.nodeId || null;
    const nodeFilter = nodeId ? ' AND node_id = ?' : '';
    const nodeArgs = nodeId ? [nodeId] : [];
    const scopedRows = ctx.teamId
      ? await q(ctx.db,
          `SELECT repo_url, COUNT(*) AS uses, MAX(created_at) AS last_used FROM tasks
           WHERE id IN (SELECT task_id FROM task_teams WHERE team_id = ?)
             AND repo_url IS NOT NULL AND repo_url <> ''${nodeFilter}
           GROUP BY repo_url ORDER BY uses DESC, last_used DESC LIMIT 8`, ctx.teamId, ...nodeArgs).all()
      : await q(ctx.db,
          `SELECT repo_url, COUNT(*) AS uses, MAX(created_at) AS last_used FROM tasks
           WHERE owner_user_id = ? AND id NOT IN (SELECT task_id FROM task_teams)
             AND repo_url IS NOT NULL AND repo_url <> ''${nodeFilter}
           GROUP BY repo_url ORDER BY uses DESC, last_used DESC LIMIT 8`, userId, ...nodeArgs).all();
    const scoped = (scopedRows.results ?? scopedRows).map(r => r.repo_url);
    // recent_repos doesn't record a node, so with a node picked the extra
    // suggestions come from your own conversations on that machine instead.
    const recentRows = nodeId
      ? await q(ctx.db,
          `SELECT repo_url, MAX(created_at) AS last_used FROM tasks
           WHERE owner_user_id = ? AND node_id = ? AND repo_url IS NOT NULL AND repo_url <> ''
           GROUP BY repo_url ORDER BY last_used DESC LIMIT 8`, userId, nodeId).all()
      : await q(ctx.db,
          'SELECT repo_url FROM recent_repos WHERE owner_user_id = ? ORDER BY last_used_at DESC LIMIT 8', userId).all();
    const repos = [...scoped];
    for (const r of (recentRows.results ?? recentRows)) {
      if (!repos.includes(r.repo_url)) repos.push(r.repo_url);
    }
    return ok({ repos: repos.slice(0, 8), top: scoped[0] ?? null });
  }

  // Per-scope badge counts for the 个人 / project tabs: "有新动静没看过"
  // (unread) and "此刻有对话在跑" (running). Scope-wide rather than per-task on
  // purpose: the sidebar already has the current scope's tasks live over the WS
  // and can mark its own rows, but a project you're *not* currently viewing
  // sends this client nothing at all — this is the only way its tab learns
  // anything. Both counts ride one round trip because they're polled together
  // on the same timer; splitting them would just double the requests.
  // Unread is per-viewer (joins task_reads); running is not — a turn is in
  // flight for everyone or for no one.
  if (method === 'GET' && route[0] === 'unread' && route.length === 1) {
    // Derived from BUSY_STATUSES rather than spelled out in the SQL: that set
    // is what decides when run_started_at gets stamped, and a second hardcoded
    // copy here would silently drift the day a status is added.
    const busy = [...BUSY_STATUSES];
    const busyIn = busy.map(() => '?').join(',');
    const [personal, teams, personalRunning, teamsRunning] = await Promise.all([
      q(ctx.db,
        `SELECT COUNT(*) AS n FROM tasks t
         JOIN task_activity a ON a.task_id = t.id
         LEFT JOIN task_reads r ON r.task_id = t.id AND r.user_id = ?
         WHERE t.owner_user_id = ? AND t.archived_at IS NULL
           AND t.id NOT IN (SELECT task_id FROM task_teams)
           AND a.attention_at IS NOT NULL AND a.attention_at > COALESCE(r.seen_at, 0)`,
        userId, userId).first(),
      q(ctx.db,
        `SELECT tt.team_id AS team_id, COUNT(*) AS n FROM tasks t
         JOIN task_teams tt ON tt.task_id = t.id
         JOIN team_members tm ON tm.team_id = tt.team_id AND tm.user_id = ?
         JOIN task_activity a ON a.task_id = t.id
         LEFT JOIN task_reads r ON r.task_id = t.id AND r.user_id = ?
         WHERE t.archived_at IS NULL
           AND a.attention_at IS NOT NULL AND a.attention_at > COALESCE(r.seen_at, 0)
         GROUP BY tt.team_id`,
        userId, userId).all(),
      q(ctx.db,
        `SELECT COUNT(*) AS n FROM tasks t
         WHERE t.owner_user_id = ? AND t.archived_at IS NULL
           AND t.id NOT IN (SELECT task_id FROM task_teams)
           AND t.status IN (${busyIn})`,
        userId, ...busy).first(),
      q(ctx.db,
        `SELECT tt.team_id AS team_id, COUNT(*) AS n FROM tasks t
         JOIN task_teams tt ON tt.task_id = t.id
         JOIN team_members tm ON tm.team_id = tt.team_id AND tm.user_id = ?
         WHERE t.archived_at IS NULL AND t.status IN (${busyIn})
         GROUP BY tt.team_id`,
        userId, ...busy).all(),
    ]);
    const unread = { personal: personal?.n ?? 0 };
    for (const row of (teams.results ?? teams)) unread[row.team_id] = row.n;
    const running = { personal: personalRunning?.n ?? 0 };
    for (const row of (teamsRunning.results ?? teamsRunning)) running[row.team_id] = row.n;
    return ok({ unread, running });
  }

  // Which conversation panes are open, synced across devices — stored per
  // scope (personal vs. each project) so switching scope on one device, or
  // opening this account on a second device, restores exactly what was left
  // open in whichever scope is active rather than one flat list shared
  // (and clobbered) across all of them. GET always returns every scope this
  // account has ever saved a layout for; POST writes only the scope the
  // caller is currently viewing (ctx.teamId), read-modify-write so it never
  // touches sibling scopes' saved lists.
  if (route[0] === 'layout' && route.length === 1) {
    const scopeKey = ctx.teamId || 'personal';
    if (method === 'GET') {
      const u = await q(ctx.db, 'SELECT open_panes FROM users WHERE id = ?', userId).first();
      let layout = {};
      try { layout = JSON.parse(u?.open_panes || '{}'); } catch { layout = {}; }
      // Legacy shape (a flat array, from before per-scope layouts existed).
      if (Array.isArray(layout)) layout = { personal: layout };
      return ok({ layout });
    }
    if (method === 'POST') {
      const panes = Array.isArray(body?.panes) ? body.panes.filter(x => typeof x === 'string').slice(0, 20) : [];
      // One atomic statement, rather than SELECT + mutate + UPDATE of the
      // entire JSON object. The read-modify-write version lost sibling scope
      // updates when two devices/projects saved concurrently: both read the
      // same snapshot and whichever full-object UPDATE landed last erased the
      // other scope. Preserve the legacy flat-array shape as `personal` while
      // atomically changing only this scope's JSON path.
      const path = `$.${JSON.stringify(scopeKey)}`;
      await q(ctx.db, `UPDATE users SET open_panes = json_set(
        CASE
          WHEN json_valid(open_panes) AND json_type(open_panes) = 'object' THEN open_panes
          WHEN json_valid(open_panes) AND json_type(open_panes) = 'array' THEN json_object('personal', json(open_panes))
          ELSE '{}'
        END,
        ?, json(?)
      ) WHERE id = ?`, path, JSON.stringify(panes), userId).run();
      return ok({});
    }
  }

  // Can this account work at all: does it have a relay to call, and a machine
  // to run on. Deliberately account-wide rather than scoped like GET /nodes —
  // the first-run wizard asks "is this account set up", and a project you
  // happen to be viewing that has no machine bound to it is not the same
  // question. Answering both halves in one response also means the frontend
  // never sees a moment where it knows one and not the other (which is how
  // the wizard used to pop up at fully-configured accounts).
  if (method === 'GET' && route[0] === 'setup-status' && route.length === 1) {
    const [profiles, legacy, nodes] = await Promise.all([
      q(ctx.db, 'SELECT COUNT(*) AS n FROM model_profiles WHERE owner_user_id = ?', userId).first(),
      // Same lazy-migration case GET /model-profiles handles: credentials
      // configured before profiles existed still count as "has a relay".
      q(ctx.db, 'SELECT api_base_url, api_key FROM users WHERE id = ?', userId).first(),
      q(ctx.db,
        `SELECT COUNT(*) AS n FROM nodes
         WHERE owner_user_id = ?
            OR id IN (SELECT node_id FROM node_teams
                      WHERE team_id IN (SELECT team_id FROM team_members WHERE user_id = ?))`,
        userId, userId).first(),
    ]);
    // Machines whose CLI is already logged in / configured on its own — the
    // wizard offers 「账号直连」 for these instead of asking for a relay.
    const authRows = await q(ctx.db,
      `SELECT nodes.id, nodes.name, a.info FROM node_native_auth a JOIN nodes ON nodes.id = a.node_id
       WHERE nodes.owner_user_id = ?`, userId).all();
    const nativeLogins = [];
    for (const r of (authRows.results ?? authRows)) {
      const info = parseJsonObject(r.info);
      for (const backend of BACKENDS) {
        if (info[backend]?.loggedIn) nativeLogins.push({ nodeId: r.id, nodeName: r.name || r.id, backend, ...info[backend] });
      }
    }
    return ok({
      hasModel: (profiles?.n ?? 0) > 0 || !!(legacy?.api_base_url && legacy?.api_key),
      nodeCount: nodes?.n ?? 0,
      nativeLogins,
    });
  }

  if (route[0] === 'model-profiles' && route.length === 1) {
    if (method === 'GET') {
      // Lazy migration: an account that configured relay credentials before
      // profiles existed (the old single "account default" fields) has zero
      // profile rows — synthesize one from those fields so it shows up here
      // instead of silently vanishing from the new unified UI.
      const existingCount = await q(ctx.db, 'SELECT COUNT(*) AS n FROM model_profiles WHERE owner_user_id = ?', userId).first();
      if ((existingCount?.n ?? 0) === 0) {
        const u = await q(ctx.db, 'SELECT api_base_url, api_key, api_model FROM users WHERE id = ?', userId).first();
        if (u?.api_base_url && u?.api_key) {
          await q(ctx.db,
            'INSERT INTO model_profiles (id, owner_user_id, name, base_url, api_key, model, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
            ulid(), userId, '默认配置', u.api_base_url, u.api_key, u.api_model || null, ctx.now()).run();
        }
      }
      const rows = await q(ctx.db,
        'SELECT id, name, base_url, api_key, model, is_default FROM model_profiles WHERE owner_user_id = ? ORDER BY created_at', userId).all();
      const u = await q(ctx.db, 'SELECT last_model_profile_id FROM users WHERE id = ?', userId).first();
      const [backends, kinds] = await Promise.all([profileBackends(ctx.db, userId), profileKinds(ctx.db, userId)]);
      return ok({
        profiles: (rows.results ?? rows).map(r => ({
          id: r.id, name: r.name, baseUrl: r.base_url, apiKey: r.api_key, model: r.model,
          isDefault: !!r.is_default, backend: backends.get(r.id) || DEFAULT_BACKEND,
          kind: kinds.get(r.id) === 'native' ? 'native' : 'relay',
        })),
        lastModelProfileId: u?.last_model_profile_id || null,
      });
    }
    if (method === 'POST') {
      const { name, baseUrl, apiKey, model, backend, kind } = body || {};
      if (backend && !BACKENDS.includes(backend)) return err(400, `unknown backend: ${backend}`);
      if (kind === 'native') {
        // 本机账号: nothing to store but a label, the CLI and an optional
        // model — the credentials are whatever that CLI is set up with on
        // whichever node runs the task. Never the account default: the
        // default is a relay mirrored to every node for unpinned tasks.
        if (!name) return err(400, 'name required');
        const id = ulid();
        await q(ctx.db,
          'INSERT INTO model_profiles (id, owner_user_id, name, base_url, api_key, model, is_default, created_at) VALUES (?, ?, ?, NULL, NULL, ?, 0, ?)',
          id, userId, name, model || null, ctx.now()).run();
        await q(ctx.db, 'INSERT INTO model_profile_kinds (profile_id, kind) VALUES (?, ?)', id, 'native').run();
        if (backend && backend !== DEFAULT_BACKEND) await setProfileBackend(ctx.db, id, backend);
        return ok({ profile: { id, name, baseUrl: null, apiKey: null, model: model || null, isDefault: false, backend: backend || DEFAULT_BACKEND, kind: 'native' } });
      }
      if (!name || !baseUrl || !apiKey) return err(400, 'name, baseUrl, apiKey required');
      const id = ulid();
      // A fresh account's very first profile becomes the default automatically
      // — otherwise every new user would sit in a "nothing pushed to nodes
      // yet" state until they remember to come back and flip a switch. Not for
      // a Codex profile though: the default is what unpinned (claude) tasks
      // run against, so a Codex relay there breaks them all — see set-default.
      // Which is why "first" counts claude profiles only: a user who starts
      // with Codex would otherwise never get a default at all, since their
      // later claude profile is no longer the account's first.
      const isFirst = (backend || DEFAULT_BACKEND) === DEFAULT_BACKEND
        && (await q(ctx.db,
          `SELECT COUNT(*) AS n FROM model_profiles p
           LEFT JOIN model_profile_backends b ON b.profile_id = p.id
           WHERE p.owner_user_id = ? AND COALESCE(b.backend, ?) = ?`, userId, DEFAULT_BACKEND, DEFAULT_BACKEND).first())?.n === 0;
      await q(ctx.db,
        'INSERT INTO model_profiles (id, owner_user_id, name, base_url, api_key, model, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        id, userId, name, baseUrl, apiKey, model || null, isFirst ? 1 : 0, ctx.now()).run();
      if (backend && backend !== DEFAULT_BACKEND) await setProfileBackend(ctx.db, id, backend);
      if (isFirst) {
        await q(ctx.db, 'UPDATE users SET api_base_url = ?, api_key = ?, api_model = ? WHERE id = ?', baseUrl, apiKey, model || 'gpt-5.6', userId).run();
        await pushConfigToUser(ctx, userId);
      }
      return ok({ profile: { id, name, baseUrl, apiKey, model: model || null, isDefault: isFirst, backend: backend || DEFAULT_BACKEND, kind: 'relay' } });
    }
  }
  if (method === 'PUT' && route[0] === 'model-profiles' && route.length === 2) {
    const { name, baseUrl, apiKey, model, backend } = body || {};
    if (backend && !BACKENDS.includes(backend)) return err(400, `unknown backend: ${backend}`);
    const profile = await q(ctx.db, 'SELECT id, is_default FROM model_profiles WHERE id = ? AND owner_user_id = ?', route[1], userId).first();
    if (!profile) return err(404, 'profile not found');
    const native = (await profileKind(ctx.db, route[1])) === 'native';
    if (!name || (!native && (!baseUrl || !apiKey))) return err(400, native ? 'name required' : 'name, baseUrl, apiKey required');
    // Editing a profile that live tasks are pinned to would silently change
    // which agent CLI they resume under, and their session ids don't survive
    // that. Refuse; the user can make a second profile instead.
    if (backend) {
      const current = await profileBackend(ctx.db, route[1]);
      if (backend !== current) {
        const inUse = await q(ctx.db,
          'SELECT id FROM tasks WHERE model_profile_id = ? AND session_id IS NOT NULL LIMIT 1', route[1]).first();
        if (inUse) return err(409, '这个档案已经有对话在用了,不能改它的 agent 类型(会话 ID 不通用)。请新建一个档案。');
        // Same reason set-default refuses a Codex profile: the default is the
        // relay every unpinned (therefore claude) task uses.
        if (profile.is_default && backend !== DEFAULT_BACKEND) {
          return err(409, '这是账户默认档案,不能改成 Codex:默认配置是给「没有选档案」的对话用的,而那些对话跑的是 Claude Code。请先把默认换成别的档案。');
        }
      }
      await setProfileBackend(ctx.db, route[1], backend);
    }
    await q(ctx.db, 'UPDATE model_profiles SET name = ?, base_url = ?, api_key = ?, model = ? WHERE id = ?',
      name, native ? null : baseUrl, native ? null : apiKey, model || null, route[1]).run();
    // Independent of is_default: cards pinned to this profile hold their own
    // copy of its credentials and would otherwise keep the old relay until
    // their node next reconnects.
    await pushProfileToPinnedTasks(ctx, userId, route[1]);
    if (profile.is_default) {
      // Same mirror + live push as set-default: the default profile's values
      // are what getProviderConfig/hello_ok actually read, so editing it
      // must reach nodes immediately, not on the next manual set-default.
      await q(ctx.db, 'UPDATE users SET api_base_url = ?, api_key = ?, api_model = ? WHERE id = ?',
        baseUrl, apiKey, model || 'gpt-5.6', userId).run();
      await pushConfigToUser(ctx, userId);
    }
    return ok({ profile: {
      id: route[1], name, baseUrl: native ? null : baseUrl, apiKey: native ? null : apiKey, model: model || null,
      isDefault: !!profile.is_default, backend: backend || await profileBackend(ctx.db, route[1]), kind: native ? 'native' : 'relay',
    } });
  }
  if (method === 'POST' && route[0] === 'model-profiles' && route.length === 3 && route[2] === 'set-default') {
    const profile = await q(ctx.db, 'SELECT base_url, api_key, model FROM model_profiles WHERE id = ? AND owner_user_id = ?', route[1], userId).first();
    if (!profile) return err(404, 'profile not found');
    // The default profile is only credentials: it's mirrored into users.* and
    // pushed to nodes, where it becomes the relay for any task that picked no
    // profile — and such a task always runs claude (start_task carries no
    // backend). Making a Codex profile the default would therefore point the
    // claude CLI at a /v1/responses-only relay: every unpinned task on every
    // node breaks at once, with an error that looks like a broken relay.
    if (await profileKind(ctx.db, route[1]) === 'native') {
      return err(409, '「账号直连」档案不能设为账户默认:默认配置会同步到所有节点给「没有选档案」的对话用。请在建卡时直接选这个档案。');
    }
    if (await profileBackend(ctx.db, route[1]) !== DEFAULT_BACKEND) {
      return err(409, 'Codex 档案不能设为账户默认:默认配置是给「没有选档案」的对话用的,而那些对话跑的是 Claude Code。请在建卡时直接选这个档案。');
    }
    await q(ctx.db, 'UPDATE model_profiles SET is_default = 0 WHERE owner_user_id = ?', userId).run();
    await q(ctx.db, 'UPDATE model_profiles SET is_default = 1 WHERE id = ?', route[1]).run();
    // Mirrored into users.* — this is the copy getProviderConfig/hello_ok
    // actually read, so "set default" takes effect for nodes immediately via
    // the same pushConfigToUser the manual settings form always used.
    await q(ctx.db, 'UPDATE users SET api_base_url = ?, api_key = ?, api_model = ? WHERE id = ?',
      profile.base_url, profile.api_key, profile.model || 'gpt-5.6', userId).run();
    await pushConfigToUser(ctx, userId);
    return ok({});
  }
  if (method === 'DELETE' && route[0] === 'model-profiles' && route.length === 2) {
    const profile = await q(ctx.db, 'SELECT id, is_default FROM model_profiles WHERE id = ? AND owner_user_id = ?', route[1], userId).first();
    if (!profile) return err(404, 'profile not found');
    // Tasks resolve both credentials and agent backend through this profile.
    // Deleting it would silently turn a pinned Codex task into Claude and make
    // its session id unusable, so keep profile identity immutable while used.
    const inUse = await q(ctx.db, 'SELECT id FROM tasks WHERE model_profile_id = ? LIMIT 1', route[1]).first();
    if (inUse) return err(409, '这个档案已经有对话在用了,不能删除。请先把未启动的对话切换到其他档案。');
    await q(ctx.db, 'DELETE FROM model_profiles WHERE id = ?', route[1]).run();
    // The side table has no foreign key (D1 schema here declares none), so the
    // backend row has to go explicitly — left behind, a future profile that
    // happened to reuse this id would silently inherit someone else's backend.
    await q(ctx.db, 'DELETE FROM model_profile_backends WHERE profile_id = ?', route[1]).run();
    await q(ctx.db, 'DELETE FROM model_profile_kinds WHERE profile_id = ?', route[1]).run();
    if (profile.is_default) {
      // Clear the mirrored copy too — otherwise the lazy migration at the
      // top of GET would see api_base_url/api_key still set with 0 profile
      // rows and "helpfully" resurrect the profile that was just deleted.
      await q(ctx.db, 'UPDATE users SET api_base_url = NULL, api_key = NULL WHERE id = ?', userId).run();
    }
    return ok({});
  }

  if (method === 'POST' && route[0] === 'fetch-models' && route.length === 1) {
    const { baseUrl, apiKey } = body || {};
    if (!baseUrl || !apiKey) return err(400, 'baseUrl, apiKey required');
    try {
      const res = await fetch(`${baseUrl.replace(/\/$/, '')}/v1/models`, {
        headers: { authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok) return err(502, `relay returned HTTP ${res.status}`);
      const data = await res.json();
      const models = Array.isArray(data?.data) ? data.data.map(m => m.id).filter(Boolean) : [];
      return ok({ models });
    } catch (e) {
      return err(502, `could not reach relay: ${e.message}`);
    }
  }

  // browse/sessions deliberately stay owner-only, NOT widened to team scope
  // like task/node visibility above — this is raw filesystem access on the
  // machine (picking a path for a brand-new task), a materially bigger grant
  // than "can see/create tasks on a teammate's node." Revisit if that
  // trade-off turns out to be wrong in practice.
  if (method === 'GET' && route[0] === 'nodes' && route.length === 3 && route[2] === 'browse') {
    const nodeId = route[1];
    const node = await q(ctx.db, 'SELECT id FROM nodes WHERE id = ? AND owner_user_id = ?', nodeId, userId).first();
    if (!node) return err(404, 'node not found');
    const path = body?.path || '';
    const result = await ctx.browseNode(nodeId, path);
    if (!result) return ok({ entries: [] });
    return ok({ entries: result.entries || [] });
  }

  // ---- file browser ----
  // Owner-only, matching /browse above: a project member can create tasks on a
  // shared node, but reading and writing its filesystem is the machine
  // owner's own business. Every one of these needs the node to be on a build
  // that has the handlers at all, hence the FEATURE_FILE_IO gate — without it
  // the request would simply never be answered and the user would watch a
  // spinner until the askNode timeout.
  const fileNodeGuard = async (nodeId) => {
    const node = await q(ctx.db, 'SELECT id FROM nodes WHERE id = ? AND owner_user_id = ?', nodeId, userId).first();
    if (!node) return err(404, 'node not found');
    if (!(await nodeSupports(ctx.db, nodeId, FEATURE_FILE_IO))) {
      return err(409, '这台节点还没升级到支持文件浏览,等它自动更新后重试');
    }
    return null;
  };

  if (method === 'GET' && route[0] === 'nodes' && route.length === 3 && route[2] === 'files') {
    const nodeId = route[1];
    const denied = await fileNodeGuard(nodeId);
    if (denied) return denied;
    const result = await ctx.listDir(nodeId, body?.path || '', body?.taskId || null);
    if (!result) return err(504, '节点没有响应');
    return ok({
      path: result.path, parent: result.parent ?? null,
      entries: result.entries || [], truncated: !!result.truncated, error: result.error ?? null,
    });
  }

  if (method === 'GET' && route[0] === 'nodes' && route.length === 3 && route[2] === 'file') {
    const nodeId = route[1];
    const denied = await fileNodeGuard(nodeId);
    if (denied) return denied;
    if (!body?.path) return err(400, 'path required');
    const result = await ctx.readFile(nodeId, body.path);
    if (!result) return err(504, '节点没有响应');
    if (result.error) return err(404, result.error);
    return ok({
      path: result.path, content: result.content ?? '', encoding: result.encoding || 'utf8',
      binary: !!result.binary, size: result.size ?? 0, mtime: result.mtime ?? null,
      truncated: !!result.truncated,
    });
  }

  if (method === 'POST' && route[0] === 'nodes' && route.length === 3 && route[2] === 'file') {
    const nodeId = route[1];
    const denied = await fileNodeGuard(nodeId);
    if (denied) return denied;
    if (!body?.path) return err(400, 'path required');
    if (typeof body.content !== 'string') return err(400, 'content required');
    if (body.content.length > MAX_FILE_READ_BYTES) return err(413, '文件太大');
    const result = await ctx.writeFile(nodeId, body.path, body.content, body.expectedMtime ?? null);
    if (!result) return err(504, '节点没有响应');
    // A conflict is a normal outcome, not a failure: the agent changed the
    // file while it was open. 409 lets the frontend offer reload-or-overwrite
    // instead of just reporting "save failed".
    if (result.conflict) return err(409, JSON.stringify({ conflict: true, mtime: result.mtime ?? null }));
    if (!result.ok) return err(400, result.error || 'write failed');
    return ok({ mtime: result.mtime ?? null, size: result.size ?? 0 });
  }

  // 「继续这台节点上的对话」 in the new-chat pane: everything on this node the
  // caller could bring into the scope they're looking at, which is two kinds
  // of thing —
  //   conversations: the caller's own AgentHub conversations on this node that
  //     aren't visible here (personal ones while in a project, or another
  //     project's). Only the creator's: they're the only one who may move,
  //     share or copy a conversation anyway (see the task route guard).
  //   sessions: claude/codex CLI sessions on the machine that no AgentHub
  //     conversation has picked up yet, any directory. Only for the node's
  //     owner — it's their home directory, the same rule GET
  //     /api/nodes/:id/sessions has always applied.
  // A node added to a project is what triggers this (it brings the machine,
  // not its history — see POST /api/nodes/:id/teams/:teamId), so the node
  // only has to be usable here, not have any history here yet.
  if (method === 'GET' && route[0] === 'nodes' && route.length === 3 && route[2] === 'inheritable') {
    const nodeId = route[1];
    if (!(await assertTeamMember(ctx, ctx.teamId))) return err(403, 'not a member of that team');
    const node = ctx.teamId
      ? await q(ctx.db, 'SELECT id, owner_user_id FROM nodes WHERE id = ? AND id IN (SELECT node_id FROM node_teams WHERE team_id = ?)', nodeId, ctx.teamId).first()
      : await q(ctx.db, 'SELECT id, owner_user_id FROM nodes WHERE id = ? AND owner_user_id = ?', nodeId, userId).first();
    if (!node) return err(404, 'node not found');

    const taskRows = ctx.teamId
      ? await q(ctx.db,
          `SELECT * FROM tasks WHERE node_id = ? AND owner_user_id = ? AND archived_at IS NULL
           AND id NOT IN (SELECT task_id FROM task_teams WHERE team_id = ?)
           ORDER BY updated_at DESC LIMIT 200`, nodeId, userId, ctx.teamId).all()
      : await q(ctx.db,
          `SELECT * FROM tasks WHERE node_id = ? AND owner_user_id = ? AND archived_at IS NULL
           AND id IN (SELECT task_id FROM task_teams)
           ORDER BY updated_at DESC LIMIT 200`, nodeId, userId).all();
    const tasks = taskRows.results ?? taskRows;
    await attachTeamIds(ctx, tasks);
    await attachTaskBackends(ctx.db, tasks);
    const teamIds = [...new Set(tasks.flatMap(t => t.teamIds))];
    const teamNames = new Map();
    if (teamIds.length) {
      const rows = await q(ctx.db, `SELECT id, name FROM teams WHERE id IN (${inClause(teamIds)})`, ...teamIds).all();
      for (const row of rows.results ?? rows) teamNames.set(row.id, row.name);
    }
    const conversations = tasks.map(t => ({
      id: t.id, title: t.title, repoUrl: t.repo_url, status: t.status, backend: t.backend,
      updatedAt: t.updated_at, hasSession: !!t.session_id,
      teams: t.teamIds.map(id => ({ id, name: teamNames.get(id) || id })),
    }));

    let sessions = [];
    let sessionsState = 'ok';
    if (node.owner_user_id !== userId) sessionsState = 'not-owner';
    else if (!(await nodeSupports(ctx.db, nodeId, FEATURE_NODE_SESSIONS))) sessionsState = 'upgrade';
    else {
      const result = await ctx.listNodeSessions?.(nodeId);
      if (!result) sessionsState = 'offline';
      else {
        // Any session id this node already has a conversation for is not
        // "new": either it's listed above, or it's already visible here.
        const [taskSessions, oldClaims, claims] = await Promise.all([
          q(ctx.db, 'SELECT session_id FROM tasks WHERE node_id = ? AND session_id IS NOT NULL', nodeId).all(),
          q(ctx.db, 'SELECT session_id FROM conversation_claims WHERE node_id = ?', nodeId).all(),
          q(ctx.db, 'SELECT session_id FROM conversation_claims_v2 WHERE node_id = ?', nodeId).all(),
        ]);
        const taken = new Set([taskSessions, oldClaims, claims].flatMap(r => (r.results ?? r).map(x => x.session_id)));
        sessions = (result.sessions || [])
          .filter(x => x?.sessionId && x?.cwd && !taken.has(x.sessionId) && BACKENDS.includes(x.backend))
          .map(x => ({ sessionId: x.sessionId, cwd: x.cwd, backend: x.backend, preview: x.preview || '(空会话)', mtime: x.mtime || 0 }));
      }
    }
    return ok({ conversations, sessions, sessionsState });
  }

  if (method === 'GET' && route[0] === 'nodes' && route.length === 3 && route[2] === 'sessions') {
    const nodeId = route[1];
    const node = await q(ctx.db, 'SELECT id FROM nodes WHERE id = ? AND owner_user_id = ?', nodeId, userId).first();
    if (!node) return err(404, 'node not found');
    const path = body?.path || '';
    const result = await ctx.listSessions(nodeId, path);
    if (!result) return ok({ sessions: [] });
    return ok({ sessions: result.sessions || [] });
  }

  if (route[0] === 'admin') {
    const me = await q(ctx.db, 'SELECT is_admin FROM users WHERE id = ?', userId).first();
    if (!me?.is_admin) return err(403, 'admin only');

    if (method === 'POST' && route[1] === 'users' && route.length === 2) {
      const { username, password } = body || {};
      if (!username || !password) return err(400, 'username + password required');
      const existing = await q(ctx.db, 'SELECT id FROM users WHERE username = ?', username).first();
      if (existing) return err(409, 'username already taken');
      const user = await accounts.createUser(ctx.db, { username, password, isAdmin: false }, ctx.now());
      return ok({ user });
    }

    // List/disable/enable/reset-password/toggle-admin — see the team-sharing
    // plan's Phase 3: disabling soft-locks the account (blocks login AND
    // kills already-issued sessions, see accounts.resolveSession) rather than
    // deleting it, so existing tasks/nodes stay attributed instead of
    // orphaning.
    if (route[1] === 'users' && route.length >= 3) {
      const targetId = route[2];
      if (method === 'POST' && route.length === 4 && route[3] === 'disable') {
        // Disabling yourself kills your own session on the next request (see
        // accounts.resolveSession) with no other admin route back in for
        // this account — block it the same way the last-admin check below
        // blocks self-demotion into a lockout.
        if (targetId === userId) return err(400, 'cannot disable your own account');
        await q(ctx.db, 'UPDATE users SET disabled = 1 WHERE id = ?', targetId).run();
        return ok({});
      }
      if (method === 'POST' && route.length === 4 && route[3] === 'enable') {
        await q(ctx.db, 'UPDATE users SET disabled = 0 WHERE id = ?', targetId).run();
        return ok({});
      }
      if (method === 'POST' && route.length === 4 && route[3] === 'reset-password') {
        const password = String(body?.password || '');
        if (password.length < 8) return err(400, 'password must be at least 8 chars');
        await q(ctx.db, 'UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(password), targetId).run();
        return ok({});
      }
      if (method === 'POST' && route.length === 4 && route[3] === 'toggle-admin') {
        const target = await q(ctx.db, 'SELECT is_admin FROM users WHERE id = ?', targetId).first();
        if (!target) return err(404, 'user not found');
        // Refuse to let the last admin demote themselves into a system with
        // no admin left — there's no other route back in once that happens.
        if (target.is_admin) {
          const otherAdmins = await q(ctx.db, 'SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND id != ?', targetId).first();
          if ((otherAdmins?.n ?? 0) === 0) return err(400, 'cannot remove the last admin');
        }
        await q(ctx.db, 'UPDATE users SET is_admin = ? WHERE id = ?', target.is_admin ? 0 : 1, targetId).run();
        return ok({});
      }
    }

    if (method === 'GET' && route[1] === 'users' && route.length === 2) {
      const users = await q(ctx.db, 'SELECT id, username, is_admin, disabled, created_at FROM users ORDER BY created_at').all();
      const rows = users.results ?? users;
      for (const u of rows) {
        const teams = await q(ctx.db,
          `SELECT teams.id, teams.name, team_members.role FROM team_members
           JOIN teams ON teams.id = team_members.team_id WHERE team_members.user_id = ? ORDER BY teams.name`, u.id).all();
        u.teams = teams.results ?? teams;
        const taskCount = await q(ctx.db, 'SELECT COUNT(*) AS n FROM tasks WHERE owner_user_id = ?', u.id).first();
        const nodeCount = await q(ctx.db, 'SELECT COUNT(*) AS n FROM nodes WHERE owner_user_id = ?', u.id).first();
        u.taskCount = taskCount?.n ?? 0;
        u.nodeCount = nodeCount?.n ?? 0;
        u.isAdmin = !!u.is_admin;
        u.disabled = !!u.disabled;
        delete u.is_admin;
      }
      return ok({ users: rows });
    }

    if (method === 'GET' && route[1] === 'overview' && route.length === 2) {
      // Aggregate counts only, no message content — admin gets an
      // operational view (who's online, how much is in flight), not a
      // backdoor into anyone's conversations.
      const users = await q(ctx.db, 'SELECT id, username FROM users ORDER BY username').all();
      const rows = users.results ?? users;
      const overview = [];
      for (const u of rows) {
        const nodes = await q(ctx.db, `SELECT status FROM nodes WHERE owner_user_id = ?`, u.id).all();
        const nodeRows = nodes.results ?? nodes;
        const tasks = await q(ctx.db, `SELECT status, COUNT(*) AS n FROM tasks WHERE owner_user_id = ? GROUP BY status`, u.id).all();
        const taskRows = tasks.results ?? tasks;
        const tasksByStatus = {};
        for (const t of taskRows) tasksByStatus[t.status] = t.n;
        overview.push({
          userId: u.id,
          username: u.username,
          nodeCount: nodeRows.length,
          nodesOnline: nodeRows.filter(n => n.status === 'online').length,
          tasksByStatus,
        });
      }
      return ok({ overview });
    }

    if (method === 'POST' && route[1] === 'registration' && route.length === 2) {
      const open = body?.open ? '1' : '0';
      await q(ctx.db,
        `INSERT INTO app_settings (key, value) VALUES ('registration_open', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`, open).run();
      return ok({ open: open === '1' });
    }

    // ---- team CRUD (admin-managed — see the team-sharing plan's "design
    // decisions" note for why this is top-down rather than self-service) ----
    if (route[1] === 'teams') {
      if (method === 'GET' && route.length === 2) {
        const teams = await q(ctx.db, 'SELECT id, name, created_at FROM teams ORDER BY created_at').all();
        const rows = teams.results ?? teams;
        await attachTeamKinds(ctx.db, rows);
        for (const t of rows) {
          const members = await q(ctx.db,
            `SELECT team_members.user_id, users.username, team_members.role FROM team_members
             JOIN users ON users.id = team_members.user_id WHERE team_id = ? ORDER BY joined_at`, t.id).all();
          t.members = members.results ?? members;
        }
        return ok({ teams: rows });
      }
      if (method === 'POST' && route.length === 2) {
        const name = String(body?.name || '').trim();
        if (!name) return err(400, 'name required');
        const kind = requestedKind(body?.kind);
        const id = ulid(ctx.now());
        await q(ctx.db, 'INSERT INTO teams (id, name, created_at) VALUES (?, ?, ?)', id, name, ctx.now()).run();
        await insertTeamKind(ctx.db, id, kind);
        // The admin who creates a team is who it's "theirs" from the UI's
        // perspective — not auto-joining them was the actual bug behind "I
        // made a team but my own switcher doesn't show it." They can still
        // remove themselves afterward via the same members UI if a team is
        // meant to be admin-managed-but-not-admin-member.
        await q(ctx.db, 'INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)',
          id, userId, 'owner', ctx.now()).run();
        return ok({ team: { id, name, kind } });
      }
      const teamId = route[2];
      if (method === 'DELETE' && route.length === 3) {
        // Deleting a project must also drop every task/node's membership row
        // for it — found live: this used to leave task_teams/node_teams rows
        // pointing at a team_id that no longer exists in `teams`, which
        // orphans the task/node from *every* view (not in personal — it
        // still has a team_teams row disqualifying it — and not in any real
        // team either, since the team itself is gone). The task/node itself
        // was never touched, only its visibility broke.
        await q(ctx.db, 'DELETE FROM task_teams WHERE team_id = ?', teamId).run();
        await q(ctx.db, 'DELETE FROM node_teams WHERE team_id = ?', teamId).run();
        await q(ctx.db, 'DELETE FROM team_members WHERE team_id = ?', teamId).run();
        await q(ctx.db, 'DELETE FROM team_kinds WHERE team_id = ?', teamId).run();
        await q(ctx.db, 'DELETE FROM teams WHERE id = ?', teamId).run();
        return ok({});
      }
      if (method === 'POST' && route[3] === 'members' && route.length === 4) {
        const username = String(body?.username || '').trim();
        const role = body?.role === 'owner' ? 'owner' : 'member';
        if (!username) return err(400, 'username required');
        return await addTeamMember(ctx, teamId, username, role);
      }
      if (method === 'DELETE' && route[3] === 'members' && route.length === 5) {
        await q(ctx.db, 'DELETE FROM team_members WHERE team_id = ? AND user_id = ?', teamId, route[4]).run();
        return ok({});
      }
    }
    return err(404, 'not found');
  }

  if (method === 'GET' && route[0] === 'teams' && route.length === 1) {
    const rows = await q(ctx.db,
      `SELECT teams.id, teams.name, team_members.role FROM team_members
       JOIN teams ON teams.id = team_members.team_id WHERE team_members.user_id = ? ORDER BY teams.name`,
      userId).all();
    const teams = rows.results ?? rows;
    await attachTeamKinds(ctx.db, teams);
    return ok({ teams });
  }

  // Self-service project creation — any user can spin up their own project,
  // same as the admin-panel's team creation (same insert, same "creator
  // becomes owner" step so it immediately shows up in their own switcher
  // instead of needing a separate self-add), just without the is_admin gate.
  if (method === 'POST' && route[0] === 'teams' && route.length === 1) {
    const name = String(body?.name || '').trim();
    if (!name) return err(400, 'name required');
    // Two tabs with the same name in your project strip are indistinguishable
    // — found live: two "ba" projects created 7s apart, the second because the
    // first one gave no sign of having worked.
    const clash = await q(ctx.db,
      `SELECT 1 FROM teams JOIN team_members m ON m.team_id = teams.id
       WHERE m.user_id = ? AND lower(teams.name) = lower(?) LIMIT 1`, userId, name).first();
    if (clash) return err(409, `你已经有一个叫「${name}」的项目了,换个名字吧`);
    const kind = requestedKind(body?.kind);
    const id = ulid(ctx.now());
    await q(ctx.db, 'INSERT INTO teams (id, name, created_at) VALUES (?, ?, ?)', id, name, ctx.now()).run();
    await insertTeamKind(ctx.db, id, kind);
    await q(ctx.db, 'INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)',
      id, userId, 'owner', ctx.now()).run();
    return ok({ team: { id, name, role: 'owner', kind } });
  }

  // Self-service membership — a project owner can pull people in/kick them
  // out without needing a site admin (per the user's explicit choice: owner
  // only, not any member). Anyone can always remove *themselves* regardless
  // of role ("leave project"). New members always join as plain 'member' —
  // promoting someone to owner stays an admin-panel action, so ownership
  // can't be self-propagated without an admin ever being involved.
  if (route[0] === 'teams' && route.length >= 3 && route[2] === 'members') {
    const teamId = route[1];
    if (method === 'GET' && route.length === 3) {
      // Any member can see who else is in the project (needed to render the
      // add/remove UI at all); only the mutation routes below are owner-gated.
      if (!(await assertTeamMember(ctx, teamId))) return err(403, 'not a member of that team');
      const rows = await q(ctx.db,
        `SELECT team_members.user_id, users.username, team_members.role FROM team_members
         JOIN users ON users.id = team_members.user_id WHERE team_id = ? ORDER BY joined_at`, teamId).all();
      return ok({ members: rows.results ?? rows });
    }
    if (method === 'POST' && route.length === 3) {
      const myRole = await q(ctx.db, 'SELECT role FROM team_members WHERE team_id = ? AND user_id = ?', teamId, userId).first();
      if (myRole?.role !== 'owner') return err(403, 'only a project owner can add members');
      const username = String(body?.username || '').trim();
      if (!username) return err(400, 'username required');
      return await addTeamMember(ctx, teamId, username, 'member');
    }
    if (method === 'DELETE' && route.length === 4) {
      const targetUserId = route[3];
      if (targetUserId !== userId) {
        const myRole = await q(ctx.db, 'SELECT role FROM team_members WHERE team_id = ? AND user_id = ?', teamId, userId).first();
        if (myRole?.role !== 'owner') return err(403, 'only a project owner can remove other members');
      }
      await q(ctx.db, 'DELETE FROM team_members WHERE team_id = ? AND user_id = ?', teamId, targetUserId).run();
      return ok({});
    }
  }

  if (method === 'POST' && route[0] === 'push' && route[1] === 'subscribe') {
    if (!body?.subscription?.endpoint) return err(400, 'subscription required');
    await q(ctx.db,
      'INSERT OR REPLACE INTO push_subscriptions (id, owner_user_id, subscription, created_at) VALUES (?, ?, ?, ?)',
      body.subscription.endpoint, userId, JSON.stringify(body.subscription), ctx.now()).run();
    return ok({});
  }

  return err(404, 'not found');
}

export async function snapshot(ctx) {
  // hub.mjs already rejects the WS upgrade if ctx.teamId names a team the
  // caller isn't in, so a failed membership check here would mean that
  // guard was bypassed somehow — fall back to personal scope rather than 500.
  const teamId = (await assertTeamMember(ctx, ctx.teamId)) ? ctx.teamId : null;
  const taskRows = teamId
    ? await q(ctx.db,
        `SELECT tasks.*, users.username AS owner_username FROM tasks
         LEFT JOIN users ON users.id = tasks.owner_user_id
         WHERE tasks.id IN (SELECT task_id FROM task_teams WHERE team_id = ?)
         ORDER BY tasks.created_at DESC LIMIT 500`, teamId).all()
    : await q(ctx.db,
        `SELECT tasks.*, users.username AS owner_username FROM tasks
         LEFT JOIN users ON users.id = tasks.owner_user_id
         WHERE tasks.owner_user_id = ? AND tasks.id NOT IN (SELECT task_id FROM task_teams)
         ORDER BY tasks.created_at DESC LIMIT 500`, ctx.userId).all();
  const tasks = taskRows.results ?? taskRows;
  await attachTeamIds(ctx, tasks);
  await attachAgentModes(ctx.db, tasks);
  // backend + the per-conversation model: without them the socket's snapshot
  // turned every Codex card back into Claude and every 账号直连 conversation's
  // model into 「默认」 the moment it connected.
  await attachTaskBackends(ctx.db, tasks);
  // Same enrichment the REST list does — the snapshot *replaces* the client's
  // task map wholesale on every (re)connect, so anything missing here silently
  // erases it: found live, the run timer and unread dots showed up from the
  // REST load and then vanished a moment later when the socket opened.
  await attachActivity(ctx, tasks, await seenAtFor(ctx, ctx.userId, tasks.map(t => t.id)));
  const nodeRows = teamId
    ? await q(ctx.db,
        `SELECT nodes.id, nodes.name, nodes.owner_user_id, users.username AS owner_username, nodes.labels, nodes.status, nodes.last_heartbeat_at
         FROM nodes LEFT JOIN users ON users.id = nodes.owner_user_id
         WHERE nodes.id IN (SELECT node_id FROM node_teams WHERE team_id = ?)`, teamId).all()
    // Inclusive, not exclusive — see the matching REST route's comment above.
    : await q(ctx.db,
        `SELECT nodes.id, nodes.name, nodes.owner_user_id, users.username AS owner_username, nodes.labels, nodes.status, nodes.last_heartbeat_at
         FROM nodes LEFT JOIN users ON users.id = nodes.owner_user_id
         WHERE nodes.owner_user_id = ?`, ctx.userId).all();
  const nodes = nodeRows.results ?? nodeRows;
  await attachNodeTeamIds(ctx, nodes);
  // Same wholesale-replace hazard as the tasks above: the snapshot overwrites
  // the client's node map, so CLI info omitted here would flash in from the
  // REST load and then disappear when the socket connects.
  await attachNodeCliInfo(ctx, nodes);
  return { t: 'snapshot', tasks, nodes, cliLatest: await cachedCliVersions(ctx.db) };
}

const ok = (body) => ({ status: 200, body: { ok: true, ...body } });
const err = (status, message) => ({ status, body: { ok: false, error: message } });
