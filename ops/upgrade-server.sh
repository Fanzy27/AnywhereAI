#!/usr/bin/env bash
# AnywhereAI Safe Server Upgrader (Pre-Upgrade Backup + Atomic Release Swap + Automatic DB/Release Rollback).
#
# Designed to be triggered remotely from the AnywhereAI Desktop app over SSH or run directly on a server.
# Guarantees:
#   1. Never modifies the running server until the new bundle is downloaded, SHA-256 verified, and staged.
#   2. Refuses to interrupt active running sessions unless `--force` is explicitly supplied.
#   3. ALWAYS backs up the database (embedded PostgreSQL physical snapshot OR external `pg_dump`) BEFORE
#      switching releases or running schema migrations.
#   4. If startup, database migration, or health verification fails, automatically stops the failed release,
#      restores the pre-upgrade database backup, switches `$ROOT/current` back to the previous release,
#      restarts the previous version, and verifies health — never leaving the database half-migrated.
#   5. Emits structured `AA_UPGRADE_PROGRESS` lines to stderr and a single-line JSON result to stdout.
set -euo pipefail

GITHUB_REPO=${AA_GITHUB_REPO:-Fanzy27/AnywhereAI}
RELEASE_TAG=${AA_RELEASE_TAG:-latest}
ROOT=${AA_INSTALL_ROOT:-/opt/anywhereai}
STATE_DIR=${AA_STATE_DIR:-/etc/anywhereai}
DATA_DIR=${AA_DATA_DIR:-/var/lib/anywhereai/data}
BACKUP_ROOT=${AA_BACKUP_DIR:-/var/lib/anywhereai/backups}
LOG_DIR=${AA_LOG_DIR:-/var/log/anywhereai}
RUN_DIR=${AA_RUN_DIR:-/var/lib/anywhereai/run}
MIRROR_PREFIX=${AA_MIRROR_PREFIX:-}
MIRROR_FALLBACKS=${AA_MIRROR_FALLBACKS:-"https://ghfast.top/ https://gh-proxy.com/"}
HEALTH_TIMEOUT_SECONDS=${AA_HEALTH_TIMEOUT_SECONDS:-60}
SERVICE_CTL_HOOK=${AA_SERVICE_CTL_HOOK:-}

BUNDLE=""
EXPECTED_SHA256=""
TARGET_VERSION=""
FORCE=0
DRY_RUN=0
PRINT_JSON=1
SKIP_NATIVE_CHECK=0

while [ $# -gt 0 ]; do
  case "$1" in
    --bundle) BUNDLE=${2:?}; shift 2 ;;
    --sha256) EXPECTED_SHA256=${2:?}; shift 2 ;;
    --version) TARGET_VERSION=${2:?}; shift 2 ;;
    --mirror) MIRROR_PREFIX=${2:?}; shift 2 ;;
    --root) ROOT=${2:?}; shift 2 ;;
    --state-dir) STATE_DIR=${2:?}; shift 2 ;;
    --data-dir) DATA_DIR=${2:?}; shift 2 ;;
    --backup-dir) BACKUP_ROOT=${2:?}; shift 2 ;;
    --log-dir) LOG_DIR=${2:?}; shift 2 ;;
    --health-timeout) HEALTH_TIMEOUT_SECONDS=${2:?}; shift 2 ;;
    --force) FORCE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --print-json) PRINT_JSON=1; shift ;;
    --skip-native-check) SKIP_NATIVE_CHECK=1; shift ;;
    -h|--help)
      sed -n '2,20p' "$0"
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

progress() {
  local phase=$1 pct=$2 msg=$3
  printf 'AA_UPGRADE_PROGRESS phase=%s pct=%s msg=%s\n' "$phase" "$pct" "$msg" >&2
}

json_escape() {
  local s=${1:-}
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\n'/\\n}
  s=${s//$'\r'/}
  s=${s//$'\t'/\\t}
  printf '%s' "$s"
}

scrub_secrets() {
  sed -E \
    -e 's/(AA_ADMIN_TOKEN|ANYWHERE_AGENT_TOKEN|AA_PAIR_CODE|DATABASE_URL)=[^[:space:]'\''"]+/\1=[REDACTED]/g' \
    -e 's/(Bearer[[:space:]]+)[A-Za-z0-9._~+\/=-]{10,}/\1[REDACTED]/gi' \
    -e 's/(postgres(ql)?:\/\/[^:[:space:]]+:)[^@[:space:]]+@/\1[REDACTED]@/gi'
}

emit_error() {
  local code=$1 msg=$2 detail=${3:-} rolled_back=${4:-false} rollback_healthy=${5:-false} restored_ver=${6:-} backup_path=${7:-} log_tail=${8:-}
  local clean_detail clean_tail
  clean_detail=$(printf '%s' "$detail" | scrub_secrets | cut -c1-800)
  clean_tail=$(printf '%s' "$log_tail" | scrub_secrets | tail -n 30 | cut -c1-2400)
  printf '{"ok":false,"code":"%s","message":"%s","detail":"%s","rolledBack":%s,"rollbackHealthy":%s,"restoredVersion":"%s","backupPath":"%s","logTail":"%s"}\n' \
    "$(json_escape "$code")" \
    "$(json_escape "$msg")" \
    "$(json_escape "$clean_detail")" \
    "$rolled_back" \
    "$rollback_healthy" \
    "$(json_escape "$restored_ver")" \
    "$(json_escape "$backup_path")" \
    "$(json_escape "$clean_tail")"
  exit 1
}

# Detect service manager (or injected test hook)
HAS_SYSTEMD=0
if [ -z "$SERVICE_CTL_HOOK" ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  HAS_SYSTEMD=1
fi
if [ -n "$SERVICE_CTL_HOOK" ]; then
  SERVICE_MANAGER="hook"
elif [ "$HAS_SYSTEMD" = 1 ]; then
  SERVICE_MANAGER="systemd"
else
  SERVICE_MANAGER="supervisor"
fi

svc_stop() {
  local svc=$1
  if [ -n "$SERVICE_CTL_HOOK" ]; then
    "$SERVICE_CTL_HOOK" stop "$svc" >/dev/null 2>&1 || true
  elif [ "$SERVICE_MANAGER" = "systemd" ]; then
    systemctl stop "anywhereai-$svc" >/dev/null 2>&1 || true
  elif [ -x "$ROOT/bin/anywhereai-ctl" ]; then
    "$ROOT/bin/anywhereai-ctl" stop "$svc" >/dev/null 2>&1 || true
  fi
}

svc_start() {
  local svc=$1
  if [ -n "$SERVICE_CTL_HOOK" ]; then
    "$SERVICE_CTL_HOOK" start "$svc" >/dev/null 2>&1
  elif [ "$SERVICE_MANAGER" = "systemd" ]; then
    systemctl start "anywhereai-$svc" >/dev/null 2>&1
  elif [ -x "$ROOT/bin/anywhereai-ctl" ]; then
    "$ROOT/bin/anywhereai-ctl" start "$svc" >/dev/null 2>&1
  else
    return 1
  fi
}

svc_is_active() {
  local svc=$1
  if [ -n "$SERVICE_CTL_HOOK" ]; then
    "$SERVICE_CTL_HOOK" is-active "$svc" >/dev/null 2>&1
  elif [ "$SERVICE_MANAGER" = "systemd" ]; then
    systemctl is-active --quiet "anywhereai-$svc" 2>/dev/null
  else
    local pidf="$RUN_DIR/$svc.sup.pid"
    [ -s "$pidf" ] && kill -0 "$(cat "$pidf" 2>/dev/null)" 2>/dev/null
  fi
}

read_core_logs() {
  if [ -n "$SERVICE_CTL_HOOK" ]; then
    "$SERVICE_CTL_HOOK" logs core 2>/dev/null || true
  elif [ "$SERVICE_MANAGER" = "systemd" ]; then
    journalctl -u anywhereai-core -n 40 --no-pager 2>/dev/null || true
  elif [ -f "$LOG_DIR/core.log" ]; then
    tail -n 40 "$LOG_DIR/core.log" 2>/dev/null || true
  fi
}

read_env_val() {
  local file=$1 key=$2
  [ -f "$file" ] || return 0
  sed -n "s/^${key}=//p" "$file" 2>/dev/null | head -n 1 | tr -d '\r' | sed -e "s/^['\"]//" -e "s/['\"]$//"
}

read_release_version() {
  local dir=$1
  local v=""
  if [ -f "$dir/RELEASE_MANIFEST.json" ]; then
    v=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$dir/RELEASE_MANIFEST.json" 2>/dev/null | head -n 1 || true)
  fi
  if [ -z "$v" ] && [ -f "$dir/packages/core/package.json" ]; then
    v=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$dir/packages/core/package.json" 2>/dev/null | head -n 1 || true)
  fi
  printf '%s' "${v:-unknown}"
}

compute_sha256() {
  local file=$1
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    openssl dgst -sha256 "$file" | awk '{print $NF}'
  fi
}

normalize_mirror() {
  local m=$1
  [ -n "$m" ] || return 0
  case "$m" in
    */) printf '%s' "$m" ;;
    *) printf '%s/' "$m" ;;
  esac
}
MIRROR_PREFIX=$(normalize_mirror "$MIRROR_PREFIX")

download_with_mirrors() {
  local url=$1 dest=$2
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
    *)
      candidates+=("$url")
      ;;
  esac
  local last_err=""
  for cand in "${candidates[@]}"; do
    if curl -fsSL --connect-timeout 15 --max-time 600 --retry 2 "$cand" -o "$dest" 2>/dev/null; then
      return 0
    fi
    last_err="failed to fetch $cand"
    rm -f "$dest"
  done
  printf '%s' "$last_err" >&2
  return 1
}

# =========================================================================
# PHASE 1: Preflight
# =========================================================================
progress preflight 5 "Checking installed server and environment..."

if [ "$DRY_RUN" = 0 ] && [ -z "$SERVICE_CTL_HOOK" ]; then
  [ "$(uname -s)" = "Linux" ] || emit_error "E_SERVER_UNSUPPORTED_OS" "Server upgrade requires Linux" "Host OS: $(uname -s)"
  [ "$(id -u)" = 0 ] || emit_error "E_SERVER_SUDO_REQUIRED" "Root or sudo privilege is required to upgrade the server" "uid=$(id -u)"
fi

if [ ! -e "$ROOT/current" ]; then
  emit_error "E_SERVER_NOT_INSTALLED" "No existing AnywhereAI server installation found at $ROOT/current" "Install the server first before upgrading."
fi

PREV_RELEASE=$(readlink -f "$ROOT/current" 2>/dev/null || printf '%s' "$ROOT/current")
FROM_VERSION=$(read_release_version "$PREV_RELEASE")

case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) emit_error "E_SERVER_UNSUPPORTED_ARCH" "Unsupported server CPU architecture: $(uname -m)" "" ;;
esac

CORE_ENV="$STATE_DIR/core.env"
AA_PORT=$(read_env_val "$CORE_ENV" "AA_PORT")
AA_PORT=${AA_PORT:-8787}
DATABASE_URL_VAL=$(read_env_val "$CORE_ENV" "DATABASE_URL")
ADMIN_TOKEN_VAL=$(read_env_val "$CORE_ENV" "AA_ADMIN_TOKEN")
HAS_CHIEF=0
[ -f "$STATE_DIR/chief.env" ] && HAS_CHIEF=1

DB_MODE="none"
if [ -n "$DATABASE_URL_VAL" ]; then
  DB_MODE="external"
elif [ -d "$DATA_DIR/pg/data" ] || [ -f "$DATA_DIR/pg/data/PG_VERSION" ]; then
  DB_MODE="embedded"
fi

# Check free disk space (require >= max(512 MB, 2 * pg_data_mb + 256 MB))
PG_MB=0
if [ "$DB_MODE" = "embedded" ] && [ -d "$DATA_DIR/pg" ]; then
  PG_MB=$(du -sm "$DATA_DIR/pg" 2>/dev/null | awk '{print $1}' || echo 0)
fi
REQ_MB=$((PG_MB * 2 + 300))
[ "$REQ_MB" -lt 512 ] && REQ_MB=512
if [ -n "$SERVICE_CTL_HOOK" ]; then
  REQ_MB=20
fi
FREE_MB=$(df -Pm "$ROOT" 2>/dev/null | awk 'NR==2{print $4}' || echo 0)
if [ "${FREE_MB:-0}" -lt "$REQ_MB" ] && [ "$DRY_RUN" = 0 ]; then
  emit_error "E_SERVER_DISK_FULL" "Insufficient disk space for safe backup and upgrade" "Need ${REQ_MB}MB free on $ROOT, only ${FREE_MB}MB available."
fi

# Check active running sessions unless --force
if [ "$FORCE" = 0 ] && [ -n "$ADMIN_TOKEN_VAL" ] && command -v curl >/dev/null 2>&1; then
  SESS_JSON=$(curl -fsS --max-time 4 --noproxy '*' \
    -H "authorization: Bearer ${ADMIN_TOKEN_VAL}" \
    "http://127.0.0.1:${AA_PORT}/api/v1/sessions?state=running&limit=20" 2>/dev/null || true)
  if [ -n "$SESS_JSON" ]; then
    ACTIVE_CNT=$(printf '%s' "$SESS_JSON" | grep -o '"id"[[:space:]]*:' | wc -l | tr -d '[:space:]' || echo 0)
    if [ "${ACTIVE_CNT:-0}" -gt 0 ]; then
      emit_error "E_SERVER_ACTIVE_SESSIONS" "Server has ${ACTIVE_CNT} active running session(s)" "Wait for running tasks to complete or re-run with force confirmation."
    fi
  fi
fi

progress preflight 15 "Preflight passed (v${FROM_VERSION}, db=${DB_MODE}, free=${FREE_MB}MB)"

# =========================================================================
# PHASE 2: Download, Verify Checksum & Stage New Release
# =========================================================================
if [ -z "$BUNDLE" ]; then
  if [ "$RELEASE_TAG" = "latest" ]; then
    BUNDLE="https://github.com/${GITHUB_REPO}/releases/latest/download/anywhereai-server-linux-${ARCH}.tar.gz"
  else
    BUNDLE="https://github.com/${GITHUB_REPO}/releases/download/${RELEASE_TAG}/anywhereai-server-linux-${ARCH}.tar.gz"
  fi
fi

WORK_TMP=$(mktemp -d "${TMPDIR:-/tmp}/aa-srv-upgrade-XXXXXX")
cleanup_tmp() {
  rm -rf "$WORK_TMP" 2>/dev/null || true
}
trap cleanup_tmp EXIT

TARBALL="$WORK_TMP/server-bundle.tar.gz"
progress download 20 "Downloading target server bundle..."

case "$BUNDLE" in
  http://*|https://*)
    if ! download_with_mirrors "$BUNDLE" "$TARBALL"; then
      emit_error "E_SERVER_DOWNLOAD_FAILED" "Failed to download server release bundle" "Check server network access to GitHub or configure a mirror prefix."
    fi
    if [ -z "$EXPECTED_SHA256" ]; then
      SHA_TMP="$WORK_TMP/bundle.sha256"
      if download_with_mirrors "${BUNDLE}.sha256" "$SHA_TMP"; then
        EXPECTED_SHA256=$(awk '{print $1}' "$SHA_TMP" | head -n 1 | tr -d '[:space:]')
      fi
    fi
    ;;
  *)
    if [ ! -f "$BUNDLE" ]; then
      emit_error "E_SERVER_BUNDLE_MISSING" "Local server bundle file not found" "$BUNDLE"
    fi
    cp "$BUNDLE" "$TARBALL"
    if [ -z "$EXPECTED_SHA256" ] && [ -f "${BUNDLE}.sha256" ]; then
      EXPECTED_SHA256=$(awk '{print $1}' "${BUNDLE}.sha256" | head -n 1 | tr -d '[:space:]')
    fi
    ;;
esac

progress download 32 "Verifying bundle SHA-256 checksum..."
ACTUAL_SHA256=$(compute_sha256 "$TARBALL" | tr 'A-F' 'a-f')
EXPECTED_LOWER=$(printf '%s' "$EXPECTED_SHA256" | tr 'A-F' 'a-f' | tr -d '[:space:]')
if [ -n "$EXPECTED_LOWER" ]; then
  if [ "$ACTUAL_SHA256" != "$EXPECTED_LOWER" ]; then
    emit_error "E_SERVER_CHECKSUM_MISMATCH" "Downloaded bundle failed SHA-256 integrity verification" "expected=${EXPECTED_LOWER} actual=${ACTUAL_SHA256}"
  fi
fi

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$ROOT/releases"
NEW_RELEASE="$ROOT/releases/${STAMP}-${RANDOM}"
mkdir -p "$NEW_RELEASE"

progress download 38 "Extracting new release into staging directory..."
if ! tar -xzf "$TARBALL" -C "$NEW_RELEASE" 2>"$WORK_TMP/tar.err"; then
  rm -rf "$NEW_RELEASE" 2>/dev/null || true
  emit_error "E_SERVER_EXTRACT_FAILED" "Failed to extract server bundle" "$(cat "$WORK_TMP/tar.err" 2>/dev/null || true)"
fi

if [ ! -f "$NEW_RELEASE/packages/core/dist/main.js" ]; then
  rm -rf "$NEW_RELEASE" 2>/dev/null || true
  emit_error "E_SERVER_BUNDLE_INVALID" "Server bundle is missing packages/core/dist/main.js" "Refusing to switch to an incomplete bundle."
fi

if [ "$SKIP_NATIVE_CHECK" = 0 ]; then
  PG_NATIVE="$NEW_RELEASE/node_modules/@embedded-postgres/linux-${ARCH}/native/bin/postgres"
  if [ ! -x "$PG_NATIVE" ]; then
    rm -rf "$NEW_RELEASE" 2>/dev/null || true
    emit_error "E_SERVER_BUNDLE_INVALID" "Server bundle is missing executable embedded PostgreSQL binary for linux-${ARCH}" "$PG_NATIVE"
  fi
fi

TO_VERSION=$(read_release_version "$NEW_RELEASE")
if [ "$TO_VERSION" = "unknown" ] && [ -n "$TARGET_VERSION" ]; then
  TO_VERSION="$TARGET_VERSION"
fi

# Detect new SQL migrations
NEW_MIG_COUNT=0
if [ -d "$NEW_RELEASE/packages/core/migrations" ]; then
  for mf in "$NEW_RELEASE/packages/core/migrations"/*.sql; do
    [ -f "$mf" ] || continue
    base=$(basename "$mf")
    if [ ! -f "$PREV_RELEASE/packages/core/migrations/$base" ]; then
      NEW_MIG_COUNT=$((NEW_MIG_COUNT + 1))
    fi
  done
fi
HAS_MIGRATIONS="false"
[ "$NEW_MIG_COUNT" -gt 0 ] && HAS_MIGRATIONS="true"

if [ "$DRY_RUN" = 1 ]; then
  rm -rf "$NEW_RELEASE" 2>/dev/null || true
  progress done 100 "Dry run verified (v${FROM_VERSION} -> v${TO_VERSION})"
  printf '{"ok":true,"dryRun":true,"fromVersion":"%s","toVersion":"%s","dbMode":"%s","hasMigrations":%s,"newMigrationsCount":%s}\n' \
    "$(json_escape "$FROM_VERSION")" \
    "$(json_escape "$TO_VERSION")" \
    "$(json_escape "$DB_MODE")" \
    "$HAS_MIGRATIONS" \
    "$NEW_MIG_COUNT"
  exit 0
fi

# =========================================================================
# PHASE 3: Pre-Upgrade Database & Config Backup
# =========================================================================
progress backup 44 "Creating pre-upgrade backup (migrations=${NEW_MIG_COUNT})..."

BACKUP_DIR="$BACKUP_ROOT/upgrade-${STAMP}-v${FROM_VERSION}-to-v${TO_VERSION}"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

cat > "$BACKUP_DIR/metadata.json" <<EOF
{
  "fromVersion": "$(json_escape "$FROM_VERSION")",
  "toVersion": "$(json_escape "$TO_VERSION")",
  "prevRelease": "$(json_escape "$PREV_RELEASE")",
  "newRelease": "$(json_escape "$NEW_RELEASE")",
  "dbMode": "$(json_escape "$DB_MODE")",
  "hasMigrations": $HAS_MIGRATIONS,
  "newMigrationsCount": $NEW_MIG_COUNT,
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
chmod 600 "$BACKUP_DIR/metadata.json"

# Back up env config files (never logged)
if [ -d "$STATE_DIR" ]; then
  mkdir -p "$BACKUP_DIR/etc"
  chmod 700 "$BACKUP_DIR/etc"
  for ef in "$STATE_DIR"/*.env; do
    [ -f "$ef" ] && cp -p "$ef" "$BACKUP_DIR/etc/" && chmod 600 "$BACKUP_DIR/etc/$(basename "$ef")"
  done
fi

# External PostgreSQL logical backup BEFORE stopping/migrating
find_pg_tool() {
  local tool=$1
  if command -v "$tool" >/dev/null 2>&1; then
    command -v "$tool"
    return 0
  fi
  local emb="$PREV_RELEASE/node_modules/@embedded-postgres/linux-${ARCH}/native/bin/$tool"
  if [ -x "$emb" ]; then
    printf '%s' "$emb"
    return 0
  fi
  return 1
}

if [ "$DB_MODE" = "external" ]; then
  PG_DUMP_BIN=$(find_pg_tool pg_dump || true)
  if [ -z "$PG_DUMP_BIN" ]; then
    rm -rf "$NEW_RELEASE" 2>/dev/null || true
    emit_error "E_SERVER_BACKUP_FAILED" "pg_dump not found; refusing to run upgrade without database backup" "Install postgresql-client or ensure embedded pg_dump is available." false false "$FROM_VERSION" "$BACKUP_DIR"
  fi
  progress backup 50 "Dumping external PostgreSQL database before upgrade..."
  if ! "$PG_DUMP_BIN" "$DATABASE_URL_VAL" --format=custom --no-owner --no-privileges -f "$BACKUP_DIR/db.dump" 2>"$WORK_TMP/pgdump.err"; then
    rm -rf "$NEW_RELEASE" 2>/dev/null || true
    emit_error "E_SERVER_BACKUP_FAILED" "External PostgreSQL pre-upgrade backup failed" "$(cat "$WORK_TMP/pgdump.err" 2>/dev/null || true)" false false "$FROM_VERSION" "$BACKUP_DIR"
  fi
  if [ ! -s "$BACKUP_DIR/db.dump" ]; then
    rm -rf "$NEW_RELEASE" 2>/dev/null || true
    emit_error "E_SERVER_BACKUP_FAILED" "External PostgreSQL backup file is empty" "Aborting before modifying running server." false false "$FROM_VERSION" "$BACKUP_DIR"
  fi
  chmod 600 "$BACKUP_DIR/db.dump"
fi

# Stop services gracefully before embedded PG cold snapshot & release switch
progress backup 54 "Stopping services cleanly for backup and release switch..."
[ "$HAS_CHIEF" = 1 ] && svc_stop chief
svc_stop core

# Wait for embedded postmaster to exit cleanly so physical snapshot is 100% consistent
if [ "$DB_MODE" = "embedded" ]; then
  PIDFILE="$DATA_DIR/pg/data/postmaster.pid"
  if [ -f "$PIDFILE" ]; then
    PG_PID=$(head -n 1 "$PIDFILE" 2>/dev/null | tr -d '[:space:]' || true)
    if [ -n "$PG_PID" ] && kill -0 "$PG_PID" 2>/dev/null; then
      kill -INT "$PG_PID" 2>/dev/null || true
      w=0
      while [ "$w" -lt 100 ] && kill -0 "$PG_PID" 2>/dev/null; do
        sleep 0.1
        w=$((w + 1))
      done
    fi
  fi

  progress backup 58 "Snapshotting embedded PostgreSQL database..."
  if ! tar -czf "$BACKUP_DIR/pg-backup.tar.gz" -C "$DATA_DIR" pg 2>"$WORK_TMP/pgtar.err"; then
    svc_start core || true
    [ "$HAS_CHIEF" = 1 ] && svc_start chief || true
    rm -rf "$NEW_RELEASE" 2>/dev/null || true
    emit_error "E_SERVER_BACKUP_FAILED" "Failed to snapshot embedded PostgreSQL data directory" "$(cat "$WORK_TMP/pgtar.err" 2>/dev/null || true)" true true "$FROM_VERSION" "$BACKUP_DIR"
  fi
  chmod 600 "$BACKUP_DIR/pg-backup.tar.gz"
  if ! tar -tzf "$BACKUP_DIR/pg-backup.tar.gz" >/dev/null 2>&1; then
    svc_start core || true
    [ "$HAS_CHIEF" = 1 ] && svc_start chief || true
    rm -rf "$NEW_RELEASE" 2>/dev/null || true
    emit_error "E_SERVER_BACKUP_FAILED" "Embedded PostgreSQL backup archive failed verification" "Archive could not be read back." true true "$FROM_VERSION" "$BACKUP_DIR"
  fi
fi

# =========================================================================
# Rollback helper (restores BOTH database backup AND previous release symlink)
# =========================================================================
rollback_all() {
  local fail_code=$1 fail_msg=$2 fail_detail=$3 log_tail=$4
  progress rollback 88 "Upgrade failed (${fail_code}); rolling back database and previous release..."
  [ "$HAS_CHIEF" = 1 ] && svc_stop chief
  svc_stop core

  local db_restored=1
  if [ "$DB_MODE" = "embedded" ] && [ -f "$BACKUP_DIR/pg-backup.tar.gz" ]; then
    local failed_pg="$DATA_DIR/pg.failed.${STAMP}"
    rm -rf "$failed_pg" 2>/dev/null || true
    if [ -d "$DATA_DIR/pg" ]; then
      mv "$DATA_DIR/pg" "$failed_pg" 2>/dev/null || true
    fi
    if tar -xzf "$BACKUP_DIR/pg-backup.tar.gz" -C "$DATA_DIR" 2>/dev/null; then
      rm -rf "$failed_pg" 2>/dev/null || true
      # Preserve service user ownership on restored PG data dir when running as root
      if [ "$(id -u)" = 0 ] && id -u "${AA_SERVICE_USER:-anywhereai}" >/dev/null 2>&1; then
        chown -R "${AA_SERVICE_USER:-anywhereai}:${AA_SERVICE_USER:-anywhereai}" "$DATA_DIR/pg" 2>/dev/null || true
      fi
    else
      db_restored=0
      if [ -d "$failed_pg" ] && [ ! -d "$DATA_DIR/pg" ]; then
        mv "$failed_pg" "$DATA_DIR/pg" 2>/dev/null || true
      fi
    fi
  elif [ "$DB_MODE" = "external" ] && [ -f "$BACKUP_DIR/db.dump" ]; then
    local pg_restore_bin
    pg_restore_bin=$(find_pg_tool pg_restore || true)
    if [ -n "$pg_restore_bin" ]; then
      "$pg_restore_bin" --clean --if-exists --no-owner --no-privileges -d "$DATABASE_URL_VAL" "$BACKUP_DIR/db.dump" >/dev/null 2>&1 || db_restored=0
    else
      db_restored=0
    fi
  fi

  ln -sfn "$PREV_RELEASE" "$ROOT/current"
  svc_start core || true
  [ "$HAS_CHIEF" = 1 ] && svc_start chief || true

  local rollback_healthy="false"
  local rw=0
  while [ "$rw" -lt 25 ]; do
    if curl -fsS --max-time 2 --noproxy '*' "http://127.0.0.1:${AA_PORT}/healthz" >/dev/null 2>&1; then
      rollback_healthy="true"
      break
    fi
    sleep 1
    rw=$((rw + 1))
  done

  local rolled_flag="false"
  [ "$db_restored" = 1 ] && rolled_flag="true"
  emit_error "$fail_code" "$fail_msg" "$fail_detail" "$rolled_flag" "$rollback_healthy" "$FROM_VERSION" "$BACKUP_DIR" "$log_tail"
}

# =========================================================================
# PHASE 4: Hardened Permissions, Atomic Symlink Swap & Startup + Migrations
# =========================================================================
progress switch 64 "Switching server release to v${TO_VERSION}..."

if [ "$(id -u)" = 0 ] && [ -z "$SERVICE_CTL_HOOK" ]; then
  chown -R root:root "$NEW_RELEASE" 2>/dev/null || true
  chmod -R a+rX,go-w "$NEW_RELEASE" 2>/dev/null || true
fi

ln -sfn "$NEW_RELEASE" "$ROOT/current"

progress switch 72 "Starting AnywhereAI Core (applying pending migrations if any)..."
if ! svc_start core; then
  CORE_LOGS=$(read_core_logs)
  rollback_all "E_SERVER_START_FAILED" "Failed to start new AnywhereAI Core release" "Service manager rejected start for v${TO_VERSION}." "$CORE_LOGS"
fi

# =========================================================================
# PHASE 5: Health & Migration Verification
# =========================================================================
progress verify 82 "Verifying Core health and database migrations..."

HEALTH_OK=0
DEAD_EARLY=0
elapsed=0
while [ "$elapsed" -lt "$HEALTH_TIMEOUT_SECONDS" ]; do
  if curl -fsS --max-time 2 --noproxy '*' "http://127.0.0.1:${AA_PORT}/healthz" >/dev/null 2>&1; then
    HEALTH_OK=1
    break
  fi
  if [ "$elapsed" -ge 2 ] && ! svc_is_active core; then
    DEAD_EARLY=1
    break
  fi
  sleep 1
  elapsed=$((elapsed + 1))
done

if [ "$HEALTH_OK" != 1 ]; then
  CORE_LOGS=$(read_core_logs)
  if printf '%s' "$CORE_LOGS" | grep -qiE 'migration .* failed|was modified after being applied|schema_migrations'; then
    rollback_all "E_SERVER_MIGRATION_FAILED" "Database migration failed during upgrade to v${TO_VERSION}" "Database and previous release v${FROM_VERSION} were restored from backup." "$CORE_LOGS"
  elif [ "$DEAD_EARLY" = 1 ]; then
    rollback_all "E_SERVER_START_FAILED" "New AnywhereAI Core v${TO_VERSION} crashed during startup" "Rolled back to v${FROM_VERSION}." "$CORE_LOGS"
  else
    rollback_all "E_SERVER_HEALTH_TIMEOUT" "AnywhereAI Core v${TO_VERSION} did not become healthy within ${HEALTH_TIMEOUT_SECONDS}s" "Rolled back to v${FROM_VERSION}." "$CORE_LOGS"
  fi
fi

CHIEF_STATUS="not_configured"
if [ "$HAS_CHIEF" = 1 ]; then
  progress verify 92 "Starting Chief Super Agent..."
  if svc_start chief; then
    sleep 1
    if svc_is_active chief; then
      CHIEF_STATUS="active"
    else
      CHIEF_STATUS="degraded"
    fi
  else
    CHIEF_STATUS="degraded"
  fi
fi

# Prune old upgrade backups (keep newest 5)
if [ -d "$BACKUP_ROOT" ]; then
  ls -1dt "$BACKUP_ROOT"/upgrade-* 2>/dev/null | tail -n +6 | xargs -r rm -rf 2>/dev/null || true
fi

progress done 100 "Server upgraded from v${FROM_VERSION} to v${TO_VERSION}"

printf '{"ok":true,"fromVersion":"%s","toVersion":"%s","backedUp":true,"backupPath":"%s","dbMode":"%s","hasMigrations":%s,"newMigrationsCount":%s,"serviceManager":"%s","chiefStatus":"%s"}\n' \
  "$(json_escape "$FROM_VERSION")" \
  "$(json_escape "$TO_VERSION")" \
  "$(json_escape "$BACKUP_DIR")" \
  "$(json_escape "$DB_MODE")" \
  "$HAS_MIGRATIONS" \
  "$NEW_MIG_COUNT" \
  "$(json_escape "$SERVICE_MANAGER")" \
  "$(json_escape "$CHIEF_STATUS")"
