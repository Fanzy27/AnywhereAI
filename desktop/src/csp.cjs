"use strict";

const UI_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data: blob:; media-src 'self' blob: data:; worker-src 'self' blob:; frame-src 'self' blob: data: aa-plugin:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self' https: wss: http: ws:";

/**
 * Strict sandbox CSP for `/html-sandbox.html` preview iframes (`sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"`,
 * NEVER `allow-same-origin`). Allows inline/local scripts & styles so interactive HTML reports work inside Desktop Electron
 * without inheriting the parent UI's `script-src 'self'`, while strictly blocking all external network, localhost API calls,
 * local file reads, nested frames, plugins, and form exfiltration.
 */
const HTML_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; style-src 'unsafe-inline' data: blob:; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

function isHtmlSandboxUrl(url) {
  if (typeof url !== "string" || !url) return false;
  try {
    const pathname = url.startsWith("/") ? url.split(/[?#]/, 1)[0] : new URL(url).pathname;
    return pathname === "/html-sandbox.html" || pathname.endsWith("/html-sandbox.html");
  } catch {
    return false;
  }
}

function resolveDevOrigin({ dev = false, devUrl, devOrigin } = {}) {
  if (dev !== true) return undefined;
  const raw = typeof devOrigin === "string" && devOrigin ? devOrigin : devUrl;
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    if (!u.origin || u.origin === "null") return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}

function applyPackagedUiCsp(responseHeaders, url) {
  const headers = responseHeaders || {};
  const hasCsp = Object.keys(headers).some(
    (k) => k.toLowerCase() === "content-security-policy",
  );
  let isApi = false;
  if (typeof url === "string" && url) {
    try {
      isApi = new URL(url).pathname.startsWith("/api/");
    } catch {}
  }
  if (hasCsp || isApi) return headers;
  return { ...headers, "Content-Security-Policy": [isHtmlSandboxUrl(url) ? HTML_SANDBOX_CSP : UI_CSP] };
}

module.exports = { UI_CSP, HTML_SANDBOX_CSP, isHtmlSandboxUrl, resolveDevOrigin, applyPackagedUiCsp };
