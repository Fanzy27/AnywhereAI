#!/bin/sh
# Installs the pre-commit hook that enforces "AGENTS.md is updated in every commit".
# It writes ONLY to this repository's own .git/hooks directory. It never touches a global core.hooksPath
# (that would change the behaviour of every other repository on the machine); if one is configured, the
# repo-local hook is still installed and a note explains how Git will treat it.
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
git_dir="$(git -C "$root" rev-parse --absolute-git-dir)"
hooks_dir="$git_dir/hooks"
mkdir -p "$hooks_dir"
hook="$hooks_dir/pre-commit"
marker="# anywhereai-handoff-check"
if [ -f "$hook" ] && grep -q "$marker" "$hook"; then
  echo "hook already installed: $hook"
else
  if [ -f "$hook" ]; then cp "$hook" "$hook.before-anywhereai"; echo "existing repo hook kept as $hook.before-anywhereai (chained)"; fi
  cat > "$hook" <<'EOF'
#!/bin/sh
# anywhereai-handoff-check
root="$(git rev-parse --show-toplevel)"
if [ -f "$root/scripts/check-handoff.mjs" ]; then
  node "$root/scripts/check-handoff.mjs" || exit 1
fi
if [ -x "$0.before-anywhereai" ]; then "$0.before-anywhereai" "$@" || exit 1; fi
exit 0
EOF
  chmod +x "$hook"
  echo "installed: $hook"
fi
configured="$(git -C "$root" config --get core.hooksPath || true)"
if [ -n "$configured" ]; then
  echo "note: core.hooksPath is set to '$configured' — Git runs hooks from there, so this repo-local hook is NOT used automatically."
  echo "      The global hook there already chains to '.git/hooks/pre-commit' of the repository, so it will run. Verify with: sh scripts/install-hooks.sh --check"
fi
