import React, { useEffect, useRef, useState } from 'react';
import { getToken } from './api.js';
import { Predictor } from './term-predict.js';

const LOCAL_ECHO_KEY = 'agenthub_term_local_echo';

// The 终端 tab and terminal-only conversations. xterm.js is loaded on first
// open (it and its stylesheet are ~300KB, and most sessions never open a
// terminal), the shell itself lives on the node — see
// executor/src/terminal.mjs — so this component is only ever a *viewer*:
// closing it, losing the network or reloading the page leaves the shell
// running, and the next connection resends its screen.

let xtermLoad = null;
function loadXterm() {
  if (!xtermLoad) {
    xtermLoad = Promise.all([
      import('@xterm/xterm'),
      import('@xterm/addon-fit'),
      import('@xterm/xterm/css/xterm.css'),
    ]).then(([x, fit, css]) => {
      const style = document.createElement('style');
      style.textContent = css.default;
      document.head.appendChild(style);
      return { Terminal: x.Terminal, FitAddon: fit.FitAddon };
    });
  }
  return xtermLoad;
}

const enc = new TextEncoder();
function toB64(text) {
  const bytes = enc.encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function fromB64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const MODE_TEXT = {
  tmux: (p) => (p ? 'tmux 持久会话:关掉页面、断网、节点 executor 重启都不会中断' : 'tmux 会话:关掉页面、断网不会中断(这台节点上 executor 重启时会中断)'),
  pty: () => '降级终端(这台机器没有 tmux):关掉页面、断网不会中断,executor 重启时会中断。装上 tmux 即可永久保持',
  script: () => '降级终端(没有 tmux/python3):不能自动调整窗口大小,executor 重启时会中断',
  pipe: () => '降级终端(逐行模式):没有真正的 TTY,vim/top 等全屏程序不可用',
};

export function TerminalView({ taskId, active = true }) {
  const hostRef = useRef(null);
  const [status, setStatus] = useState({ phase: 'loading' });
  const [exited, setExited] = useState(false);
  const exitedRef = useRef(false);
  const api = useRef({});
  // 本地回显 (term-predict.js): on unless turned off, remembered per browser.
  const [localEcho, setLocalEcho] = useState(() => localStorage.getItem(LOCAL_ECHO_KEY) !== '0');
  const localEchoRef = useRef(localEcho);
  const predictorRef = useRef(null);
  const toggleLocalEcho = () => {
    const on = !localEchoRef.current;
    localEchoRef.current = on;
    setLocalEcho(on);
    localStorage.setItem(LOCAL_ECHO_KEY, on ? '1' : '0');
    predictorRef.current?.setEnabled(on);
  };

  useEffect(() => {
    let disposed = false;
    let ws = null;
    let term = null;
    let fit = null;
    let backoff = 500;
    let retryTimer = null;
    let resizeTimer = null;
    let observer = null;

    const send = (obj) => { if (ws?.readyState === 1) ws.send(JSON.stringify(obj)); };
    const connect = () => {
      if (disposed) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const socket = new WebSocket(`${proto}://${location.host}/ws/term?task=${encodeURIComponent(taskId)}&cols=${term.cols}&rows=${term.rows}&token=${encodeURIComponent(getToken())}`);
      ws = socket;
      let denied = false;
      socket.onopen = () => { backoff = 500; setStatus(s => ({ ...s, phase: 'connected', offline: false })); };
      socket.onmessage = (e) => {
        let msg; try { msg = JSON.parse(e.data); } catch { return; }
        if (msg.t === 'term_out') {
          if (msg.reset) { predictorRef.current?.reset(); term.reset(); }
          const bytes = fromB64(msg.data);
          if (predictorRef.current) predictorRef.current.onOutput(bytes); else term.write(bytes);
        } else if (msg.t === 'term_state') {
          if (msg.error) { denied = true; setStatus({ phase: 'error', error: msg.error }); return; }
          if (msg.offline) { setStatus(s => ({ ...s, offline: true })); return; }
          exitedRef.current = false; setExited(false);
          setStatus({ phase: 'connected', mode: msg.mode, persistent: msg.persistent, cwd: msg.cwd });
        } else if (msg.t === 'term_exit') {
          exitedRef.current = true; setExited(true);
          term.write('\r\n\x1b[2m[shell 已退出,按任意键重新打开]\x1b[0m\r\n');
        }
      };
      socket.onclose = () => {
        if (ws !== socket || disposed) return;
        ws = null;
        // Access refused is final; anything else is the network, and the
        // shell is still there — keep coming back.
        if (denied) return;
        setStatus(s => ({ ...s, phase: 'reconnecting' }));
        retryTimer = setTimeout(connect, backoff);
        backoff = Math.min(backoff * 2, 10_000);
      };
    };

    loadXterm().then(({ Terminal, FitAddon }) => {
      if (disposed) return;
      term = new Terminal({
        cursorBlink: true, scrollback: 10_000, fontSize: 13, allowProposedApi: false,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
        theme: { background: '#11161c', foreground: '#d6dde4', cursor: '#d6dde4', selectionBackground: '#3a4b5c' },
      });
      fit = new FitAddon();
      term.loadAddon(fit);
      term.open(hostRef.current);
      predictorRef.current = new Predictor(term);
      predictorRef.current.setEnabled(localEchoRef.current);
      try { fit.fit(); } catch { /* hidden on first paint */ }
      term.onData((d) => {
        if (exitedRef.current) { exitedRef.current = false; setExited(false); send({ t: 'attach' }); return; }
        // Drawn locally first when it's safe to guess (term-predict.js) —
        // the node's echo is a full round trip away.
        if (ws?.readyState === 1) predictorRef.current?.onInput(d);
        send({ t: 'in', d: toB64(d) });
      });
      const refit = () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (!hostRef.current?.offsetParent) return;   // hidden tab: keep the last size
          try { fit.fit(); } catch { return; }
          send({ t: 'resize', cols: term.cols, rows: term.rows });
        }, 80);
      };
      observer = new ResizeObserver(refit);
      observer.observe(hostRef.current);
      api.current = { refit, focus: () => term.focus(), kill: () => send({ t: 'kill' }) };
      connect();
      term.focus();
    }).catch(e => setStatus({ phase: 'error', error: `终端组件加载失败:${e.message}` }));

    return () => {
      disposed = true;
      predictorRef.current?.reset();
      predictorRef.current = null;
      clearTimeout(retryTimer); clearTimeout(resizeTimer);
      observer?.disconnect();
      try { ws?.close(); } catch { /* gone */ }
      term?.dispose();
    };
  }, [taskId]);

  // Coming back to the tab: the pane may have changed size while hidden.
  useEffect(() => { if (active) { api.current.refit?.(); api.current.focus?.(); } }, [active]);

  const line = status.phase === 'error' ? status.error
    : status.phase === 'loading' ? '加载终端…'
      : status.offline ? '节点离线,shell 仍在节点上运行,恢复连接后自动接上'
        : status.phase === 'reconnecting' ? '连接断开,正在重连(shell 不受影响)…'
          : status.mode ? MODE_TEXT[status.mode]?.(status.persistent) : '连接中…';
  const tone = status.phase === 'error' ? 'err' : (status.offline || status.phase === 'reconnecting') ? 'warn' : '';

  return (
    <div className="terminal-pane">
      <div className={`terminal-bar ${tone}`}>
        <i className={`dot ${status.phase === 'connected' && !status.offline ? 'online' : ''}`} />
        <span className="terminal-status">{line}</span>
        {status.cwd && <span className="muted terminal-cwd">{status.cwd}</span>}
        <button type="button" className="ghost" onClick={toggleLocalEcho}
          title="打字时先在本地显示,不等节点回显(节点的真实输出到达后自动校正);全屏程序、密码提示等场景会自动停用">
          本地回显:{localEcho ? '开' : '关'}
        </button>
        {status.phase === 'connected' && !exited && (
          <button type="button" className="ghost" title="结束这个 shell 并重新开一个"
            onClick={() => { if (confirm('结束当前 shell(里面正在运行的程序会被终止)并重新打开?')) api.current.kill?.(); }}>
            重启 shell
          </button>
        )}
      </div>
      <div className="terminal-host" ref={hostRef} onClick={() => api.current.focus?.()} />
    </div>
  );
}
