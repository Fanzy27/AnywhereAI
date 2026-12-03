"use strict";

/**
 * Multi-gateway LLM URL normalization, model-list discovery (`GET .../models`),
 * and connectivity/wire-API verification across OpenAI, Anthropic, DeepSeek,
 * OpenRouter, SiliconFlow, Qwen, Moonshot, Zhipu, Gemini, Ollama, and custom proxies.
 */

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_MODELS = 1000;
const MAX_PAGINATION_PAGES = 5;

/**
 * Strip accidentally pasted endpoint suffixes (`/chat/completions`, `/responses`, `/messages`, `/models`)
 * and trailing slashes while preserving the gateway base path.
 */
function normalizeGatewayBaseUrl(rawUrl) {
  let s = String(rawUrl ?? "").trim().replace(/\/+$/, "");
  if (!s) return "";
  s = s.replace(/\/(chat\/completions|completions|responses|messages|models)$/i, "");
  return s.replace(/\/+$/, "");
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
 * Follows Anthropic cursor pagination (`has_more` + `last_id`) when present.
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

  for (const endpoint of candidates) {
    for (const headers of headerVariants) {
      let r;
      try {
        r = await fetchImpl(endpoint, {
          method: "GET",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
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

      // Follow cursor pagination (Anthropic `/v1/models` returns 20 per page with `has_more` + `last_id`).
      let page = 1;
      let curBody = body;
      while (
        page < MAX_PAGINATION_PAGES &&
        models.length < maxModels &&
        curBody &&
        curBody.has_more === true &&
        typeof curBody.last_id === "string" &&
        curBody.last_id.trim() !== ""
      ) {
        page += 1;
        const sep = endpoint.includes("?") ? "&" : "?";
        const nextUrl = `${endpoint}${sep}after_id=${encodeURIComponent(curBody.last_id.trim())}`;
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
        if (models.length === before || nextJson?.last_id === curBody.last_id) break;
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
 * - Anthropic (`x-api-key` + automatic `Bearer` fallback for Anthropic-compatible proxies)
 * - OpenAI & OpenAI-compatible gateways (`/chat/completions` + `max_completion_tokens` retry for reasoning/GPT-5 models + `/responses` fallback)
 * - Missing `/v1` path recovery when a gateway requires `/v1/...`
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
  if (protocol === "anthropic") {
    const endpoint = /\/v\d+$/i.test(bareUrl) ? `${bareUrl}/messages` : `${bareUrl}/v1/messages`;
    const headerVariants = [
      { "content-type": "application/json", "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION },
      { "content-type": "application/json", authorization: `Bearer ${key}`, "anthropic-version": ANTHROPIC_VERSION },
    ];
    let lastStatus = 0;
    for (const headers of headerVariants) {
      let r;
      try {
        r = await fetchImpl(endpoint, {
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
      } catch {
        throw new Error("E_MODEL_UNREACHABLE");
      }
      lastStatus = r.status;
      if (r.status === 401 || r.status === 403) {
        await r.body?.cancel?.().catch(() => {});
        continue;
      }
      if (!r.ok) {
        await r.body?.cancel?.().catch(() => {});
        throw new Error("E_MODEL_REJECTED");
      }
      const j = await r.json().catch(() => null);
      if (!Array.isArray(j?.content)) throw new Error("E_MODEL_RESPONSE");
      return { wireApi: "anthropic-messages", effectiveUrl: bareUrl };
    }
    throw new Error(lastStatus === 401 || lastStatus === 403 ? "E_MODEL_AUTH" : "E_MODEL_REJECTED");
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
        } catch {
          lastErr = "E_MODEL_UNREACHABLE";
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
          anyEndpointExisted = true;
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
    // If at least one endpoint existed on bareUrl (e.g. model rejected with 400/500), don't mask it by probing bareUrl/v1.
    if (anyEndpointExisted) break;
  }

  throw new Error(lastErr);
}

module.exports = {
  ANTHROPIC_VERSION,
  DEFAULT_MAX_MODELS,
  normalizeGatewayBaseUrl,
  hasVersionedOrCompatPath,
  buildModelListCandidates,
  parseGatewayModelRows,
  listGatewayModels,
  verifyGatewayModel,
};
