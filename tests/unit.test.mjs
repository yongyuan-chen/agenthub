// Unit tests: state machine, ulid, web push crypto round-trip.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ulid, userCanTransition, sha256Hex } from '../packages/shared/protocol.mjs';
import { sendWebPush } from '../packages/worker/src/push.mjs';
import { listDirs } from '../packages/executor/src/cloudlink.mjs';
import { buildClaudeArgs, claudeFlagSettings, ClaudeSession } from '../packages/executor/src/session.mjs';
import { keepIsolatedTranscripts } from '../packages/executor/src/config.mjs';
import { multiAgentDefinitions, writeAgentsFile, ORCHESTRATOR_AGENT, withRoster, stripRoster } from '../packages/executor/src/multiagent.mjs';
import { transcriptLineToEvents } from '../packages/executor/src/sessions.mjs';
import { fmtDuration } from '../packages/web/src/format.js';
import { elapsedOf, RUNNING_STATUSES } from '../packages/web/src/elapsed.js';

test('Claude CLI arguments never impose AgentHub turn or cost limits', () => {
  const base = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', 'bypassPermissions',
    '--permission-prompt-tool', 'stdio',
  ];
  assert.deepEqual(buildClaudeArgs({ permissionMode: 'bypassPermissions' }), base);
  assert.deepEqual(
    buildClaudeArgs({ permissionMode: 'bypassPermissions', resumeSessionId: 'session-123' }),
    [...base, '--resume', 'session-123'],
  );
  for (const args of [buildClaudeArgs(), buildClaudeArgs({ resumeSessionId: 'session-123' })]) {
    assert.ok(!args.includes('--max-turns'));
    assert.ok(!args.includes('--max-budget-usd'));
    assert.ok(!args.includes('100'));
  }
});

test('Claude CLI settings file: relay values outrank ~/.claude/settings.json, transcripts are kept', () => {
  assert.deepEqual(buildClaudeArgs({ settingsFile: '/w/claude-settings/x.json' }).slice(-2), ['--settings', '/w/claude-settings/x.json']);
  assert.ok(!buildClaudeArgs().includes('--settings'));

  // A user-level ANTHROPIC_AUTH_TOKEN beats ANTHROPIC_API_KEY, so both carry the profile's key.
  assert.deepEqual(claudeFlagSettings({ baseUrl: 'https://relay', apiKey: 'sk-profile', model: 'claude-opus-5' }), {
    cleanupPeriodDays: 3650000,
    env: { ANTHROPIC_BASE_URL: 'https://relay', ANTHROPIC_API_KEY: 'sk-profile', ANTHROPIC_AUTH_TOKEN: 'sk-profile', ANTHROPIC_MODEL: 'claude-opus-5' },
  });
  assert.equal(claudeFlagSettings({ baseUrl: 'https://relay', apiKey: 'sk' }).env.ANTHROPIC_MODEL, undefined);
  // 本机账号: nothing about credentials is pinned.
  assert.deepEqual(claudeFlagSettings(null), { cleanupPeriodDays: 3650000 });
});

test('Claude session: the settings file is owner-only, passed to the CLI, and gone once it exits', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-flagset-'));
  const bin = path.join(root, 'fake-claude');
  const dump = path.join(root, 'dump.json');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('fs');
const file = process.argv[process.argv.indexOf('--settings') + 1];
fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ file, mode: fs.statSync(file).mode & 0o777, settings: JSON.parse(fs.readFileSync(file, 'utf8')) }));
`, { mode: 0o755 });
  const exited = new Promise(resolve => {
    new ClaudeSession({
      config: { claudeBin: bin, workRoot: root, provider: { baseUrl: 'https://relay', apiKey: 'sk-profile', model: 'm' } },
      cwd: root, permissionMode: 'default', onMessage() {}, onPermission: async () => ({ behavior: 'deny' }), onExit: resolve,
    }).start();
  });
  assert.equal(await exited, null);
  const seen = JSON.parse(fs.readFileSync(dump, 'utf8'));
  assert.equal(seen.mode, 0o600);
  assert.equal(seen.settings.env.ANTHROPIC_AUTH_TOKEN, 'sk-profile');
  assert.ok(!fs.existsSync(seen.file), 'the key does not outlive the process');
});

test('isolated claude-config keeps idle transcripts, without clobbering its existing settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-cfgdir-'));
  const file = path.join(dir, 'settings.json');
  keepIsolatedTranscripts(file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { cleanupPeriodDays: 3650000 });

  fs.writeFileSync(file, JSON.stringify({ theme: 'dark' }));
  keepIsolatedTranscripts(file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { theme: 'dark', cleanupPeriodDays: 3650000 });

  fs.writeFileSync(file, JSON.stringify({ cleanupPeriodDays: 90 }));
  keepIsolatedTranscripts(file);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).cleanupPeriodDays, 90, 'an explicit choice stands');

  fs.writeFileSync(file, '{ not json');
  keepIsolatedTranscripts(file);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json', 'an unreadable file is left for its owner to fix');
});

test('multiagent: the main thread runs as an orchestrator that cannot change anything itself', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-agents-'));
  const file = writeAgentsFile(root);
  const args = buildClaudeArgs({ permissionMode: 'bypassPermissions', agentsFile: file });
  assert.deepEqual(args.slice(-4), ['--agents', file, '--agent', ORCHESTRATOR_AGENT]);
  const defs = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(defs, multiAgentDefinitions());
  const tools = defs[ORCHESTRATOR_AGENT].tools;
  for (const banned of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash']) assert.ok(!tools.includes(banned), banned);
  assert.ok(tools.includes('Agent') && tools.includes('Task'));
  // Routing work back to a subagent that already knows the area.
  assert.ok(tools.includes('SendMessage'));
  // The worker that does the changes is unrestricted (no tools list = all).
  assert.equal(defs.implementer.tools, undefined);
});

test('multiagent roster: shown to the router ahead of the message, never to the human', () => {
  assert.equal(withRoster('加个 mul', []), '加个 mul', 'no subagents yet: sent exactly as typed');
  const sent = withRoster('加个 mul', [
    { agent_id: 'ag1', subagent_type: 'implementer', description: 'calc.py', last_task: 'add\n函数', runs: 2, status: 'idle' },
  ]);
  assert.match(sent, /^<agenthub-subagents>\n/);
  assert.match(sent, /- ag1 \(implementer\) "calc.py" — last handed: add 函数; handed work 2×; idle/);
  assert.ok(sent.endsWith('\n\n加个 mul'));
  assert.equal(stripRoster(sent), '加个 mul');
  assert.equal(stripRoster('plain <agenthub-subagents>'), 'plain <agenthub-subagents>');
  // Reading the CLI transcript back as history shows the typed text only.
  assert.deepEqual(transcriptLineToEvents({ type: 'user', message: { content: sent } }), [{ role: 'user', content: { text: '加个 mul' } }]);
  assert.deepEqual(transcriptLineToEvents({ type: 'user', message: { content: [{ type: 'text', text: sent }] } }), [{ role: 'user', content: { text: '加个 mul' } }]);
});

test('listDirs: prefix-completes into matching subdirectories', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-listdirs-'));
  fs.mkdirSync(path.join(root, 'home'));
  fs.mkdirSync(path.join(root, 'hostgroup'));
  fs.mkdirSync(path.join(root, 'var'));
  fs.mkdirSync(path.join(root, '.hidden'));
  fs.writeFileSync(path.join(root, 'home-file.txt'), ''); // not a directory

  assert.deepEqual(listDirs(path.join(root, 'ho')), [path.join(root, 'home'), path.join(root, 'hostgroup')]);
  assert.deepEqual(listDirs(path.join(root, 'nope-xyz')), []);
  assert.deepEqual(listDirs('/definitely/does/not/exist/anywhere'), []);

  // an exact, already-complete directory lists its own children rather than
  // being treated as a partial prefix of its parent's siblings
  fs.mkdirSync(path.join(root, 'home', 'inner'));
  assert.deepEqual(listDirs(path.join(root, 'home')), [path.join(root, 'home', 'inner')]);
});

test('ulid: sortable, 26 chars, unique', () => {
  const a = ulid(1000);
  const b = ulid(2000);
  assert.equal(a.length, 26);
  assert.ok(b.slice(0, 10) > a.slice(0, 10));
  assert.notEqual(ulid(), ulid());
});

test('state machine: user transitions', () => {
  assert.ok(userCanTransition('review', 'done'));
  assert.ok(userCanTransition('running', 'cancelled'));
  assert.ok(!userCanTransition('done', 'cancelled'));
  assert.ok(!userCanTransition('queued', 'done'));
});

test('sha256Hex', async () => {
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('web push: aes128gcm payload decrypts on the UA side (RFC 8291)', async () => {
  // Simulate a browser subscription: UA ECDH keypair + auth secret.
  const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const uaPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  const b64u = (u8) => Buffer.from(u8).toString('base64url');

  const vapidKeys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const vapid = {
    publicKey: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', vapidKeys.publicKey))),
    privateJwk: await crypto.subtle.exportKey('jwk', vapidKeys.privateKey),
    subject: 'mailto:test@example.com',
  };

  let captured = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    captured = { url, init };
    return new Response(null, { status: 201 });
  };
  try {
    const status = await sendWebPush(
      { endpoint: 'https://push.example.com/send/abc', keys: { p256dh: b64u(uaPubRaw), auth: b64u(authSecret) } },
      { title: 'hi', body: '世界' },
      vapid,
    );
    assert.equal(status, 201);
  } finally {
    globalThis.fetch = origFetch;
  }

  assert.match(captured.init.headers.authorization, /^vapid t=.+, k=.+$/);
  assert.equal(captured.init.headers['content-encoding'], 'aes128gcm');

  // UA-side decrypt
  const body = new Uint8Array(captured.init.body);
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPub = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);

  const asKey = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, ua.privateKey, 256));
  const te = new TextEncoder();
  const hkdf = async (s, ikm, info, len) => {
    const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: s, info }, k, len * 8));
  };
  const keyInfo = new Uint8Array([...te.encode('WebPush: info\0'), ...uaPubRaw, ...asPub]);
  const ikm = await hkdf(authSecret, shared, keyInfo, 32);
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, aes, ciphertext));
  assert.equal(plain.at(-1), 2);
  const payload = JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
  assert.deepEqual(payload, { title: 'hi', body: '世界' });
});

test('fmtDuration rolls seconds up at 60, then minutes up at 60', () => {
  assert.equal(fmtDuration(0), '0s');
  assert.equal(fmtDuration(1499), '1s');
  assert.equal(fmtDuration(59_000), '59s');
  assert.equal(fmtDuration(59_600), '1m00s', 'rounding to 60s must carry into a minute, not print "60s"');
  assert.equal(fmtDuration(60_000), '1m00s');
  assert.equal(fmtDuration(94_000), '1m34s');
  assert.equal(fmtDuration(743_000), '12m23s');
  assert.equal(fmtDuration(3_599_000), '59m59s');
  assert.equal(fmtDuration(3_600_000), '1h00m');
  assert.equal(fmtDuration(7_530_000), '2h05m', 'minutes stay zero-padded so widths line up');
  assert.equal(fmtDuration(undefined), '0s', 'a result card with no duration must not render NaN');
  assert.equal(fmtDuration(-5_000), '0s');
});

test('elapsedOf only counts a turn that is actually running and has a start stamp', () => {
  const now = 1_000_000;
  assert.equal(elapsedOf({ status: 'running', run_started_at: now - 94_000 }, now), 94_000);
  assert.equal(elapsedOf({ status: 'starting', run_started_at: now - 1_000 }, now), 1_000);
  // Finished: the row goes back to showing how long ago it last changed.
  assert.equal(elapsedOf({ status: 'review', run_started_at: now - 94_000 }, now), null);
  // Running, but started before run_started_at existed — nothing to count
  // from, and falling back to updated_at is exactly the flicker this fixes.
  assert.equal(elapsedOf({ status: 'running', run_started_at: null }, now), null);
  // Clock skew between the node's stamp and this browser must not print a
  // negative duration.
  assert.equal(elapsedOf({ status: 'running', run_started_at: now + 5_000 }, now), 0);
  assert.equal(elapsedOf(null, now), null);
  assert.deepEqual([...RUNNING_STATUSES].sort(), ['running', 'starting']);
});

test('claudeContextWindow: the main model entry wins, else the largest; contextWindowOf falls back sensibly', async () => {
  const { claudeContextWindow } = await import('../packages/executor/src/manager.mjs');
  const mu = { 'claude-opus-5-5': { contextWindow: 1_000_000 }, 'claude-haiku-5-5': { contextWindow: 200_000 } };
  assert.equal(claudeContextWindow(mu, 'claude-haiku-5-5'), 200_000);
  assert.equal(claudeContextWindow(mu, 'unknown-model'), 1_000_000);
  assert.equal(claudeContextWindow(mu, undefined), 1_000_000);
  assert.equal(claudeContextWindow({ m: { contextWindow: 'x' } }, 'm'), null);
  assert.equal(claudeContextWindow(undefined, 'm'), null);
});

test('project tabs: most-opened first, recent opens outweigh old ones, ties keep their order', async () => {
  const { recordProjectOpen, loadProjectScores, orderProjectIds } = await import('../packages/web/src/project-order.js');
  const mem = new Map();
  const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  const day = 24 * 3600_000, now = 100 * day;
  assert.deepEqual(orderProjectIds([null, 'a', 'b', 'c'], {}, now), [null, 'a', 'b', 'c'], 'nothing opened yet: unchanged');
  for (let i = 0; i < 3; i++) recordProjectOpen('c', now - 1000, storage);
  recordProjectOpen('b', now - 1000, storage);
  for (let i = 0; i < 6; i++) recordProjectOpen('a', now - 60 * day, storage); // lots, but two months ago
  recordProjectOpen(null, now - 2000, storage);
  assert.deepEqual(orderProjectIds([null, 'a', 'b', 'c'], loadProjectScores(storage), now), ['c', 'b', null, 'a']);
  mem.set('agenthub_project_opens', '{broken');
  assert.deepEqual(orderProjectIds(['x', 'y'], loadProjectScores(storage), now), ['x', 'y'], 'corrupt storage is ignored');
});

test('terminal local echo: which typed-ahead characters the real output already echoed', async () => {
  const { confirmedCount } = await import('../packages/web/src/term-predict.js');
  assert.equal(confirmedCount('abc', 'abc'), 3);
  assert.equal(confirmedCount('abc', 'a'), 1, 'the rest is still in flight');
  assert.equal(confirmedCount('ls', '\x1b[32ml\x1b[0m\x1b[32ms\x1b[0m'), 2, 'colors (zsh highlighting) stripped first');
  assert.equal(confirmedCount('abc', 'xyz'), 0);
  // Leans towards "already echoed" on purpose: over-counting only means a
  // character shows one round trip later; under-counting would draw it twice.
  assert.equal(confirmedCount('abc', 'unrelated output'), 1);
  assert.equal(confirmedCount('中文', '中文'), 2);
});
