"use strict";

/**
 * Multi-gateway LLM URL normalization, model-list discovery (`GET .../models`),
 * and connectivity/wire-API verification across OpenAI, Anthropic, DeepSeek,
 * OpenRouter, SiliconFlow, Qwen, Moonshot, Zhipu, Gemini, Ollama, and custom proxies.
 */

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_MODELS = 1000;
const MAX_PAGINATION_PAGES = 5;
const ENDPOINT_SUFFIX_RE = /\/+(chat\/completions|completions|responses|messages|models)(\?[^#]*)?(#.*)?$/i;
const HARD_NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
  "ENETDOWN",
]);

/**
 * Strip accidentally pasted endpoint suffixes (`/chat/completions`, `/responses`, `/messages`, `/models`),
 * any query/fragment attached to those suffixes, and trailing slashes while preserving the gateway base path.
 * When `protocol === "anthropic"`, also strips a redundant trailing `/v1` because Anthropic SDKs
 * (`@anthropic-ai/sdk`, Claude Code, pi-ai `anthropic-messages`) always append `/v1/messages` to `baseURL`.
 */
function normalizeGatewayBaseUrl(rawUrl, protocol) {
  let s = String(rawUrl ?? "").trim();
  if (!s) return "";
  s = s.replace(/\/+$/, "");
  if (ENDPOINT_SUFFIX_RE.test(s)) {
    s = s.replace(ENDPOINT_SUFFIX_RE, "");
  } else {
    s = s.replace(/#.*$/, "");
  }
  s = s.replace(/\/+$/, "");
  if (protocol === "anthropic" && /\/v1$/i.test(s)) {
    s = s.replace(/\/v1$/i, "").replace(/\/+$/, "");
  }
  return s;
}

function canonicalGatewayKey(rawUrl, protocol) {
  const norm = normalizeGatewayBaseUrl(rawUrl, protocol);
  if (!norm) return "";
  try {
    const u = new URL(norm);
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return norm.toLowerCase();
  }
}

function sameGatewayUrl(a, b, protocol) {
  const ka = canonicalGatewayKey(a, protocol);
  const kb = canonicalGatewayKey(b, protocol);
  return Boolean(ka && kb && ka === kb);
}

function isHardUnreachableError(err) {
  if (!err || typeof err !== "object") return false;
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  const code = err.code || err.cause?.code;
  if (typeof code === "string" && HARD_NETWORK_ERROR_CODES.has(code)) return true;
  const msg = `${err.message || ""} ${err.cause?.message || ""}`;
  if (/redirect/i.test(msg)) return false;
  return /(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|timed out)/i.test(msg);
}

function resolveNextPageUrl(endpoint, curBody) {
  if (!curBody || typeof curBody !== "object") return null;
  const baseOrigin = originOf(endpoint);

  if (curBody.has_more === true) {
    const afterId =
      (typeof curBody.last_id === "string" && curBody.last_id.trim()) ||
      (typeof curBody.after_id === "string" && curBody.after_id.trim()) ||
      "";
    if (afterId) {
      try {
        const u = new URL(endpoint);
        u.searchParams.set("after_id", afterId);
        return u.toString();
      } catch {
        const sep = endpoint.includes("?") ? "&" : "?";
        return `${endpoint}${sep}after_id=${encodeURIComponent(afterId)}`;
      }
    }
    const cursor = typeof curBody.next_cursor === "string" ? curBody.next_cursor.trim() : "";
    if (cursor) {
      try {
        const u = new URL(endpoint);
        u.searchParams.set("cursor", cursor);
        return u.toString();
      } catch {
        const sep = endpoint.includes("?") ? "&" : "?";
        return `${endpoint}${sep}cursor=${encodeURIComponent(cursor)}`;
      }
    }
  }

  if (typeof curBody.next_page === "string" || typeof curBody.next_page === "number") {
    const raw = String(curBody.next_page).trim();
    if (raw) {
      if (/^https?:\/\//i.test(raw)) {
        try {
          const parsed = new URL(raw);
          // Security: never send gateway API keys to a different origin via pagination links.
          if (!baseOrigin || parsed.origin !== baseOrigin || parsed.username || parsed.password) return null;
          return parsed.toString();
        } catch {
          return null;
        }
      }
      if (raw.startsWith("/")) {
        if (!baseOrigin || raw.startsWith("//")) return null;
        try {
          const parsed = new URL(raw, baseOrigin);
          if (parsed.origin !== baseOrigin) return null;
          return parsed.toString();
        } catch {
          return null;
        }
      }
      try {
        const u = new URL(endpoint);
        u.searchParams.set("page", raw);
        return u.toString();
      } catch {
        const sep = endpoint.includes("?") ? "&" : "?";
        return `${endpoint}${sep}page=${encodeURIComponent(raw)}`;
      }
    }
  }

  if (typeof curBody.nextPageToken === "string" && curBody.nextPageToken.trim()) {
    try {
      const u = new URL(endpoint);
      u.searchParams.set("pageToken", curBody.nextPageToken.trim());
      return u.toString();
    } catch {
      const sep = endpoint.includes("?") ? "&" : "?";
      return `${endpoint}${sep}pageToken=${encodeURIComponent(curBody.nextPageToken.trim())}`;
    }
  }

  if (typeof curBody.next_cursor === "string" && curBody.next_cursor.trim()) {
    try {
      const u = new URL(endpoint);
      u.searchParams.set("cursor", curBody.next_cursor.trim());
      return u.toString();
    } catch {
      const sep = endpoint.includes("?") ? "&" : "?";
      return `${endpoint}${sep}cursor=${encodeURIComponent(curBody.next_cursor.trim())}`;
    }
  }

  return null;
}

function hasVersionedOrCompatPath(rawUrl) {
  try {
    const pathname = new URL(rawUrl).pathname.replace(/\/+$/, "");
    return /\/(v\d+[a-z0-9_-]*|openai)$/i.test(pathname);
  } catch {
    return /\/(v\d+[a-z0-9_-]*|openai)$/i.test(String(rawUrl || "").replace(/\/+$/, ""));
  }
}

function pathnameOf(rawUrl) {
  try {
    return new URL(rawUrl).pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function originOf(rawUrl) {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return "";
  }
}

/**
 * Build deduplicated candidate URLs for fetching a gateway's supported model list,
 * ordered most-specific and protocol-appropriate first.
 */
function buildModelListCandidates(baseUrl, protocol = "openai") {
  const bare = normalizeGatewayBaseUrl(baseUrl);
  if (!bare) return [];
  const anthropic = protocol === "anthropic";
  const pathname = pathnameOf(bare);
  const versioned = hasVersionedOrCompatPath(bare);
  const out = [];
  const push = (u) => {
    if (u && !out.includes(u)) out.push(u);
  };

  if (versioned) {
    // e.g. https://api.openai.com/v1, https://api.anthropic.com/v1,
    // https://open.bigmodel.cn/api/paas/v4, https://generativelanguage.googleapis.com/v1beta/openai
    push(`${bare}/models`);
  } else if (anthropic || pathname === "") {
    // e.g. https://api.anthropic.com, https://api.deepseek.com, https://api.deepseek.com/anthropic, http://127.0.0.1:11434
    push(`${bare}/v1/models`);
    push(`${bare}/models`);
  } else {
    // Custom OpenAI-compatible gateway with a non-versioned prefix path, e.g. https://proxy.example.com/llm
    push(`${bare}/models`);
    push(`${bare}/v1/models`);
  }

  // Iteratively strip trailing protocol/version sub-paths (handles `/anthropic/v1`, `/openai/v1`, `/anthropic`, `/v1`, etc.)
  let cur = bare;
  for (let i = 0; i < 4; i++) {
    const next = cur.replace(/\/(anthropic|openai|v\d+[a-z0-9_-]*)$/i, "");
    if (!next || next === cur) break;
    cur = next;
    push(`${cur}/v1/models`);
    push(`${cur}/models`);
  }

  const origin = originOf(bare);
  if (origin && origin !== bare) {
    push(`${origin}/v1/models`);
    push(`${origin}/models`);
  }

  // Local Ollama fallback (`/api/tags`) if `/v1/models` is unavailable on older versions
  if (/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::11434)?(\/|$)/i.test(bare)) {
    const root = origin || bare;
    push(`${root}/api/tags`);
  }

  return out;
}

/**
 * Parse OpenAI `{ data: [...] }`, Anthropic `{ data: [...], has_more, last_id }`,
 * Gemini/Ollama `{ models: [...] }`, or bare array responses into `{ id, name? }[]`.
 */
function parseGatewayModelRows(body, seen, out, maxModels = DEFAULT_MAX_MODELS) {
  const rows = Array.isArray(body?.data)
    ? body.data
    : Array.isArray(body?.models)
      ? body.models
      : Array.isArray(body)
        ? body
        : null;
  if (!rows) return false;
  for (const item of rows) {
    let id = "";
    if (typeof item === "string") {
      id = item.trim();
    } else if (item && typeof item === "object") {
      if (typeof item.id === "string" && item.id.trim()) id = item.id.trim();
      else if (typeof item.model === "string" && item.model.trim()) id = item.model.trim();
      else if (typeof item.name === "string" && item.name.trim()) id = item.name.trim();
    }
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    let name;
    if (item && typeof item === "object") {
      if (typeof item.display_name === "string" && item.display_name.trim()) name = item.display_name.trim();
      else if (typeof item.displayName === "string" && item.displayName.trim()) name = item.displayName.trim();
      else if (typeof item.name === "string" && item.name.trim()) name = item.name.trim();
    }
    out.push({ id, ...(name && name !== id ? { name } : {}) });
    if (out.length >= maxModels) break;
  }
  return true;
}

function buildAuthHeaderVariants(protocol, key) {
  if (protocol === "anthropic") {
    return [
      { accept: "application/json", "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION },
      { accept: "application/json", authorization: `Bearer ${key}`, "anthropic-version": ANTHROPIC_VERSION },
    ];
  }
  return [{ accept: "application/json", authorization: `Bearer ${key}` }];
}

/**
 * Fetch the real supported model catalog from an OpenAI- or Anthropic-compatible gateway.
 * Follows cursor/page pagination (`has_more` + `last_id`/`after_id`/`next_cursor`, same-origin `next_page`,
 * and Gemini `nextPageToken`) with strict cycle and origin guards.
 */
async function listGatewayModels({
  protocol,
  url,
  key,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
  maxModels = DEFAULT_MAX_MODELS,
}) {
  const candidates = buildModelListCandidates(url, protocol);
  const headerVariants = buildAuthHeaderVariants(protocol, key);
  let sawAuth = false;
  let sawReachable = false;
  let hardUnreachable = false;

  for (const endpoint of candidates) {
    if (hardUnreachable) break;
    for (const headers of headerVariants) {
      let r;
      try {
        r = await fetchImpl(endpoint, {
          method: "GET",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (isHardUnreachableError(err) && !sawReachable && !sawAuth) {
          hardUnreachable = true;
        }
        // Network/timeout on this endpoint: move to next candidate without repeating header variants.
        break;
      }
      sawReachable = true;
      if (r.status === 401 || r.status === 403) {
        sawAuth = true;
        await r.body?.cancel?.().catch(() => {});
        continue; // Try next auth header variant (e.g. Bearer fallback for Anthropic proxies)
      }
      if (!r.ok) {
        await r.body?.cancel?.().catch(() => {});
        break; // 404/405/5xx on this endpoint -> move to next candidate URL
      }
      let body;
      try {
        body = await r.json();
      } catch {
        break;
      }
      const seen = new Set();
      const models = [];
      if (!parseGatewayModelRows(body, seen, models, maxModels)) break;

      // Follow cursor / page pagination with cycle and same-origin guards.
      const visitedUrls = new Set([endpoint]);
      let page = 1;
      let curBody = body;
      while (page < MAX_PAGINATION_PAGES && models.length < maxModels) {
        const nextUrl = resolveNextPageUrl(endpoint, curBody);
        if (!nextUrl || visitedUrls.has(nextUrl)) break;
        visitedUrls.add(nextUrl);
        page += 1;
        let nextRes;
        try {
          nextRes = await fetchImpl(nextUrl, {
            method: "GET",
            headers,
            redirect: "error",
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch {
          break;
        }
        if (!nextRes.ok) {
          await nextRes.body?.cancel?.().catch(() => {});
          break;
        }
        let nextJson;
        try {
          nextJson = await nextRes.json();
        } catch {
          break;
        }
        const before = models.length;
        if (!parseGatewayModelRows(nextJson, seen, models, maxModels)) break;
        if (models.length === before) break;
        curBody = nextJson;
      }

      if (models.length > 0) {
        return { models, source: "gateway", endpoint };
      }
      break;
    }
  }

  if (sawAuth) throw new Error("E_MODEL_AUTH");
  if (!sawReachable) throw new Error("E_MODEL_UNREACHABLE");
  throw new Error("E_MODELS_UNSUPPORTED");
}

/**
 * Verify model connectivity and detect the effective `wireApi` + canonical base URL.
 * Supports:
 * - Anthropic (`x-api-key` + automatic `Bearer` fallback, canonical `/v1` stripping so `@anthropic-ai/sdk`
 *   never double-prefixes `/v1/v1/messages`, and custom proxy `/messages` fallback)
 * - OpenAI & OpenAI-compatible gateways (`/chat/completions` + `max_completion_tokens` retry for reasoning/GPT-5 models + `/responses` fallback)
 * - Missing `/v1` path recovery when a gateway requires `/v1/...` (including behind HTML SPA catch-alls)
 */
async function verifyGatewayModel({
  protocol,
  url,
  key,
  model,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
}) {
  const bareUrl = normalizeGatewayBaseUrl(url);
  if (!bareUrl) throw new Error("E_VALIDATION");
  if (protocol === "anthropic") {
    const endpointCandidates = [];
    if (/\/v1$/i.test(bareUrl)) {
      const canonical = bareUrl.replace(/\/v1$/i, "").replace(/\/+$/, "") || bareUrl;
      endpointCandidates.push({ endpoint: `${bareUrl}/messages`, effectiveUrl: canonical });
    } else if (hasVersionedOrCompatPath(bareUrl)) {
      endpointCandidates.push(
        { endpoint: `${bareUrl}/messages`, effectiveUrl: bareUrl },
        { endpoint: `${bareUrl}/v1/messages`, effectiveUrl: bareUrl },
      );
    } else {
      endpointCandidates.push(
        { endpoint: `${bareUrl}/v1/messages`, effectiveUrl: bareUrl },
        { endpoint: `${bareUrl}/messages`, effectiveUrl: bareUrl },
      );
    }
    const headerVariants = [
      { "content-type": "application/json", "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION },
      { "content-type": "application/json", authorization: `Bearer ${key}`, "anthropic-version": ANTHROPIC_VERSION },
    ];
    let lastErr = "E_MODEL_REJECTED";
    for (let cIdx = 0; cIdx < endpointCandidates.length; cIdx++) {
      const cand = endpointCandidates[cIdx];
      let sawAuthOnCandidate = false;
      let fallbackToNext = false;
      for (const headers of headerVariants) {
        let r;
        try {
          r = await fetchImpl(cand.endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify({
              model,
              max_tokens: 8,
              messages: [{ role: "user", content: "Reply OK" }],
            }),
            redirect: "error",
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (err) {
          if (isHardUnreachableError(err) || cIdx === endpointCandidates.length - 1) {
            throw new Error("E_MODEL_UNREACHABLE");
          }
          lastErr = "E_MODEL_UNREACHABLE";
          fallbackToNext = true;
          break;
        }
        if (r.status === 401 || r.status === 403) {
          sawAuthOnCandidate = true;
          await r.body?.cancel?.().catch(() => {});
          continue;
        }
        if (r.status === 404 || r.status === 405) {
          await r.body?.cancel?.().catch(() => {});
          lastErr = "E_MODEL_REJECTED";
          fallbackToNext = true;
          break;
        }
        if (!r.ok) {
          await r.body?.cancel?.().catch(() => {});
          throw new Error("E_MODEL_REJECTED");
        }
        let j;
        try {
          j = await r.json();
        } catch {
          const ct = String(r.headers?.get?.("content-type") || "").toLowerCase();
          if (!ct.includes("json") && cIdx < endpointCandidates.length - 1) {
            lastErr = "E_MODEL_RESPONSE";
            fallbackToNext = true;
            break;
          }
          throw new Error("E_MODEL_RESPONSE");
        }
        if (!Array.isArray(j?.content)) throw new Error("E_MODEL_RESPONSE");
        return { wireApi: "anthropic-messages", effectiveUrl: cand.effectiveUrl };
      }
      if (sawAuthOnCandidate) throw new Error("E_MODEL_AUTH");
      if (!fallbackToNext) break;
    }
    throw new Error(lastErr);
  }

  // OpenAI & OpenAI-compatible gateways:
  const preferResponses = /^https:\/\/api\.openai\.com(\/|$)/i.test(bareUrl);
  const baseCandidates = [bareUrl];
  if (!hasVersionedOrCompatPath(bareUrl)) {
    baseCandidates.push(`${bareUrl}/v1`);
  }

  const chatAttempts = [
    {
      wireApi: "openai-completions",
      path: "/chat/completions",
      body: { model, max_tokens: 8, messages: [{ role: "user", content: "Reply OK" }] },
      retryOn400Body: { model, max_completion_tokens: 16, messages: [{ role: "user", content: "Reply OK" }] },
      ok: (j) => Array.isArray(j?.choices),
    },
  ];
  const responseAttempts = [
    {
      wireApi: "openai-responses",
      path: "/responses",
      body: { model, input: "Reply OK", max_output_tokens: 16 },
      ok: (j) => j?.object === "response" || Array.isArray(j?.output),
    },
  ];
  const protocolAttempts = preferResponses
    ? [...responseAttempts, ...chatAttempts]
    : [...chatAttempts, ...responseAttempts];

  let lastErr = "E_MODEL_REJECTED";
  for (const baseCandidate of baseCandidates) {
    let anyEndpointExisted = false;
    for (const att of protocolAttempts) {
      const endpoint = `${baseCandidate}${att.path}`;
      const bodiesToTry = [att.body];
      for (let bIdx = 0; bIdx < bodiesToTry.length; bIdx++) {
        let r;
        try {
          r = await fetchImpl(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${key}`,
            },
            body: JSON.stringify(bodiesToTry[bIdx]),
            redirect: "error",
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (err) {
          lastErr = "E_MODEL_UNREACHABLE";
          if (isHardUnreachableError(err)) {
            throw new Error("E_MODEL_UNREACHABLE");
          }
          break;
        }
        if (r.status === 401 || r.status === 403) {
          await r.body?.cancel?.().catch(() => {});
          throw new Error("E_MODEL_AUTH");
        }
        if (r.status === 400 && bIdx === 0 && att.retryOn400Body) {
          anyEndpointExisted = true;
          await r.body?.cancel?.().catch(() => {});
          bodiesToTry.push(att.retryOn400Body);
          continue;
        }
        if (!r.ok) {
          if (r.status !== 404 && r.status !== 405) anyEndpointExisted = true;
          await r.body?.cancel?.().catch(() => {});
          lastErr = "E_MODEL_REJECTED";
          break;
        }
        let j;
        try {
          j = await r.json();
        } catch {
          // A 200 non-JSON response (e.g. HTML SPA catch-all when `/v1` was omitted) does NOT prove an API endpoint exists here.
          const ct = String(r.headers?.get?.("content-type") || "").toLowerCase();
          if (ct.includes("json")) anyEndpointExisted = true;
          lastErr = "E_MODEL_RESPONSE";
          break;
        }
        if (att.ok(j)) {
          return { wireApi: att.wireApi, effectiveUrl: baseCandidate };
        }
        anyEndpointExisted = true;
        lastErr = "E_MODEL_RESPONSE";
        break;
      }
    }
    // If at least one API endpoint existed on bareUrl (e.g. model rejected with 400/500), don't mask it by probing bareUrl/v1.
    if (anyEndpointExisted) break;
  }

  throw new Error(lastErr);
}

module.exports = {
  ANTHROPIC_VERSION,
  DEFAULT_MAX_MODELS,
  normalizeGatewayBaseUrl,
  canonicalGatewayKey,
  sameGatewayUrl,
  hasVersionedOrCompatPath,
  buildModelListCandidates,
  parseGatewayModelRows,
  listGatewayModels,
  verifyGatewayModel,
};
