#!/usr/bin/env bash
# AnywhereAI personal server installer (2026-11-23).
# One command: install Node runtime + core (+ optional chief), systemd, optional HTTPS, owner credentials,
# then print a single connection card (URL + one-time connection codes). Idempotent: re-running upgrades.
#
# Usage (on a fresh Linux server, as root):
#   bash install-server.sh --bundle https://example.com/aa-core.tgz \
#     [--chief-bundle https://example.com/aa-chief.tgz] \
#     [--domain hub.example.com --email me@example.com] \
#     [--tunnel none|tailscale|cloudflare --public-url https://xxx.ts.net] \
#     [--no-tls] [--dry-run] [--print-json]
#
# This installer is intentionally self-contained: it never calls a control plane. A normal user gets the
# printed connection card and pastes it into the desktop/mobile app; no admin/client tokens are hand-copied.
set -euo pipefail

ROOT=${AA_INSTALL_ROOT:-/opt/anywhereai}
STATE_DIR=${AA_STATE_DIR:-/etc/anywhereai}
DATA_DIR=${AA_DATA_DIR:-/var/lib/anywhereai/data}
SERVICE_USER=${AA_SERVICE_USER:-anywhereai}
NODE_VERSION=${AA_NODE_VERSION:-24.22.3}
BUNDLE=""
CHIEF_BUNDLE=""
DOMAIN=""
EMAIL=""
NO_TLS=0
TUNNEL="none"
PUBLIC_URL=""
DRY_RUN=0
PRINT_JSON=0
CODE_TTL=${AA_JOIN_TTL_SECONDS:-3600}

while [ $# -gt 0 ]; do
  case "$1" in
    --bundle) BUNDLE=${2:?}; shift 2 ;;
    --chief-bundle) CHIEF_BUNDLE=${2:?}; shift 2 ;;
    --domain) DOMAIN=${2:?}; shift 2 ;;
    --email) EMAIL=${2:?}; shift 2 ;;
    --no-tls) NO_TLS=1; shift ;;
    --tunnel) TUNNEL=${2:?}; shift 2 ;;
    --public-url) PUBLIC_URL=${2:?}; shift 2 ;;
    --code-ttl) CODE_TTL=${2:?}; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --print-json) PRINT_JSON=1; shift ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

say() { printf '[anywhereai] %s\n' "$*"; }
die() { printf '[anywhereai] ERROR: %s\n' "$*" >&2; exit 1; }
run() { if [ "$DRY_RUN" = 1 ]; then say "DRY: $*"; else "$@"; fi; }

[ -n "$BUNDLE" ] || die "--bundle <path-or-url> is required (build it with ops/build-release.mjs)"
case "$TUNNEL" in none|tailscale|cloudflare) ;; *) die "--tunnel must be none|tailscale|cloudflare";; esac
[ "$(uname -s)" = "Linux" ] || die "server installation requires Linux (this host is $(uname -s))"
if [ "$DRY_RUN" = 0 ]; then
  [ "$(id -u)" = 0 ] || die "run as root"
  command -v curl >/dev/null || die "curl is required"
  command -v tar >/dev/null || die "tar is required"
  command -v systemctl >/dev/null || die "systemd is required"
fi
# Node runtime, embedded Postgres and cloudflared are per-CPU builds; the bundle itself is architecture-neutral.
case "$(uname -m)" in
  x86_64|amd64) ARCH=x64; DEB_ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64; DEB_ARCH=arm64 ;;
  *) die "unsupported CPU architecture: $(uname -m) (x86_64 and aarch64 are supported)" ;;
esac

say "release bundle: $BUNDLE"
[ -n "$CHIEF_BUNDLE" ] && say "chief bundle: $CHIEF_BUNDLE" || say "chief bundle: (not provided; core-only install)"
[ -n "$DOMAIN" ] && say "domain: $DOMAIN" || say "domain: (none)"
say "tunnel: $TUNNEL"
say "architecture: linux-$ARCH"
[ "$DRY_RUN" = 1 ] && say "dry run: no changes will be made"

# ── 1. Location and user ─────────────────────────────────────────────────────────────────────────────────────
run install -d -m 0755 "$ROOT"
if [ "$DRY_RUN" = 0 ] && ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$ROOT" --shell /usr/sbin/nologin "$SERVICE_USER" 2>/dev/null || adduser --system --home "$ROOT" --shell /usr/sbin/nologin "$SERVICE_USER"
fi
run install -d -m 0700 "$STATE_DIR"
run install -d -m 0700 "$DATA_DIR"

# ── 2. Node 24 runtime ──────────────────────────────────────────────────────────────────────────────────────
node_ok() { command -v node >/dev/null 2>&1 && node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>24||(a===24&&b>=9)?0:1)' 2>/dev/null; }
NODE_BIN=""
if node_ok; then NODE_BIN=$(command -v node); say "using existing Node $(node -v)"
else
  NODE_DIR="$ROOT/runtime/node-v$NODE_VERSION-linux-$ARCH"
  if [ -x "$NODE_DIR/bin/node" ]; then NODE_BIN="$NODE_DIR/bin/node"; say "using installed Node runtime $NODE_BIN"
  else
    URL=${AA_NODE_TARBALL_URL:-https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$ARCH.tar.xz}
    say "downloading Node runtime: $URL"
    if [ "$DRY_RUN" = 1 ]; then say "DRY: download and extract $URL"; NODE_BIN="$NODE_DIR/bin/node"
    else
      command -v xz >/dev/null || die "xz is required to extract the Node runtime"
      tmp=$(mktemp -d); curl -fsSL "$URL" -o "$tmp/node.tar.xz" || die "failed to download Node (set AA_NODE_TARBALL_URL for offline install)"
      mkdir -p "$ROOT/runtime"; tar -xJf "$tmp/node.tar.xz" -C "$ROOT/runtime"; rm -rf "$tmp"
      NODE_BIN="$NODE_DIR/bin/node"; [ -x "$NODE_BIN" ] || die "Node runtime missing"
    fi
  fi
fi
run ln -sfn "$(dirname "$NODE_BIN")" "$ROOT/runtime/current-bin" 2>/dev/null || true

# ── 3. Core release ─────────────────────────────────────────────────────────────────────────────────────────
STAMP=$(date +%Y%m%d%H%M%S)
CORE_DIR="$ROOT/releases/$STAMP"
run install -d -m 0755 "$ROOT/releases" "$CORE_DIR"
fetch() {
  local src=$1 dest=$2
  case "$src" in
    http://*|https://*) if [ "$DRY_RUN" = 1 ]; then say "DRY: download $src -> $dest"; else curl -fsSL "$src" -o "$dest"; fi ;;
    *) if [ -d "$src" ]; then run cp -a "$src"/. "$dest"/; else run tar -xzf "$src" -C "$dest"; fi ;;
  esac
}
CORE_TGZ=""
if [ -d "$BUNDLE" ]; then run cp -a "$BUNDLE"/. "$CORE_DIR"/; else CORE_TGZ=$(mktemp); fetch "$BUNDLE" "$CORE_TGZ"; run tar -xzf "$CORE_TGZ" -C "$CORE_DIR"; rm -f "$CORE_TGZ"; fi
[ "$DRY_RUN" = 1 ] || [ -f "$CORE_DIR/package.json" ] || die "bundle does not look like a core release (package.json missing)"
say "installing core dependencies (npm ci)..."
if [ "$DRY_RUN" = 0 ]; then
  # Optional dependencies stay on: the embedded Postgres binaries are optional per-platform packages and npm installs
  # only the one matching this CPU.
  ( cd "$CORE_DIR" && PATH="$(dirname "$NODE_BIN"):$PATH" npm ci --ignore-scripts --omit=dev --no-audit --no-fund >/dev/null )
  PG_PKG="$CORE_DIR/node_modules/@embedded-postgres/linux-$ARCH"
  [ -d "$PG_PKG" ] || die "embedded Postgres for linux-$ARCH was not installed (bundle lockfile too old?)"
  [ -f "$PG_PKG/scripts/hydrate-symlinks.js" ] && "$NODE_BIN" "$PG_PKG/scripts/hydrate-symlinks.js" || true
  # Super Agent headless browser: Playwright Chromium + its OS libraries (persistent login profile).
  if [ -f "$CORE_DIR/node_modules/playwright-core/cli.js" ]; then
    PLAYWRIGHT_BROWSERS_PATH="$DATA_DIR/browser/browsers" "$NODE_BIN" "$CORE_DIR/node_modules/playwright-core/cli.js" install chromium >/dev/null 2>&1 || true
    if command -v apt-get >/dev/null; then
      ( cd "$CORE_DIR" && "$NODE_BIN" node_modules/playwright-core/cli.js install-deps chromium >/dev/null 2>&1 || true )
    elif command -v dnf >/dev/null || command -v yum >/dev/null; then
      PM=$(command -v dnf || command -v yum)
      "$PM" install -y atk at-spi2-atk at-spi2-core cups-libs libdrm libxkbcommon libXcomposite libXdamage libXfixes libXrandr libXext libX11 libxcb mesa-libgbm pango cairo fontconfig freetype glib2 nss nspr alsa-lib >/dev/null 2>&1 || true
    fi
    chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR/browser" 2>/dev/null || true
  fi
  chown -R "$SERVICE_USER:$SERVICE_USER" "$CORE_DIR"
fi
run ln -sfn "$CORE_DIR" "$ROOT/current"

# ── 4. Owner credentials (no hand-copied admin token) ───────────────────────────────────────────────────────
ENV_FILE="$STATE_DIR/core.env"
# Public origin for OAuth callbacks: a desktop client loads its UI from a random loopback port, so the hub
# needs its own stable address or every one-click sign-in would point at an unregistrable callback URL.
if [ -n "$DOMAIN" ]; then OAUTH_PUBLIC_URL="https://$DOMAIN"
elif [ -n "$PUBLIC_URL" ]; then OAUTH_PUBLIC_URL="$PUBLIC_URL"
else OAUTH_PUBLIC_URL=""; fi
if [ ! -f "$ENV_FILE" ]; then
  ADMIN_TOKEN="aa-admin-$(openssl rand -hex 32 2>/dev/null || od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
  if [ "$DRY_RUN" = 1 ]; then say "DRY: write $ENV_FILE with a generated owner token"
  else
    umask 077
    cat > "$ENV_FILE" <<ENV
AA_HOST=127.0.0.1
AA_PORT=8787
AA_DATA_DIR=$DATA_DIR
AA_LOG_LEVEL=info
AA_ADMIN_TOKEN=$ADMIN_TOKEN
PLAYWRIGHT_BROWSERS_PATH=$DATA_DIR/browser/browsers
ENV
    if [ -n "$OAUTH_PUBLIC_URL" ]; then printf 'AA_PUBLIC_URL=%s\n' "$OAUTH_PUBLIC_URL" >> "$ENV_FILE"; fi
    chmod 600 "$ENV_FILE"
  fi
elif [ -n "$OAUTH_PUBLIC_URL" ] && ! grep -q '^AA_PUBLIC_URL=' "$ENV_FILE"; then
  # Existing installs: add the public origin once so one-click sign-in callbacks stay stable.
  if [ "$DRY_RUN" = 1 ]; then say "DRY: append AA_PUBLIC_URL=$OAUTH_PUBLIC_URL to $ENV_FILE"
  else printf 'AA_PUBLIC_URL=%s\n' "$OAUTH_PUBLIC_URL" >> "$ENV_FILE"; fi
fi

# ── 5. systemd: core ────────────────────────────────────────────────────────────────────────────────────────
CORE_UNIT=/etc/systemd/system/anywhereai-core.service
if [ "$DRY_RUN" = 1 ]; then say "DRY: write $CORE_UNIT"; else
cat > "$CORE_UNIT" <<UNIT
[Unit]
Description=AnywhereAI core (hub)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
WorkingDirectory=$ROOT/current
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN packages/core/dist/main.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$DATA_DIR
KillMode=control-group
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now anywhereai-core
fi

wait_health() {
  for _ in $(seq 1 60); do
    if curl -fsS --noproxy '*' "http://127.0.0.1:8787/healthz" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}
if [ "$DRY_RUN" = 0 ]; then wait_health || die "core did not become healthy (journalctl -u anywhereai-core)"; fi

# ── 6. Optional chief runtime (Super Agent) ─────────────────────────────────────────────────────────────────
if [ -n "$CHIEF_BUNDLE" ]; then
  CHIEF_DIR="$ROOT/chief/releases/$STAMP"
  run install -d -m 0755 "$ROOT/chief/releases" "$CHIEF_DIR"
  if [ -d "$CHIEF_BUNDLE" ]; then run cp -a "$CHIEF_BUNDLE"/. "$CHIEF_DIR"/; else T=$(mktemp); fetch "$CHIEF_BUNDLE" "$T"; run tar -xzf "$T" -C "$CHIEF_DIR"; rm -f "$T"; fi
  # Ensure Linux @vscode/ripgrep binary is present (chief bundles prepared on macOS only carry darwin-arm64).
  if [ "$DRY_RUN" = 0 ] && [ -f "$CHIEF_DIR/node_modules/@vscode/ripgrep/package.json" ]; then
    RG_PKG_DIR="$CHIEF_DIR/node_modules/@vscode/ripgrep-linux-$ARCH"
    if [ ! -x "$RG_PKG_DIR/bin/rg" ]; then
      RG_VER=$("$NODE_BIN" -e 'try{console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).version||"")}catch{}' "$CHIEF_DIR/node_modules/@vscode/ripgrep/package.json" 2>/dev/null || true)
      if [ -n "$RG_VER" ]; then
        RG_TMP=$(mktemp -d)
        RG_TGZ=$(cd "$RG_TMP" && PATH="$(dirname "$NODE_BIN"):$PATH" npm pack "@vscode/ripgrep-linux-$ARCH@$RG_VER" --silent 2>/dev/null | tail -n 1 || true)
        if [ -n "$RG_TGZ" ] && [ -f "$RG_TMP/$RG_TGZ" ]; then
          mkdir -p "$RG_PKG_DIR"
          tar -xzf "$RG_TMP/$RG_TGZ" -C "$RG_PKG_DIR" --strip-components=1 2>/dev/null || true
          chmod 0755 "$RG_PKG_DIR/bin/rg" 2>/dev/null || true
        fi
        rm -rf "$RG_TMP"
      fi
    fi
  fi
  # Ensure Linux @img/sharp native binaries are present for multimodal image decoding (macOS bundles only carry darwin-arm64).
  if [ "$DRY_RUN" = 0 ] && [ -f "$CHIEF_DIR/node_modules/sharp/package.json" ]; then
    SHARP_PKG_DIR="$CHIEF_DIR/node_modules/@img/sharp-linux-$ARCH"
    if [ ! -d "$SHARP_PKG_DIR/lib" ]; then
      SHARP_VER=$("$NODE_BIN" -e 'try{const p=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));const k="@img/sharp-linux-"+process.argv[2];console.log((p.optionalDependencies&&p.optionalDependencies[k])||p.version||"")}catch{}' "$CHIEF_DIR/node_modules/sharp/package.json" "$ARCH" 2>/dev/null || true)
      VIPS_VER=$("$NODE_BIN" -e 'try{const p=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));const k="@img/sharp-libvips-linux-"+process.argv[2];console.log((p.optionalDependencies&&p.optionalDependencies[k])||"")}catch{}' "$CHIEF_DIR/node_modules/sharp/package.json" "$ARCH" 2>/dev/null || true)
      if [ -n "$SHARP_VER" ]; then
        SHARP_TMP=$(mktemp -d)
        SHARP_TGZ=$(cd "$SHARP_TMP" && PATH="$(dirname "$NODE_BIN"):$PATH" npm pack "@img/sharp-linux-$ARCH@$SHARP_VER" --silent 2>/dev/null | tail -n 1 || true)
        if [ -n "$SHARP_TGZ" ] && [ -f "$SHARP_TMP/$SHARP_TGZ" ]; then
          mkdir -p "$SHARP_PKG_DIR"
          tar -xzf "$SHARP_TMP/$SHARP_TGZ" -C "$SHARP_PKG_DIR" --strip-components=1 2>/dev/null || true
        fi
        if [ -n "$VIPS_VER" ]; then
          VIPS_PKG_DIR="$CHIEF_DIR/node_modules/@img/sharp-libvips-linux-$ARCH"
          VIPS_TGZ=$(cd "$SHARP_TMP" && PATH="$(dirname "$NODE_BIN"):$PATH" npm pack "@img/sharp-libvips-linux-$ARCH@$VIPS_VER" --silent 2>/dev/null | tail -n 1 || true)
          if [ -n "$VIPS_TGZ" ] && [ -f "$SHARP_TMP/$VIPS_TGZ" ]; then
            mkdir -p "$VIPS_PKG_DIR"
            tar -xzf "$SHARP_TMP/$VIPS_TGZ" -C "$VIPS_PKG_DIR" --strip-components=1 2>/dev/null || true
          fi
        fi
        rm -rf "$SHARP_TMP"
      fi
    fi
  fi
  run ln -sfn "$CHIEF_DIR" "$ROOT/chief/current"
  [ "$DRY_RUN" = 1 ] || chown -R "$SERVICE_USER:$SERVICE_USER" "$ROOT/chief" 2>/dev/null || true
  say "chief runtime installed; set $STATE_DIR/chief.env (AA_HUB_URL/AA_HOME/model) and enable anywhereai-chief"
fi

# ── 7. HTTPS: own domain (Caddy) or tunnel ─────────────────────────────────────────────────────────────────
EXTERNAL_URL=""
if [ -n "$DOMAIN" ] && [ "$NO_TLS" = 0 ]; then
  if [ "$DRY_RUN" = 1 ]; then say "DRY: install Caddy and reverse_proxy https://$DOMAIN -> 127.0.0.1:8787"; else
    if ! command -v caddy >/dev/null; then
      apt-get update -qq && apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl >/dev/null
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
      apt-get update -qq && apt-get install -y -qq caddy >/dev/null
    fi
    # The release's web build (ops/build-release.mjs --web) is served directly; everything else goes to core.
    if [ -d "$ROOT/current/web" ]; then
      chmod o+x "$(readlink -f "$ROOT/current")"; chmod -R o+rX "$ROOT/current/web"
      SITE="$DOMAIN {
	@compressible not path /api/v1/docs/stream /api/v1/client/events /api/v1/sessions/*/stream
	encode @compressible gzip
	@web not path /api/* /healthz
	handle @web {
		root * $ROOT/current/web
		try_files {path} /index.html
		file_server
	}
	handle {
		reverse_proxy 127.0.0.1:8787 {
			flush_interval -1
		}
	}
}"
    else
      SITE="$DOMAIN {
	@compressible not path /api/v1/docs/stream /api/v1/client/events /api/v1/sessions/*/stream
	encode @compressible gzip
	reverse_proxy 127.0.0.1:8787 {
		flush_interval -1
	}
}"
    fi
    CADDYFILE=/etc/caddy/Caddyfile
    # A server that already runs other Caddy sites keeps them: append our site (after a backup) instead of replacing
    # the file. Only the package's stock placeholder (or an empty file) is replaced.
    if [ ! -s "$CADDYFILE" ] || grep -q '/usr/share/caddy' "$CADDYFILE" && ! grep -qE '^[^#[:space:]][^{]*\.[^{]*\{' "$CADDYFILE"; then
      printf '%s\n' "$SITE" > "$CADDYFILE"
    elif grep -qE "^$DOMAIN[[:space:]]*\{" "$CADDYFILE"; then
      say "Caddy already has a site for $DOMAIN; leaving it unchanged"
    else
      BACKUP="$CADDYFILE.bak.$(date -u +%Y%m%dT%H%M%SZ).pre-anywhereai"
      cp "$CADDYFILE" "$BACKUP"
      printf '\n%s\n' "$SITE" >> "$CADDYFILE"
      if ! caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1; then
        cp "$BACKUP" "$CADDYFILE"; die "Caddy rejected the new site; restored $BACKUP"
      fi
      say "appended $DOMAIN to the existing Caddyfile (backup: $BACKUP)"
    fi
    systemctl enable --now caddy; systemctl reload caddy || systemctl restart caddy
  fi
  EXTERNAL_URL="https://$DOMAIN"
elif [ "$NO_TLS" = 1 ]; then
  IP=$(hostname -I 2>/dev/null | awk '{print $1}')
  EXTERNAL_URL="http://${IP:-127.0.0.1}:8787"
  say "no TLS: connection card uses $EXTERNAL_URL (LAN only; mobile clients need HTTPS)"
elif [ "$TUNNEL" != "none" ]; then
  [ -n "$PUBLIC_URL" ] || die "--public-url is required with --tunnel (the URL the tunnel exposes, e.g. https://xxx.ts.net)"
  if [ "$TUNNEL" = "tailscale" ]; then
    if [ "$DRY_RUN" = 1 ]; then say "DRY: install Tailscale and funnel 443 -> http://127.0.0.1:8787"; else
      command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh
      [ -n "${TAILSCALE_AUTHKEY:-}" ] && tailscale up --authkey "$TAILSCALE_AUTHKEY" --hostname anywhereai || tailscale up --hostname anywhereai
      tailscale funnel --bg 443 http://127.0.0.1:8787
    fi
  else
    if [ "$DRY_RUN" = 1 ]; then say "DRY: install cloudflared with CLOUDFLARE_TUNNEL_TOKEN and route to 127.0.0.1:8787"; else
      command -v cloudflared >/dev/null || { curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$DEB_ARCH -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared; }
      [ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ] || die "CLOUDFLARE_TUNNEL_TOKEN is required for --tunnel cloudflare"
      cloudflared service install "$CLOUDFLARE_TUNNEL_TOKEN"
    fi
  fi
  EXTERNAL_URL="$PUBLIC_URL"
else
  IP=$(hostname -I 2>/dev/null | awk '{print $1}')
  EXTERNAL_URL="http://${IP:-127.0.0.1}:8787"
  say "no domain/tunnel: connection card uses $EXTERNAL_URL (LAN only)"
fi

# ── 8. Connection codes + card ──────────────────────────────────────────────────────────────────────────────
ADMIN_TOKEN=$(sed -n 's/^AA_ADMIN_TOKEN=//p' "$ENV_FILE" 2>/dev/null | head -1)
api() { curl -fsS --noproxy '*' -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' "$@"; }
mkcode() { api -X POST "http://127.0.0.1:8787/api/v1/pairing" -d "{\"role\":\"$1\",\"scope\":\"full\",\"ttlSeconds\":$CODE_TTL,\"label\":\"install card\"}" | sed -n 's/.*"pairingCode":"\([^"]*\)".*/\1/p'; }
DEVICE_CODE=""; CLIENT_CODE=""
if [ "$DRY_RUN" = 0 ]; then
  DEVICE_CODE=$(mkcode device); CLIENT_CODE=$(mkcode client)
  [ -n "$DEVICE_CODE" ] || die "failed to create the device connection code"
  [ -n "$CLIENT_CODE" ] || die "failed to create the client connection code"
fi

print_json() {
  local u=${EXTERNAL_URL:-"http://127.0.0.1:8787"}
  printf '{"ok":true,"url":"%s","deviceCode":"%s","clientCode":"%s","dataDir":"%s","installRoot":"%s"}\n' "$u" "$DEVICE_CODE" "$CLIENT_CODE" "$DATA_DIR" "$ROOT"
}
print_card() {
  local u=${EXTERNAL_URL:-"http://127.0.0.1:8787"}
  cat <<CARD

============================================================
 AnywhereAI 服务器已就绪
 地址: $u

 电脑连接码: $DEVICE_CODE   （$( [ "$CODE_TTL" -ge 3600 ] && echo "$((CODE_TTL/3600)) 小时" || echo "$CODE_TTL 秒" )内有效，用一次）
 手机连接码: $CLIENT_CODE

 打开客户端 →「连接我的服务器」→ 粘贴/扫码下面任意一行:
   $u|$DEVICE_CODE
   $u|$CLIENT_CODE

 管理命令: systemctl status anywhereai-core
 安装目录: $ROOT   数据目录: $DATA_DIR
============================================================
CARD
  if command -v qrencode >/dev/null; then
    printf '\n手机扫码（客户端连接码）:\n'; qrencode -t ANSIUTF8 "$u|$CLIENT_CODE" || true
  fi
}

if [ "$PRINT_JSON" = 1 ]; then print_json; else print_card; fi
