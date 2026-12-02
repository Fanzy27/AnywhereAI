"use strict";

/**
 * Single source of truth for AnywhereAI release download URLs and mirror fallbacks.
 * Shared by desktop/src/setup.cjs, desktop/src/server-provisioner.cjs, and desktop/src/bootstrap-agent.cjs.
 */
const GITHUB_REPO = process.env.AA_GITHUB_REPO || "Fanzy27/AnywhereAI";
const RELEASE_TAG = process.env.AA_RELEASE_TAG || "latest";

const RELEASE_BASE_URL =
  RELEASE_TAG === "latest"
    ? `https://github.com/${GITHUB_REPO}/releases/latest/download`
    : `https://github.com/${GITHUB_REPO}/releases/download/${RELEASE_TAG}`;

const DEFAULT_SERVER_INSTALLER_URL =
  process.env.AA_SERVER_INSTALLER_URL ||
  `${RELEASE_BASE_URL}/install-server.sh`;

// Empty by default when passed to install-server.sh so the installer auto-selects linux-x64 vs linux-arm64
// based on the target server's `uname -m`. Explicit AA_SERVER_BUNDLE_URL overrides auto-detection.
const DEFAULT_SERVER_BUNDLE_URL =
  process.env.AA_SERVER_BUNDLE_URL || "";

const DEFAULT_MIRROR_PREFIX = (process.env.AA_MIRROR_PREFIX || "").trim();

const DEFAULT_MIRROR_FALLBACKS = (
  process.env.AA_MIRROR_FALLBACKS ||
  "https://ghfast.top/,https://gh-proxy.com/"
)
  .split(/[,\s]+/)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => (s.endsWith("/") ? s : `${s}/`));

function normalizeMirrorPrefix(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (!/^https?:\/\/[^\s"'`]{4,512}$/.test(s)) return "";
  return s.endsWith("/") ? s : `${s}/`;
}

module.exports = {
  GITHUB_REPO,
  RELEASE_TAG,
  RELEASE_BASE_URL,
  DEFAULT_SERVER_INSTALLER_URL,
  DEFAULT_SERVER_BUNDLE_URL,
  DEFAULT_MIRROR_PREFIX,
  DEFAULT_MIRROR_FALLBACKS,
  normalizeMirrorPrefix,
};
