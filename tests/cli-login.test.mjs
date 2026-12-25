import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliLogin, parseLoginPrompt, loginError } from '../packages/executor/src/cli-login.mjs';
import { addOwnNodeToPath } from '../packages/executor/src/config.mjs';
import { loginActionFor } from '../packages/web/src/native-auth.js';

const CLAUDE_OUT = "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?code=true&state=x\nPaste code here if prompted > ";
const CODEX_OUT = `
Welcome to Codex [v\x1b[90m0.180.0\x1b[0m]

1. Open this link in your browser and sign in to your account
   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m

2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m
   \x1b[94mLMSJ-37QMB\x1b[0m
`;

test('cli login: reads the link and the one-time code off the real output', () => {
  assert.deepEqual(parseLoginPrompt('claude', CLAUDE_OUT), { url: 'https://claude.ai/oauth/authorize?code=true&state=x', needsCode: true });
  assert.deepEqual(parseLoginPrompt('codex', CODEX_OUT), { url: 'https://auth.openai.com/codex/device', userCode: 'LMSJ-37QMB' });
  assert.equal(parseLoginPrompt('claude', 'visit:\nhttps://claude.ai/oauth/auth'), null, 'half a link is not a link');
  assert.equal(parseLoginPrompt('codex', CODEX_OUT.slice(0, CODEX_OUT.indexOf('2. Enter'))), null, 'codex needs both');
  assert.match(loginError(`${CLAUDE_OUT}Couldn't log in: Request failed with status code 403\n`), /^Couldn't log in: .*403.*代理/);
  assert.match(loginError("Couldn't log in: That code wasn't accepted.\n"), /^Couldn't log in: That code wasn't accepted\.$/);
});

const posix = { skip: process.platform === 'win32' };

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-login-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const script = (name, body) => { const f = path.join(bin, name); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return f; };
  const claudeBin = script('claude', `printf '%s' "${CLAUDE_OUT}"\nread code\n[ "$code" = "good#code" ] && exit 0\necho "Couldn't log in: That code wasn't accepted." >&2; exit 1`);
  // Like the real one: whatever auth.json is in CODEX_HOME goes first.
  const codexBin = script('codex', `H="\${CODEX_HOME:-${home}/.codex}"; rm -f "$H/auth.json"; echo "$$" > "${home}/pid"\nprintf '%s' "${CODEX_OUT}"\nwhile [ ! -f "${home}/approve" ]; do sleep 0.05; done\necho '{"new":true}' > "$H/auth.json"`);
  const changes = [];
  const config = { claudeBin, codexBin };
  const login = new CliLogin({
    config, home, env: { PATH: process.env.PATH, HOME: home }, log: () => {}, npmBin: path.join(bin, 'npm'),
    onChange: async (c) => { changes.push(c); },
  });
  return { home, script, config, login, changes };
}
async function until(login, backend, phase) {
  for (let i = 0; i < 200; i++) {
    const s = await login.handle({ action: 'status', backend });
    if (s.phase === phase) return s;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.fail(`never reached ${phase}: ${JSON.stringify(login.view(backend))}`);
}

test('cli login: claude takes the pasted code; a wrong one is reported and can be retried', posix, async () => {
  const { login, changes } = setup();
  let s = await login.handle({ action: 'start', backend: 'claude' });
  assert.equal(s.phase, 'waiting');
  assert.equal(s.needsCode, true);
  await login.handle({ action: 'code', backend: 'claude', code: 'bad\ncode' });
  assert.equal(login.view('claude').phase, 'waiting', 'more than one line never reaches the CLI');
  await login.handle({ action: 'code', backend: 'claude', code: 'bad#code' });
  s = await until(login, 'claude', 'failed');
  assert.match(s.error, /wasn't accepted/);
  assert.equal(changes.length, 0);
  await login.handle({ action: 'start', backend: 'claude' });
  await login.handle({ action: 'code', backend: 'claude', code: ' good#code\n' });
  await until(login, 'claude', 'done');
  assert.equal(changes.length, 1, 'the node re-reports its login state');
});

test('cli login: giving up on a codex login leaves the existing account alone; finishing replaces it', posix, async () => {
  const { login, home } = setup();
  const auth = path.join(home, '.codex', 'auth.json');
  fs.mkdirSync(path.dirname(auth));
  fs.writeFileSync(auth, '{"old":true}');
  const s = await login.handle({ action: 'start', backend: 'codex' });
  assert.equal(s.userCode, 'LMSJ-37QMB');
  const pid = Number(fs.readFileSync(path.join(home, 'pid'), 'utf8'));
  assert.equal((await login.handle({ action: 'cancel', backend: 'codex' })).phase, 'idle');
  assert.equal(fs.readFileSync(auth, 'utf8'), '{"old":true}');
  await new Promise(r => setTimeout(r, 150));
  assert.throws(() => process.kill(pid, 0), 'the login process is gone');

  await login.handle({ action: 'start', backend: 'codex' });
  fs.writeFileSync(path.join(home, 'approve'), '');
  await until(login, 'codex', 'done');
  assert.deepEqual(JSON.parse(fs.readFileSync(auth, 'utf8')), { new: true });
  assert.equal(fs.statSync(auth).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.join(home, '.agenthub')), [], 'the temporary home is removed');
});

test('cli login: installs a missing CLI and remembers where it is', posix, async () => {
  const { login, home, script, config, changes } = setup();
  const prefix = path.join(home, 'npm');
  config.configFile = path.join(home, 'executor.config.json');
  fs.writeFileSync(config.configFile, '{"nodeId":"n1","codexBin":"codex"}', { mode: 0o600 });
  // First registry fails, the mirror works.
  script('npm', `if [ "$1" = config ]; then echo "${prefix}"; exit 0; fi
case "$*" in *npmmirror*) ;; *) echo "npm ERR! network" >&2; exit 1;; esac
mkdir -p "${prefix}/bin"; printf '#!/bin/sh\\necho codex-cli 1.2.3\\n' > "${prefix}/bin/codex"; chmod +x "${prefix}/bin/codex"`);
  const s = await login.handle({ action: 'install', backend: 'codex' });
  assert.equal(s.phase, 'installing');
  assert.equal((await login.handle({ action: 'cancel', backend: 'codex' })).phase, 'installing', 'closing the dialog does not stop it');
  await until(login, 'codex', 'installed');
  assert.equal(config.codexBin, path.join(prefix, 'bin', 'codex'));
  assert.deepEqual(JSON.parse(fs.readFileSync(config.configFile, 'utf8')), { nodeId: 'n1', codexBin: config.codexBin });
  assert.equal(fs.statSync(config.configFile).mode & 0o777, 0o600);
  assert.deepEqual(changes, [{ installed: true }]);
});

test('cli login: the daemon\'s own node is on PATH, after everything else', () => {
  const env = { PATH: ['/usr/bin', '/bin'].join(path.delimiter) };
  addOwnNodeToPath(env, '/home/u/.agenthub/node-runtime/bin/node');
  addOwnNodeToPath(env, '/home/u/.agenthub/node-runtime/bin/node');
  assert.equal(env.PATH, ['/usr/bin', '/bin', '/home/u/.agenthub/node-runtime/bin'].join(path.delimiter));
});

test('cli login: which button a CLI gets', () => {
  assert.equal(loginActionFor('codex', null, {}).mode, 'install');
  assert.equal(loginActionFor('claude', { loggedIn: false }, { claude: '2.1.0' }).mode, 'login');
  assert.equal(loginActionFor('claude', null, { claude: '1.0.0' }).mode, 'login', 'installed but too old to say');
  assert.equal(loginActionFor('claude', { loggedIn: true, method: 'claude.ai' }, { claude: '2.1.0' }).mode, 'switch');
  assert.equal(loginActionFor('claude', { loggedIn: true, method: 'oauth_token', customEndpoint: true }, { claude: '2.1.0' }), null);
  assert.equal(loginActionFor('codex', { loggedIn: true, method: 'api_key', customProvider: 'x' }, { codex: '1.0.0' }), null);
});
