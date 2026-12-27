// Account API keys: issued in 设置 → API Key, used by another AI or a script
// as `Authorization: Bearer ahk_...`. A key is not a session: it only opens
// /api/v1 (open-api.mjs), never the board's own /api routes, so it can't read
// model credentials, mint more keys, or reach the admin panel.
import { newToken, hashToken } from './auth.mjs';
import { ulid } from '../../shared/protocol.mjs';

const q = (db, sql, ...params) => db.prepare(sql).bind(...params);
const ok = (body) => ({ status: 200, body: { ok: true, ...body } });
const err = (status, message) => ({ status, body: { ok: false, error: message } });

export const KEY_PREFIX = 'ahk_';
export const KEY_SCOPES = ['read', 'manage'];
const KEY_DAYS = [7, 30, 90, 365];
const MAX_KEYS = 20;
const DAY_MS = 86400_000;
const TOUCH_EVERY_MS = 60_000;

export const isApiKey = (token) => String(token || '').startsWith(KEY_PREFIX);

const toWire = (r) => ({
  id: r.id, name: r.name, hint: r.hint, scope: r.scope,
  createdAt: r.created_at, expiresAt: r.expires_at ?? null, lastUsedAt: r.last_used_at ?? null,
});

export async function list(db, userId) {
  const rows = await q(db, 'SELECT * FROM api_keys WHERE user_id = ? ORDER BY created_at DESC', userId).all();
  return ok({ keys: (rows.results ?? rows).map(toWire) });
}

// The full key is in this one response and nowhere else, ever.
export async function create(db, userId, { name, scope, days } = {}, now) {
  name = String(name || '').trim().slice(0, 60);
  if (!name) return err(400, '给这个 key 起个名字,方便以后认出它');
  if (!KEY_SCOPES.includes(scope)) return err(400, 'scope must be read or manage');
  if (days !== null && !KEY_DAYS.includes(days)) return err(400, `days must be one of ${KEY_DAYS.join('/')} or null`);
  const count = await q(db, 'SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ?', userId).first();
  if ((count?.n ?? 0) >= MAX_KEYS) return err(409, `最多 ${MAX_KEYS} 个 key,先删掉不用的`);
  const key = KEY_PREFIX + newToken();
  const row = {
    id: ulid(now), name, scope, hint: key.slice(0, 10), created_at: now, expires_at: days === null ? null : now + days * DAY_MS,
  };
  await q(db,
    'INSERT INTO api_keys (id, user_id, name, token_hash, hint, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    row.id, userId, name, await hashToken(key), row.hint, scope, now, row.expires_at).run();
  return ok({ key, info: toWire(row) });
}

export async function remove(db, userId, id) {
  const r = await q(db, 'DELETE FROM api_keys WHERE id = ? AND user_id = ?', id, userId).run();
  return r.meta?.changes ? ok({}) : err(404, 'key not found');
}

// -> { id, userId, scope } | null. A disabled account's keys stop at once,
// like its sessions.
export async function resolve(db, token, now = Date.now()) {
  if (!isApiKey(token)) return null;
  const row = await q(db,
    `SELECT api_keys.id, api_keys.user_id, api_keys.scope, api_keys.expires_at, api_keys.last_used_at, users.disabled
     FROM api_keys JOIN users ON users.id = api_keys.user_id WHERE api_keys.token_hash = ?`, await hashToken(token)).first();
  if (!row || row.disabled || (row.expires_at !== null && row.expires_at < now)) return null;
  if (now - (row.last_used_at ?? 0) > TOUCH_EVERY_MS) {
    await q(db, 'UPDATE api_keys SET last_used_at = ? WHERE id = ?', now, row.id).run();
  }
  return { id: row.id, userId: row.user_id, scope: row.scope };
}
