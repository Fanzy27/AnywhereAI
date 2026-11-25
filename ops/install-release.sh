#!/usr/bin/env bash
# Own deployment helper. Build locally; run as root on the Linux server.
set -euo pipefail
release=${1:?absolute release directory required}
node_bin=${2:?standalone Node 24 bin directory required}
export PATH="$node_bin:$PATH"
cd "$release"
npm ci --ignore-scripts --omit=dev --omit=optional --no-audit --no-fund
# The pinned binary package needs symlinks restored (no compiler/download).
node node_modules/@embedded-postgres/linux-x64/scripts/hydrate-symlinks.js
test -L node_modules/@embedded-postgres/linux-x64/native/lib/libecpg.so
chown -R anywhereai:anywhereai "$release"
chmod 755 "$release"
ln -sfn "$release" /opt/anywhereai/current
