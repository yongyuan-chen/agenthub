import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from './api.js';
import { ModalBackdrop } from './modal.jsx';
import { BACKEND_LABELS, nativeAuthLabel, loginActionFor } from './native-auth.js';

const ACCOUNT = { claude: 'Claude', codex: 'ChatGPT' };
const TERMINAL_LOGIN = { claude: 'claude auth login', codex: 'codex login --device-auth' };

// Signs a node's own claude/codex in, from here. The node runs the CLI's
// login command (executor cli-login.mjs); this shows what it asks for.
// `mode`: 'install' when the CLI isn't there yet, 'switch' when an account is
// already signed in, else 'login'.
export function CliLoginModal({ node, backend, mode, onClose, onDone }) {
  const [login, setLogin] = useState({ phase: mode === 'login' ? 'starting' : 'idle' });
  const [code, setCode] = useState('');
  const [copied, setCopied] = useState('');
  const phase = useRef(login.phase);
  phase.current = login.phase;
  const alive = useRef(true);
  const label = BACKEND_LABELS[backend];
  const name = node.name || node.id;

  const call = async (action, extra = {}) => {
    try {
      const { login: next } = await api.nodeCliLogin(node.id, { action, backend, ...extra });
      if (alive.current) setLogin(next);
    } catch (e) {
      // One missed poll is the network's business, not the login's.
      if (alive.current && action !== 'status') setLogin({ phase: 'failed', error: e.message });
    }
  };
  const start = (method) => { setCode(''); setLogin({ phase: 'starting', method }); call('start', { method }); };
  const install = () => { setLogin({ phase: 'installing' }); call('install'); };

  useEffect(() => {
    alive.current = true;
    if (mode === 'login') start();
    return () => {
      alive.current = false;
      if (['starting', 'waiting', 'verifying'].includes(phase.current)) {
        api.nodeCliLogin(node.id, { action: 'cancel', backend }).catch(() => {});
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const polling = ['starting', 'waiting', 'verifying', 'installing'].includes(login.phase);
  useEffect(() => {
    if (!polling) return undefined;
    let timer;
    let stop = false;
    const tick = async () => { await call('status'); if (!stop) timer = setTimeout(tick, 2000); };
    timer = setTimeout(tick, 2000);
    return () => { stop = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [polling]);

  // Installing was only ever a step on the way to signing in.
  useEffect(() => {
    if (login.phase === 'installed') start();
    if (login.phase === 'done') onDone?.(backend);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [login.phase]);

  const copy = async (what, text) => {
    try { await navigator.clipboard.writeText(text); setCopied(what); setTimeout(() => setCopied(''), 2000); } catch { /* select by hand */ }
  };
  // The node restarted (self-update) or another window took over: its side
  // of this login is gone.
  const lost = login.phase === 'idle' && mode === 'login';
  const url = /^https:\/\//.test(login.url || '') ? login.url : '';

  return createPortal(
    <ModalBackdrop onClose={onClose}>
      <div className="modal cli-login" role="dialog" aria-label={`登录 ${label}`}>
        <h2>{mode === 'switch' ? '更换' : '登录'} {label} 账号</h2>
        <p className="muted">在节点「{name}」上登录你的 {ACCOUNT[backend]} 官方账号。登录信息只保存在这台机器上,AgentHub 不保存。</p>

        {login.phase === 'idle' && mode === 'install' && (
          <>
            <p>这台机器还没有可用的 {label}。先安装它(约 1 分钟),装好后自动进入登录。</p>
            <button type="button" onClick={install}>安装 {label}</button>
          </>
        )}
        {login.phase === 'idle' && mode === 'switch' && (
          <>
            <p>登录成功后会替换这台机器现在的账号,在它的终端里直接用 {backend} 也会跟着变。中途取消不影响现在的账号。</p>
            <button type="button" onClick={() => start()}>开始登录</button>
          </>
        )}
        {login.phase === 'installing' && <p>正在安装 {label}…通常 1 分钟左右,关掉这个窗口也会继续装。</p>}
        {(login.phase === 'starting' || login.phase === 'installed') && <p>正在获取登录链接…</p>}

        {login.phase === 'waiting' && url && (
          <ol className="cli-login-steps">
            <li>
              打开登录页面,用你的 {ACCOUNT[backend]} 账号授权:
              <div className="cli-login-actions">
                <a className="btn-link" href={url} target="_blank" rel="noreferrer noopener">打开登录页面 ↗</a>
                <button type="button" className="ghost" onClick={() => copy('url', url)}>{copied === 'url' ? '已复制 ✓' : '复制链接'}</button>
              </div>
            </li>
            {login.needsCode ? (
              <li>
                把页面最后给出的授权码粘贴到这里:
                <form className="cli-login-actions" onSubmit={e => { e.preventDefault(); if (code.trim()) { setLogin({ ...login, phase: 'verifying' }); call('code', { code }); } }}>
                  <input value={code} onChange={e => setCode(e.target.value)} placeholder="粘贴授权码" autoComplete="off" spellCheck={false} />
                  <button disabled={!code.trim()}>完成登录</button>
                </form>
              </li>
            ) : (
              <li>
                在页面里输入这个一次性代码(15 分钟内有效):
                <div className="cli-login-actions">
                  <code className="cli-login-code">{login.userCode}</code>
                  <button type="button" className="ghost" onClick={() => copy('code', login.userCode)}>{copied === 'code' ? '已复制 ✓' : '复制'}</button>
                </div>
                <span className="muted">授权后这里会自动完成。页面提示未启用设备代码登录时,先到 ChatGPT 的「设置 → 安全」里打开它。</span>
              </li>
            )}
          </ol>
        )}
        {login.phase === 'waiting' && backend === 'claude' && (
          <p className="muted">
            {login.method === 'console' ? '现在用的是 Anthropic Console(按 API 用量计费)。' : '现在用的是 Claude 订阅(Pro / Max / Team)。'}
            <button type="button" className="ghost link" onClick={() => start(login.method === 'console' ? null : 'console')}>
              {login.method === 'console' ? '改用 Claude 订阅' : '改用 Anthropic Console 账号'}
            </button>
          </p>
        )}
        {login.phase === 'verifying' && <p>正在验证…</p>}
        {login.phase === 'done' && <p className="ok-text">✓ 登录成功,现在可以用这个账号开新对话了。</p>}
        {(login.phase === 'failed' || lost) && (
          <>
            <div className="err">{lost ? '登录被中断了(节点可能刚重启),请重新开始。' : login.error}</div>
            <p className="muted">也可以在这台机器的终端里运行 <code>{TERMINAL_LOGIN[backend]}</code>,登录后回来点「重新检测」。</p>
          </>
        )}

        <div className="modal-actions">
          {(login.phase === 'failed' || lost) && (
            <button type="button" onClick={() => (node.cliVersions?.[backend] === undefined ? install() : start(login.method))}>重试</button>
          )}
          <button type="button" className="ghost" onClick={onClose}>{login.phase === 'done' ? '完成' : '关闭'}</button>
        </div>
      </div>
    </ModalBackdrop>,
    document.body,
  );
}

const probedAt = new Map();   // node id -> when this page last asked it
const PROBE_EVERY_MS = 60_000;

// "Is this machine's claude / codex signed in to an account of its own — and
// if not, sign in here." Used by the new-chat pane and by 节点管理.
// `autoProbe`: ask the node again when it's shown, since people also log in
// from a terminal and the node's own report is on a 5-minute timer.
export function NodeAuthStatus({ node, isMine, backends = Object.keys(BACKEND_LABELS), autoProbe = false, onLoggedIn }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [dialog, setDialog] = useState(null);   // { backend, mode }
  const auth = node.nativeAuth;
  const online = node.status === 'online';
  const canAct = isMine && online;

  const probe = async () => {
    probedAt.set(node.id, Date.now());
    setBusy(true); setErr('');
    try { await api.probeNodeNativeAuth(node.id); } catch (e) { setErr(e.message); }
    // The answer comes back as a 'node' broadcast; give the probe a moment.
    setTimeout(() => setBusy(false), 4000);
  };
  useEffect(() => {
    if (!autoProbe || !canAct || Date.now() - (probedAt.get(node.id) || 0) < PROBE_EVERY_MS) return;
    probedAt.set(node.id, Date.now());
    api.probeNodeNativeAuth(node.id).catch(() => { /* the last report stands */ });
  }, [autoProbe, canAct, node.id]);

  return (
    <>
      <span className="muted">账号直连:</span>
      {!auth ? <span className="muted">等待节点上报(节点自更新到新版后自动出现)</span>
        : backends.map(b => {
          const act = canAct ? loginActionFor(b, auth[b], node.cliVersions) : null;
          return (
            <span key={b} className="node-auth-item">
              <span className={`chip ${auth[b]?.loggedIn ? 'st-done' : ''}`}>
                {BACKEND_LABELS[b]}:{auth[b] ? nativeAuthLabel(b, auth[b]) : (node.cliVersions?.[b] === undefined ? '未安装' : '未检测到')}
              </span>
              {act && (
                <button type="button" className={act.mode === 'switch' ? 'ghost link' : 'node-login-btn'} onClick={() => setDialog({ backend: b, mode: act.mode })}>
                  {act.text}
                </button>
              )}
            </span>
          );
        })}
      {canAct && (
        <button type="button" className="ghost link" disabled={busy} onClick={probe}>{busy ? '检测中…' : '重新检测'}</button>
      )}
      {isMine && !online && <span className="muted">节点离线,上线后可在这里登录</span>}
      {err && <span className="err">{err}</span>}
      {dialog && (
        <CliLoginModal node={node} backend={dialog.backend} mode={dialog.mode} onClose={() => setDialog(null)} onDone={onLoggedIn} />
      )}
    </>
  );
}
