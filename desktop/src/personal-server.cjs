"use strict";

/**
 * Personal Computer as Server (Mobile Remote Access) controller for Desktop local mode.
 *
 * Security invariants:
 * - Zero shell execution: all `tailscale` CLI calls use `execFile(..., { shell: false })` with argument arrays.
 * - Binary discovery strictly uses fixed OS install locations (never user-supplied paths, never world-writable files).
 * - Hard blocks `tailscale funnel` (public internet exposure) and `tailscale serve reset` (wiping unrelated rules).
 * - Strict `.ts.net` regex (>= 3 labels, no wildcards/control chars) and `https://login.tailscale.com/` auth URL allowlist.
 * - Custom tunnel verification enforces single-FQDN `https://`, DNS SSRF blocklist (IPv4/IPv6/mapped), `redirect: 'error'`,
 *   and ephemeral HMAC-SHA256 challenge-response ownership proof against this computer's local gateway.
 * - LAN mode binds strictly to an explicit RFC1918 IPv4 interface and filters inbound connections to private IP ranges.
 * - Sleep prevention uses Electron `powerSaveBlocker('prevent-app-suspension')` only when explicitly toggled ON (default OFF);
 *   never mutates OS `pmset` or power settings.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dns = require("node:dns");
const https = require("node:https");
const net = require("node:net");
const { execFile } = require("node:child_process");
const { createHmac, timingSafeEqual } = require("node:crypto");

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const VALID_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)$/;
const NUMERIC_OR_HEX_LABEL_RE = /^(?:\d+|0x[0-9a-f]+)$/i;
const IPV6_HEXTET_RE = /^[0-9a-f]{1,4}$/i;
const IPV6_ZONE_RE = /^[a-z0-9._-]+$/i;
const TS_NET_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.ts\.net$/;
const CTRL_OR_WS_RE = /[\u0000-\u0020\u007f]/;
const ALLOWED_TS_HTTPS_PORTS = new Set([443, 8443]);
const MANAGED_GATEWAY_PORTS = new Set([47921, 47922, 47923, 47924, 47925]);
const VIRTUAL_NIC_RE = /^(?:lo\d*|utun\d*|tun\d*|tap\d*|docker\d*|br-[0-9a-f]+|veth[0-9a-z]+|vmnet\d*|vboxnet\d*|tailscale\d*|wg\d*|awdl\d*|llw\d*|anpi\d*|bridge\d*|ap\d*|gif\d*|stf\d*)$/i;
const PREFERRED_NIC_RE = /^(?:en0|en1|wlan0|wlp\w+|wi-?fi|ethernet|eth0)$/i;

function makeError(code, detail, extra = {}) {
  const err = new Error(code);
  err.code = code;
  if (detail) err.detail = String(detail);
  Object.assign(err, extra);
  return err;
}

function normalizeTailscaleHostname(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\.$/, "").toLowerCase();
  if (!trimmed || trimmed.length > 253 || CTRL_OR_WS_RE.test(trimmed)) return null;
  if (!TS_NET_RE.test(trimmed)) return null;
  return trimmed;
}

function isValidTailscaleHostname(raw) {
  return normalizeTailscaleHostname(raw) !== null;
}

function isAllowedTailscaleAuthUrl(raw) {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  if (!s || s.length > 1024 || CTRL_OR_WS_RE.test(s)) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    if (u.hostname.toLowerCase() !== "login.tailscale.com") return false;
    if (u.port && u.port !== "443") return false;
    return true;
  } catch {
    return false;
  }
}

function parseStrictIpv4(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!/^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(s)) {
    return null;
  }
  const parts = s.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isPrivateLanIpv4(raw) {
  const octets = parseStrictIpv4(raw);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function parseStrictIpv6(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s || CTRL_OR_WS_RE.test(s)) return null;
  if (s.startsWith("[") || s.endsWith("]")) {
    if (!s.startsWith("[") || !s.endsWith("]")) return null;
    s = s.slice(1, -1);
  }
  const pctIdx = s.indexOf("%");
  if (pctIdx !== -1) {
    const zone = s.slice(pctIdx + 1);
    if (!zone || !IPV6_ZONE_RE.test(zone)) return null;
    s = s.slice(0, pctIdx);
  }
  if (!s.includes(":")) return null;
  const dblParts = s.split("::");
  if (dblParts.length > 2) return null;

  const parseSide = (side, allowIpv4Tail) => {
    if (side === "") return [];
    if (side.startsWith(":") || side.endsWith(":")) return null;
    const tokens = side.split(":");
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes(".")) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null;
        const v4 = parseStrictIpv4(tok);
        if (!v4) return null;
        out.push(((v4[0] << 8) | v4[1]) & 0xffff, ((v4[2] << 8) | v4[3]) & 0xffff);
      } else {
        if (!IPV6_HEXTET_RE.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  let hextets;
  if (dblParts.length === 2) {
    const left = parseSide(dblParts[0], false);
    const right = parseSide(dblParts[1], true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    const full = parseSide(dblParts[0], true);
    if (!full || full.length !== 8) return null;
    hextets = full;
  }
  return hextets.length === 8 ? hextets : null;
}

function extractMappedIpv4FromHextets(h) {
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return [(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff];
  }
  return null;
}

function isBlockedIpv4Octets(v4) {
  const [a, b, c] = v4;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateClientIpv4Octets(v4) {
  const [a, b] = v4;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateClientRemoteIp(raw) {
  if (typeof raw !== "string") return false;
  const cleaned = raw.trim();
  if (!cleaned) return false;
  const v4 = parseStrictIpv4(cleaned);
  if (v4) return isPrivateClientIpv4Octets(v4);
  const h = parseStrictIpv6(cleaned);
  if (!h) return false;
  const mapped = extractMappedIpv4FromHextets(h);
  if (mapped) return isPrivateClientIpv4Octets(mapped);
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
    return true;
  }
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  return false;
}

function isBlockedSsrfIp(raw) {
  if (typeof raw !== "string") return true;
  const cleaned = raw.trim();
  if (!cleaned) return true;
  const v4 = parseStrictIpv4(cleaned);
  if (v4) return isBlockedIpv4Octets(v4);
  const h = parseStrictIpv6(cleaned);
  if (!h) return true; // Fail closed on unparseable / non-canonical IP strings
  const mapped = extractMappedIpv4FromHextets(h);
  if (mapped) return isBlockedIpv4Octets(mapped);
  // ::/96 — unspecified ::, loopback ::1, deprecated IPv4-compatible ::a.b.c.d
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return true;
  // ::ffff:0:0:0/96 — RFC 2765 IPv4-translated
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) return true;
  // 64:ff9b::/96 (RFC 6052 well-known NAT64) & 64:ff9b:1::/48 (RFC 8215 local-use NAT64)
  if (h[0] === 0x0064 && h[1] === 0xff9b && ((h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) || h[2] === 0x0001)) {
    return true;
  }
  // 100::/64 — Discard-Only
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  // 2001::/32 — Teredo
  if (h[0] === 0x2001 && h[1] === 0x0000) return true;
  // 2001:db8::/32 — Documentation
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
  // 2002::/16 — 6to4
  if (h[0] === 0x2002) return true;
  // fc00::/7 — ULA
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 — Link-local
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 — Deprecated site-local
  if ((h[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 — Multicast
  if ((h[0] & 0xff00) === 0xff00) return true;
  return false;
}

function validateCustomTunnelUrl(raw) {
  if (typeof raw !== "string") return { ok: false, code: "E_VALIDATION", reason: "empty_url" };
  const s = raw.trim();
  if (!s || s.length > 300 || CTRL_OR_WS_RE.test(s) || s.includes("\\")) {
    return { ok: false, code: "E_VALIDATION", reason: "invalid_chars" };
  }
  if (s.includes("*")) {
    return { ok: false, code: "E_VALIDATION", reason: "wildcard_forbidden" };
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, code: "E_VALIDATION", reason: "invalid_url" };
  }
  if (u.protocol !== "https:") {
    return { ok: false, code: "E_HTTPS_REQUIRED", reason: "https_required" };
  }
  if (u.username || u.password) {
    return { ok: false, code: "E_VALIDATION", reason: "credentials_forbidden" };
  }
  if (u.search || u.hash) {
    return { ok: false, code: "E_VALIDATION", reason: "query_or_hash_forbidden" };
  }
  if (u.pathname !== "" && u.pathname !== "/") {
    return { ok: false, code: "E_VALIDATION", reason: "subpath_forbidden" };
  }
  const hostname = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname || hostname.length > 253) {
    return { ok: false, code: "E_VALIDATION", reason: "invalid_hostname" };
  }
  const hostNoTrailDot = hostname.replace(/\.$/, "");
  if (
    hostNoTrailDot === "localhost" ||
    hostNoTrailDot.endsWith(".localhost") ||
    hostNoTrailDot.endsWith(".local") ||
    hostNoTrailDot.endsWith(".internal") ||
    hostNoTrailDot.endsWith(".arpa")
  ) {
    return { ok: false, code: "E_SSRF_BLOCKED", reason: "local_domain_forbidden" };
  }
  const labels = hostname.split(".");
  if (
    parseStrictIpv4(hostname) !== null ||
    hostname.includes(":") ||
    (labels.length >= 1 && labels.every((l) => NUMERIC_OR_HEX_LABEL_RE.test(l)))
  ) {
    return { ok: false, code: "E_SSRF_BLOCKED", reason: "ip_literal_forbidden" };
  }
  if (labels.length < 2 || labels.some((l) => !DNS_LABEL_RE.test(l))) {
    return { ok: false, code: "E_VALIDATION", reason: "invalid_fqdn" };
  }
  if (!VALID_TLD_RE.test(labels[labels.length - 1])) {
    return { ok: false, code: "E_VALIDATION", reason: "invalid_tld" };
  }
  const port = u.port && u.port !== "443" ? `:${u.port}` : "";
  const host = `${hostname}${port}`;
  return { ok: true, url: `https://${host}`, host, hostname };
}

function normalizeHostHeader(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (!s || s.length > 260 || CTRL_OR_WS_RE.test(s)) return null;
  if (s.includes(",") || s.includes("/") || s.includes("\\") || s.includes("@")) return null;
  return s;
}

function normalizeTailscaleHttpsPort(raw) {
  const n = Number(raw);
  if (ALLOWED_TS_HTTPS_PORTS.has(n)) return n;
  return 443;
}

function normalizeLanPort(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) return 47929;
  return n;
}

/**
 * Controlled OS-fixed Tailscale binary allowlist (zero PATH search, zero user-supplied paths).
 */
function candidateTailscalePaths(platform = process.platform, env = process.env) {
  if (platform === "darwin") {
    return [
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
    ];
  }
  if (platform === "win32") {
    const pf = env?.ProgramFiles || "C:\\Program Files";
    const pf86 = env?.["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    return [
      path.win32.join(pf, "Tailscale", "tailscale.exe"),
      path.win32.join(pf86, "Tailscale", "tailscale.exe"),
    ];
  }
  return ["/usr/bin/tailscale", "/usr/local/bin/tailscale"];
}

function trustedTailscalePrefixes(platform = process.platform, env = process.env) {
  if (platform === "darwin") {
    return [
      "/Applications/Tailscale.app/",
      "/opt/homebrew/Cellar/tailscale/",
      "/usr/local/Cellar/tailscale/",
      "/usr/local/bin/",
    ];
  }
  if (platform === "win32") {
    const pf = env?.ProgramFiles || "C:\\Program Files";
    const pf86 = env?.["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    return [
      `${path.win32.join(pf, "Tailscale")}\\`.toLowerCase(),
      `${path.win32.join(pf86, "Tailscale")}\\`.toLowerCase(),
    ];
  }
  return ["/usr/bin/", "/usr/local/bin/"];
}

function isInsideTrustedTailscalePrefix(resolvedPath, platform, env) {
  if (typeof resolvedPath !== "string" || !resolvedPath) return false;
  const prefixes = trustedTailscalePrefixes(platform, env);
  if (platform === "win32") {
    const norm = path.win32.normalize(resolvedPath).toLowerCase();
    return prefixes.some((p) => norm.startsWith(p));
  }
  const norm = path.posix.normalize(resolvedPath);
  return prefixes.some((p) => norm.startsWith(p));
}

function findTailscaleBinary(hooks = {}) {
  const platform = hooks.platform || process.platform;
  const env = hooks.env || process.env;
  const fsImpl = hooks.fsImpl || fs;
  const currentUid = typeof hooks.uid === "number"
    ? hooks.uid
    : (platform !== "win32" && typeof process.getuid === "function" ? process.getuid() : null);
  const isTrustedUid = (uid) => {
    if (typeof uid !== "number") return true;
    return uid === 0 || (currentUid !== null && uid === currentUid);
  };
  const checkParentDirSafe = (filePath) => {
    if (platform === "win32") return true;
    const parentDir = path.posix.dirname(filePath);
    if (!parentDir || parentDir === filePath) return false;
    try {
      const dSt = fsImpl.statSync(parentDir);
      if (!dSt) return false;
      if (typeof dSt.isDirectory === "function" && !dSt.isDirectory()) return false;
      if (typeof dSt.mode === "number" && (dSt.mode & 0o002) !== 0) return false;
      if (!isTrustedUid(dSt.uid)) return false;
      return true;
    } catch {
      return false;
    }
  };
  const candidates = candidateTailscalePaths(platform, env);
  for (const cand of candidates) {
    try {
      if (!fsImpl.existsSync(cand)) continue;
      // Inspect link/entry itself with lstatSync before resolving symlink target.
      const lstatFn = typeof fsImpl.lstatSync === "function" ? fsImpl.lstatSync.bind(fsImpl) : fsImpl.statSync.bind(fsImpl);
      const lst = lstatFn(cand);
      if (!lst) continue;
      const isFileOrLink = (typeof lst.isFile === "function" && lst.isFile())
        || (typeof lst.isSymbolicLink === "function" && lst.isSymbolicLink());
      if (!isFileOrLink) continue;
      if (platform !== "win32") {
        if (typeof lst.mode === "number" && (lst.mode & 0o002) !== 0) continue;
        if (!isTrustedUid(lst.uid)) continue;
        if (!checkParentDirSafe(cand)) continue;
      }

      const realPath = typeof fsImpl.realpathSync === "function" ? fsImpl.realpathSync(cand) : cand;
      if (!isInsideTrustedTailscalePrefix(realPath, platform, env)) continue;

      const st = fsImpl.statSync(realPath);
      if (!st || typeof st.isFile !== "function" || !st.isFile()) continue;
      if (platform !== "win32") {
        if (typeof st.mode === "number") {
          // Reject world-writable binaries and non-executable files.
          if ((st.mode & 0o002) !== 0) continue;
          if ((st.mode & 0o111) === 0) continue;
        }
        if (!isTrustedUid(st.uid)) continue;
        if (path.posix.dirname(realPath) !== path.posix.dirname(cand) && !checkParentDirSafe(realPath)) {
          continue;
        }
      }
      return realPath;
    } catch {
      /* try next controlled path */
    }
  }
  return null;
}

function runTailscaleCli(bin, args, hooks = {}) {
  if (!bin || typeof bin !== "string") {
    return Promise.reject(makeError("E_TAILSCALE_NOT_INSTALLED", "Tailscale binary not found"));
  }
  if (!Array.isArray(args) || args.length === 0) {
    return Promise.reject(makeError("E_VALIDATION", "Invalid Tailscale CLI args"));
  }
  for (const a of args) {
    if (typeof a !== "string" || /[\x00\r\n]/.test(a)) {
      return Promise.reject(makeError("E_VALIDATION", "Unsafe argument rejected"));
    }
    if (a.trim().toLowerCase() === "funnel") {
      return Promise.reject(makeError("E_FORBIDDEN", "tailscale funnel is strictly forbidden in personal server mode"));
    }
  }
  if (args[0] === "serve" && args.some((a) => a.trim().toLowerCase() === "reset")) {
    return Promise.reject(makeError("E_FORBIDDEN", "tailscale serve reset is strictly forbidden"));
  }
  const timeoutMs = Number.isInteger(hooks.timeoutMs) && hooks.timeoutMs > 0 ? hooks.timeoutMs : 15_000;
  const execImpl = hooks.execFileImpl || execFile;
  return new Promise((resolve) => {
    execImpl(
      bin,
      args,
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : String(stdout || "");
        const errOut = typeof stderr === "string" ? stderr : String(stderr || "");
        if (err) {
          resolve({
            ok: false,
            code: typeof err.code === "number" ? err.code : 1,
            stdout: out,
            stderr: errOut || String(err.message || ""),
          });
          return;
        }
        resolve({ ok: true, code: 0, stdout: out, stderr: errOut });
      },
    );
  });
}

function extractTailscaleAuthUrl(text) {
  const s = String(text || "");
  const matches = s.match(/https:\/\/login\.tailscale\.com\/[^\s"'<>)\]]+/g);
  if (!matches) return undefined;
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;!?]+$/, "");
    if (isAllowedTailscaleAuthUrl(cleaned)) return cleaned;
  }
  return undefined;
}

function parseLoopbackProxyPort(proxyTarget) {
  if (typeof proxyTarget !== "string") return null;
  const m = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})(?:\/.*)?$/i.exec(proxyTarget.trim());
  if (!m) return null;
  const port = Number(m[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/**
 * Parse `tailscale serve status --json` output into per-HTTPS-port mappings.
 * Strictly fail-closed: returns `{ ok: false, byPort }` on invalid JSON / non-object,
 * detects Proxy, Path, Text, multi-handler mounts, and raw TCP port bindings so unrelated
 * user services are never overwritten.
 */
function parseTailscaleServeStatus(rawJson, { gatewayPort, ownedGatewayPort } = {}) {
  const byPort = new Map();
  let parsed = null;
  try {
    if (typeof rawJson === "string") {
      const trimmed = rawJson.trim();
      if (!trimmed) return { ok: false, byPort };
      parsed = JSON.parse(trimmed);
    } else {
      parsed = rawJson;
    }
  } catch {
    return { ok: false, byPort };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, byPort };
  }

  const describeHandler = (mountPath, handler) => {
    if (!handler || typeof handler !== "object") return `mount:${mountPath}`;
    if (typeof handler.Proxy === "string" && handler.Proxy.trim()) return handler.Proxy.trim();
    if (typeof handler.Path === "string" && handler.Path.trim()) return `path:${handler.Path.trim()}`;
    if (typeof handler.Text === "string") return `text:${mountPath}`;
    return `mount:${mountPath}`;
  };

  const web = parsed.Web && typeof parsed.Web === "object" && !Array.isArray(parsed.Web) ? parsed.Web : null;
  if (web) {
    for (const [hostPort, cfg] of Object.entries(web)) {
      const portMatch = /:(\d{1,5})$/.exec(String(hostPort));
      if (!portMatch) continue;
      const httpsPort = Number(portMatch[1]);
      if (!ALLOWED_TS_HTTPS_PORTS.has(httpsPort)) continue;
      const handlers = cfg && typeof cfg === "object" && cfg.Handlers && typeof cfg.Handlers === "object" && !Array.isArray(cfg.Handlers)
        ? cfg.Handlers
        : null;
      const entries = handlers ? Object.entries(handlers).filter(([, h]) => h && typeof h === "object") : [];
      if (entries.length === 0) continue;

      let nextEntry;
      if (
        entries.length === 1 &&
        entries[0][0] === "/" &&
        typeof entries[0][1].Proxy === "string" &&
        entries[0][1].Proxy.trim()
      ) {
        const proxy = entries[0][1].Proxy.trim();
        const upstreamPort = parseLoopbackProxyPort(proxy);
        const matchesCurrentGateway = Boolean(gatewayPort && upstreamPort === gatewayPort);
        const isAnywhereOwned = Boolean(
          matchesCurrentGateway ||
          (ownedGatewayPort && upstreamPort === ownedGatewayPort) ||
          (upstreamPort && MANAGED_GATEWAY_PORTS.has(upstreamPort)),
        );
        nextEntry = {
          httpsPort,
          proxy,
          upstreamPort,
          matchesCurrentGateway,
          isAnywhereOwned,
        };
      } else {
        // Non-proxy (Path/Text), non-root mount, or multi-handler config -> never claim ownership or overwrite!
        const nonOwned = entries.find(([m, h]) => {
          if (m !== "/") return true;
          const p = typeof h.Proxy === "string" ? h.Proxy.trim() : "";
          const uPort = parseLoopbackProxyPort(p);
          return !(
            (gatewayPort && uPort === gatewayPort) ||
            (ownedGatewayPort && uPort === ownedGatewayPort) ||
            (uPort && MANAGED_GATEWAY_PORTS.has(uPort))
          );
        }) || entries[0];
        nextEntry = {
          httpsPort,
          proxy: describeHandler(nonOwned[0], nonOwned[1]),
          upstreamPort: null,
          matchesCurrentGateway: false,
          isAnywhereOwned: false,
        };
      }

      const existing = byPort.get(httpsPort);
      // Never replace an existing non-owned conflict with an owned record on the same port.
      if (!existing || existing.isAnywhereOwned) {
        byPort.set(httpsPort, nextEntry);
      }
    }
  }

  const tcp = parsed.TCP && typeof parsed.TCP === "object" && !Array.isArray(parsed.TCP) ? parsed.TCP : null;
  if (tcp) {
    for (const [portKey, tcpCfg] of Object.entries(tcp)) {
      const tcpPort = Number(portKey);
      if (!ALLOWED_TS_HTTPS_PORTS.has(tcpPort)) continue;
      if (!tcpCfg || typeof tcpCfg !== "object") continue;
      const tcpForward = typeof tcpCfg.TCPForward === "string" && tcpCfg.TCPForward.trim() ? tcpCfg.TCPForward.trim() : "";
      const terminateTls = typeof tcpCfg.TerminateTLS === "string" && tcpCfg.TerminateTLS.trim() ? tcpCfg.TerminateTLS.trim() : "";
      const isHttpsOnly = tcpCfg.HTTPS === true && !tcpForward && !terminateTls;
      if (tcpForward || terminateTls || (!isHttpsOnly && Object.keys(tcpCfg).length > 0)) {
        byPort.set(tcpPort, {
          httpsPort: tcpPort,
          proxy: tcpForward ? `tcp:${tcpForward}` : (terminateTls ? `tls:${terminateTls}` : "tcp"),
          upstreamPort: null,
          matchesCurrentGateway: false,
          isAnywhereOwned: false,
        });
      } else if (isHttpsOnly && !byPort.has(tcpPort)) {
        byPort.set(tcpPort, {
          httpsPort: tcpPort,
          proxy: "https-listener",
          upstreamPort: null,
          matchesCurrentGateway: false,
          isAnywhereOwned: false,
        });
      }
    }
  }

  return { ok: true, byPort };
}

async function probeTailscale({ gatewayPort, httpsPort = 443, ownedGatewayPort } = {}, hooks = {}) {
  const targetHttpsPort = normalizeTailscaleHttpsPort(httpsPort);
  const bin = findTailscaleBinary(hooks);
  if (!bin) {
    return {
      state: "not_installed",
      installed: false,
      httpsEnabled: false,
      certDomains: [],
      httpsPort: targetHttpsPort,
    };
  }

  const statusRes = await runTailscaleCli(bin, ["status", "--json"], hooks);
  const trimmedStatusOut = typeof statusRes.stdout === "string" ? statusRes.stdout.trim() : "";
  let statusJson = null;
  if (trimmedStatusOut) {
    try {
      const parsed = JSON.parse(trimmedStatusOut);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        statusJson = parsed;
      }
    } catch {
      statusJson = null;
    }
  }

  const rawBackendState = typeof statusJson?.BackendState === "string" ? statusJson.BackendState.trim() : "";
  if (!statusJson || (!statusRes.ok && !rawBackendState)) {
    const combined = `${statusRes.stderr}\n${statusRes.stdout}`;
    const authUrl = extractTailscaleAuthUrl(combined);
    if (/logged out|needs\s*login|not logged in/i.test(combined)) {
      return {
        state: "needs_login",
        installed: true,
        binaryPath: bin,
        httpsEnabled: false,
        certDomains: [],
        httpsPort: targetHttpsPort,
        ...(authUrl ? { authUrl } : {}),
      };
    }
    return {
      state: "stopped",
      installed: true,
      binaryPath: bin,
      httpsEnabled: false,
      certDomains: [],
      httpsPort: targetHttpsPort,
      errorCode: "E_TAILSCALE_STATUS_FAILED",
      errorDetail: (statusRes.stderr || statusRes.stdout || "Unable to query Tailscale daemon").trim().slice(0, 240),
    };
  }

  const version = typeof statusJson.Version === "string" ? statusJson.Version.trim().slice(0, 64) : undefined;
  const backendState = rawBackendState;
  const rawAuthUrl = typeof statusJson.AuthURL === "string" && isAllowedTailscaleAuthUrl(statusJson.AuthURL)
    ? statusJson.AuthURL.trim()
    : extractTailscaleAuthUrl(`${statusRes.stderr}\n${statusRes.stdout}`);

  if (backendState === "NeedsLogin" || backendState === "NoState") {
    return {
      state: "needs_login",
      installed: true,
      binaryPath: bin,
      ...(version ? { version } : {}),
      backendState,
      httpsEnabled: false,
      certDomains: [],
      httpsPort: targetHttpsPort,
      ...(rawAuthUrl ? { authUrl: rawAuthUrl } : {}),
    };
  }
  if (backendState !== "Running") {
    return {
      state: "stopped",
      installed: true,
      binaryPath: bin,
      ...(version ? { version } : {}),
      ...(backendState ? { backendState } : {}),
      httpsEnabled: false,
      certDomains: [],
      httpsPort: targetHttpsPort,
      ...(rawAuthUrl ? { authUrl: rawAuthUrl } : {}),
      ...(!backendState
        ? {
            errorCode: "E_TAILSCALE_STATUS_FAILED",
            errorDetail: "Missing BackendState in tailscale status --json output",
          }
        : {}),
    };
  }

  const selfObj = statusJson.Self && typeof statusJson.Self === "object" ? statusJson.Self : {};
  const dnsName = normalizeTailscaleHostname(selfObj.DNSName);
  const tailnetName = typeof statusJson.CurrentTailnet?.Name === "string"
    ? statusJson.CurrentTailnet.Name.trim().slice(0, 128)
    : undefined;
  const certDomains = Array.isArray(statusJson.CertDomains)
    ? statusJson.CertDomains.map((d) => normalizeTailscaleHostname(d)).filter(Boolean)
    : [];
  const httpsEnabled = Boolean(dnsName && certDomains.includes(dnsName));
  const derpRegion = typeof selfObj.Relay === "string" && selfObj.Relay.trim()
    ? selfObj.Relay.trim().toLowerCase().slice(0, 24)
    : undefined;

  if (!dnsName || !httpsEnabled) {
    return {
      state: "https_off",
      installed: true,
      binaryPath: bin,
      ...(version ? { version } : {}),
      backendState: "Running",
      ...(dnsName ? { dnsName } : {}),
      ...(tailnetName ? { tailnetName } : {}),
      httpsEnabled: false,
      certDomains,
      httpsPort: targetHttpsPort,
      ...(derpRegion ? { derpRegion } : {}),
    };
  }

  const serveRes = await runTailscaleCli(bin, ["serve", "status", "--json"], hooks);
  if (!serveRes.ok) {
    return {
      state: "error",
      installed: true,
      binaryPath: bin,
      ...(version ? { version } : {}),
      backendState: "Running",
      dnsName,
      ...(tailnetName ? { tailnetName } : {}),
      httpsEnabled: true,
      certDomains,
      httpsPort: targetHttpsPort,
      ...(derpRegion ? { derpRegion } : {}),
      errorCode: "E_TAILSCALE_SERVE_STATUS_FAILED",
      errorDetail: (serveRes.stderr || serveRes.stdout || "Unable to query Tailscale Serve status").trim().slice(0, 240),
    };
  }
  const serveInfo = parseTailscaleServeStatus(serveRes.stdout, { gatewayPort, ownedGatewayPort });
  if (!serveInfo.ok) {
    return {
      state: "error",
      installed: true,
      binaryPath: bin,
      ...(version ? { version } : {}),
      backendState: "Running",
      dnsName,
      ...(tailnetName ? { tailnetName } : {}),
      httpsEnabled: true,
      certDomains,
      httpsPort: targetHttpsPort,
      ...(derpRegion ? { derpRegion } : {}),
      errorCode: "E_TAILSCALE_SERVE_STATUS_FAILED",
      errorDetail: "Unable to parse tailscale serve status --json output",
    };
  }

  const targetMapping = serveInfo.byPort.get(targetHttpsPort);
  const altPort = targetHttpsPort === 443 ? 8443 : 443;
  const altMapping = serveInfo.byPort.get(altPort);
  const publicUrlForPort = (p) => (p === 443 ? `https://${dnsName}` : `https://${dnsName}:${p}`);

  // Always check conflict on the requested targetHttpsPort BEFORE falling back to altPort,
  // so switching 443 <-> 8443 can never silently overwrite an unrelated user service.
  if (targetMapping && !targetMapping.isAnywhereOwned) {
    return {
      state: "port_conflict",
      installed: true,
      binaryPath: bin,
      ...(version ? { version } : {}),
      backendState: "Running",
      dnsName,
      ...(tailnetName ? { tailnetName } : {}),
      httpsEnabled: true,
      certDomains,
      httpsPort: targetHttpsPort,
      publicUrl: publicUrlForPort(targetHttpsPort),
      conflictPort: targetHttpsPort,
      conflictTarget: targetMapping.proxy,
      ...(derpRegion ? { derpRegion } : {}),
      errorCode: "E_TAILSCALE_PORT_CONFLICT",
    };
  }

  const chosenActive = targetMapping?.matchesCurrentGateway
    ? targetMapping
    : (altMapping?.matchesCurrentGateway ? altMapping : null);

  if (chosenActive) {
    return {
      state: "running",
      installed: true,
      binaryPath: bin,
      ...(version ? { version } : {}),
      backendState: "Running",
      dnsName,
      ...(tailnetName ? { tailnetName } : {}),
      httpsEnabled: true,
      certDomains,
      httpsPort: chosenActive.httpsPort,
      publicUrl: publicUrlForPort(chosenActive.httpsPort),
      activeProxyTarget: chosenActive.proxy,
      portDrifted: false,
      ...(derpRegion ? { derpRegion } : {}),
    };
  }

  const driftedMapping = targetMapping?.isAnywhereOwned
    ? targetMapping
    : (altMapping?.isAnywhereOwned ? altMapping : null);

  return {
    state: "ready",
    installed: true,
    binaryPath: bin,
    ...(version ? { version } : {}),
    backendState: "Running",
    dnsName,
    ...(tailnetName ? { tailnetName } : {}),
    httpsEnabled: true,
    certDomains,
    httpsPort: targetHttpsPort,
    publicUrl: publicUrlForPort(targetHttpsPort),
    ...(driftedMapping
      ? { activeProxyTarget: driftedMapping.proxy, portDrifted: true }
      : { portDrifted: false }),
    ...(derpRegion ? { derpRegion } : {}),
  };
}

async function enableTailscaleServe({ gatewayPort, httpsPort = 443, ownedGatewayPort } = {}, hooks = {}) {
  const gwPort = Number(gatewayPort);
  if (!Number.isInteger(gwPort) || gwPort < 1 || gwPort > 65535) {
    throw makeError("E_VALIDATION", "Invalid local gateway port");
  }
  const tsPort = normalizeTailscaleHttpsPort(httpsPort);
  const probe = await probeTailscale({ gatewayPort: gwPort, httpsPort: tsPort, ownedGatewayPort }, hooks);
  if (probe.state === "not_installed") {
    throw makeError("E_TAILSCALE_NOT_INSTALLED", "Tailscale is not installed on this computer");
  }
  if (probe.state === "needs_login") {
    throw makeError("E_TAILSCALE_NEEDS_LOGIN", "Tailscale is installed but not signed in", {
      ...(probe.authUrl ? { authUrl: probe.authUrl } : {}),
    });
  }
  if (probe.state === "stopped") {
    throw makeError("E_TAILSCALE_STOPPED", probe.errorDetail || "Tailscale daemon is not running");
  }
  if (probe.state === "https_off" || !probe.dnsName) {
    throw makeError("E_TAILSCALE_HTTPS_DISABLED", "Enable MagicDNS and HTTPS Certificates in Tailscale Admin Console first");
  }
  if (probe.state === "port_conflict") {
    throw makeError("E_TAILSCALE_PORT_CONFLICT", `Tailscale Serve port ${probe.conflictPort} is already proxying ${probe.conflictTarget}`, {
      conflictPort: probe.conflictPort,
      conflictTarget: probe.conflictTarget,
    });
  }
  if (probe.state === "error") {
    throw makeError(probe.errorCode || "E_TAILSCALE_SERVE_STATUS_FAILED", probe.errorDetail || "Unable to verify Tailscale Serve status");
  }

  // Strictly `tailscale serve` (tailnet-private only), NEVER `tailscale funnel`.
  const upstream = `http://127.0.0.1:${gwPort}`;
  const res = await runTailscaleCli(
    probe.binaryPath,
    ["serve", "--bg", `--https=${tsPort}`, upstream],
    hooks,
  );
  if (!res.ok) {
    const combined = `${res.stderr}\n${res.stdout}`;
    const authUrl = extractTailscaleAuthUrl(combined);
    if (authUrl || /serve.*not enabled|enable serve/i.test(combined)) {
      throw makeError("E_TAILSCALE_SERVE_AUTH_REQUIRED", "Tailscale Serve requires one-time approval in the Tailscale Admin Console", {
        ...(authUrl ? { authUrl } : {}),
      });
    }
    throw makeError("E_TAILSCALE_SERVE_FAILED", (res.stderr || res.stdout || "tailscale serve failed").trim().slice(0, 300));
  }

  const allowedHost = tsPort === 443 ? probe.dnsName : `${probe.dnsName}:${tsPort}`;
  const publicUrl = `https://${allowedHost}`;
  return {
    ok: true,
    dnsName: probe.dnsName,
    httpsPort: tsPort,
    publicUrl,
    allowedHost,
    ...(probe.derpRegion ? { derpRegion: probe.derpRegion } : {}),
    probe: { ...probe, state: "running", httpsPort: tsPort, publicUrl, activeProxyTarget: upstream, portDrifted: false },
  };
}

async function disableTailscaleServe({ httpsPort = 443, gatewayPort, ownedGatewayPort } = {}, hooks = {}) {
  const bin = findTailscaleBinary(hooks);
  if (!bin) return { ok: true, skipped: true };
  const tsPort = normalizeTailscaleHttpsPort(httpsPort);
  // Fail-closed ownership verification: never turn off a Tailscale port owned by another user app.
  const serveRes = await runTailscaleCli(bin, ["serve", "status", "--json"], hooks);
  if (!serveRes.ok) {
    return {
      ok: false,
      httpsPort: tsPort,
      code: "E_TAILSCALE_SERVE_STATUS_FAILED",
      detail: (serveRes.stderr || serveRes.stdout || "Unable to verify Tailscale Serve status before disable").trim().slice(0, 200),
    };
  }
  const serveInfo = parseTailscaleServeStatus(serveRes.stdout, { gatewayPort, ownedGatewayPort });
  if (!serveInfo.ok) {
    return {
      ok: false,
      httpsPort: tsPort,
      code: "E_TAILSCALE_SERVE_STATUS_FAILED",
      detail: "Unable to parse Tailscale Serve status before disable",
    };
  }
  const existing = serveInfo.byPort.get(tsPort);
  if (!existing) {
    return { ok: true, skipped: true, httpsPort: tsPort };
  }
  if (!existing.isAnywhereOwned) {
    return {
      ok: false,
      skipped: true,
      httpsPort: tsPort,
      code: "E_TAILSCALE_PORT_CONFLICT",
      detail: `Refusing to disable Tailscale port ${tsPort}: currently serving ${existing.proxy}`,
    };
  }
  // Strictly remove ONLY the specific HTTPS port we own; NEVER call `tailscale serve reset`.
  const res = await runTailscaleCli(bin, ["serve", `--https=${tsPort}`, "off"], hooks);
  return { ok: res.ok, httpsPort: tsPort, ...(res.ok ? {} : { detail: (res.stderr || res.stdout).trim().slice(0, 200) }) };
}

async function resolveHostnameAllIps(hostname, hooks = {}) {
  if (typeof hooks.dnsLookupImpl === "function") {
    const res = await hooks.dnsLookupImpl(hostname);
    if (Array.isArray(res)) return res.map((x) => (typeof x === "string" ? x : x?.address)).filter(Boolean);
    return typeof res === "string" && res ? [res] : [];
  }
  const lookupPromise = dns.promises.lookup(hostname, { all: true, verbatim: true }).then((list) =>
    Array.isArray(list) ? list.map((r) => r?.address).filter(Boolean) : [],
  );
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(makeError("E_DNS_TIMEOUT", "DNS lookup timed out")), 5_000);
    timer.unref?.();
  });
  try {
    return await Promise.race([lookupPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function computeGatewayProbeProof(secret, challenge) {
  return createHmac("sha256", String(secret)).update(String(challenge)).digest("hex");
}

function verifyGatewayProbeProof(secret, challenge, provided) {
  if (typeof provided !== "string" || !/^[0-9a-f]{64}$/i.test(provided.trim())) return false;
  const expectedBuf = Buffer.from(computeGatewayProbeProof(secret, challenge), "hex");
  const providedBuf = Buffer.from(provided.trim().toLowerCase(), "hex");
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Perform a single HTTPS GET strictly pinned to pre-validated public IPs so DNS rebinding (TOCTOU)
 * between dns.lookup() and the TCP connection is impossible. Never follows 3xx redirects, enforces a
 * hard wall-clock total timeout (not just socket idle timeout), and caps response body size.
 */
function pinnedHttpsGetHealthz({ url, hostname, resolvedIps, headers, timeoutMs = 8_000, maxBytes = 16_384, requestImpl = https.request }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const safeRecords = [];
    for (const ip of resolvedIps) {
      if (isBlockedSsrfIp(ip)) continue;
      const fam = net.isIP(ip);
      if (fam === 4 || fam === 6) safeRecords.push({ address: ip, family: fam });
    }
    if (safeRecords.length === 0) {
      reject(makeError("E_SSRF_BLOCKED", "No safe validated public IPs available for pinned connection"));
      return;
    }

    let settled = false;
    let req;
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      reject(err);
    };
    const hardTimer = setTimeout(() => {
      const timeoutErr = makeError("E_CONNECTION_FAILED", "Tunnel verification timed out");
      try { req?.destroy(timeoutErr); } catch { /* ignore */ }
      finishReject(timeoutErr);
    }, timeoutMs);
    hardTimer.unref?.();

    req = requestImpl(
      {
        protocol: "https:",
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        servername: hostname,
        headers,
        agent: false,
        lookup: (_lookupHost, opts, cb) => {
          const callback = typeof opts === "function" ? opts : cb;
          const familyReq = typeof opts === "object" && opts ? Number(opts.family) : 0;
          const wantAll = typeof opts === "object" && opts && opts.all === true;
          const matching = familyReq === 4 || familyReq === 6
            ? safeRecords.filter((r) => r.family === familyReq)
            : safeRecords;
          if (matching.length === 0) {
            const notFound = new Error(`No validated IPv${familyReq} address available for ${hostname}`);
            notFound.code = "ENOTFOUND";
            callback(notFound);
            return;
          }
          if (wantAll) {
            callback(null, matching.map((r) => ({ address: r.address, family: r.family })));
          } else {
            callback(null, matching[0].address, matching[0].family);
          }
        },
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        if (status >= 300 && status < 400) {
          res.resume();
          res.destroy();
          req.destroy();
          finishReject(makeError("E_REDIRECT_FORBIDDEN", `HTTP ${status} redirect is forbidden during tunnel verification`));
          return;
        }
        const chunks = [];
        let total = 0;
        let overflowed = false;
        res.on("data", (chunk) => {
          if (overflowed || settled) return;
          total += chunk.length;
          if (total > maxBytes) {
            overflowed = true;
            res.destroy();
            req.destroy();
            finishReject(makeError("E_TUNNEL_MISMATCH", "/healthz response exceeded maximum allowed size"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (overflowed || settled) return;
          const rawBody = Buffer.concat(chunks).toString("utf8");
          finishResolve({
            ok: status >= 200 && status < 300,
            status,
            headers: {
              get: (k) => {
                const v = res.headers[String(k).toLowerCase()];
                return Array.isArray(v) ? v[0] : (v ?? null);
              },
            },
            json: async () => JSON.parse(rawBody),
          });
        });
        res.on("error", (err) => finishReject(err));
      },
    );
    req.setTimeout(timeoutMs, () => {
      const timeoutErr = makeError("E_CONNECTION_FAILED", "Tunnel verification timed out");
      req.destroy(timeoutErr);
      finishReject(timeoutErr);
    });
    req.on("error", (err) => finishReject(err));
    req.end();
  });
}

/**
 * Verify a Mode 2 custom domain / tunnel URL end-to-end:
 * 1. Strict `https://` single-FQDN syntax validation (no wildcards/creds/IPs/subpaths).
 * 2. DNS resolution SSRF check (every resolved A/AAAA record must be non-private, non-loopback, non-metadata).
 * 3. IP-pinned HTTPS GET (eliminating DNS rebinding TOCTOU, blocking redirects, capping body to 16 KiB) with
 *    ephemeral HMAC-SHA256 challenge-response probe to `<url>/healthz` proving the tunnel terminates at
 *    THIS computer's local gateway.
 */
async function verifyCustomTunnel({ url, beginProbe, endProbe }, hooks = {}) {
  const checked = validateCustomTunnelUrl(url);
  if (!checked.ok) {
    return { ok: false, code: checked.code, detail: checked.reason };
  }

  let resolvedIps = [];
  try {
    resolvedIps = await resolveHostnameAllIps(checked.hostname, hooks);
  } catch (err) {
    return {
      ok: false,
      code: err?.code || "E_DNS_FAILED",
      detail: err?.detail || err?.message || "DNS resolution failed",
    };
  }
  if (!resolvedIps.length) {
    return { ok: false, code: "E_DNS_FAILED", detail: "No DNS records found for hostname" };
  }
  const blocked = resolvedIps.find((ip) => isBlockedSsrfIp(ip));
  if (blocked) {
    return {
      ok: false,
      code: "E_SSRF_BLOCKED",
      detail: `Hostname resolves to a blocked private/loopback/reserved IP (${blocked})`,
      resolvedIps,
    };
  }

  const probeSession = typeof beginProbe === "function" ? beginProbe(checked.host) : null;
  const started = Date.now();
  try {
    const headers = {
      accept: "application/json",
      ...(probeSession?.challenge ? { "x-aa-tunnel-challenge": probeSession.challenge } : {}),
    };
    const res = typeof hooks.fetchImpl === "function"
      ? await hooks.fetchImpl(`${checked.url}/healthz`, {
          method: "GET",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(8_000),
        })
      : await pinnedHttpsGetHealthz({
          url: `${checked.url}/healthz`,
          hostname: checked.hostname,
          resolvedIps,
          headers,
          timeoutMs: 8_000,
        });
    const latencyMs = Math.max(1, Date.now() - started);
    if (!res.ok) {
      return {
        ok: false,
        code: "E_CONNECTION_FAILED",
        detail: `HTTP ${res.status} from ${checked.url}/healthz`,
        latencyMs,
        resolvedIps,
      };
    }
    const body = await res.json().catch(() => null);
    if (!body || body.ok !== true) {
      return {
        ok: false,
        code: "E_TUNNEL_MISMATCH",
        detail: "Unexpected /healthz response body",
        latencyMs,
        resolvedIps,
      };
    }
    if (probeSession) {
      const proof = res.headers?.get?.("x-aa-gateway-proof") || "";
      if (!verifyGatewayProbeProof(probeSession.secret, probeSession.challenge, proof)) {
        return {
          ok: false,
          code: "E_TUNNEL_MISMATCH",
          detail: "Gateway ownership proof mismatch — tunnel does not point to this computer's local gateway",
          latencyMs,
          resolvedIps,
        };
      }
    }
    return {
      ok: true,
      url: checked.url,
      host: checked.host,
      latencyMs,
      resolvedIps,
    };
  } catch (err) {
    return {
      ok: false,
      code: err?.code || "E_CONNECTION_FAILED",
      detail: err?.detail || (err instanceof Error ? err.message : String(err)),
      resolvedIps,
    };
  } finally {
    try { endProbe?.(); } catch { /* ignore */ }
  }
}

function listLanInterfaces(hooks = {}) {
  const getNics = hooks.networkInterfacesImpl || os.networkInterfaces;
  const raw = getNics() || {};
  const physical = [];
  const fallback = [];
  const seen = new Set();

  for (const [name, addrs] of Object.entries(raw)) {
    if (!Array.isArray(addrs)) continue;
    for (const info of addrs) {
      if (!info || info.internal) continue;
      const fam = info.family === 4 ? "IPv4" : String(info.family || "");
      if (fam !== "IPv4") continue;
      const address = String(info.address || "").trim();
      if (!isPrivateLanIpv4(address) || seen.has(address)) continue;
      seen.add(address);
      const entry = {
        name,
        address,
        family: "IPv4",
        recommended: PREFERRED_NIC_RE.test(name),
      };
      if (VIRTUAL_NIC_RE.test(name)) fallback.push(entry);
      else physical.push(entry);
    }
  }

  const chosen = physical.length > 0 ? physical : fallback;
  chosen.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  if (chosen.length > 0 && !chosen.some((x) => x.recommended)) {
    chosen[0].recommended = true;
  }
  return chosen;
}

function createSleepGuard(powerSaveBlocker) {
  let blockerId = null;
  const isActive = () => {
    if (blockerId === null || !powerSaveBlocker) return false;
    try {
      return typeof powerSaveBlocker.isStarted === "function" ? Boolean(powerSaveBlocker.isStarted(blockerId)) : true;
    } catch {
      return false;
    }
  };
  const setEnabled = (enabled) => {
    if (!enabled) {
      if (blockerId !== null && powerSaveBlocker) {
        try { powerSaveBlocker.stop(blockerId); } catch { /* ignore */ }
      }
      blockerId = null;
      return false;
    }
    if (isActive()) return true;
    if (!powerSaveBlocker || typeof powerSaveBlocker.start !== "function") {
      return false;
    }
    try {
      blockerId = powerSaveBlocker.start("prevent-app-suspension");
      return true;
    } catch {
      blockerId = null;
      return false;
    }
  };
  return {
    isActive,
    setEnabled,
    dispose: () => setEnabled(false),
  };
}

module.exports = {
  ALLOWED_TS_HTTPS_PORTS,
  MANAGED_GATEWAY_PORTS,
  normalizeTailscaleHostname,
  isValidTailscaleHostname,
  isAllowedTailscaleAuthUrl,
  parseStrictIpv4,
  parseStrictIpv6,
  isPrivateLanIpv4,
  isPrivateClientRemoteIp,
  isBlockedSsrfIp,
  validateCustomTunnelUrl,
  normalizeHostHeader,
  normalizeTailscaleHttpsPort,
  normalizeLanPort,
  candidateTailscalePaths,
  trustedTailscalePrefixes,
  findTailscaleBinary,
  runTailscaleCli,
  extractTailscaleAuthUrl,
  parseTailscaleServeStatus,
  probeTailscale,
  enableTailscaleServe,
  disableTailscaleServe,
  computeGatewayProbeProof,
  verifyGatewayProbeProof,
  pinnedHttpsGetHealthz,
  verifyCustomTunnel,
  listLanInterfaces,
  createSleepGuard,
};
