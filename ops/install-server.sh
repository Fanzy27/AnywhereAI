#!/usr/bin/env bash
# AnywhereAI personal server one-command installer (unified Core + Web + Chief Super Agent + HTTPS).
#
# Quick start (zero arguments required on a public Linux VPS — auto-selects arch bundle + IP HTTPS):
#   curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash
#
# With custom domain (automatic Let's Encrypt HTTPS):
#   curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
#     | sudo bash -s -- --domain hub.example.com --email me@example.com
#
# Options:
#   --bundle <path-or-url>       Prebuilt server bundle (default: auto-resolved from GitHub Releases by CPU arch)
#   --chief-bundle <path-or-url> Optional separate Chief runtime bundle (not needed with unified server bundles)
#   --domain <host>              Custom domain with automatic Caddy Let's Encrypt HTTPS (ports 80/443)
#   --email <addr>               Optional email for Let's Encrypt notices
#   --public-ip <ip>             Override detected public IPv4 for Let's Encrypt shortlived IP HTTPS
#   --tunnel none|tailscale|cloudflare
#   --public-url <https://...>   Public URL exposed by tunnel (auto-detected for Tailscale when omitted)
#   --mirror <prefix>            Mirror prefix for GitHub downloads (e.g. https://ghfast.top/)
#   --with-browser               Also install Playwright Chromium + OS libs (skipped by default for fast low-RAM install)
#   --no-tls                     Skip HTTPS setup (LAN / direct HTTP mode; binds 127.0.0.1:<port> unless --lan or --intranet is set)
#   --lan                        With --no-tls, listen on 0.0.0.0:<port> for trusted LAN / intranet access
#   --intranet                   Direct intranet HTTP/WebSocket mode (implies --no-tls --lan; never uses SSH tunnels or VPN)
#   --port <port>                Core HTTP/WebSocket listen port (default: 8787)
#   --advertise-host <host>      Hostname or IP to advertise in connection URL for intranet / --no-tls installs
#   --service-manager <mode>     auto|systemd|supervisor (default: auto; uses lightweight supervisor in containers without systemd)
#   --code-ttl <seconds>         One-time pairing code TTL (default: 3600)
#   --dry-run                    Print planned operations without modifying the host
#   --print-json                 Output single-line JSON connection card to stdout (diagnostics go to stderr)
#
# Idempotent: re-running upgrades /opt/anywhereai cleanly while preserving /var/lib/anywhereai/data and Postgres.
set -euo pipefail

GITHUB_REPO=${AA_GITHUB_REPO:-Fanzy27/AnywhereAI}
RELEASE_TAG=${AA_RELEASE_TAG:-latest}
ROOT=${AA_INSTALL_ROOT:-/opt/anywhereai}
STATE_DIR=${AA_STATE_DIR:-/etc/anywhereai}
DATA_DIR=${AA_DATA_DIR:-/var/lib/anywhereai/data}
RUN_DIR=${AA_RUN_DIR:-/var/lib/anywhereai/run}
LOG_DIR=${AA_LOG_DIR:-/var/log/anywhereai}
CHIEF_HOME=${AA_CHIEF_HOME:-/var/lib/anywhereai-chief}
SERVICE_USER=${AA_SERVICE_USER:-anywhereai}
CHIEF_USER=${AA_CHIEF_USER:-anywhereai-chief}
NODE_VERSION=${AA_NODE_VERSION:-24.22.3}
MIRROR_PREFIX=${AA_MIRROR_PREFIX:-}
MIRROR_FALLBACKS=${AA_MIRROR_FALLBACKS:-"https://ghfast.top/ https://gh-proxy.com/"}
NODE_MIRROR_BASE=${AA_NODE_MIRROR_BASE:-https://npmmirror.com/mirrors/node}

BUNDLE=""
CHIEF_BUNDLE=""
DOMAIN=""
EMAIL=""
PUBLIC_IP_OVERRIDE=""
NO_TLS=0
LAN_BIND=0
INTRANET_MODE=0
CORE_PORT=${AA_PORT:-8787}
PORT_EXPLICIT=0
ADVERTISE_HOST=""
SERVICE_MANAGER_OPT="auto"
WITH_BROWSER=0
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
    --public-ip) PUBLIC_IP_OVERRIDE=${2:?}; shift 2 ;;
    --no-tls) NO_TLS=1; shift ;;
    --lan) LAN_BIND=1; shift ;;
    --intranet) INTRANET_MODE=1; NO_TLS=1; LAN_BIND=1; shift ;;
    --port) CORE_PORT=${2:?}; PORT_EXPLICIT=1; shift 2 ;;
    --advertise-host) ADVERTISE_HOST=${2:?}; shift 2 ;;
    --service-manager) SERVICE_MANAGER_OPT=${2:?}; shift 2 ;;
    --with-browser) WITH_BROWSER=1; shift ;;
    --tunnel) TUNNEL=${2:?}; shift 2 ;;
    --public-url) PUBLIC_URL=${2:?}; shift 2 ;;
    --mirror) MIRROR_PREFIX=${2:?}; shift 2 ;;
    --code-ttl) CODE_TTL=${2:?}; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --print-json) PRINT_JSON=1; shift ;;
    -h|--help) sed -n '2,32p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

say() {
  if [ "$PRINT_JSON" = 1 ]; then
    printf '[anywhereai] %s\n' "$*" >&2
  else
    printf '[anywhereai] %s\n' "$*"
  fi
}
die() { printf '[anywhereai] ERROR: %s\n' "$*" >&2; exit 1; }
run() { if [ "$DRY_RUN" = 1 ]; then say "DRY: $*"; else "$@"; fi; }

case "$TUNNEL" in none|tailscale|cloudflare) ;; *) die "--tunnel must be none|tailscale|cloudflare";; esac
case "$SERVICE_MANAGER_OPT" in auto|systemd|supervisor) ;; *) die "--service-manager must be auto|systemd|supervisor";; esac
if ! printf '%s' "$CORE_PORT" | grep -Eq '^[0-9]+$' || [ "$CORE_PORT" -lt 1 ] || [ "$CORE_PORT" -gt 65535 ]; then
  die "--port must be an integer between 1 and 65535"
fi

detect_container_type() {
  if [ -f /.dockerenv ]; then
    printf 'docker'
  elif [ -f /run/.containerenv ]; then
    printf 'podman'
  elif grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then
    printf 'wsl'
  elif grep -qaE 'docker|kubepods|containerd|lxc|podman' /proc/1/cgroup 2>/dev/null; then
    printf 'container'
  else
    printf 'none'
  fi
}

CONTAINER_TYPE=$(detect_container_type)
HAS_SYSTEMD=0
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  HAS_SYSTEMD=1
fi
if [ "$SERVICE_MANAGER_OPT" = "auto" ]; then
  if [ "$HAS_SYSTEMD" = 1 ]; then SERVICE_MANAGER="systemd"; else SERVICE_MANAGER="supervisor"; fi
else
  SERVICE_MANAGER="$SERVICE_MANAGER_OPT"
fi

if [ "$DRY_RUN" = 0 ]; then
  [ "$(uname -s)" = "Linux" ] || die "server installation requires Linux (this host is $(uname -s))"
  [ "$(id -u)" = 0 ] || die "run as root (e.g. sudo bash install-server.sh)"
  command -v curl >/dev/null || die "curl is required"
  command -v tar >/dev/null || die "tar is required"
  if [ "$SERVICE_MANAGER" = "systemd" ] && [ "$HAS_SYSTEMD" != 1 ]; then
    die "systemd was explicitly requested (--service-manager systemd) but active systemd is not running"
  fi
fi

case "$(uname -m)" in
  x86_64|amd64) ARCH=x64; DEB_ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64; DEB_ARCH=arm64 ;;
  *) die "unsupported CPU architecture: $(uname -m) (x86_64 and aarch64 are supported)" ;;
esac

if [ -z "$BUNDLE" ]; then
  if [ "$RELEASE_TAG" = "latest" ]; then
    BUNDLE="https://github.com/${GITHUB_REPO}/releases/latest/download/anywhereai-server-linux-${ARCH}.tar.gz"
  else
    BUNDLE="https://github.com/${GITHUB_REPO}/releases/download/${RELEASE_TAG}/anywhereai-server-linux-${ARCH}.tar.gz"
  fi
fi

normalize_mirror() {
  local m=$1
  [ -n "$m" ] || return 0
  case "$m" in
    */) printf '%s' "$m" ;;
    *) printf '%s/' "$m" ;;
  esac
}
MIRROR_PREFIX=$(normalize_mirror "$MIRROR_PREFIX")

download_url() {
  local url=$1 dest=$2
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: download $url -> $dest"
    return 0
  fi
  local candidates=()
  case "$url" in
    https://github.com/*|https://raw.githubusercontent.com/*)
      if [ -n "$MIRROR_PREFIX" ]; then
        candidates+=("${MIRROR_PREFIX}${url}" "$url")
      else
        candidates+=("$url")
        for m in $MIRROR_FALLBACKS; do
          m=$(normalize_mirror "$m")
          [ -n "$m" ] && candidates+=("${m}${url}")
        done
      fi
      ;;
    https://nodejs.org/dist/*)
      local rel=${url#https://nodejs.org/dist/}
      if [ -n "$MIRROR_PREFIX" ]; then
        candidates+=("${NODE_MIRROR_BASE}/${rel}" "$url")
      else
        candidates+=("$url" "${NODE_MIRROR_BASE}/${rel}")
      fi
      ;;
    *)
      candidates+=("$url")
      ;;
  esac

  local last_err=""
  for cand in "${candidates[@]}"; do
    say "downloading: $cand"
    if curl -fsSL --connect-timeout 15 --max-time 600 --speed-limit 10240 --speed-time 25 --retry 2 "$cand" -o "$dest"; then
      return 0
    fi
    last_err="failed: $cand"
    rm -f "$dest"
  done
  die "failed to download $url ($last_err). If on a restricted network, pass --mirror <prefix>."
}

fetch_bundle() {
  local src=$1 dest=$2
  case "$src" in
    http://*|https://*) download_url "$src" "$dest" ;;
    *)
      if [ -d "$src" ]; then
        die "internal: fetch_bundle expects file or url"
      fi
      run cp "$src" "$dest"
      ;;
  esac
}

is_public_ipv4() {
  local ip=$1
  printf '%s' "$ip" | grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' || return 1
  local a b c d
  IFS=. read -r a b c d <<< "$ip"
  for n in "$a" "$b" "$c" "$d"; do
    [ "$n" -ge 0 ] && [ "$n" -le 255 ] || return 1
  done
  # Reject loopback, RFC1918 private, CGNAT, link-local, multicast/reserved
  [ "$a" -eq 0 ] || [ "$a" -eq 10 ] || [ "$a" -eq 127 ] && return 1
  [ "$a" -eq 169 ] && [ "$b" -eq 254 ] && return 1
  [ "$a" -eq 172 ] && [ "$b" -ge 16 ] && [ "$b" -le 31 ] && return 1
  [ "$a" -eq 192 ] && [ "$b" -eq 168 ] && return 1
  [ "$a" -eq 100 ] && [ "$b" -ge 64 ] && [ "$b" -le 127 ] && return 1
  [ "$a" -ge 224 ] && return 1
  return 0
}

detect_local_ip() {
  local ip=""
  ip=$(hostname -I 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ && $i !~ /^127\./) {print $i; exit}}' || true)
  if [ -z "$ip" ] && command -v ip >/dev/null 2>&1; then
    ip=$(ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n 1 || true)
  fi
  printf '%s' "${ip:-127.0.0.1}"
}

detect_public_ip() {
  if [ -n "$PUBLIC_IP_OVERRIDE" ]; then
    printf '%s' "$PUBLIC_IP_OVERRIDE"
    return 0
  fi
  if [ "$DRY_RUN" = 1 ]; then
    if [ "$INTRANET_MODE" = 1 ]; then
      printf '%s' "${ADVERTISE_HOST:-10.0.0.10}"
    else
      printf '203.0.113.10'
    fi
    return 0
  fi
  local ip=""
  for ep in "https://api.ipify.org" "https://ifconfig.me/ip" "https://icanhazip.com" "https://ip.sb"; do
    ip=$(curl -fsS -4 --connect-timeout 4 --max-time 6 "$ep" 2>/dev/null | tr -d '[:space:]' || true)
    if is_public_ipv4 "$ip"; then
      printf '%s' "$ip"
      return 0
    fi
  done
  detect_local_ip
}

svc_restart() {
  local name=$1
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    systemctl daemon-reload
    systemctl enable "$name" >/dev/null 2>&1 || true
    systemctl restart "$name"
  else
    local short="${name#anywhereai-}"
    "$ROOT/bin/anywhereai-ctl" restart "$short"
  fi
}

svc_reload_caddy() {
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    systemctl enable --now caddy >/dev/null 2>&1 || true
    systemctl reload caddy >/dev/null 2>&1 || systemctl restart caddy
  else
    "$ROOT/bin/anywhereai-ctl" reload caddy >/dev/null 2>&1 || "$ROOT/bin/anywhereai-ctl" restart caddy
  fi
}

install_supervisor_scripts() {
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: write lightweight supervisor scripts to $ROOT/bin/anywhereai-ctl and $ROOT/bin/anywhereai-supervise"
    return 0
  fi
  install -d -m 0755 "$ROOT/bin" "$RUN_DIR" "$LOG_DIR"
  cat > "$ROOT/bin/anywhereai-supervise" <<SUPBIN
#!/usr/bin/env bash
set -u
SVC=\${1:?service name required}
ROOT=${ROOT}
STATE_DIR=${STATE_DIR}
DATA_DIR=${DATA_DIR}
RUN_DIR=${RUN_DIR}
LOG_DIR=${LOG_DIR}
CHIEF_HOME=${CHIEF_HOME}
SERVICE_USER=${SERVICE_USER}
CHIEF_USER=${CHIEF_USER}
NODE_BIN=${NODE_BIN}
CHIEF_WORKDIR=${CHIEF_WORKDIR:-$ROOT/current}
CHIEF_ENTRYPOINT=${CHIEF_ENTRYPOINT:-packages/agents/runtime/device.mjs}

mkdir -p "\$RUN_DIR" "\$LOG_DIR"
echo "\$\$" > "\$RUN_DIR/\$SVC.sup.pid"

STOPPING=0
CHILD_PID=""

cleanup() {
  STOPPING=1
  if [ -n "\$CHILD_PID" ] && kill -0 "\$CHILD_PID" 2>/dev/null; then
    kill -TERM -- -"\$CHILD_PID" 2>/dev/null || kill -TERM "\$CHILD_PID" 2>/dev/null || true
    for _ in \$(seq 1 20); do
      kill -0 "\$CHILD_PID" 2>/dev/null || break
      sleep 0.5
    done
    kill -KILL -- -"\$CHILD_PID" 2>/dev/null || kill -KILL "\$CHILD_PID" 2>/dev/null || true
  fi
  rm -f "\$RUN_DIR/\$SVC.pid" "\$RUN_DIR/\$SVC.sup.pid"
  exit 0
}
trap cleanup TERM INT HUP

run_as_target() {
  local target_user=\$1 target_home=\$2 workdir=\$3
  shift 3
  cd "\$workdir" || exit 1
  umask 0007
  if [ "\$(id -u)" != 0 ] || [ "\$(id -un)" = "\$target_user" ] || [ "\$target_user" = "root" ]; then
    exec "\$@"
  fi
  export HOME="\$target_home" USER="\$target_user" LOGNAME="\$target_user"
  local uid gid
  uid=\$(id -u "\$target_user" 2>/dev/null || true)
  gid=\$(id -g "\$target_user" 2>/dev/null || true)
  if [ -n "\$uid" ] && [ -n "\$gid" ] && command -v setpriv >/dev/null 2>&1 && setpriv --reuid="\$uid" --regid="\$gid" --init-groups true >/dev/null 2>&1; then
    exec setpriv --reuid="\$uid" --regid="\$gid" --init-groups -- "\$@"
  elif command -v runuser >/dev/null 2>&1; then
    exec runuser -u "\$target_user" -- "\$@"
  elif command -v su >/dev/null 2>&1; then
    exec su -s /bin/sh "\$target_user" -c 'exec "\$@"' -- sh "\$@"
  else
    exec sudo -E -u "\$target_user" -- "\$@"
  fi
}

while [ "\$STOPPING" = 0 ]; do
  case "\$SVC" in
    core)
      (
        set -a
        [ -f "\$STATE_DIR/core.env" ] && . "\$STATE_DIR/core.env"
        set +a
        run_as_target "\$SERVICE_USER" "\$ROOT" "\$ROOT/current" "\$NODE_BIN" packages/core/dist/main.js
      ) &
      CHILD_PID=\$!
      echo "\$CHILD_PID" > "\$RUN_DIR/\$SVC.pid"
      wait "\$CHILD_PID" || true
      rm -f "\$RUN_DIR/\$SVC.pid"
      [ "\$STOPPING" = 1 ] && break
      printf '[%s] anywhereai-core exited; restarting in 3s...\n' "\$(date -u +%FT%TZ)"
      sleep 3
      ;;
    chief)
      (
        set -a
        [ -f "\$STATE_DIR/chief.env" ] && . "\$STATE_DIR/chief.env"
        set +a
        run_as_target "\$CHIEF_USER" "\$CHIEF_HOME" "\$CHIEF_WORKDIR" "\$NODE_BIN" "\$CHIEF_ENTRYPOINT"
      ) &
      CHILD_PID=\$!
      echo "\$CHILD_PID" > "\$RUN_DIR/\$SVC.pid"
      wait "\$CHILD_PID" || true
      rm -f "\$RUN_DIR/\$SVC.pid"
      [ "\$STOPPING" = 1 ] && break
      printf '[%s] anywhereai-chief exited; restarting in 5s...\n' "\$(date -u +%FT%TZ)"
      sleep 5
      ;;
    caddy)
      CADDY_BIN=\$(command -v caddy || echo /usr/local/bin/caddy)
      (
        cd /etc/caddy 2>/dev/null || true
        exec "\$CADDY_BIN" run --environ --config /etc/caddy/Caddyfile
      ) &
      CHILD_PID=\$!
      echo "\$CHILD_PID" > "\$RUN_DIR/\$SVC.pid"
      wait "\$CHILD_PID" || true
      rm -f "\$RUN_DIR/\$SVC.pid"
      [ "\$STOPPING" = 1 ] && break
      printf '[%s] caddy exited; restarting in 5s...\n' "\$(date -u +%FT%TZ)"
      sleep 5
      ;;
    ip-renew)
      while [ "\$STOPPING" = 0 ]; do
        sleep 21600 &
        CHILD_PID=\$!
        wait "\$CHILD_PID" || true
        [ "\$STOPPING" = 1 ] && break
        if [ -x "\$ROOT/acme/acme.sh" ]; then
          "\$ROOT/acme/acme.sh" --cron --home "\$ROOT/acme" --config-home "\$ROOT/acme/config" --cert-home "\$ROOT/acme/certs" || true
        fi
      done
      ;;
    *)
      printf 'unknown service: %s\n' "\$SVC" >&2
      exit 2
      ;;
  esac
done
SUPBIN
  chmod 0755 "$ROOT/bin/anywhereai-supervise"

  cat > "$ROOT/bin/anywhereai-ctl" <<CTLBIN
#!/usr/bin/env bash
set -euo pipefail
ROOT=${ROOT}
RUN_DIR=${RUN_DIR}
LOG_DIR=${LOG_DIR}
SUP_BIN="\$ROOT/bin/anywhereai-supervise"

mkdir -p "\$RUN_DIR" "\$LOG_DIR"

is_running() {
  local svc=\$1
  local pf="\$RUN_DIR/\$svc.sup.pid"
  [ -s "\$pf" ] && kill -0 "\$(cat "\$pf" 2>/dev/null)" 2>/dev/null
}

start_one() {
  local svc=\$1
  if is_running "\$svc"; then
    return 0
  fi
  if command -v setsid >/dev/null 2>&1; then
    setsid bash "\$SUP_BIN" "\$svc" </dev/null >>"\$LOG_DIR/\$svc.log" 2>&1 &
  else
    nohup bash "\$SUP_BIN" "\$svc" </dev/null >>"\$LOG_DIR/\$svc.log" 2>&1 &
  fi
  disown 2>/dev/null || true
  for _ in \$(seq 1 20); do
    [ -s "\$RUN_DIR/\$svc.sup.pid" ] && break
    sleep 0.1
  done
}

stop_one() {
  local svc=\$1
  local sup_pid="" child_pid=""
  [ -s "\$RUN_DIR/\$svc.sup.pid" ] && sup_pid=\$(cat "\$RUN_DIR/\$svc.sup.pid" 2>/dev/null || true)
  [ -s "\$RUN_DIR/\$svc.pid" ] && child_pid=\$(cat "\$RUN_DIR/\$svc.pid" 2>/dev/null || true)
  if [ -n "\$sup_pid" ] && kill -0 "\$sup_pid" 2>/dev/null; then
    kill -TERM "\$sup_pid" 2>/dev/null || true
  fi
  if [ -n "\$child_pid" ] && kill -0 "\$child_pid" 2>/dev/null; then
    kill -TERM "\$child_pid" 2>/dev/null || true
  fi
  for _ in \$(seq 1 30); do
    local alive=0
    [ -n "\$sup_pid" ] && kill -0 "\$sup_pid" 2>/dev/null && alive=1
    [ -n "\$child_pid" ] && kill -0 "\$child_pid" 2>/dev/null && alive=1
    [ "\$alive" = 0 ] && break
    sleep 0.5
  done
  [ -n "\$child_pid" ] && kill -KILL "\$child_pid" 2>/dev/null || true
  [ -n "\$sup_pid" ] && kill -KILL "\$sup_pid" 2>/dev/null || true
  rm -f "\$RUN_DIR/\$svc.pid" "\$RUN_DIR/\$svc.sup.pid"
}

reload_one() {
  local svc=\$1
  if [ "\$svc" = "caddy" ] && is_running caddy; then
    CADDY_BIN=\$(command -v caddy || echo /usr/local/bin/caddy)
    "\$CADDY_BIN" reload --config /etc/caddy/Caddyfile --force
  else
    stop_one "\$svc"
    start_one "\$svc"
  fi
}

status_one() {
  local svc=\$1
  local sup_pid="" child_pid=""
  [ -s "\$RUN_DIR/\$svc.sup.pid" ] && sup_pid=\$(cat "\$RUN_DIR/\$svc.sup.pid" 2>/dev/null || true)
  [ -s "\$RUN_DIR/\$svc.pid" ] && child_pid=\$(cat "\$RUN_DIR/\$svc.pid" 2>/dev/null || true)
  if [ -n "\$sup_pid" ] && kill -0 "\$sup_pid" 2>/dev/null; then
    printf '%-18s active (supervisor=%s, pid=%s)  log=%s/%s.log\n' "anywhereai-\$svc" "\$sup_pid" "\${child_pid:-starting}" "\$LOG_DIR" "\$svc"
  else
    printf '%-18s inactive  log=%s/%s.log\n' "anywhereai-\$svc" "\$LOG_DIR" "\$svc"
  fi
}

default_targets() {
  local list=(core)
  [ -f /etc/anywhereai/chief.env ] && list+=(chief)
  [ -s /etc/caddy/Caddyfile ] && list+=(caddy)
  [ -x "\$ROOT/acme/acme.sh" ] && list+=(ip-renew)
  printf '%s\n' "\${list[@]}"
}

ACTION=\${1:-status}
TARGET=\${2:-all}

case "\$ACTION" in
  start)
    if [ "\$TARGET" = "all" ]; then
      for s in \$(default_targets); do start_one "\$s"; done
    else
      start_one "\$TARGET"
    fi
    ;;
  stop)
    if [ "\$TARGET" = "all" ]; then
      for s in ip-renew caddy chief core; do stop_one "\$s"; done
    else
      stop_one "\$TARGET"
    fi
    ;;
  restart)
    if [ "\$TARGET" = "all" ]; then
      for s in \$(default_targets); do stop_one "\$s"; start_one "\$s"; done
    else
      stop_one "\$TARGET"
      start_one "\$TARGET"
    fi
    ;;
  reload)
    reload_one "\$TARGET"
    ;;
  status)
    for s in \$(default_targets); do status_one "\$s"; done
    ;;
  logs)
    SVC_LOG="\${2:-core}"
    tail -n 80 "\$LOG_DIR/\$SVC_LOG.log"
    ;;
  *)
    echo "Usage: \$0 {start|stop|restart|reload|status|logs} [core|chief|caddy|ip-renew|all]" >&2
    exit 2
    ;;
esac
CTLBIN
  chmod 0755 "$ROOT/bin/anywhereai-ctl"
}

install_caddy() {
  if command -v caddy >/dev/null 2>&1; then
    return 0
  fi
  say "installing Caddy reverse proxy..."
  if command -v apt-get >/dev/null 2>&1; then
    if apt-get update -qq >/dev/null 2>&1 \
      && apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl gnupg >/dev/null 2>&1 \
      && curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg 2>/dev/null \
      && curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list \
      && apt-get update -qq >/dev/null 2>&1 \
      && apt-get install -y -qq caddy >/dev/null 2>&1; then
      return 0
    fi
  elif command -v dnf >/dev/null 2>&1; then
    if dnf install -y -q 'dnf-command(copr)' >/dev/null 2>&1 && dnf copr enable -y @caddy/caddy >/dev/null 2>&1 && dnf install -y -q caddy >/dev/null 2>&1; then
      return 0
    fi
  fi

  # Universal static binary fallback (works on Alibaba Linux, Rocky, Alpine-glibc, restricted apt/dnf networks)
  local caddy_ver=${AA_CADDY_VERSION:-2.9.1}
  local caddy_arch=$DEB_ARCH
  local caddy_url="https://github.com/caddyserver/caddy/releases/download/v${caddy_ver}/caddy_${caddy_ver}_linux_${caddy_arch}.tar.gz"
  local tmp
  tmp=$(mktemp -d)
  download_url "$caddy_url" "$tmp/caddy.tar.gz"
  tar -xzf "$tmp/caddy.tar.gz" -C "$tmp" caddy
  install -m 0755 "$tmp/caddy" /usr/local/bin/caddy
  rm -rf "$tmp"
  if ! id -u caddy >/dev/null 2>&1; then
    useradd --system --home-dir /var/lib/caddy --create-home --shell /usr/sbin/nologin caddy 2>/dev/null || true
  fi
  install -d -m 0755 /etc/caddy /var/lib/caddy
  chown -R caddy:caddy /var/lib/caddy 2>/dev/null || true
  if [ "$SERVICE_MANAGER" = "systemd" ] && [ ! -f /etc/systemd/system/caddy.service ] && [ ! -f /lib/systemd/system/caddy.service ]; then
    cat > /etc/systemd/system/caddy.service <<'CADDYUNIT'
[Unit]
Description=Caddy
After=network.target network-online.target
Requires=network-online.target

[Service]
Type=notify
User=caddy
Group=caddy
ExecStart=/usr/local/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/local/bin/caddy reload --config /etc/caddy/Caddyfile --force
TimeoutStopSec=5s
LimitNOFILE=1048576
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
CADDYUNIT
    systemctl daemon-reload
  fi
}

write_caddy_site() {
  local site_header=$1 tls_directive=$2 acme_webroot=$3
  local web_block=""
  if [ -d "$ROOT/current/web" ]; then
    chmod o+x "$(readlink -f "$ROOT/current")" 2>/dev/null || true
    chmod -R o+rX "$ROOT/current/web" 2>/dev/null || true
    web_block="	@web not path /api/* /healthz /.well-known/acme-challenge/*
	handle @web {
		root * $ROOT/current/web
		try_files {path} /index.html
		file_server
	}"
  fi
  local acme_block=""
  if [ -n "$acme_webroot" ]; then
    acme_block="	handle /.well-known/acme-challenge/* {
		root * $acme_webroot
		file_server
	}"
  fi
  cat <<SITE
$site_header {
${tls_directive:+	$tls_directive}
	@compressible not path /api/v1/docs/stream /api/v1/client/events /api/v1/sessions/*/stream
	encode @compressible gzip
$acme_block
$web_block
	handle {
		reverse_proxy 127.0.0.1:$CORE_PORT {
			flush_interval -1
		}
	}
}
SITE
}

apply_caddyfile() {
  local match_key=$1 site_block=$2
  local caddyfile=/etc/caddy/Caddyfile
  install -d -m 0755 /etc/caddy
  if [ ! -s "$caddyfile" ] || (grep -q '/usr/share/caddy' "$caddyfile" && ! grep -qE '^[^#[:space:]][^{]*\{' "$caddyfile"); then
    printf '%s\n' "$site_block" > "$caddyfile"
  elif grep -Fq "$match_key {" "$caddyfile"; then
    local backup="$caddyfile.bak.$(date -u +%Y%m%dT%H%M%SZ).pre-anywhereai"
    cp "$caddyfile" "$backup"
    # Replace existing managed site cleanly only if marked, else leave intact
    if grep -q '# BEGIN ANYWHEREAI' "$caddyfile"; then
      awk 'BEGIN{skip=0} /# BEGIN ANYWHEREAI/{skip=1;next} /# END ANYWHEREAI/{skip=0;next} !skip{print}' "$backup" > "$caddyfile"
      printf '\n# BEGIN ANYWHEREAI\n%s\n# END ANYWHEREAI\n' "$site_block" >> "$caddyfile"
    else
      say "Caddy already has a site for $match_key; leaving it unchanged"
    fi
  else
    local backup="$caddyfile.bak.$(date -u +%Y%m%dT%H%M%SZ).pre-anywhereai"
    cp "$caddyfile" "$backup"
    printf '\n# BEGIN ANYWHEREAI\n%s\n# END ANYWHEREAI\n' "$site_block" >> "$caddyfile"
    if ! caddy validate --config "$caddyfile" --adapter caddyfile >/dev/null 2>&1; then
      cp "$backup" "$caddyfile"
      die "Caddy rejected the new site; restored $backup"
    fi
    say "appended site to existing Caddyfile (backup: $backup)"
  fi
  svc_reload_caddy
}

say "release bundle: $BUNDLE"
[ -n "$CHIEF_BUNDLE" ] && say "chief bundle (separate): $CHIEF_BUNDLE"
if [ -n "$DOMAIN" ]; then
  say "domain: $DOMAIN"
elif [ "$INTRANET_MODE" = 1 ]; then
  say "network mode: direct intranet HTTP (0.0.0.0:$CORE_PORT, no SSH tunnel or VPN)"
else
  say "domain: (none — will auto-configure public IP HTTPS if reachable, or intranet HTTP if private)"
fi
say "service manager: $SERVICE_MANAGER (container: $CONTAINER_TYPE)"
say "tunnel: $TUNNEL"
say "architecture: linux-$ARCH"
[ -n "$MIRROR_PREFIX" ] && say "mirror prefix: $MIRROR_PREFIX"
[ "$DRY_RUN" = 1 ] && say "dry run: no changes will be made"

# ── 1. Directories and system users ──────────────────────────────────────────────────────────────────────────
run install -d -m 0755 "$ROOT"
if [ "$DRY_RUN" = 0 ]; then
  if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
    useradd --system --home-dir "$ROOT" --shell /usr/sbin/nologin "$SERVICE_USER" 2>/dev/null \
      || adduser --system --home "$ROOT" --shell /usr/sbin/nologin "$SERVICE_USER"
  fi
  if ! id -u "$CHIEF_USER" >/dev/null 2>&1; then
    useradd --system --gid "$SERVICE_USER" --home-dir "$CHIEF_HOME" --shell /usr/sbin/nologin "$CHIEF_USER" 2>/dev/null \
      || adduser --system --ingroup "$SERVICE_USER" --home "$CHIEF_HOME" --shell /usr/sbin/nologin "$CHIEF_USER" 2>/dev/null \
      || useradd --system --home-dir "$CHIEF_HOME" --shell /usr/sbin/nologin "$CHIEF_USER"
  fi
  usermod -aG "$SERVICE_USER" "$CHIEF_USER" 2>/dev/null || true
fi
run install -d -m 0750 "$STATE_DIR"
run install -d -m 0750 "$DATA_DIR" "$DATA_DIR/vault"
run install -d -m 0700 "$CHIEF_HOME"
if [ "$DRY_RUN" = 0 ]; then
  chown "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"
  chown "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR/vault"
  chmod 2770 "$DATA_DIR/vault"
  chown -R "$CHIEF_USER:$SERVICE_USER" "$CHIEF_HOME"
fi

# ── 2. Node 24 runtime ───────────────────────────────────────────────────────────────────────────────────────
node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local cand real
  cand=$(command -v node)
  real=$(readlink -f "$cand" 2>/dev/null || printf '%s' "$cand")
  # Never bind systemd services (ProtectHome=true, unprivileged users) to a Node binary under /root or /home (e.g. nvm).
  case "$cand" in /root/*|/home/*) return 1 ;; esac
  case "$real" in /root/*|/home/*) return 1 ;; esac
  "$cand" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>24||(a===24&&b>=9)?0:1)' 2>/dev/null
}
NODE_BIN=""
if node_ok; then
  NODE_BIN=$(command -v node)
  say "using existing system Node $("$NODE_BIN" -v) ($NODE_BIN)"
else
  NODE_DIR="$ROOT/runtime/node-v$NODE_VERSION-linux-$ARCH"
  if [ -x "$NODE_DIR/bin/node" ]; then
    NODE_BIN="$NODE_DIR/bin/node"
    say "using installed Node runtime $NODE_BIN"
  else
    NODE_URL=${AA_NODE_TARBALL_URL:-https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$ARCH.tar.xz}
    if [ "$DRY_RUN" = 1 ]; then
      say "DRY: download and extract $NODE_URL"
      NODE_BIN="$NODE_DIR/bin/node"
    else
      command -v xz >/dev/null || die "xz is required to extract the Node runtime (install xz-utils)"
      tmp=$(mktemp -d)
      download_url "$NODE_URL" "$tmp/node.tar.xz"
      mkdir -p "$ROOT/runtime"
      tar -xJf "$tmp/node.tar.xz" -C "$ROOT/runtime"
      rm -rf "$tmp"
      NODE_BIN="$NODE_DIR/bin/node"
      [ -x "$NODE_BIN" ] || die "Node runtime missing after extraction"
    fi
  fi
fi
run mkdir -p "$ROOT/runtime"
run ln -sfn "$(dirname "$NODE_BIN")" "$ROOT/runtime/current-bin" 2>/dev/null || true

# ── 3. Unpack unified server bundle (zero npm ci when preinstalled!) ─────────────────────────────────────────
STAMP=$(date +%Y%m%d%H%M%S)
CORE_DIR="$ROOT/releases/$STAMP"
run install -d -m 0755 "$ROOT/releases" "$CORE_DIR"

if [ -d "$BUNDLE" ]; then
  run cp -a "$BUNDLE"/. "$CORE_DIR"/
else
  CORE_TGZ=$(mktemp)
  fetch_bundle "$BUNDLE" "$CORE_TGZ"
  run tar -xzf "$CORE_TGZ" -C "$CORE_DIR"
  rm -f "$CORE_TGZ"
fi

[ "$DRY_RUN" = 1 ] || [ -f "$CORE_DIR/package.json" ] || die "bundle does not look like an AnywhereAI server release (package.json missing)"

if [ "$DRY_RUN" = 0 ]; then
  PG_PKG="$CORE_DIR/node_modules/@embedded-postgres/linux-$ARCH"
  if [ -d "$PG_PKG" ]; then
    say "using preinstalled dependencies from release bundle (zero npm ci)"
  else
    say "installing server dependencies (npm ci / install)..."
    NPM_REG_ARGS=()
    if ! curl -fsSI --connect-timeout 5 https://registry.npmjs.org >/dev/null 2>&1; then
      say "npmjs.org unreachable; falling back to https://registry.npmmirror.com"
      NPM_REG_ARGS+=(--registry=https://registry.npmmirror.com)
    fi
    if [ -f "$CORE_DIR/package-lock.json" ]; then
      ( cd "$CORE_DIR" && PATH="$(dirname "$NODE_BIN"):$PATH" npm ci --ignore-scripts --omit=dev --no-audit --no-fund "${NPM_REG_ARGS[@]}" >/dev/null )
    else
      ( cd "$CORE_DIR" && PATH="$(dirname "$NODE_BIN"):$PATH" npm install --ignore-scripts --omit=dev --no-audit --no-fund "${NPM_REG_ARGS[@]}" >/dev/null )
    fi
  fi
  [ -d "$PG_PKG" ] || die "embedded Postgres for linux-$ARCH was not installed"
  [ -f "$PG_PKG/scripts/hydrate-symlinks.js" ] && "$NODE_BIN" "$PG_PKG/scripts/hydrate-symlinks.js" >/dev/null 2>&1 || true

  # Optional headless browser for Super Agent (skipped by default for fast/low-RAM installs)
  if [ "$WITH_BROWSER" = 1 ] && [ -f "$CORE_DIR/node_modules/playwright-core/cli.js" ]; then
    say "installing Playwright Chromium (--with-browser)..."
    PLAYWRIGHT_BROWSERS_PATH="$DATA_DIR/browser/browsers" "$NODE_BIN" "$CORE_DIR/node_modules/playwright-core/cli.js" install chromium >/dev/null 2>&1 || true
    if command -v apt-get >/dev/null 2>&1; then
      ( cd "$CORE_DIR" && "$NODE_BIN" node_modules/playwright-core/cli.js install-deps chromium >/dev/null 2>&1 || true )
    elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
      PM=$(command -v dnf || command -v yum)
      "$PM" install -y atk at-spi2-atk at-spi2-core cups-libs libdrm libxkbcommon libXcomposite libXdamage libXfixes libXrandr libXext libX11 libxcb mesa-libgbm pango cairo fontconfig freetype glib2 nss nspr alsa-lib >/dev/null 2>&1 || true
    fi
    chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR/browser" 2>/dev/null || true
  fi
  chown -R "$SERVICE_USER:$SERVICE_USER" "$CORE_DIR"
  chmod -R g+rX "$CORE_DIR"
fi
run ln -sfn "$CORE_DIR" "$ROOT/current"

# ── 4. Core owner credentials & core.env ─────────────────────────────────────────────────────────────────────
upsert_env() {
  local file=$1 key=$2 val=$3
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    local tmp="${file}.tmp.$$"
    awk -v k="$key" -v v="$val" 'BEGIN{FS=OFS="="} $1==k{$0=k"="v} {print}' "$file" > "$tmp"
    chmod --reference="$file" "$tmp" 2>/dev/null || chmod 640 "$tmp"
    chown --reference="$file" "$tmp" 2>/dev/null || true
    mv "$tmp" "$file"
  else
    printf '%s=%s\n' "$key" "$val" >> "$file"
  fi
}

ENV_FILE="$STATE_DIR/core.env"
CORE_HOST="127.0.0.1"
if [ "$LAN_BIND" = 1 ] || [ "$INTRANET_MODE" = 1 ]; then
  CORE_HOST="0.0.0.0"
fi

if [ ! -f "$ENV_FILE" ]; then
  ADMIN_TOKEN="aa-admin-$(openssl rand -hex 32 2>/dev/null || od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: write $ENV_FILE (AA_HOST=$CORE_HOST AA_PORT=$CORE_PORT) with generated owner token"
  else
    (
      umask 077
      cat > "$ENV_FILE" <<ENV
AA_HOST=$CORE_HOST
AA_PORT=$CORE_PORT
AA_DATA_DIR=$DATA_DIR
AA_VAULT=$DATA_DIR/vault
AA_LOG_LEVEL=info
AA_ADMIN_TOKEN=$ADMIN_TOKEN
PLAYWRIGHT_BROWSERS_PATH=$DATA_DIR/browser/browsers
ENV
    )
    chown root:"$SERVICE_USER" "$ENV_FILE"
    chmod 640 "$ENV_FILE"
  fi
else
  if [ "$DRY_RUN" = 0 ]; then
    grep -q '^AA_VAULT=' "$ENV_FILE" || printf 'AA_VAULT=%s\n' "$DATA_DIR/vault" >> "$ENV_FILE"
    if [ "$PORT_EXPLICIT" = 1 ]; then
      upsert_env "$ENV_FILE" "AA_PORT" "$CORE_PORT"
    else
      EXISTING_PORT=$(sed -n 's/^AA_PORT=//p' "$ENV_FILE" 2>/dev/null | head -1 || true)
      [ -n "$EXISTING_PORT" ] && CORE_PORT="$EXISTING_PORT"
    fi
    if [ "$LAN_BIND" = 1 ] || [ "$INTRANET_MODE" = 1 ]; then
      upsert_env "$ENV_FILE" "AA_HOST" "0.0.0.0"
      CORE_HOST="0.0.0.0"
    else
      EXISTING_HOST=$(sed -n 's/^AA_HOST=//p' "$ENV_FILE" 2>/dev/null | head -1 || true)
      [ -n "$EXISTING_HOST" ] && CORE_HOST="$EXISTING_HOST"
    fi
  fi
fi

# ── 5. Start anywhereai-core (systemd OR lightweight container supervisor) ───────────────────────────────────
if [ "$SERVICE_MANAGER" = "systemd" ]; then
  CORE_UNIT=/etc/systemd/system/anywhereai-core.service
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: write and enable $CORE_UNIT"
  else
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
UMask=0007
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$DATA_DIR
KillMode=control-group
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
UNIT
    svc_restart anywhereai-core
  fi
else
  install_supervisor_scripts
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: start anywhereai-core via lightweight supervisor ($ROOT/bin/anywhereai-ctl restart core)"
  else
    say "starting anywhereai-core via lightweight supervisor (container=$CONTAINER_TYPE, no systemd)..."
    svc_restart anywhereai-core
  fi
fi

wait_health() {
  for _ in $(seq 1 60); do
    if curl -fsS --noproxy '*' "http://127.0.0.1:${CORE_PORT}/healthz" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}
if [ "$DRY_RUN" = 0 ]; then
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    wait_health || die "core did not become healthy (inspect: journalctl -u anywhereai-core -n 60)"
  else
    wait_health || die "core did not become healthy (inspect: $ROOT/bin/anywhereai-ctl logs core)"
  fi
fi

ADMIN_TOKEN=""
if [ "$DRY_RUN" = 0 ]; then
  ADMIN_TOKEN=$(sed -n 's/^AA_ADMIN_TOKEN=//p' "$ENV_FILE" 2>/dev/null | head -1)
fi
api() { curl -fsS --noproxy '*' -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' "$@"; }

# ── 6. Unified Chief (Super Agent) automatic provisioning & mandatory health gate ────────────────────────────
CHIEF_INSTALLED=false
CHIEF_STATUS="unknown"
CHIEF_WORKDIR=""
CHIEF_ENTRYPOINT=""

if [ -n "$CHIEF_BUNDLE" ]; then
  CHIEF_DIR="$ROOT/chief/releases/$STAMP"
  run install -d -m 0755 "$ROOT/chief/releases" "$CHIEF_DIR"
  if [ -d "$CHIEF_BUNDLE" ]; then
    run cp -a "$CHIEF_BUNDLE"/. "$CHIEF_DIR"/
  else
    T=$(mktemp); fetch_bundle "$CHIEF_BUNDLE" "$T"; run tar -xzf "$T" -C "$CHIEF_DIR"; rm -f "$T"
  fi
  run ln -sfn "$CHIEF_DIR" "$ROOT/chief/current"
  [ "$DRY_RUN" = 1 ] || chown -R "$CHIEF_USER:$SERVICE_USER" "$ROOT/chief" 2>/dev/null || true
  CHIEF_WORKDIR="$ROOT/chief/current"
  CHIEF_ENTRYPOINT="runtime/device.mjs"
elif [ "$DRY_RUN" = 1 ] || [ -f "$CORE_DIR/packages/agents/runtime/device.mjs" ]; then
  CHIEF_WORKDIR="$ROOT/current"
  CHIEF_ENTRYPOINT="packages/agents/runtime/device.mjs"
fi

if [ -z "$CHIEF_WORKDIR" ]; then
  die "Chief (Super Agent) runtime (packages/agents/runtime/device.mjs) is missing from the server bundle; refusing to mark server installation as succeeded."
fi

CHIEF_ENV="$STATE_DIR/chief.env"
CHIEF_UNIT=/etc/systemd/system/anywhereai-chief.service
CHIEF_TOKEN_FILE="$CHIEF_HOME/node/device-token.json"
CHIEF_STATUS_FILE="$CHIEF_HOME/node/status.json"

dump_chief_logs() {
  say "--- anywhereai-chief recent logs ---"
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    journalctl -u anywhereai-chief -n 40 --no-pager >&2 2>/dev/null || true
  else
    tail -n 40 "$LOG_DIR/chief.log" >&2 2>/dev/null || true
  fi
}

provision_chief_device_token() {
  local pair_code pair_json
  pair_code=$(api -X POST "http://127.0.0.1:${CORE_PORT}/api/v1/pairing" \
    -d '{"role":"device","scope":"full","ttlSeconds":600,"label":"server chief"}' \
    | "$NODE_BIN" -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(d.pairingCode||"")')
  [ -n "$pair_code" ] || die "failed to mint Chief device pairing code"
  pair_json=$(curl -fsS --noproxy '*' -X POST "http://127.0.0.1:${CORE_PORT}/api/v1/pair" \
    -H 'content-type: application/json' \
    -d "{\"protocolVersions\":[\"1.0\"],\"pairingCode\":\"$pair_code\",\"device\":{\"id\":\"server-chief-device\",\"name\":\"AnywhereAI Super Agent\",\"platform\":\"linux\",\"os\":{\"name\":\"linux\"},\"app\":{\"name\":\"AnywhereAI Chief\",\"version\":\"0.1.0\"}},\"client\":{\"kind\":\"node\",\"version\":\"0.1.0\"}}")
  install -d -m 0700 -o "$CHIEF_USER" -g "$SERVICE_USER" "$CHIEF_HOME/node"
  (
    umask 077
    printf '%s' "$pair_json" | "$NODE_BIN" -e '
      const fs = require("node:fs");
      const d = JSON.parse(fs.readFileSync(0, "utf8"));
      if (!d.deviceId || !d.deviceToken) process.exit(1);
      const out = {
        deviceId: d.deviceId,
        deviceToken: d.deviceToken,
        ...(d.tokenId ? { tokenId: d.tokenId } : {}),
        hubUrl: process.argv[1],
      };
      fs.writeFileSync(process.argv[2], JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
    ' "ws://127.0.0.1:${CORE_PORT}/api/v1/link" "$CHIEF_TOKEN_FILE"
  ) || die "failed to exchange Chief device pairing code into $CHIEF_TOKEN_FILE"
  chown "$CHIEF_USER:$SERVICE_USER" "$CHIEF_TOKEN_FILE"
  chmod 600 "$CHIEF_TOKEN_FILE"
}

provision_chief_agent_token() {
  local agent_pair_code tok
  agent_pair_code=$(api -X POST "http://127.0.0.1:${CORE_PORT}/api/v1/pairing" \
    -d '{"role":"client","scope":"write","agent":true,"ttlSeconds":600,"label":"server chief agent"}' \
    | "$NODE_BIN" -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(d.pairingCode||"")')
  [ -n "$agent_pair_code" ] || die "failed to mint Chief agent pairing code"
  tok=$(curl -fsS --noproxy '*' -X POST "http://127.0.0.1:${CORE_PORT}/api/v1/pair" \
    -H 'content-type: application/json' \
    -d "{\"protocolVersions\":[\"1.0\"],\"pairingCode\":\"$agent_pair_code\",\"device\":{\"id\":\"server-chief-agent\",\"name\":\"AnywhereAI Chief\",\"platform\":\"linux\",\"os\":{\"name\":\"linux\"},\"app\":{\"name\":\"AnywhereAI Chief\",\"version\":\"0.1.0\"}},\"client\":{\"kind\":\"node\",\"version\":\"0.1.0\"}}" \
    | "$NODE_BIN" -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(d.deviceToken||"")')
  [ -n "$tok" ] || die "failed to exchange Chief agent token"
  printf '%s' "$tok"
}

chief_device_token_valid() {
  [ -s "$CHIEF_TOKEN_FILE" ] || return 1
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    try {
      const f = process.argv[1];
      const wantHub = process.argv[2];
      const d = JSON.parse(fs.readFileSync(f, "utf8"));
      if (!d || typeof d.deviceId !== "string" || !d.deviceId || typeof d.deviceToken !== "string" || !d.deviceToken) process.exit(1);
      if (d.hubUrl !== wantHub) {
        d.hubUrl = wantHub;
        fs.writeFileSync(f, JSON.stringify(d, null, 2) + "\n", { mode: 0o600 });
      }
      process.exit(0);
    } catch { process.exit(1); }
  ' "$CHIEF_TOKEN_FILE" "ws://127.0.0.1:${CORE_PORT}/api/v1/link" 2>/dev/null
}

chief_agent_token_valid() {
  local tok http_code
  tok=$(sed -n 's/^ANYWHERE_AGENT_TOKEN=//p' "$CHIEF_ENV" 2>/dev/null | head -1 || true)
  [ -n "$tok" ] || return 1
  http_code=$(curl -sS --noproxy '*' --max-time 5 -o /dev/null -w '%{http_code}' \
    -H "authorization: Bearer $tok" "http://127.0.0.1:${CORE_PORT}/api/v1/chief/runtime-model" 2>/dev/null || echo "000")
  [ "$http_code" = "200" ]
}

strip_env_key() {
  local file=$1 key=$2
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    local tmp="${file}.tmp.$$"
    grep -v "^${key}=" "$file" > "$tmp" || true
    chmod --reference="$file" "$tmp" 2>/dev/null || chmod 600 "$tmp"
    chown --reference="$file" "$tmp" 2>/dev/null || true
    mv "$tmp" "$file"
  fi
}

wait_chief_ready() {
  local max_wait=75 elapsed=0 parsed state pid code err svc_state
  for elapsed in $(seq 1 "$max_wait"); do
    parsed=""
    if [ -s "$CHIEF_STATUS_FILE" ]; then
      parsed=$("$NODE_BIN" -e '
        const fs = require("node:fs");
        try {
          const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          const clean = (v) => String(v ?? "").replace(/[\r\n|]/g, " ").trim();
          process.stdout.write([clean(d.state), clean(d.pid), clean(d.code), clean(d.error)].join("|"));
        } catch {}
      ' "$CHIEF_STATUS_FILE" 2>/dev/null || true)
    fi
    IFS='|' read -r state pid code err <<< "$parsed"
    if [ "$state" = "awaiting_model" ] || [ "$state" = "online" ]; then
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        if [ "$SERVICE_MANAGER" != "systemd" ] || systemctl is-active --quiet anywhereai-chief; then
          CHIEF_STATUS="$state"
          return 0
        fi
      fi
    elif [ "$state" = "error" ]; then
      dump_chief_logs
      die "anywhereai-chief failed during startup (${code:-E_CHIEF_RUNTIME_START}: ${err:-unknown error})"
    fi

    # Fail fast after 20s if Chief never even wrote status.json (e.g. 203/EXEC, permission error, ESM crash)
    if [ "$elapsed" -ge 20 ] && [ "$state" != "starting" ] && [ "$state" != "pairing" ]; then
      if [ "$SERVICE_MANAGER" = "systemd" ]; then
        svc_state=$(systemctl is-active anywhereai-chief 2>/dev/null || echo "inactive")
        if [ "$svc_state" != "active" ]; then
          dump_chief_logs
          die "anywhereai-chief service is $svc_state (did not reach ready state; inspect logs above)"
        fi
      fi
      if [ "$elapsed" -ge 30 ]; then
        dump_chief_logs
        die "anywhereai-chief did not report ready state within 30s (last state: ${state:-none})"
      fi
    fi
    sleep 1
  done
  dump_chief_logs
  die "anywhereai-chief did not become ready within ${max_wait}s (last state: ${state:-none})"
}

if [ "$DRY_RUN" = 1 ]; then
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    say "DRY: pre-exchange Chief device token ($CHIEF_TOKEN_FILE) + agent token, write $CHIEF_ENV, enable $CHIEF_UNIT, verify Chief ready"
  else
    say "DRY: pre-exchange Chief device token ($CHIEF_TOKEN_FILE) + agent token, write $CHIEF_ENV, start via $ROOT/bin/anywhereai-ctl restart chief, verify Chief ready"
  fi
  CHIEF_INSTALLED=true
  CHIEF_STATUS="awaiting_model"
else
  if [ ! -f "$CHIEF_ENV" ]; then
    say "provisioning Chief (7x24 Super Agent) durable device + agent credentials..."
    provision_chief_device_token
    CHIEF_AGENT_TOKEN=$(provision_chief_agent_token)
    (
      umask 077
      cat > "$CHIEF_ENV" <<CENV
ANYWHERE_HUB_URL=http://127.0.0.1:${CORE_PORT}
AA_HOME=$CHIEF_HOME
AA_VAULT=$DATA_DIR/vault
AA_DSH_ROLE=chief
AA_DSH_INSTALL_ANCHOR=$CHIEF_WORKDIR/package.json
ANYWHERE_AGENT_TOKEN=$CHIEF_AGENT_TOKEN
CENV
    )
    chown "$CHIEF_USER:$SERVICE_USER" "$CHIEF_ENV"
    chmod 600 "$CHIEF_ENV"
  else
    upsert_env "$CHIEF_ENV" "ANYWHERE_HUB_URL" "http://127.0.0.1:${CORE_PORT}"
    upsert_env "$CHIEF_ENV" "AA_DSH_INSTALL_ANCHOR" "$CHIEF_WORKDIR/package.json"
    if ! chief_device_token_valid; then
      say "Chief device-token.json missing or invalid; provisioning durable Chief device credentials..."
      provision_chief_device_token
    else
      chown "$CHIEF_USER:$SERVICE_USER" "$CHIEF_TOKEN_FILE" 2>/dev/null || true
      chmod 600 "$CHIEF_TOKEN_FILE" 2>/dev/null || true
    fi
    # Remove any legacy 1-hour AA_PAIR_CODE left behind by older installers now that durable token is stored.
    strip_env_key "$CHIEF_ENV" "AA_PAIR_CODE"
    if ! chief_agent_token_valid; then
      say "Chief agent token missing or rejected by hub; refreshing ANYWHERE_AGENT_TOKEN..."
      CHIEF_AGENT_TOKEN=$(provision_chief_agent_token)
      upsert_env "$CHIEF_ENV" "ANYWHERE_AGENT_TOKEN" "$CHIEF_AGENT_TOKEN"
    fi
  fi

  # Seed plain Markdown skills into the server's shared skills directory without overwriting local edits.
  SKILLS_SEED_DIR=""
  if [ -d "$ROOT/current/skills" ]; then
    SKILLS_SEED_DIR="$ROOT/current/skills"
  elif [ -d "$ROOT/skills" ]; then
    SKILLS_SEED_DIR="$ROOT/skills"
  fi
  if [ -n "$SKILLS_SEED_DIR" ]; then
    install -d -m 750 -o "$CHIEF_USER" -g "$SERVICE_USER" "$CHIEF_HOME/skills"
    for skill_src in "$SKILLS_SEED_DIR"/*; do
      [ -e "$skill_src" ] || continue
      skill_name="$(basename "$skill_src")"
      [ -e "$CHIEF_HOME/skills/$skill_name" ] || cp -a "$skill_src" "$CHIEF_HOME/skills/$skill_name"
    done
    chown -R "$CHIEF_USER:$SERVICE_USER" "$CHIEF_HOME/skills"
  fi

  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    cat > "$CHIEF_UNIT" <<CUNIT
[Unit]
Description=AnywhereAI Super Agent (Chief)
After=network-online.target anywhereai-core.service
Wants=network-online.target anywhereai-core.service

[Service]
Type=simple
User=$CHIEF_USER
Group=$SERVICE_USER
WorkingDirectory=$CHIEF_WORKDIR
EnvironmentFile=$CHIEF_ENV
ExecStart=$NODE_BIN $CHIEF_ENTRYPOINT
Restart=always
RestartSec=5
KillMode=control-group
TimeoutStopSec=25
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$CHIEF_HOME $DATA_DIR/vault
UMask=0007

[Install]
WantedBy=multi-user.target
CUNIT
  else
    install_supervisor_scripts
  fi
  rm -f "$CHIEF_STATUS_FILE"
  svc_restart anywhereai-chief
  say "verifying Chief (7x24 Super Agent) startup health..."
  wait_chief_ready
  CHIEF_INSTALLED=true
  if [ "$CHIEF_STATUS" = "online" ]; then
    say "Chief service verified ONLINE and connected to hub"
  else
    say "Chief service verified READY (paired & standing by; will activate automatically once Model API is synced from client)"
  fi
fi

# ── 7. HTTPS & networking (Domain -> Auto Public IP HTTPS -> Tunnel -> Intranet/Local HTTP) ──────────────────
EXTERNAL_URL=""
TLS_MODE="none"
TLS_WARNING=""
IS_INTRANET="false"

ensure_core_bind_all() {
  if [ "$DRY_RUN" = 0 ] && [ "$CORE_HOST" != "0.0.0.0" ]; then
    upsert_env "$ENV_FILE" "AA_HOST" "0.0.0.0"
    CORE_HOST="0.0.0.0"
    svc_restart anywhereai-core
    wait_health || die "core failed to restart after switching AA_HOST=0.0.0.0"
  fi
}

setup_ip_shortlived_https() {
  local ip=$1
  say "configuring automatic Let's Encrypt shortlived HTTPS for public IP: $ip"
  install_caddy
  local acme_webroot="/var/lib/anywhereai/acme-webroot"
  local cert_dir="$STATE_DIR/certs"
  local acme_home="$ROOT/acme"
  install -d -m 0755 "$acme_webroot/.well-known/acme-challenge" "$cert_dir" "$acme_home"
  chmod o+rx "$STATE_DIR" "$cert_dir" 2>/dev/null || true

  # Temporary HTTP-only Caddy listener on :80 for ACME HTTP-01 validation
  local temp_site
  temp_site=$(cat <<TMPSITE
http://$ip {
	handle /.well-known/acme-challenge/* {
		root * $acme_webroot
		file_server
	}
	handle {
		reverse_proxy 127.0.0.1:$CORE_PORT
	}
}
TMPSITE
)
  apply_caddyfile "http://$ip" "$temp_site"

  # Install acme.sh into /opt/anywhereai/acme
  if [ ! -x "$acme_home/acme.sh" ]; then
    local acme_tmp
    acme_tmp=$(mktemp -d)
    local acme_tar_url="https://github.com/acmesh-official/acme.sh/archive/refs/heads/master.tar.gz"
    if download_url "$acme_tar_url" "$acme_tmp/acme.tar.gz"; then
      tar -xzf "$acme_tmp/acme.tar.gz" -C "$acme_tmp"
      local acme_src
      acme_src=$(find "$acme_tmp" -maxdepth 1 -type d -name 'acme.sh-*' | head -n 1)
      if [ -n "$acme_src" ] && [ -f "$acme_src/acme.sh" ]; then
        ( cd "$acme_src" && ./acme.sh --install --nocron --home "$acme_home" --config-home "$acme_home/config" --cert-home "$acme_home/certs" >/dev/null 2>&1 ) || true
      fi
    fi
    rm -rf "$acme_tmp"
  fi
  [ -x "$acme_home/acme.sh" ] || return 1

  local email_args=()
  [ -n "$EMAIL" ] && email_args=(--accountemail "$EMAIL")
  "$acme_home/acme.sh" --home "$acme_home" --config-home "$acme_home/config" --cert-home "$acme_home/certs" \
    --register-account --server letsencrypt "${email_args[@]}" >/dev/null 2>&1 || true

  if ! "$acme_home/acme.sh" --home "$acme_home" --config-home "$acme_home/config" --cert-home "$acme_home/certs" \
    --issue --server letsencrypt --cert-profile shortlived \
    -d "$ip" --webroot "$acme_webroot" --keylength ec-256 >/dev/null 2>&1; then
    # Retry only if an existing valid cert is already installed; otherwise clean temporary :80 ACME block.
    if [ ! -s "$cert_dir/ip.fullchain.pem" ] || [ ! -s "$cert_dir/ip.key.pem" ]; then
      if [ -f /etc/caddy/Caddyfile ] && grep -q '# BEGIN ANYWHEREAI' /etc/caddy/Caddyfile; then
        awk 'BEGIN{skip=0} /# BEGIN ANYWHEREAI/{skip=1;next} /# END ANYWHEREAI/{skip=0;next} !skip{print}' /etc/caddy/Caddyfile > /etc/caddy/Caddyfile.tmp.clean
        mv /etc/caddy/Caddyfile.tmp.clean /etc/caddy/Caddyfile
        svc_reload_caddy >/dev/null 2>&1 || true
      fi
      return 1
    fi
  fi

  local reload_cmd="systemctl reload caddy || systemctl restart caddy"
  if [ "$SERVICE_MANAGER" != "systemd" ]; then
    reload_cmd="$ROOT/bin/anywhereai-ctl reload caddy || $ROOT/bin/anywhereai-ctl restart caddy"
  fi
  "$acme_home/acme.sh" --home "$acme_home" --config-home "$acme_home/config" --cert-home "$acme_home/certs" \
    --install-cert -d "$ip" --ecc \
    --fullchain-file "$cert_dir/ip.fullchain.pem" \
    --key-file "$cert_dir/ip.key.pem" \
    --reloadcmd "$reload_cmd" >/dev/null 2>&1 || return 1

  chown root:caddy "$cert_dir/ip.fullchain.pem" "$cert_dir/ip.key.pem" 2>/dev/null || true
  chmod 644 "$cert_dir/ip.fullchain.pem"
  chmod 640 "$cert_dir/ip.key.pem"

  # Write final HTTPS + HTTP-01 Caddyfile for public IP
  local final_site
  final_site=$(cat <<IPSITE
http://$ip {
	handle /.well-known/acme-challenge/* {
		root * $acme_webroot
		file_server
	}
	handle {
		redir https://$ip{uri} 308
	}
}

$(write_caddy_site "https://$ip" "tls $cert_dir/ip.fullchain.pem $cert_dir/ip.key.pem" "$acme_webroot")
IPSITE
)
  # Replace our managed block cleanly
  if [ -f /etc/caddy/Caddyfile ] && grep -q '# BEGIN ANYWHEREAI' /etc/caddy/Caddyfile; then
    local b="/etc/caddy/Caddyfile.tmp.ip"
    awk 'BEGIN{skip=0} /# BEGIN ANYWHEREAI/{skip=1;next} /# END ANYWHEREAI/{skip=0;next} !skip{print}' /etc/caddy/Caddyfile > "$b"
    mv "$b" /etc/caddy/Caddyfile
  elif [ -f /etc/caddy/Caddyfile ] && grep -Fq "http://$ip {" /etc/caddy/Caddyfile; then
    : > /etc/caddy/Caddyfile
  fi
  apply_caddyfile "https://$ip" "$final_site"

  # 6-hour automatic renewal (shortlived IP certs are valid ~6 days)
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    cat > /etc/systemd/system/anywhereai-ip-cert-renew.service <<RENEWSVC
[Unit]
Description=Renew AnywhereAI Let's Encrypt shortlived IP certificate
After=network-online.target

[Service]
Type=oneshot
ExecStart=$acme_home/acme.sh --cron --home $acme_home --config-home $acme_home/config --cert-home $acme_home/certs
RENEWSVC
    cat > /etc/systemd/system/anywhereai-ip-cert-renew.timer <<'RENEWTMR'
[Unit]
Description=Run AnywhereAI IP certificate renewal every 6 hours

[Timer]
OnBootSec=10min
OnUnitActiveSec=6h
Persistent=true

[Install]
WantedBy=timers.target
RENEWTMR
    systemctl daemon-reload
    systemctl enable --now anywhereai-ip-cert-renew.timer >/dev/null 2>&1 || true
  else
    "$ROOT/bin/anywhereai-ctl" restart ip-renew >/dev/null 2>&1 || true
  fi
  return 0
}

if [ -n "$DOMAIN" ] && [ "$NO_TLS" = 0 ]; then
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: install Caddy and reverse_proxy https://$DOMAIN -> 127.0.0.1:$CORE_PORT"
  else
    install_caddy
    SITE=$(write_caddy_site "$DOMAIN" "" "")
    apply_caddyfile "$DOMAIN" "$SITE"
  fi
  EXTERNAL_URL="https://$DOMAIN"
  TLS_MODE="domain-https"
elif [ "$TUNNEL" != "none" ]; then
  if [ "$TUNNEL" = "tailscale" ]; then
    if [ "$DRY_RUN" = 1 ]; then
      say "DRY: install Tailscale and funnel 443 -> http://127.0.0.1:$CORE_PORT"
      EXTERNAL_URL="${PUBLIC_URL:-https://anywhereai.your-tailnet.ts.net}"
    else
      command -v tailscale >/dev/null 2>&1 || curl -fsSL https://tailscale.com/install.sh | sh
      if [ -n "${TAILSCALE_AUTHKEY:-}" ]; then
        tailscale up --authkey "$TAILSCALE_AUTHKEY" --hostname anywhereai
      else
        tailscale status >/dev/null 2>&1 || tailscale up --hostname anywhereai
      fi
      # Serve Web + API via loopback Caddy :8788 if web build exists, else proxy Core directly
      TS_TARGET="http://127.0.0.1:${CORE_PORT}"
      if [ -d "$ROOT/current/web" ]; then
        install_caddy || true
        if command -v caddy >/dev/null 2>&1; then
          TS_SITE=$(write_caddy_site "http://127.0.0.1:8788" "" "")
          apply_caddyfile "http://127.0.0.1:8788" "$TS_SITE" || true
          TS_TARGET="http://127.0.0.1:8788"
        fi
      fi
      tailscale funnel --bg 443 "$TS_TARGET" || tailscale serve --bg 443 "$TS_TARGET"
      if [ -z "$PUBLIC_URL" ]; then
        TS_DNS=$(tailscale status --json 2>/dev/null | "$NODE_BIN" -e 'try{const s=JSON.parse(require("fs").readFileSync(0,"utf8"));const n=(s.Self&&s.Self.DNSName)||"";process.stdout.write(n.replace(/\.$/,""))}catch{}' || true)
        [ -n "$TS_DNS" ] && PUBLIC_URL="https://$TS_DNS"
      fi
      [ -n "$PUBLIC_URL" ] || die "could not auto-detect Tailscale URL; re-run with --public-url https://<host>.ts.net"
      EXTERNAL_URL="$PUBLIC_URL"
    fi
    TLS_MODE="tunnel-tailscale"
  else
    [ -n "$PUBLIC_URL" ] || die "--public-url is required with --tunnel cloudflare"
    if [ "$DRY_RUN" = 1 ]; then
      say "DRY: install cloudflared with CLOUDFLARE_TUNNEL_TOKEN and route to 127.0.0.1:$CORE_PORT"
    else
      if ! command -v cloudflared >/dev/null 2>&1; then
        download_url "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$DEB_ARCH" /usr/local/bin/cloudflared
        chmod +x /usr/local/bin/cloudflared
      fi
      [ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ] || die "CLOUDFLARE_TUNNEL_TOKEN is required for --tunnel cloudflare"
      cloudflared service install "$CLOUDFLARE_TUNNEL_TOKEN"
    fi
    EXTERNAL_URL="$PUBLIC_URL"
    TLS_MODE="tunnel-cloudflare"
  fi
elif [ "$INTRANET_MODE" = 1 ]; then
  ensure_core_bind_all
  HOST_ADDR="${ADVERTISE_HOST:-$(detect_local_ip)}"
  EXTERNAL_URL="http://${HOST_ADDR}:${CORE_PORT}"
  TLS_MODE="intranet-http"
  IS_INTRANET="true"
  say "intranet direct HTTP ready: $EXTERNAL_URL (listening on 0.0.0.0:$CORE_PORT; no SSH tunnel or VPN used)"
elif [ "$NO_TLS" = 1 ]; then
  if [ "$LAN_BIND" = 1 ]; then
    HOST_ADDR="${ADVERTISE_HOST:-$(detect_local_ip)}"
  else
    HOST_ADDR="${ADVERTISE_HOST:-$(detect_public_ip)}"
  fi
  EXTERNAL_URL="http://${HOST_ADDR:-127.0.0.1}:${CORE_PORT}"
  TLS_MODE="http-no-tls"
  say "no TLS: connection card uses $EXTERNAL_URL (direct HTTP; mobile apps require trusted HTTPS)"
else
  # Default no-domain path: attempt automatic Let's Encrypt shortlived IP HTTPS (or auto-switch to intranet HTTP if private)
  DETECTED_IP=$(detect_public_ip)
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: detect public IP ($DETECTED_IP), issue Let's Encrypt shortlived IP cert via acme.sh + Caddy + 6h renewal"
    EXTERNAL_URL="https://$DETECTED_IP"
    TLS_MODE="ip-https"
  elif ! is_public_ipv4 "$DETECTED_IP"; then
    # Private / intranet host (no public IPv4): auto-configure direct intranet HTTP with zero tunnels/VPN
    ensure_core_bind_all
    HOST_ADDR="${ADVERTISE_HOST:-$(detect_local_ip)}"
    EXTERNAL_URL="http://${HOST_ADDR}:${CORE_PORT}"
    TLS_MODE="intranet-http"
    IS_INTRANET="true"
    say "private/intranet network detected (no public IPv4); configured direct intranet HTTP at $EXTERNAL_URL (0.0.0.0:$CORE_PORT, no SSH tunnel or VPN)"
  elif setup_ip_shortlived_https "$DETECTED_IP"; then
    EXTERNAL_URL="https://$DETECTED_IP"
    TLS_MODE="ip-https"
    say "public IP HTTPS ready: $EXTERNAL_URL (auto-renews every 6 hours)"
  else
    LOCAL_IP=$(detect_local_ip)
    if [ "$CONTAINER_TYPE" != "none" ] && ! is_public_ipv4 "$LOCAL_IP"; then
      # Container behind corporate/NAT egress where 80/443 don't route back: switch cleanly to direct intranet HTTP
      ensure_core_bind_all
      HOST_ADDR="${ADVERTISE_HOST:-$LOCAL_IP}"
      EXTERNAL_URL="http://${HOST_ADDR}:${CORE_PORT}"
      TLS_MODE="intranet-http"
      IS_INTRANET="true"
      TLS_WARNING="intranet_or_container_no_public_https"
      say "container behind NAT/intranet detected; switched to direct intranet HTTP at $EXTERNAL_URL (0.0.0.0:$CORE_PORT, no SSH tunnel or VPN)"
    else
      EXTERNAL_URL="http://${DETECTED_IP:-127.0.0.1}:${CORE_PORT}"
      TLS_MODE="http-local-only"
      TLS_WARNING="ip_https_unavailable_ports_80_443_or_private_ip"
      say "WARNING: could not issue public IP HTTPS certificate for $DETECTED_IP (ports 80/443 may be blocked or IP is private)."
      say "To enable phone HTTPS access: open TCP 80 & 443 and re-run, OR run with --tunnel tailscale (on personal hosts)."
    fi
  fi
fi

# Keep AA_ADVERTISE_URL in sync so `anywhereai-code` always knows the resolved address;
# keep AA_PUBLIC_URL strictly for https:// origins so OAuth callbacks work cleanly.
if [ "$DRY_RUN" = 0 ] && [ -n "$EXTERNAL_URL" ]; then
  upsert_env "$ENV_FILE" "AA_ADVERTISE_URL" "$EXTERNAL_URL"
  if [[ "$EXTERNAL_URL" == https://* ]]; then
    upsert_env "$ENV_FILE" "AA_PUBLIC_URL" "$EXTERNAL_URL"
    svc_restart anywhereai-core
    wait_health || die "core failed to restart after updating AA_PUBLIC_URL"
  fi
fi

# ── 7b. Install permanent `anywhereai-code` CLI (works on both systemd and supervisor) ──────────────────────
install_code_cli() {
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: install $ROOT/bin/anywhereai-code and symlink /usr/local/bin/anywhereai-code"
    return 0
  fi
  install -d -m 0755 "$ROOT/bin" /usr/local/bin
  {
    printf '#!/usr/bin/env bash\n'
    printf 'set -euo pipefail\n'
    printf 'ROOT=%q\n' "$ROOT"
    printf 'ENV_FILE=%q\n' "$ENV_FILE"
    printf 'DEFAULT_NODE_BIN=%q\n' "$NODE_BIN"
    cat <<'CODEEOF'
usage() {
  cat <<'HELP'
Usage: sudo anywhereai-code [desktop|mobile|both|token] [options]

Mint a fresh one-time connection code or client access token anytime after install
(never prints or exposes AA_ADMIN_TOKEN).

Modes:
  both     (default) Mint both a desktop connection code and a mobile connection code
  desktop  Mint a one-time desktop connection code + deep link
  mobile   Mint a one-time mobile connection code (+ terminal QR if qrencode is installed)
  token    Mint a fresh long-lived client token (for "URL + Token" manual connection)

Options:
  --ttl <seconds>   Code expiry in seconds (60..86400, default: 3600)
  --label <name>    Label recorded for this code or token (default: anywhereai-code)
  --url <origin>    Override advertised server URL (e.g. https://ai.example.com)
  --json            Print machine-readable JSON only
  -h, --help        Show this help
HELP
}

MODE="both"
TTL=3600
LABEL="anywhereai-code"
URL_OVERRIDE=""
JSON_OUT=0

if [ $# -gt 0 ]; then
  case "$1" in
    desktop|mobile|both|token) MODE="$1"; shift ;;
    -h|--help) usage; exit 0 ;;
  esac
fi

while [ $# -gt 0 ]; do
  case "$1" in
    --ttl) TTL="${2:?missing value for --ttl}"; shift 2 ;;
    --label) LABEL="${2:?missing value for --label}"; shift 2 ;;
    --url) URL_OVERRIDE="${2:?missing value for --url}"; shift 2 ;;
    --json) JSON_OUT=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$TTL" in
  ''|*[!0-9]*) echo "Invalid --ttl: $TTL (must be integer 60..86400)" >&2; exit 2 ;;
esac
if [ "$TTL" -lt 60 ] || [ "$TTL" -gt 86400 ]; then
  echo "Invalid --ttl: $TTL (must be between 60 and 86400)" >&2
  exit 2
fi

if [ ! -f "$ENV_FILE" ]; then
  echo "AnywhereAI server config not found at $ENV_FILE." >&2
  exit 1
fi
if [ ! -r "$ENV_FILE" ]; then
  echo "Permission denied reading $ENV_FILE. Run with sudo: sudo anywhereai-code $MODE" >&2
  exit 1
fi

NODE_BIN=""
for cand in "$DEFAULT_NODE_BIN" "$ROOT/node/bin/node" "$(command -v node 2>/dev/null || true)"; do
  if [ -n "$cand" ] && [ -x "$cand" ]; then
    NODE_BIN="$cand"
    break
  fi
done
if [ -z "$NODE_BIN" ]; then
  echo "Node.js runtime not found (checked $DEFAULT_NODE_BIN and PATH)." >&2
  exit 1
fi

LOCAL_IP=$(hostname -I 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i !~ /^127\./ && $i ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) {print $i; exit}}' || true)

AA_ENV_FILE="$ENV_FILE" \
AA_CODE_MODE="$MODE" \
AA_CODE_TTL="$TTL" \
AA_CODE_LABEL="$LABEL" \
AA_CODE_URL_OVERRIDE="$URL_OVERRIDE" \
AA_CODE_JSON="$JSON_OUT" \
AA_CODE_LOCAL_IP="${LOCAL_IP:-127.0.0.1}" \
"$NODE_BIN" -e '
const fs = require("node:fs");
const http = require("node:http");

function readEnv(file) {
  const out = {};
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

function postJson(port, path, body, bearer) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const headers = {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
    };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    const req = http.request(
      { host: "127.0.0.1", port, path, method: "POST", headers, timeout: 10000 },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let parsed = null;
          try { parsed = JSON.parse(data); } catch {}
          if (res.statusCode >= 200 && res.statusCode < 300 && parsed) {
            resolve(parsed);
          } else {
            const msg = parsed?.error?.message || parsed?.error?.code || data.slice(0, 200) || `HTTP ${res.statusCode}`;
            reject(new Error(`Core API ${path} failed (${res.statusCode}): ${msg}`));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`Core API ${path} timed out on 127.0.0.1:${port}`)));
    req.on("error", (err) => reject(new Error(`Cannot reach AnywhereAI Core on 127.0.0.1:${port}: ${err.message}`)));
    req.end(payload);
  });
}

(async () => {
  const env = readEnv(process.env.AA_ENV_FILE);
  const port = Number(env.AA_PORT || "8787");
  const adminToken = env.AA_ADMIN_TOKEN || "";
  if (!adminToken) {
    throw new Error("AA_ADMIN_TOKEN is missing from core.env");
  }
  const mode = process.env.AA_CODE_MODE || "both";
  const ttlSeconds = Number(process.env.AA_CODE_TTL || "3600");
  const label = process.env.AA_CODE_LABEL || "anywhereai-code";
  const jsonOut = process.env.AA_CODE_JSON === "1";
  const url = (
    process.env.AA_CODE_URL_OVERRIDE ||
    env.AA_PUBLIC_URL ||
    env.AA_ADVERTISE_URL ||
    `http://${process.env.AA_CODE_LOCAL_IP || "127.0.0.1"}:${port}`
  ).replace(/\/+$/, "");

  const out = { ok: true, mode, url, ttlSeconds };

  if (mode === "desktop" || mode === "both") {
    const r = await postJson(port, "/api/v1/pairing", { role: "device", scope: "full", ttlSeconds, label }, adminToken);
    if (!r.pairingCode) throw new Error("Server returned empty desktop pairingCode");
    out.deviceCode = r.pairingCode;
    out.desktopPairString = `${url}|${r.pairingCode}`;
    out.deepLink = `anywhereai://connect?url=${encodeURIComponent(url)}&code=${encodeURIComponent(r.pairingCode)}`;
  }

  if (mode === "mobile" || mode === "both") {
    const r = await postJson(port, "/api/v1/pairing", { role: "client", scope: "full", ttlSeconds, label }, adminToken);
    if (!r.pairingCode) throw new Error("Server returned empty mobile pairingCode");
    out.clientCode = r.pairingCode;
    out.mobilePairString = `${url}|${r.pairingCode}`;
  }

  if (mode === "token") {
    const r = await postJson(port, "/api/v1/pairing", { role: "client", scope: "full", ttlSeconds: 300, label }, adminToken);
    if (!r.pairingCode) throw new Error("Server returned empty client pairingCode");
    const joined = await postJson(port, "/api/v1/join", {
      code: r.pairingCode,
      deviceName: label,
      platform: "web",
      appVersion: "0.1.0",
    });
    if (!joined.deviceToken) throw new Error("Server returned empty clientToken");
    out.clientToken = joined.deviceToken;
    out.deviceId = joined.deviceId || "";
    delete out.ttlSeconds;
  }

  if (jsonOut) {
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }

  const ttlDesc = ttlSeconds >= 3600 ? `${Math.round(ttlSeconds / 3600)} 小时` : `${ttlSeconds} 秒`;
  console.log("");
  console.log("============================================================");
  console.log(` AnywhereAI 连接凭证 · ${url}`);
  if (out.desktopPairString) {
    console.log("");
    console.log(` 电脑连接码 (${ttlDesc}内有效，一次性):`);
    console.log(`   ${out.desktopPairString}`);
    console.log(` 电脑一键拉起链接:`);
    console.log(`   ${out.deepLink}`);
  }
  if (out.mobilePairString) {
    console.log("");
    console.log(` 手机连接码 (${ttlDesc}内有效，一次性):`);
    console.log(`   ${out.mobilePairString}`);
  }
  if (out.clientToken) {
    console.log("");
    console.log(" 长期客户端访问令牌（用于「地址 + 令牌」方式，请妥善保管）:");
    console.log(`   地址: ${url}`);
    console.log(`   令牌: ${out.clientToken}`);
  }
  console.log("============================================================");
  if (out.mobilePairString) {
    try {
      const { execFileSync } = require("node:child_process");
      console.log("\n手机扫码（客户端连接码）:");
      execFileSync("qrencode", ["-t", "ANSIUTF8", out.mobilePairString], { stdio: "inherit" });
    } catch {}
  }
})().catch((err) => {
  console.error("anywhereai-code error:", err.message || String(err));
  process.exit(1);
});
'
CODEEOF
  } > "$ROOT/bin/anywhereai-code"
  chmod 0755 "$ROOT/bin/anywhereai-code"
  ln -sfn "$ROOT/bin/anywhereai-code" /usr/local/bin/anywhereai-code
}

install_code_cli

# ── 8. Connection codes, Deep Link & Connection Card ─────────────────────────────────────────────────────────
mkcode() {
  api -X POST "http://127.0.0.1:${CORE_PORT}/api/v1/pairing" \
    -d "{\"role\":\"$1\",\"scope\":\"full\",\"ttlSeconds\":$CODE_TTL,\"label\":\"install card\"}" \
    | "$NODE_BIN" -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(d.pairingCode||"")'
}
DEVICE_CODE=""; CLIENT_CODE=""
if [ "$DRY_RUN" = 0 ]; then
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    systemctl is-active --quiet anywhereai-chief || { dump_chief_logs; die "anywhereai-chief is no longer active after network/TLS setup"; }
  else
    [ -s "$RUN_DIR/chief.sup.pid" ] && kill -0 "$(cat "$RUN_DIR/chief.sup.pid" 2>/dev/null)" 2>/dev/null || { dump_chief_logs; die "anywhereai-chief supervisor is no longer active after network/TLS setup"; }
  fi
  DEVICE_CODE=$(mkcode device)
  CLIENT_CODE=$(mkcode client)
  [ -n "$DEVICE_CODE" ] || die "failed to create the device connection code"
  [ -n "$CLIENT_CODE" ] || die "failed to create the client connection code"
fi

URL_ENCODED=$("${NODE_BIN:-node}" -e 'process.stdout.write(encodeURIComponent(process.argv[1]||""))' "$EXTERNAL_URL" 2>/dev/null || printf '%s' "$EXTERNAL_URL")
DEEP_LINK="anywhereai://connect?url=${URL_ENCODED}&code=${DEVICE_CODE}"

MANAGE_CMD="systemctl status anywhereai-core anywhereai-chief"
LOG_HINT="journalctl -u anywhereai-core -n 60"
NOTICES_LIST=()
if [ "$SERVICE_MANAGER" != "systemd" ]; then
  MANAGE_CMD="$ROOT/bin/anywhereai-ctl status"
  LOG_HINT="$LOG_DIR/core.log"
  if [ "$CONTAINER_TYPE" != "none" ]; then
    NOTICES_LIST+=("container_supervisor_mode")
  else
    NOTICES_LIST+=("non_systemd_supervisor_mode")
  fi
fi
if [ "$IS_INTRANET" = "true" ]; then
  NOTICES_LIST+=("intranet_direct_http_mode")
fi
NOTICES_CSV=$(IFS=,; echo "${NOTICES_LIST[*]:-}")

print_json() {
  local u=${EXTERNAL_URL:-"http://127.0.0.1:${CORE_PORT}"}
  "${NODE_BIN:-node}" -e '
    const notices = (process.argv[17] || "").split(",").filter(Boolean);
    const out = {
      ok: true,
      url: process.argv[1],
      deviceCode: process.argv[2],
      clientCode: process.argv[3],
      deepLink: process.argv[4],
      tlsMode: process.argv[5],
      ...(process.argv[6] ? { tlsWarning: process.argv[6] } : {}),
      chiefInstalled: process.argv[7] === "true",
      chiefStatus: process.argv[18] || "unknown",
      dataDir: process.argv[8],
      installRoot: process.argv[9],
      serviceManager: process.argv[10],
      containerType: process.argv[11],
      isIntranet: process.argv[12] === "true",
      listenHost: process.argv[13],
      listenPort: Number(process.argv[14] || "8787"),
      manageCommand: process.argv[15],
      logPath: process.argv[16],
      codeCommand: "sudo anywhereai-code",
      ...(notices.length ? { notices } : {}),
    };
    process.stdout.write(JSON.stringify(out) + "\n");
  ' "$u" "$DEVICE_CODE" "$CLIENT_CODE" "$DEEP_LINK" "$TLS_MODE" "$TLS_WARNING" "$CHIEF_INSTALLED" "$DATA_DIR" "$ROOT" \
    "$SERVICE_MANAGER" "$CONTAINER_TYPE" "$IS_INTRANET" "$CORE_HOST" "$CORE_PORT" "$MANAGE_CMD" "$LOG_HINT" "$NOTICES_CSV" "$CHIEF_STATUS"
}

print_card() {
  local u=${EXTERNAL_URL:-"http://127.0.0.1:${CORE_PORT}"}
  cat <<CARD

============================================================
 AnywhereAI 服务器已就绪 (TLS: $TLS_MODE · 托管: $SERVICE_MANAGER · Chief: $CHIEF_STATUS)
 地址: $u

 电脑连接码: $DEVICE_CODE   （$( [ "$CODE_TTL" -ge 3600 ] && echo "$((CODE_TTL/3600)) 小时" || echo "$CODE_TTL 秒" )内有效，用一次）
 手机连接码: $CLIENT_CODE

 1) 打开桌面/手机客户端 →「连接已有服务器」→ 粘贴下面任意一行:
    电脑: $u|$DEVICE_CODE
    手机: $u|$CLIENT_CODE

 2) 电脑端一键拉起配对链接:
    $DEEP_LINK

 3) 随时重新获取连接码或客户端令牌:
    sudo anywhereai-code              # 重新签发电脑 + 手机连接码
    sudo anywhereai-code mobile       # 仅签发手机连接码（含扫码）
    sudo anywhereai-code token        # 签发长期访问令牌（地址 + 令牌方式）

 4) 管理命令:
    $MANAGE_CMD
    日志位置: $LOG_HINT
    安装目录: $ROOT   数据目录: $DATA_DIR
============================================================
CARD
  if [ "$SERVICE_MANAGER" != "systemd" ]; then
    cat <<SUPWARN
[环境告知 · 容器 / 无 systemd 托管模式]
  • 检测到当前环境无运行中的 systemd（环境类型: ${CONTAINER_TYPE}），已自动改用轻量后台守护进程托管 core / chief。
  • 常用管理命令: ${ROOT}/bin/anywhereai-ctl {status|restart|stop|logs}
  • 注意: 若容器被重启或重建，后台进程不会自动恢复，需重新执行一次 ${ROOT}/bin/anywhereai-ctl start。
SUPWARN
  fi
  if [ "$IS_INTRANET" = "true" ]; then
    cat <<NETWARN
[环境告知 · 内网直连模式]
  • 已自动采用纯内网 HTTP/WebSocket 直连（监听 ${CORE_HOST}:${CORE_PORT}），未启用 SSH 端口转发（ssh -L/-D/-R）或任何 VPN/穿透隧道。
  • 如客户端无法直连 ${u}，请确认内网防火墙/平台是否放行端口 ${CORE_PORT}（可用 --port <允许端口> 重跑本脚本切换端口）。
  • 手机 App 远程接入需受信任 HTTPS；内网直连模式主要供同内网桌面客户端使用。
NETWARN
  elif [ -n "$TLS_WARNING" ]; then
    cat <<WARN
[提示] 未能自动签发公网 IP HTTPS 证书（可能是安全组未放行 80/443 或为内网/国内未备案主机）。
  • 海外/开放 80·443 的公网主机：放行 TCP 80 与 443 后重新运行本脚本即可自动升级为 HTTPS。
  • 个人无公网 IP 或国内未备案主机：执行下方命令用 Tailscale 一键开启手机 HTTPS 访问：
    sudo bash ${0} --tunnel tailscale
WARN
  fi
  if command -v qrencode >/dev/null 2>&1; then
    printf '\n手机扫码（客户端连接码）:\n'
    qrencode -t ANSIUTF8 "$u|$CLIENT_CODE" || true
  fi
}

if [ "$PRINT_JSON" = 1 ]; then print_json; else print_card; fi
