import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildNodeInstallCommand,
  buildNodeInstallPrompt,
  nodeDisplayName,
  nodeLabels,
  nodeProjectLabels,
  nodeRepairCommands,
} from '../packages/web/src/node-enrollment.js';
import { installerAsset } from '../packages/worker/src/node-auth.mjs';

const nodes = [
  { id: 'gpu31', name: 'A100 训练机', labels: '["linux","a100"]', teamIds: ['team-a', 'missing-team'] },
  { id: 'Case-Sensitive', name: '', labels: 'legacy-invalid-json', teamIds: [] },
];

test('node enrollment: presentation helpers have honest legacy fallbacks', () => {
  const teamNames = new Map([['team-a', '量化项目']]);
  assert.equal(nodeDisplayName(nodes[0]), 'A100 训练机');
  assert.equal(nodeDisplayName(nodes[1]), 'Case-Sensitive');
  assert.deepEqual(nodeLabels(nodes[0]), ['linux', 'a100']);
  assert.deepEqual(nodeLabels(nodes[1]), []);
  assert.deepEqual(nodeProjectLabels(nodes[0], teamNames), ['量化项目', 'missing-team']);
  assert.deepEqual(nodeProjectLabels(nodes[1], teamNames), ['个人']);
});

test('node enrollment: add and repair flows share one credential-free command builder', () => {
  assert.equal(
    buildNodeInstallCommand({ os: 'unix', origin: 'https://agenthub.win' }),
    'curl -fsSL https://agenthub.win/i | bash',
  );
  assert.equal(
    buildNodeInstallCommand({ os: 'unix', origin: 'https://agenthub.win', nodeId: "gp'u31" }),
    "curl -fsSL https://agenthub.win/i | NODE_ID='gp'\\''u31' bash",
  );
  assert.equal(
    buildNodeInstallCommand({ os: 'windows', origin: 'https://agenthub.win', nodeId: 'gpu31' }),
    "$env:NODE_ID='gpu31'; irm https://agenthub.win/i | iex",
  );
});

test('node enrollment: neither the command nor the AI prompt carries an account token', () => {
  for (const os of ['unix', 'windows']) {
    const cmd = buildNodeInstallCommand({ os, origin: 'https://agenthub.win' });
    const prompt = buildNodeInstallPrompt({ os, origin: 'https://agenthub.win' });
    for (const text of [cmd, prompt]) {
      assert.doesNotMatch(text, /USER_TOKEN|TEAM_ID|APP_URL/);
    }
    assert.match(prompt, /\/connect\//, 'the agent must know to hand the connect link back');
  }
});

test('node enrollment: one short URL serves the installer each OS asks for', () => {
  assert.equal(buildNodeInstallCommand({ os: 'windows', origin: 'https://agenthub.win' }), 'irm https://agenthub.win/i | iex');
  // What Invoke-RestMethod actually sends on Windows PowerShell 5.1 and PowerShell 7.
  assert.equal(installerAsset('/i', 'Mozilla/5.0 (Windows NT; Windows NT 10.0; zh-CN) WindowsPowerShell/5.1.19041.4648'), '/install.ps1');
  assert.equal(installerAsset('/i', 'Mozilla/5.0 (Windows NT 10.0; Microsoft Windows 10.0.22631; zh-CN) PowerShell/7.4.6'), '/install.ps1');
  for (const ua of ['curl/8.5.0', 'Wget/1.21.4', 'Mozilla/5.0 (Macintosh) Safari/605.1.15', '']) {
    assert.equal(installerAsset('/i', ua), '/install.sh', ua);
  }
  // Already-pasted commands keep working, whoever asks.
  assert.equal(installerAsset('/install.ps1', 'curl/8.5.0'), '/install.ps1');
  assert.equal(installerAsset('/install.sh', 'PowerShell/7.4.6'), '/install.sh');
  assert.equal(installerAsset('/index.html', 'curl/8.5.0'), null);
});

test('Windows installer runs in its own scope, so `irm | iex` leaves the console untouched', () => {
  const installer = fs.readFileSync(new URL('../packages/web/public/install.ps1', import.meta.url), 'utf8');
  const code = installer.split('\n').filter(line => !/^\s*(#|$)/.test(line));
  assert.equal(code[0], '& {', 'nothing runs before the scope opens');
  assert.equal(code.at(-1), '}');
  assert.ok(code.indexOf("$ErrorActionPreference = 'Stop'") > 0);
});

test('node repair: every Windows instruction is directly executable in PowerShell', () => {
  const commands = nodeRepairCommands({ labels: '["windows"]' }, 'https://agenthub.win');
  assert.equal(commands.os, 'windows');
  assert.equal(commands.shell, 'PowerShell');
  assert.equal(commands.connectivity, "(Invoke-RestMethod 'https://agenthub.win/api/register/status').ok");
  assert.equal(commands.connectivityExpected, '应返回 True');
  assert.match(commands.restart, /Enable-ScheduledTask/);
  assert.match(commands.restart, /Start-ScheduledTask/);
  assert.equal(commands.logs, 'Get-Content "$env:USERPROFILE\\agenthub\\logs\\executor.log" -Tail 50');
  for (const command of [commands.connectivity, commands.restart, commands.logs]) {
    assert.doesNotMatch(command, /\bcurl\b|%USERPROFILE%|\btype\s/i);
  }
});

test('node repair: Unix instructions retain platform-specific supervisors and logs', () => {
  const mac = nodeRepairCommands({ labels: '["darwin"]' }, 'https://agenthub.win');
  assert.equal(mac.restart, 'launchctl kickstart -k gui/$(id -u)/com.agenthub.executor');
  assert.equal(mac.logs, 'tail -50 ~/agenthub/logs/executor.log');
  assert.match(mac.connectivity, /^curl /);

  const linux = nodeRepairCommands({ labels: '["linux"]' }, 'https://agenthub.win');
  assert.match(linux.restart, /systemctl restart agenthub-executor/);
  assert.match(linux.logs, /journalctl -u agenthub-executor/);
  assert.match(linux.connectivity, /^curl /);
});
