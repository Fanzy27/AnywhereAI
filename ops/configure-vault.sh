#!/usr/bin/env bash
# Own shared Vault permission setup. Services keep separate identities; grant
# only parent traversal and the chosen Markdown directory, not the Core DB.
set -euo pipefail
getent group anywhereai-vault >/dev/null || groupadd --system anywhereai-vault
install -d -o anywhereai -g anywhereai-vault -m 2770 /var/lib/anywhereai/vault
command -v setfacl >/dev/null
setfacl -m u:anywhereai-chief:--x /var/lib/anywhereai
install -d /etc/systemd/system/anywhereai-core.service.d /etc/systemd/system/anywhereai-chief.service.d
cat > /etc/systemd/system/anywhereai-core.service.d/vault.conf <<'INI'
[Service]
SupplementaryGroups=anywhereai-vault
Environment=AA_VAULT=/var/lib/anywhereai/vault
INI
cat > /etc/systemd/system/anywhereai-chief.service.d/vault.conf <<'INI'
[Service]
SupplementaryGroups=anywhereai-vault
Environment=AA_VAULT=/var/lib/anywhereai/vault
ReadWritePaths=/var/lib/anywhereai/vault
INI
find /var/lib/anywhereai/vault -type d -exec chmod 2770 {} +
find /var/lib/anywhereai/vault -type f -exec chmod 660 {} +
systemctl daemon-reload
# Caller restarts after validating/replacing its release.
