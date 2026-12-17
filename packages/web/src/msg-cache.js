// The newest page of each recently viewed conversation, kept in IndexedDB so
// a reload (or a project opened for the first time this session) shows the
// conversation immediately instead of 「暂无消息」 for the seconds the
// server round trip takes. Display-only: the server's tail replaces it as
// soon as it arrives (task.jsx), so a stale cache can never outlive one load.
//
// Keyed by user + task, so another account on the same browser never sees
// it; cleared on logout. Best-effort throughout — no IndexedDB (private
// mode, old browser) just means no cache.

const DB = 'agenthub-cache';
const STORE = 'tails';
const MAX_ENTRIES = 80;
const MAX_MESSAGES = 60;
const MAX_ENTRY_CHARS = 400_000;

let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch { resolve(null); }
    });
  }
  return dbPromise;
}

async function run(mode, fn) {
  const d = await db();
  if (!d) return undefined;
  return new Promise((resolve) => {
    try {
      const tx = d.transaction(STORE, mode);
      const out = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(out?.result);
      tx.onerror = tx.onabort = () => resolve(undefined);
    } catch { resolve(undefined); }
  });
}

const key = (userId, taskId) => `${userId}:${taskId}`;

export async function loadTail(userId, taskId) {
  if (!userId || !taskId) return null;
  const v = await run('readonly', s => s.get(key(userId, taskId)));
  return v && Array.isArray(v.messages) ? v : null;
}

// Only shapes that are plain data survive structured clone; messages are
// JSON from the server, so a JSON round trip both copies and validates.
export async function saveTail(userId, taskId, messages, resetSeq) {
  if (!userId || !taskId || !messages?.length) return;
  let tail = messages.slice(-MAX_MESSAGES);
  let json = JSON.stringify(tail);
  while (json.length > MAX_ENTRY_CHARS && tail.length > 5) {
    tail = tail.slice(Math.ceil(tail.length / 3));
    json = JSON.stringify(tail);
  }
  if (json.length > MAX_ENTRY_CHARS) return;
  await run('readwrite', s => s.put({ messages: JSON.parse(json), resetSeq: resetSeq || 0, savedAt: Date.now() }, key(userId, taskId)));
  prune();
}

let pruneTimer = null;
function prune() {
  clearTimeout(pruneTimer);
  pruneTimer = setTimeout(async () => {
    const all = [];
    await run('readonly', s => {
      const req = s.openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        all.push([c.key, c.value?.savedAt || 0]);
        c.continue();
      };
      return null;
    });
    if (all.length <= MAX_ENTRIES) return;
    all.sort((a, b) => b[1] - a[1]);
    const drop = all.slice(MAX_ENTRIES).map(([k]) => k);
    await run('readwrite', s => { for (const k of drop) s.delete(k); return null; });
  }, 2000);
}

export async function clearAll() {
  await run('readwrite', s => s.clear());
}
