import test from 'node:test';
import assert from 'node:assert/strict';
import { isCliClient, cliGuide } from '../packages/worker/src/node-auth.mjs';

test('home page: terminals get the add-a-node guide, browsers the app', () => {
  for (const ua of ['curl/8.7.1', 'Wget/1.21.4', 'HTTPie/3.2.2', 'xh/0.22.0',
    'Mozilla/5.0 (Windows NT; Windows NT 10.0; zh-CN) WindowsPowerShell/5.1.19041.4648',
    'Mozilla/5.0 (Macintosh; Darwin 24.0.0; en-US) PowerShell/7.4.6']) {
    assert.equal(isCliClient(ua), true, ua);
  }
  for (const ua of ['', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1']) {
    assert.equal(isCliClient(ua), false, ua);
  }
  const text = cliGuide('https://agenthub.win');
  assert.match(text, /curl -fsSL https:\/\/agenthub\.win\/i \| bash/);
  assert.match(text, /irm https:\/\/agenthub\.win\/i \| iex/);
  assert.match(text, /https:\/\/agenthub\.win\/connect\/XXXX-XXXX/);
  assert.match(text, /当场注册/);
  assert.match(cliGuide('https://agenthub.win', { registrationOpen: false }), /注册已关闭/);
});

test('nodeName: a renamed node shows its name, an unknown one its id', async () => {
  const { state, nodeName } = await import('../packages/web/src/store.js');
  state.nodes.set('gpu31', { id: 'gpu31', name: 'A100 训练机' });
  state.nodes.set('mac', { id: 'mac', name: '' });
  assert.equal(nodeName('gpu31'), 'A100 训练机');
  assert.equal(nodeName('mac'), 'mac');
  assert.equal(nodeName('elsewhere'), 'elsewhere');
  assert.equal(nodeName(null), '');
  state.nodes.delete('gpu31'); state.nodes.delete('mac');
});
