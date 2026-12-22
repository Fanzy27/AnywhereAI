"use strict";

/**
 * Hardened Electron Custom Protocol `aa-plugin://<slug>.<hubHash>.plugin.local` (`0.2.0` Phase 3, `design-final.md` §5.3).
 *
 * Security invariants:
 *  1. Dual-dimension origin isolation: `<slug>.<hubHash>.plugin.local` isolates IndexedDB/localStorage/Cache
 *     both across plugins AND across local/remote Hub switches.
 *  2. Synchronous pre-ready privilege registration (`protocol.registerSchemesAsPrivileged`) with
 *     `allowServiceWorkers: false`, `corsEnabled: false`, `bypassCSP: false`.
 *  3. Strict anti-CSRF on `/api/*`, `/blobs/*`, and all mutating methods: requires `Sec-Fetch-Site: same-origin`,
 *     exact `Origin: aa-plugin://<slug>.<hubHash>.plugin.local`, and timing-safe per-mount `X-AA-Plugin-Nonce`
 *     bound to `(slug, hubHash)`. Cross-plugin and cross-origin requests are hard-rejected with HTTP 403.
 *  4. Path-traversal & symlink-escape proof asset serving via `fs.realpathSync` containment checks,
 *     strict per-origin CSP, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`,
 *     and `Referrer-Policy: no-referrer`.
 *  5. `will-frame-navigate` lock confining every `aa-plugin://` subframe strictly to its own origin.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const AA_PLUGIN_SCHEME = "aa-plugin";
const AA_PLUGIN_HOST_SUFFIX = ".plugin.local";

const AA_PLUGIN_PRIVILEGES = Object.freeze({
  scheme: AA_PLUGIN_SCHEME,
  privileges: Object.freeze({
    standard: true,
    secure: true,
    supportFetchAPI: true,
    stream: true,
    corsEnabled: false,
    bypassCSP: false,
    allowServiceWorkers: false,
  }),
});

const PLUGIN_SLUG_RE = /^[a-z0-9]{2,16}$/;
const HUB_HASH_RE = /^[a-f0-9]{8,32}$/;
const SAFE_API_SUBPATH_RE = /^[A-Za-z0-9._:@$/=&%+~-]{1,512}$/;
const SAFE_BLOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,128}$/;
const ALLOWED_API_METHODS = new Set(["GET", "HEAD", "POST", "PATCH", "DELETE"]);
const MAX_PLUGIN_STATIC_ASSET_BYTES = 32 * 1024 * 1024;
const MAX_NONCES_PER_ORIGIN = 8;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const WINDOWS_RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);
const realpathCanonical = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;

const MIME_BY_EXT = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
});

function computeHubOriginHash(hubBaseUrl) {
  let normalized = String(hubBaseUrl || "").trim();
  try {
    const u = new URL(normalized);
    normalized = `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}`;
  } catch {
    normalized = normalized.toLowerCase().replace(/\/+$/, "");
  }
  return crypto.createHash("sha256").update(normalized || "local").digest("hex").slice(0, 16);
}

function parsePluginOriginHost(hostname) {
  if (typeof hostname !== "string") return null;
  const raw = hostname.trim();
  if (!raw || raw !== raw.toLowerCase()) return null;
  if (!raw.endsWith(AA_PLUGIN_HOST_SUFFIX)) return null;
  const prefix = raw.slice(0, -AA_PLUGIN_HOST_SUFFIX.length);
  const parts = prefix.split(".");
  if (parts.length !== 2) return null;
  const [slug, hubHash] = parts;
  if (!PLUGIN_SLUG_RE.test(slug) || !HUB_HASH_RE.test(hubHash)) return null;
  return {
    slug,
    hubHash,
    host: `${slug}.${hubHash}${AA_PLUGIN_HOST_SUFFIX}`,
    origin: `${AA_PLUGIN_SCHEME}://${slug}.${hubHash}${AA_PLUGIN_HOST_SUFFIX}`,
  };
}

function buildPluginOrigin(slug, hubHash) {
  const parsed = parsePluginOriginHost(`${String(slug || "").toLowerCase()}.${String(hubHash || "").toLowerCase()}${AA_PLUGIN_HOST_SUFFIX}`);
  if (!parsed) throw new Error(`Invalid plugin origin components: slug="${slug}", hubHash="${hubHash}"`);
  return parsed.origin;
}

function buildStrictSandboxHeaders() {
  return {
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
  };
}

function buildPluginWebviewCsp(frameAncestorOrigin) {
  const directives = [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "connect-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ];
  if (typeof frameAncestorOrigin === "string" && /^https?:\/\/[^;\s]+$/i.test(frameAncestorOrigin.trim())) {
    directives.push(`frame-ancestors ${frameAncestorOrigin.trim()}`);
  }
  return directives.join("; ");
}

function getHeader(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") {
    return String(headers.get(name) || "").trim();
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? String(v[0] || "").trim() : String(v || "").trim();
    }
  }
  return "";
}

function timingSafeStrEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Create a bounded multi-mount per-(slug, hubHash) nonce registry so every mounted plugin Webview gets an
 * unguessable `X-AA-Plugin-Nonce` bound strictly to its own `(slug, hubHash)` origin + host-authoritative
 * `(sessionId, sessionPrivacy, trustTier)`. Multiple mounts (e.g., Inspector + Companion Viewer) coexist safely.
 */
function createPluginNonceStore() {
  /** @type {Map<string, Map<string, { nonce: string, pluginId: string, slug: string, hubHash: string, sessionId?: string, sessionPrivacy?: string, trustTier?: string, issuedAt: number }>>} */
  const byOrigin = new Map();

  function issue(pluginId, slug, hubHash, opts = {}) {
    const parsed = parsePluginOriginHost(`${slug}.${hubHash}${AA_PLUGIN_HOST_SUFFIX}`);
    if (!parsed) throw new Error("Invalid plugin slug or hubHash");
    const nonce = crypto.randomBytes(24).toString("base64url");
    let bag = byOrigin.get(parsed.origin);
    if (!bag) {
      bag = new Map();
      byOrigin.set(parsed.origin, bag);
    }
    if (bag.size >= MAX_NONCES_PER_ORIGIN) {
      const oldestKey = bag.keys().next().value;
      if (oldestKey !== undefined) bag.delete(oldestKey);
    }
    const entry = {
      nonce,
      pluginId: String(pluginId),
      slug: parsed.slug,
      hubHash: parsed.hubHash,
      ...(typeof opts.sessionId === "string" && opts.sessionId.trim() ? { sessionId: opts.sessionId.trim() } : {}),
      ...(typeof opts.sessionPrivacy === "string" ? { sessionPrivacy: opts.sessionPrivacy } : {}),
      ...(typeof opts.trustTier === "string" ? { trustTier: opts.trustTier } : {}),
      issuedAt: Date.now(),
    };
    bag.set(nonce, entry);
    return { origin: parsed.origin, nonce, slug: parsed.slug, hubHash: parsed.hubHash };
  }

  function verify(origin, nonce) {
    const bag = byOrigin.get(origin);
    if (!bag || typeof nonce !== "string" || !nonce) return null;
    for (const entry of bag.values()) {
      if (timingSafeStrEq(entry.nonce, nonce)) return entry;
    }
    return null;
  }

  function revoke(origin, specificNonce) {
    if (!specificNonce) {
      byOrigin.delete(origin);
      return;
    }
    const bag = byOrigin.get(origin);
    if (!bag) return;
    for (const [k, entry] of bag.entries()) {
      if (timingSafeStrEq(entry.nonce, specificNonce)) {
        bag.delete(k);
        break;
      }
    }
    if (bag.size === 0) byOrigin.delete(origin);
  }

  function revokeAll() {
    byOrigin.clear();
  }

  function getForOrigin(origin) {
    const bag = byOrigin.get(origin);
    if (!bag || bag.size === 0) return null;
    let last = null;
    for (const entry of bag.values()) last = entry;
    return last;
  }

  return { issue, verify, revoke, revokeAll, getForOrigin };
}

/**
 * Strictly verify anti-CSRF & same-origin headers for `aa-plugin://` requests.
 * Rejects cross-origin, cross-plugin, `Origin: null`, missing/wrong `Sec-Fetch-Site`, or invalid `X-AA-Plugin-Nonce`.
 */
function verifyPluginRequestAntiCsrf({ method, pathname, headers, targetOrigin, activeHubHash, targetHubHash, verifyNonce }) {
  const upperMethod = String(method || "GET").toUpperCase();
  const isApiOrBlob = pathname.startsWith("/api/") || pathname.startsWith("/blobs/");
  const isMutating = upperMethod !== "GET" && upperMethod !== "HEAD";

  if (activeHubHash && targetHubHash !== activeHubHash) {
    return { ok: false, status: 403, code: "E_PLUGIN_HUB_MISMATCH", message: "Plugin origin hubHash does not match active Hub" };
  }

  const origin = getHeader(headers, "origin");
  const secFetchSite = getHeader(headers, "sec-fetch-site").toLowerCase();
  const secFetchDest = getHeader(headers, "sec-fetch-dest").toLowerCase();
  const nonce = getHeader(headers, "x-aa-plugin-nonce");

  // Unconditionally block foreign or opaque `Origin: null` headers on ANY route
  if (origin && origin !== targetOrigin) {
    return { ok: false, status: 403, code: "E_CSRF_ORIGIN_MISMATCH", message: "Cross-origin or cross-plugin request blocked" };
  }

  if (isApiOrBlob || isMutating) {
    // Strict anti-CSRF triple check on all API/Blob/mutating requests:
    //  1) Sec-Fetch-Site MUST be 'same-origin'
    //  2) Origin (when present or on mutating requests) MUST strictly equal targetOrigin
    //  3) Custom X-AA-Plugin-Nonce MUST match a live nonce issued for targetOrigin
    if (secFetchSite !== "same-origin") {
      return { ok: false, status: 403, code: "E_CSRF_FETCH_SITE", message: "Blocked request with non-same-origin Sec-Fetch-Site" };
    }
    if (isMutating && origin !== targetOrigin) {
      return { ok: false, status: 403, code: "E_CSRF_ORIGIN_REQUIRED", message: "Mutating plugin request requires exact same-origin Origin header" };
    }
    if (origin && origin !== targetOrigin) {
      return { ok: false, status: 403, code: "E_CSRF_ORIGIN_MISMATCH", message: "Origin does not match target plugin origin" };
    }
    const nonceRecord = verifyNonce ? verifyNonce(targetOrigin, nonce) : null;
    if (!nonceRecord) {
      return { ok: false, status: 403, code: "E_CSRF_NONCE_INVALID", message: "Missing or invalid X-AA-Plugin-Nonce" };
    }
    return { ok: true, nonceRecord };
  }

  // Static document/asset GET: require explicit valid `Sec-Fetch-Site` (fail closed when absent or cross-origin subresource)
  if (!secFetchSite) {
    return { ok: false, status: 403, code: "E_CSRF_FETCH_SITE", message: "Missing Sec-Fetch-Site header on plugin asset request" };
  }
  if (secFetchSite !== "same-origin" && secFetchSite !== "none") {
    const allowedHostIframe = secFetchDest === "iframe" && (secFetchSite === "cross-site" || secFetchSite === "same-site");
    if (!allowedHostIframe) {
      return { ok: false, status: 403, code: "E_CSRF_STATIC_CROSS_ORIGIN", message: "Cross-origin subresource access to plugin assets blocked" };
    }
  }
  return { ok: true };
}

/**
 * Resolve a static asset path strictly within `pluginAssetsRoot`, rejecting `..`, `%2e%2e`,
 * backslashes, `:`, Windows reserved names, NUL/control characters, dotfiles, and symlinks escaping `pluginAssetsRoot`.
 */
function resolveSafePluginAssetPath(pluginAssetsRoot, requestPathname) {
  if (typeof pluginAssetsRoot !== "string" || !pluginAssetsRoot.trim()) return null;
  if (typeof requestPathname !== "string") return null;
  if (/[\x00-\x1f\x7f\\:]/.test(requestPathname)) return null;

  let decoded = requestPathname;
  try {
    for (let i = 0; i < 2; i++) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch {
    return null;
  }
  if (/[\x00-\x1f\x7f\\:]/.test(decoded)) return null;

  const clean = decoded.replace(/^\/+/, "");
  if (!clean || clean.length > 512) return null;
  const segments = clean.split("/");
  if (
    segments.some((seg) => {
      if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) return true;
      const base = seg.split(".")[0].toLowerCase();
      return WINDOWS_RESERVED_NAMES.has(base);
    })
  ) {
    return null;
  }

  try {
    if (!fs.existsSync(pluginAssetsRoot)) return null;
    const realRoot = realpathCanonical(pluginAssetsRoot);
    const candidate = path.resolve(realRoot, clean);
    if (!fs.existsSync(candidate)) return null;
    const realTarget = realpathCanonical(candidate);
    const rel = path.relative(realRoot, realTarget);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;

    const st = fs.statSync(realTarget);
    if (!st.isFile() || st.size > MAX_PLUGIN_STATIC_ASSET_BYTES) return null;
    return realTarget;
  } catch {
    return null;
  }
}

function isSafePluginSubPath(subPath) {
  if (typeof subPath !== "string" || !subPath) return false;
  if (/[\x00-\x1f\x7f\\?#]/.test(subPath)) return false;
  if (!SAFE_API_SUBPATH_RE.test(subPath)) return false;
  if (subPath.startsWith("/") || subPath.startsWith("//") || subPath.includes("://")) return false;
  let decoded = subPath;
  try {
    for (let i = 0; i < 3; i++) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch {
    return false;
  }
  if (
    subPath.includes("..")
    || decoded.includes("..")
    || /%2e/i.test(subPath)
    || /%2f|%5c|%3f|%23/i.test(subPath)
    || /[\x00-\x1f\x7f\\?#]/.test(decoded)
    || decoded.startsWith("/")
  ) {
    return false;
  }
  const segs = decoded.split("/");
  if (segs.some((seg) => !seg || seg === "." || seg === "..")) return false;
  return true;
}

function hasStrictPluginOriginUrl(u) {
  if (!u || u.protocol !== `${AA_PLUGIN_SCHEME}:`) return null;
  if (u.port !== "" || u.username !== "" || u.password !== "") return null;
  const parsed = parsePluginOriginHost(u.hostname);
  if (!parsed || u.host !== parsed.host) return null;
  return parsed;
}

/**
 * Guard for `webContents.on('will-frame-navigate')`:
 * Any frame currently on `aa-plugin://<slug>.<hubHash>.plugin.local` may ONLY navigate within
 * that exact same `<slug>.<hubHash>.plugin.local` origin (never port/userinfo variants, another plugin,
 * host UI, `file://`, or external URL).
 */
function isAllowedPluginFrameNavigation(currentFrameUrl, targetUrl) {
  if (typeof currentFrameUrl !== "string" || typeof targetUrl !== "string") return false;
  let cur;
  let dst;
  try {
    cur = new URL(currentFrameUrl);
    dst = new URL(targetUrl);
  } catch {
    return false;
  }
  if (cur.protocol !== `${AA_PLUGIN_SCHEME}:`) {
    // Non-plugin frame (e.g. main UI mounting an iframe): only allow strict valid aa-plugin:// origins
    if (dst.protocol === `${AA_PLUGIN_SCHEME}:`) {
      return hasStrictPluginOriginUrl(dst) !== null;
    }
    return true;
  }
  const curParsed = hasStrictPluginOriginUrl(cur);
  const dstParsed = hasStrictPluginOriginUrl(dst);
  if (!curParsed || !dstParsed) return false;
  return curParsed.origin === dstParsed.origin;
}

/**
 * Comprehensive subframe navigation/redirect guard for ALL non-main frames (including `about:srcdoc`
 * and `/html-sandbox.html` frames, not just `aa-plugin://` frames).
 */
function isAllowedAnySubframeNavigation(currentFrameUrl, targetUrl, allowedAppOrigins = []) {
  if (typeof targetUrl !== "string" || !targetUrl.trim()) return false;
  const curRaw = typeof currentFrameUrl === "string" ? currentFrameUrl.trim() : "";
  if (curRaw.startsWith(`${AA_PLUGIN_SCHEME}://`)) {
    return isAllowedPluginFrameNavigation(curRaw, targetUrl);
  }
  if (targetUrl === "about:blank" || targetUrl === "about:srcdoc") return true;
  let dst;
  try {
    dst = new URL(targetUrl);
  } catch {
    return false;
  }
  if (dst.protocol === `${AA_PLUGIN_SCHEME}:`) {
    return hasStrictPluginOriginUrl(dst) !== null;
  }
  const allowedSet = new Set(allowedAppOrigins.filter((o) => typeof o === "string" && o));
  if (dst.protocol === "blob:") {
    try {
      const inner = new URL(dst.pathname);
      return allowedSet.has(inner.origin);
    } catch {
      return false;
    }
  }
  if (allowedSet.has(dst.origin) && (dst.pathname === "/html-sandbox.html" || dst.pathname.endsWith("/html-sandbox.html"))) {
    return true;
  }
  return false;
}

function jsonErrorResponse(status, code, message) {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: {
      ...buildStrictSandboxHeaders(),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function stripSessionQueryOverrides(search, lockedSessionId) {
  if (!search) return "";
  const sp = new URLSearchParams(search);
  if (lockedSessionId) {
    sp.delete("sessionId");
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

/**
 * Build the `protocol.handle('aa-plugin', handler)` callback.
 * Pure & dependency-injected so desktop unit tests exercise EVERY branch directly in Node.js.
 */
function createPluginProtocolHandler(deps) {
  const {
    getActiveHub,
    getUiOrigin,
    resolvePluginBySlug,
    verifyNonce,
    fetchHub,
  } = deps;

  return async function handlePluginProtocolRequest(request) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return jsonErrorResponse(400, "E_VALIDATION", "Invalid aa-plugin URL");
    }
    const parsedHost = hasStrictPluginOriginUrl(url);
    if (!parsedHost) {
      return jsonErrorResponse(403, "E_FORBIDDEN", "Invalid aa-plugin origin host, port, or credentials");
    }

    const activeHub = getActiveHub ? getActiveHub() : null;
    const activeHubHash = activeHub?.hubHash
      ? String(activeHub.hubHash)
      : (activeHub?.baseUrl ? computeHubOriginHash(activeHub.baseUrl) : "");

    const csrfCheck = verifyPluginRequestAntiCsrf({
      method: request.method,
      pathname: url.pathname,
      headers: request.headers,
      targetOrigin: parsedHost.origin,
      activeHubHash,
      targetHubHash: parsedHost.hubHash,
      verifyNonce,
    });
    if (!csrfCheck.ok) {
      return jsonErrorResponse(csrfCheck.status, csrfCheck.code, csrfCheck.message);
    }

    const plugin = resolvePluginBySlug ? await resolvePluginBySlug(parsedHost.slug, parsedHost.hubHash) : null;
    if (!plugin || !plugin.pluginId) {
      return jsonErrorResponse(404, "E_NOT_FOUND", `Plugin "${parsedHost.slug}" is not active`);
    }

    const nonceMeta = csrfCheck.nonceRecord && typeof csrfCheck.nonceRecord === "object" ? csrfCheck.nonceRecord : null;
    if (nonceMeta && nonceMeta.sessionPrivacy === "sensitive" && nonceMeta.trustTier !== "official") {
      return jsonErrorResponse(403, "E_FORBIDDEN", "Non-official plugin access is blocked in sensitive sessions");
    }

    const uiOrigin = typeof getUiOrigin === "function" ? getUiOrigin() : undefined;
    const webviewSecurityHeaders = {
      "Content-Security-Policy": buildPluginWebviewCsp(uiOrigin),
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Referrer-Policy": "no-referrer",
    };
    const sandboxHeaders = buildStrictSandboxHeaders();

    // 1. Scoped Plugin API Proxy: /api/* -> <hub>/api/v1/plugins/<pluginId>/api/*
    if (url.pathname.startsWith("/api/")) {
      const upperMethod = String(request.method || "GET").toUpperCase();
      if (!ALLOWED_API_METHODS.has(upperMethod)) {
        return jsonErrorResponse(405, "E_UNSUPPORTED_METHOD", "Unsupported HTTP method for plugin API");
      }
      const subPath = url.pathname.slice("/api/".length);
      if (!isSafePluginSubPath(subPath)) {
        return jsonErrorResponse(400, "E_VALIDATION", "Invalid plugin API sub-path");
      }
      if (!activeHub?.baseUrl || !fetchHub) {
        return jsonErrorResponse(503, "E_DEVICE_OFFLINE", "Hub connection is not configured");
      }
      const lockedSessionId = nonceMeta?.sessionId;
      const safeSearch = stripSessionQueryOverrides(url.search, lockedSessionId);
      const baseNormalized = activeHub.baseUrl.replace(/\/+$/, "");
      const expectedPrefix = `/api/v1/plugins/${encodeURIComponent(plugin.pluginId)}/api/`;
      const targetUrl = `${baseNormalized}${expectedPrefix}${subPath}${safeSearch}`;
      let parsedTarget;
      try {
        parsedTarget = new URL(targetUrl);
        if (!parsedTarget.pathname.startsWith(expectedPrefix)) {
          return jsonErrorResponse(400, "E_VALIDATION", "Plugin API path escaped plugin namespace");
        }
      } catch {
        return jsonErrorResponse(400, "E_VALIDATION", "Invalid plugin API target URL");
      }

      const fwdHeaders = {
        Accept: getHeader(request.headers, "accept") || "application/json",
      };
      const ct = getHeader(request.headers, "content-type");
      if (ct) fwdHeaders["Content-Type"] = ct;
      // Authoritatively bind session ID from host mount metadata when set; never allow iframe spoofing
      const effectiveSessionId = lockedSessionId || getHeader(request.headers, "x-aa-session-id");
      if (effectiveSessionId) fwdHeaders["X-AA-Session-Id"] = effectiveSessionId;
      if (activeHub.token) fwdHeaders.Authorization = `Bearer ${activeHub.token}`;

      const body = upperMethod !== "GET" && upperMethod !== "HEAD" ? await request.arrayBuffer() : undefined;
      const upstream = await fetchHub(targetUrl, {
        method: upperMethod,
        headers: fwdHeaders,
        redirect: "error",
        ...(body ? { body } : {}),
      });
      if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
        return jsonErrorResponse(502, "E_REDIRECT_BLOCKED", "Upstream plugin API redirect blocked");
      }
      const respHeaders = new Headers(sandboxHeaders);
      const upCt = upstream.headers.get("content-type");
      if (upCt) respHeaders.set("Content-Type", upCt);
      respHeaders.set("Cache-Control", "no-store");
      const respBody = upperMethod === "HEAD" || NULL_BODY_STATUSES.has(upstream.status) ? null : upstream.body;
      return new Response(respBody, { status: upstream.status, headers: respHeaders });
    }

    // 2. Scoped Plugin Blob Proxy (with HTTP 206 Range forwarding): /blobs/:blobId -> <hub>/api/v1/plugins/<pluginId>/blobs/:blobId
    if (url.pathname.startsWith("/blobs/")) {
      const upperMethod = String(request.method || "GET").toUpperCase();
      if (upperMethod !== "GET" && upperMethod !== "HEAD") {
        return jsonErrorResponse(405, "E_UNSUPPORTED_METHOD", "Plugin blobs only accept GET/HEAD");
      }
      const blobId = url.pathname.slice("/blobs/".length);
      if (!SAFE_BLOB_ID_RE.test(blobId)) {
        return jsonErrorResponse(400, "E_VALIDATION", "Invalid plugin blobId");
      }
      if (!activeHub?.baseUrl || !fetchHub) {
        return jsonErrorResponse(503, "E_DEVICE_OFFLINE", "Hub connection is not configured");
      }
      const lockedSessionId = nonceMeta?.sessionId;
      const safeSearch = stripSessionQueryOverrides(url.search, lockedSessionId);
      const targetUrl = `${activeHub.baseUrl.replace(/\/+$/, "")}/api/v1/plugins/${encodeURIComponent(plugin.pluginId)}/blobs/${encodeURIComponent(blobId)}${safeSearch}`;
      const fwdHeaders = {};
      const range = getHeader(request.headers, "range");
      if (range) fwdHeaders.Range = range;
      const inm = getHeader(request.headers, "if-none-match");
      if (inm && !range) fwdHeaders["If-None-Match"] = inm;
      const effectiveSessionId = lockedSessionId || getHeader(request.headers, "x-aa-session-id");
      if (effectiveSessionId) fwdHeaders["X-AA-Session-Id"] = effectiveSessionId;
      if (activeHub.token) fwdHeaders.Authorization = `Bearer ${activeHub.token}`;

      const upstream = await fetchHub(targetUrl, {
        method: upperMethod,
        headers: fwdHeaders,
        redirect: "error",
      });
      if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
        return jsonErrorResponse(502, "E_REDIRECT_BLOCKED", "Upstream plugin blob redirect blocked");
      }
      const respHeaders = new Headers(sandboxHeaders);
      for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "cache-control", "content-disposition"]) {
        const v = upstream.headers.get(h);
        if (v) respHeaders.set(h, v);
      }
      const respBody = upperMethod === "HEAD" || NULL_BODY_STATUSES.has(upstream.status) ? null : upstream.body;
      return new Response(respBody, { status: upstream.status, headers: respHeaders });
    }

    // 3. Static web assets from verified local `assetsDir` (or Hub `/api/v1/plugins/:id/web/*` fallback)
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonErrorResponse(405, "E_UNSUPPORTED_METHOD", "Static plugin assets only accept GET/HEAD");
    }

    if (plugin.assetsDir) {
      const safeFile = resolveSafePluginAssetPath(plugin.assetsDir, url.pathname);
      if (!safeFile) {
        return jsonErrorResponse(404, "E_NOT_FOUND", "Plugin static asset not found or forbidden");
      }
      const ext = path.extname(safeFile).toLowerCase();
      const mime = MIME_BY_EXT[ext] || "application/octet-stream";
      let size;
      let buf;
      try {
        size = fs.statSync(safeFile).size;
        if (size > MAX_PLUGIN_STATIC_ASSET_BYTES) {
          return jsonErrorResponse(413, "E_PAYLOAD_TOO_LARGE", "Plugin static asset exceeds size cap");
        }
        buf = request.method === "HEAD" ? null : fs.readFileSync(safeFile);
      } catch {
        return jsonErrorResponse(404, "E_NOT_FOUND", "Plugin static asset not found");
      }
      return new Response(buf, {
        status: 200,
        headers: {
          ...webviewSecurityHeaders,
          "Content-Type": mime,
          "Content-Length": String(size),
          "Cache-Control": "private, max-age=60",
        },
      });
    }

    if (activeHub?.baseUrl && fetchHub) {
      const subPath = url.pathname.replace(/^\/+/, "");
      if (!isSafePluginSubPath(subPath)) {
        return jsonErrorResponse(404, "E_NOT_FOUND", "Invalid plugin asset path");
      }
      const targetUrl = `${activeHub.baseUrl.replace(/\/+$/, "")}/api/v1/plugins/${encodeURIComponent(plugin.pluginId)}/web/${subPath}${url.search}`;
      const fwdHeaders = {};
      if (activeHub.token) fwdHeaders.Authorization = `Bearer ${activeHub.token}`;
      const lockedSessionId = nonceMeta?.sessionId || plugin.sessionId;
      const effectiveSessionId = lockedSessionId || getHeader(request.headers, "x-aa-session-id");
      if (effectiveSessionId) fwdHeaders["X-AA-Session-Id"] = effectiveSessionId;
      const upstream = await fetchHub(targetUrl, {
        method: request.method,
        headers: fwdHeaders,
        redirect: "error",
      });
      if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
        return jsonErrorResponse(502, "E_REDIRECT_BLOCKED", "Upstream plugin web asset redirect blocked");
      }
      const respHeaders = new Headers(webviewSecurityHeaders);
      const upCt = upstream.headers.get("content-type");
      if (upCt) respHeaders.set("Content-Type", upCt);
      const respBody = request.method === "HEAD" || NULL_BODY_STATUSES.has(upstream.status) ? null : upstream.body;
      return new Response(respBody, { status: upstream.status, headers: respHeaders });
    }

    return jsonErrorResponse(404, "E_NOT_FOUND", "Plugin web assets not available");
  };
}

module.exports = {
  AA_PLUGIN_SCHEME,
  AA_PLUGIN_HOST_SUFFIX,
  AA_PLUGIN_PRIVILEGES,
  computeHubOriginHash,
  parsePluginOriginHost,
  buildPluginOrigin,
  buildPluginWebviewCsp,
  createPluginNonceStore,
  verifyPluginRequestAntiCsrf,
  resolveSafePluginAssetPath,
  isSafePluginSubPath,
  isAllowedPluginFrameNavigation,
  isAllowedAnySubframeNavigation,
  createPluginProtocolHandler,
};
