// Installer half of the "run one command, click Connect" enrollment flow
// (Tailscale-style). Both routes are unauthenticated — the machine running
// install.sh holds no account credential at all:
//
//   POST /api/node-auth/start   the installer registers a pending request
//                               (only the HASH of a node token it generated
//                               locally) and gets back a short code + link
//   GET  /api/node-auth/<code>  the installer polls this until someone
//                               approves; the /connect page reads it too
//
// Approval is the authenticated half and lives in hub-core.mjs (it creates
// the node and has to broadcast it). Nothing returned here is secret: the
// node token never leaves the machine, so knowing a code only lets you see a
// hostname and ask someone logged in to click 连接 — the same trust model as
// a Tailscale login link.
import { buildNodeInstallCommand } from '../../web/src/node-enrollment.js';
const q = (db, sql, ...params) => db.prepare(sql).bind(...params);

// Which installer a GET is asking for, or null for any other path. /i is the
// short form the board shows: one URL for every OS, picked by who is asking —
// PowerShell's Invoke-RestMethod/Invoke-WebRequest always name themselves in
// the User-Agent (WindowsPowerShell/5.1, PowerShell/7.x); everything else
// (curl, wget, a browser) gets the shell script. The explicit names stay for
// commands already pasted into docs and chats.
export function installerAsset(pathname, userAgent = '') {
  if (pathname === '/install.sh' || pathname === '/install.ps1') return pathname;
  if (pathname === '/i') return /PowerShell/i.test(userAgent) ? '/install.ps1' : '/install.sh';
  return null;
}

const REQUEST_TTL_MS = 15 * 60 * 1000;
// No 0/O/1/I/L/U — the code may get read off one screen and typed into another.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';

function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = [...bytes].map(b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

export function normalizeAuthCode(raw) {
  const s = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : s;
}

const clip = (v, n) => String(v ?? '').slice(0, n);
const NODE_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export async function start(db, body, origin, now) {
  const { id, existingId, tokenHash, labels, hostname, user } = body || {};
  if (!NODE_ID_RE.test(String(id || ''))) return err(400, 'id must be a lowercase slug');
  if (!/^[0-9a-f]{64}$/.test(String(tokenHash || ''))) return err(400, 'tokenHash must be a sha256 hex digest');
  const cleanLabels = (Array.isArray(labels) ? labels : []).slice(0, 8).map(l => clip(l, 32));
  // Opportunistic cleanup keeps the table from growing without a cron.
  await q(db, 'DELETE FROM node_auth_requests WHERE expires_at < ?', now - REQUEST_TTL_MS).run();
  const code = newCode();
  await q(db,
    `INSERT INTO node_auth_requests (code, token_hash, suggested_id, existing_id, labels, hostname, os_user, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    code, tokenHash, id, NODE_ID_RE.test(String(existingId || '')) ? existingId : null,
    JSON.stringify(cleanLabels), clip(hostname, 100), clip(user, 100), now, now + REQUEST_TTL_MS).run();
  return ok({ code, url: `${origin}/connect/${code}`, expiresAt: now + REQUEST_TTL_MS });
}

export async function status(db, rawCode, now) {
  const row = await q(db, 'SELECT * FROM node_auth_requests WHERE code = ?', normalizeAuthCode(rawCode)).first();
  if (!row) return err(404, 'connect request not found');
  let labels = [];
  try { labels = JSON.parse(row.labels || '[]'); } catch { /* keep [] */ }
  // approved_at is set the instant someone clicks, node_id a moment later
  // once the node row exists — the installer must wait for node_id.
  const state = row.node_id ? 'approved' : row.approved_at ? 'approving' : row.expires_at <= now ? 'expired' : 'pending';
  return ok({
    code: row.code, status: state, nodeId: row.node_id || null,
    hostname: row.hostname, user: row.os_user, labels,
    suggestedId: row.suggested_id, existingId: row.existing_id, expiresAt: row.expires_at,
  });
}

const ok = (body) => ({ status: 200, body: { ok: true, ...body } });
const err = (status, message) => ({ status, body: { ok: false, error: message } });

// `curl agenthub.win` (or wget, or PowerShell's curl/iwr): the home page as
// plain text — how to add a node — instead of the SPA's HTML shell, which
// is useless in a terminal. Browsers still get the app.
export function isCliClient(userAgent = '') {
  const ua = String(userAgent);
  return /^(curl|wget|httpie|xh|aria2|libcurl|fetch)\b/i.test(ua) || /PowerShell/i.test(ua);
}

export function cliGuide(origin, { registrationOpen = true } = {}) {
  const unix = buildNodeInstallCommand({ os: 'unix', origin });
  const win = buildNodeInstallCommand({ os: 'windows', origin });
  const account = registrationOpen ? '登录(没有账号可以当场注册)' : '登录(注册已关闭,请找管理员开账号)';
  const accountEn = registrationOpen ? 'log in (or sign up)' : 'log in (sign-up is closed; ask the admin for an account)';
  return [
    '',
    '  AgentHub · 自托管 AI 编码 agent 中枢 / self-hosted coding-agent hub',
    `  ${origin}`,
    '',
    '  把一台机器接入成执行节点:Claude Code / Codex 在那台机器上跑,你在网页里和它对话。',
    '  Turn a machine into an execution node: the agents run there, you chat from the web.',
    '',
    '  ── 添加节点 / Add a node ─────────────────────────────────────────',
    '',
    '  macOS / Linux:',
    '',
    `      ${unix}`,
    '',
    '  Windows (PowerShell):',
    '',
    `      ${win}`,
    '',
    '  ── 步骤 / Steps ──────────────────────────────────────────────────',
    '',
    '  1. 在要接入的机器上运行上面的命令。缺 Node.js / Git / Claude Code CLI 会自动装好。',
    '     Run it on the machine to add. Missing Node.js / Git / the Claude Code CLI are installed for you.',
    `  2. 终端会打印一个链接 ${origin}/connect/XXXX-XXXX(15 分钟内有效),命令会停在那里等你。`,
    `     It prints a link like ${origin}/connect/XXXX-XXXX (valid 15 min) and waits.`,
    `  3. 在任意设备的浏览器里打开这个链接,${account},点「连接」。`,
    `     Open that link in any browser, ${accountEn}, and click Connect.`,
    `  4. 命令自己跑完后节点就上线了:打开 ${origin} 新建对话、选这台节点即可。`,
    `     When the command finishes the node is online: open ${origin}, start a conversation on it.`,
    '',
    '  命令里不含任何密钥,可以放心粘贴。装不上?网页首页有一段可以交给那台机器上的 AI 代装的提示词。',
    '  The command carries no secrets. Stuck? The web page has a prompt you can hand to an AI on that machine.',
    '',
  ].join('\n');
}
