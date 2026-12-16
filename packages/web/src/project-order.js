// Project tabs ordered by how often (and how recently) each is opened —
// "frecency": every open adds 1 to a score that halves every HALF_LIFE, so a
// project used daily outranks one opened a lot last month. Kept per browser
// in localStorage: it's a display preference, not account data.
const KEY = 'agenthub_project_opens';
const HALF_LIFE_MS = 7 * 24 * 3600_000;
const MAX_ENTRIES = 300;
const PERSONAL = '';   // the 个人 scope (teamId null)

export function loadProjectScores(storage = globalThis.localStorage) {
  try { return JSON.parse(storage?.getItem(KEY) || '{}') || {}; } catch { return {}; }
}

export function scoreAt(entry, now) {
  if (!entry || !Number.isFinite(entry.s) || !Number.isFinite(entry.t)) return 0;
  return entry.s * 0.5 ** (Math.max(0, now - entry.t) / HALF_LIFE_MS);
}

export function recordProjectOpen(teamId, now = Date.now(), storage = globalThis.localStorage) {
  if (!storage) return;
  const all = loadProjectScores(storage);
  const key = teamId ?? PERSONAL;
  all[key] = { s: scoreAt(all[key], now) + 1, t: now };
  const keys = Object.keys(all);
  if (keys.length > MAX_ENTRIES) {
    keys.sort((a, b) => scoreAt(all[a], now) - scoreAt(all[b], now));
    for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete all[k];
  }
  try { storage.setItem(KEY, JSON.stringify(all)); } catch { /* quota / private mode: ordering just won't learn */ }
}

// Ids (null = 个人) in display order: highest score first, ties (including
// everything never opened) keep the order they came in.
export function orderProjectIds(ids, scores, now = Date.now()) {
  return ids
    .map((id, i) => ({ id, i, s: scoreAt(scores[id ?? PERSONAL], now) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map(x => x.id);
}
