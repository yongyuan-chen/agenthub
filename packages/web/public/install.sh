#!/usr/bin/env bash
# AgentHub node installer — the whole "add a machine" flow is:
#   curl -fsSL https://<your-domain>/i | bash
# It installs whatever's missing, then prints a link; open it, log in, click
# 连接, and this machine is a node on your board (Tailscale-style). No secret
# is ever in the command: the node token is generated here and only its hash
# goes to the server. The site fills in __AGENTHUB_ORIGIN__ when serving this.
# Optional env:
#   NODE_ID     re-enroll this exact node (the repair flow)
#   USER_TOKEN  non-interactive enrollment with an account session token
#               (scripts / CI); TEAM_ID then picks the project to bind to
# No LLM relay credentials needed here — save those once in the web UI's
# "设置" page and the cloud pushes them to every node you own automatically.
set -euo pipefail

APP_URL="${APP_URL:-__AGENTHUB_ORIGIN__}"
case "$APP_URL" in http://*|https://*) ;; *) echo "[install] ERROR: set APP_URL (e.g. https://agenthub.win)" >&2; exit 1 ;; esac
USER_TOKEN="${USER_TOKEN:-}"
NODE_ID="${NODE_ID:-}"
TEAM_ID="${TEAM_ID:-}"
# PATH as the user's own shell sees it — `curl | bash` runs us in a child
# process, so whatever we add to PATH below never reaches that shell.
ORIG_PATH="$PATH"

log()  { printf '\033[1;36m[install]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[install] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# True if $1 is a `node` binary that's actually >= 22.5 — shared by the
# system check below and the cached-portable-copy check inside
# install_portable_node, so a fresh VM with nothing preinstalled needs zero
# manual steps (matching the rest of this installer's zero-friction goal).
node_ok() {
  command -v "$1" >/dev/null 2>&1 && \
    "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=5)?0:1)' 2>/dev/null
}

# Downloads the official prebuilt Node.js binary straight from nodejs.org —
# no package manager or root assumed, since this script runs on whatever a
# cloud provider's base VM image happens to ship (often nothing newer than
# an ancient distro-packaged node, or no node at all).
install_portable_node() {
  local ARCH NODE_ARCH
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64|amd64) NODE_ARCH=x64 ;;
    aarch64|arm64) NODE_ARCH=arm64 ;;
    *) fail "no portable Node.js build for CPU architecture '$ARCH' — install Node.js >= 22.5 manually (https://nodejs.org)" ;;
  esac
  local NODE_DIR="$HOME/.agenthub/node-runtime"
  if node_ok "$NODE_DIR/bin/node"; then
    log "reusing previously auto-installed node ($("$NODE_DIR/bin/node" --version))"
  else
    log "Node.js >= 22.5 not found — downloading a portable copy automatically (no root/package manager needed)..."
    local FILENAME
    FILENAME="$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep "linux-${NODE_ARCH}\.tar\.xz" | awk '{print $2}')"
    [ -n "$FILENAME" ] || fail "could not determine the latest Node.js v22 build — install manually (https://nodejs.org)"
    rm -rf "$NODE_DIR" && mkdir -p "$NODE_DIR"
    curl -fsSL "https://nodejs.org/dist/latest-v22.x/$FILENAME" | tar -xJ -C "$NODE_DIR" --strip-components=1
    node_ok "$NODE_DIR/bin/node" || fail "portable Node.js install failed"
    log "installed $("$NODE_DIR/bin/node" --version) into $NODE_DIR"
  fi
  export PATH="$NODE_DIR/bin:$PATH"
  # The systemd service bakes an absolute path to node/claude at enrollment
  # time (see setup-node.sh), so the daemon itself never depends on this —
  # but the IDE-takeover flow (task.jsx's "已切换为 IDE 接管" instructions)
  # tells a human to run `claude --resume ...` directly in a terminal on
  # this box, which needs an ordinary login shell to find it too.
  local MARK="# agenthub: portable node/claude runtime"
  if ! grep -qF "$MARK" "$HOME/.bashrc" 2>/dev/null; then
    { echo "$MARK"; echo "export PATH=\"$NODE_DIR/bin:\$PATH\""; } >> "$HOME/.bashrc"
  fi
}

# Installs the claude CLI via the npm that ships alongside whichever node
# is now active (the portable one from install_portable_node if that ran,
# system npm otherwise). Non-fatal on failure — a node missing the CLI still
# registers and runs fine, it just can't start real sessions until it's
# there (see executor/src/config.mjs's own non-fatal handling of this same
# gap) — so this never aborts the rest of setup via set -e.
#
# A plain (non-root) user on a box whose node came from apt/NodeSource/an
# admin's tarball can't write npm's global prefix (/usr, /opt/...): `npm i -g`
# dies with EACCES. Found live: such a user got only the vague WARN below and
# then setup-node.sh's hard "install at least one agent CLI" stop, while the
# same one-liner under sudo worked. So when the prefix isn't ours, install
# into a per-user prefix instead — passed as --prefix rather than written to
# ~/.npmrc, so the user's own npm config is left exactly as it was.
#
# `npm i -g` writes into <prefix>/lib/node_modules and <prefix>/bin; each must
# either be writable or not exist yet under a writable parent.
npm_prefix_writable() {
  local p="$1" d
  [ -n "$p" ] || return 1
  for d in "$p/lib/node_modules" "$p/bin"; do
    if [ -e "$d" ]; then [ -w "$d" ] || return 1
    elif [ -e "$(dirname "$d")" ]; then [ -w "$(dirname "$d")" ] || return 1
    else [ -w "$p" ] || return 1
    fi
  done
}
install_claude_cli() {
  local PREFIX_ARGS=() GLOBAL_PREFIX USER_PREFIX="$HOME/.agenthub/npm-global" OUT
  GLOBAL_PREFIX="$(npm config get prefix 2>/dev/null || true)"
  if ! npm_prefix_writable "$GLOBAL_PREFIX"; then
    mkdir -p "$USER_PREFIX"
    PREFIX_ARGS=(--prefix "$USER_PREFIX")
    log "npm's global prefix (${GLOBAL_PREFIX:-unknown}) isn't writable by $(whoami) — installing claude CLI into $USER_PREFIX instead (no root needed)..."
  else
    log "claude CLI not found — installing via npm (npm i -g @anthropic-ai/claude-code)..."
  fi
  if OUT="$(npm install -g "${PREFIX_ARGS[@]}" @anthropic-ai/claude-code 2>&1)"; then
    if [ ${#PREFIX_ARGS[@]} -gt 0 ]; then
      export PATH="$USER_PREFIX/bin:$PATH"
      local MARK="# agenthub: per-user npm global bin"
      if ! grep -qF "$MARK" "$HOME/.bashrc" 2>/dev/null; then
        { echo "$MARK"; echo "export PATH=\"$USER_PREFIX/bin:\$PATH\""; } >> "$HOME/.bashrc"
      fi
    fi
    log "installed claude CLI: $(claude --version 2>/dev/null || echo ok)"
  else
    log "WARN: automatic claude CLI install failed — npm said:"
    printf '%s\n' "$OUT" | tail -n 15 | sed 's/^/    /' >&2
    log "install it manually (e.g. curl -fsSL https://claude.ai/install.sh | bash), then re-run this installer"
  fi
}

node_ok node || install_portable_node
command -v git >/dev/null || fail "git not found"
command -v claude >/dev/null || install_claude_cli

DEST="$HOME/agenthub-src"
log "downloading node package into $DEST ..."
rm -rf "$DEST" && mkdir -p "$DEST"
curl -fsSL "$APP_URL/agenthub-node.tar.gz" | tar -xz -C "$DEST"
cd "$DEST"

log "enrolling node and installing daemon..."
APP_URL="$APP_URL" USER_TOKEN="$USER_TOKEN" TEAM_ID="$TEAM_ID" \
bash deploy/setup-node.sh ${NODE_ID:+"$NODE_ID"}

# `curl | bash` runs in a child process, so neither the PATH we exported nor
# the line we wrote to ~/.bashrc reaches the terminal the user is sitting in
# — found live: `claude` right after install said "command not found". No
# child can `source` into its parent, so instead drop a tiny `claude`
# launcher into a directory that's *already* on that shell's PATH and that
# the user owns (~/.local/bin, ~/bin, ...; /usr/local/bin only as root).
# Falls back to telling them to `source ~/.bashrc` when there's no such dir.
link_claude_for_current_shell() {
  local CLAUDE_BIN NODE_BIN d
  CLAUDE_BIN="$(command -v claude 2>/dev/null)" || return 1
  NODE_BIN="$(command -v node 2>/dev/null)" || return 1
  (PATH="$ORIG_PATH"; hash -r; command -v claude >/dev/null 2>&1) && return 0
  local IFS=:
  for d in $ORIG_PATH; do
    case "$d" in
      "$HOME"/*) ;;
      /usr/local/bin) [ "$(id -u)" = 0 ] || continue ;;
      *) continue ;;
    esac
    [ -d "$d" ] && [ -w "$d" ] && [ ! -e "$d/claude" ] || continue
    printf '#!/bin/sh\n# agenthub: launcher for the claude CLI installed by the AgentHub installer\nPATH="%s:%s:$PATH" exec "%s" "$@"\n' \
      "$(dirname "$CLAUDE_BIN")" "$(dirname "$NODE_BIN")" "$CLAUDE_BIN" > "$d/claude" && chmod +x "$d/claude" && return 0
  done
  return 1
}

echo
if link_claude_for_current_shell; then
  log "Claude Code 已就绪，直接输入 claude 即可 / Claude Code is ready — just type: claude"
else
  log "先运行 source ~/.bashrc（或重新登录），再输入 claude / Run: source ~/.bashrc (or log in again), then: claude"
fi
cat <<'MSG'

  · 在 AgentHub 里选「中转站档案」：用你在 AgentHub 设置里配置的 API 跑 Claude Code，本机无需再配。
    In AgentHub, pick a relay profile (中转站档案) to run Claude Code with the API configured in AgentHub — nothing to set up here.
  · 本机也能自己用：输入 claude，用官方账号登录（/login），或自行配置别的 API。
    You can also use it yourself on this machine: run claude and log in with your Claude account (/login), or configure another API.
  · 本机配好后，在 AgentHub 里选「账号直连」，对话就会用这台机器自己的登录 / API 配置。
    Once that's set up, choose 账号直连 (direct account) in AgentHub to use this machine's own login / API config.

MSG
