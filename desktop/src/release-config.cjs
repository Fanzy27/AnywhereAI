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

const DEFAULT_SERVER_UPGRADER_URL =
  process.env.AA_SERVER_UPGRADER_URL ||
  `${RELEASE_BASE_URL}/upgrade-server.sh`;

const DEFAULT_UPDATE_MANIFEST_URL =
  process.env.AA_UPDATE_FEED_URL ||
  `${RELEASE_BASE_URL}/update-manifest.json`;

const DEFAULT_BETA_UPDATE_MANIFEST_URL = (process.env.AA_UPDATE_BETA_FEED_URL || "").trim();
const DEFAULT_GITHUB_RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const DEFAULT_GITHUB_RELEASES_LIST_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=20`;
const DEFAULT_RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases/latest`;
const DEFAULT_RELEASES_LIST_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases`;
const DEFAULT_IOS_TESTFLIGHT_URL = (process.env.AA_IOS_TESTFLIGHT_URL || "").trim();

function normalizeUpdateChannel(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  return s === "beta" || s === "prerelease" ? "beta" : "stable";
}

// Empty by default when passed to install-server.sh so the installer auto-selects linux-x64 vs linux-arm64
// based on the target server's `uname -m`. Explicit AA_SERVER_BUNDLE_URL overrides auto-detection.
const DEFAULT_SERVER_BUNDLE_URL =
  process.env.AA_SERVER_BUNDLE_URL || "";

const DEFAULT_MIRROR_PREFIX = (process.env.AA_MIRROR_PREFIX || "").trim();

// Optional pinned Ed25519 public keys (SPKI PEM) for verifying `update-manifest.json`
// (`AA_RELEASE_PUBLIC_KEY`) and `web-bundle-manifest.json` (`AA_WEB_BUNDLE_PUBLIC_KEY`) independently
// across untrusted download mirrors. Keep these two keys strictly isolated (OPUS-M-P0-3 / P2-7).
// Generate a keypair with `node ops/build-update-manifest.mjs --keygen` and configure
// `AA_RELEASE_SIGN_KEY` / `AA_WEB_BUNDLE_SIGN_KEY` in GitHub Actions Secrets.
const PINNED_RELEASE_PUBLIC_KEY_PEM = (process.env.AA_RELEASE_PUBLIC_KEY || "").trim();
const PINNED_WEB_BUNDLE_PUBLIC_KEY_PEM = (process.env.AA_WEB_BUNDLE_PUBLIC_KEY || "").trim();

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
  if (!s || s.length < 8 || s.length > 512 || /[\x00-\x1f\x7f\s]/.test(s)) return "";
  let u;
  try {
    u = new URL(s);
  } catch {
    return "";
  }
  if (u.protocol !== "https:" || u.username || u.password || !u.hostname) return "";
  return s.endsWith("/") ? s : `${s}/`;
}

/**
 * Build ordered candidate download URLs for GitHub release assets, placing any explicit
 * mirror first, then direct GitHub, then built-in fallback mirrors (non-GitHub URLs stay as-is).
 */
function buildMirrorCandidateUrls(rawUrl, opts = {}) {
  const url = String(rawUrl ?? "").trim();
  if (!url) return [];
  const isGithubDownload =
    /^https:\/\/(?:github\.com|raw\.githubusercontent\.com|objects\.githubusercontent\.com)\//i.test(
      url,
    );
  if (!isGithubDownload) return [url];

  const explicit = normalizeMirrorPrefix(opts.mirrorPrefix ?? DEFAULT_MIRROR_PREFIX);
  const fallbacks = (Array.isArray(opts.mirrorFallbacks) ? opts.mirrorFallbacks : DEFAULT_MIRROR_FALLBACKS)
    .map(normalizeMirrorPrefix)
    .filter(Boolean);

  const out = [];
  const push = (u) => {
    if (u && !out.includes(u)) out.push(u);
  };
  if (explicit) {
    push(`${explicit}${url}`);
    push(url);
  } else {
    push(url);
    for (const m of fallbacks) push(`${m}${url}`);
  }
  return out;
}

module.exports = {
  GITHUB_REPO,
  RELEASE_TAG,
  RELEASE_BASE_URL,
  DEFAULT_SERVER_INSTALLER_URL,
  DEFAULT_SERVER_UPGRADER_URL,
  DEFAULT_SERVER_BUNDLE_URL,
  DEFAULT_UPDATE_MANIFEST_URL,
  DEFAULT_BETA_UPDATE_MANIFEST_URL,
  DEFAULT_GITHUB_RELEASES_API_URL,
  DEFAULT_GITHUB_RELEASES_LIST_API_URL,
  DEFAULT_RELEASES_PAGE_URL,
  DEFAULT_RELEASES_LIST_PAGE_URL,
  DEFAULT_IOS_TESTFLIGHT_URL,
  DEFAULT_MIRROR_PREFIX,
  DEFAULT_MIRROR_FALLBACKS,
  PINNED_RELEASE_PUBLIC_KEY_PEM,
  PINNED_WEB_BUNDLE_PUBLIC_KEY_PEM,
  normalizeUpdateChannel,
  normalizeMirrorPrefix,
  buildMirrorCandidateUrls,
};
