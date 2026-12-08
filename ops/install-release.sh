#!/usr/bin/env bash
# Own deployment helper. Build locally; run as root on the Linux server.
set -euo pipefail
release=${1:?absolute release directory required}
node_bin=${2:?standalone Node 24 bin directory required}
export PATH="$node_bin:$PATH"
cd "$release"
npm ci --ignore-scripts --omit=dev --no-audit --no-fund
# The pinned binary package is selected by npm's CPU/OS optional dependency; hydrate that exact package.
case "$(uname -m)" in
  aarch64|arm64) pg_pkg=linux-arm64 ;;
  *) pg_pkg=linux-x64 ;;
 esac
# The pinned binary package needs symlinks restored (no compiler/download).
node "node_modules/@embedded-postgres/$pg_pkg/scripts/hydrate-symlinks.js"
test -L "node_modules/@embedded-postgres/$pg_pkg/native/lib/libecpg.so"
chown -R root:root "$release"
chmod -R a+rX,go-w "$release"
chmod 755 "$release"
ln -sfn "$release" /opt/anywhereai/current
