"use strict";

const UI_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data: blob:; media-src 'self' blob: data:; worker-src 'self' blob:; frame-src 'self' blob: data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self' https: wss: http: ws:";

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
  return { ...headers, "Content-Security-Policy": [UI_CSP] };
}

module.exports = { UI_CSP, resolveDevOrigin, applyPackagedUiCsp };
