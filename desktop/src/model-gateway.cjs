"use strict";

/**
 * Multi-gateway LLM URL normalization, model-list discovery (`GET .../models`),
 * and connectivity/wire-API verification across OpenAI, Anthropic, DeepSeek,
 * OpenRouter, SiliconFlow, Qwen, Moonshot, Zhipu, Gemini, Ollama, and custom proxies.
 */

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_MODELS = 1000;
const MAX_PAGINATION_PAGES = 5;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const MAX_ERROR_DETAIL_CHARS = 280;
const PROBE_MAX_TOKENS = 64;
const PROBE_RETRY_MAX_TOKENS = 1024;
const ENDPOINT_SUFFIX_RE = /\/+(chat\/completions|completions|responses|messages|models)(\?[^#]*)?(#.*)?$/i;
const QUOTA_ERROR_CODES = new Set(["1113", "1309", "insufficient_quota", "billing_not_active", "quota_exceeded"]);
const MODEL_NOT_ALLOWED_CODES = new Set(["1211", "1311", "model_not_found"]);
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

function sanitizeErrorSnippet(raw, apiKey) {
  let s = String(raw || "").replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!s) return "";
  if (apiKey && apiKey.length >= 6) {
    s = s.split(apiKey).join("[redacted]");
  }
  if (/^<!doctype\s+html|^<html\b/i.test(s)) return "";
  return s.length > MAX_ERROR_DETAIL_CHARS ? `${s.slice(0, MAX_ERROR_DETAIL_CHARS - 1)}…` : s;
}

function isJsonAuthEnvelope(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const rawCode = body.code ?? body.status ?? body.error?.code ?? body.error?.status;
  const codeNum = typeof rawCode === "number" ? rawCode : (typeof rawCode === "string" ? Number(rawCode.trim()) : NaN);
  if (codeNum === 401 || codeNum === 403) return true;
  if (
    body.success === false
    && typeof body.msg === "string"
    && /(令牌|token|api.?key|unauthorized|auth|权限|过期|无效)/i.test(body.msg)
  ) {
    return true;
  }
  return false;
}

function extractEnvelopeDetail(body, status, apiKey) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "";
  const errObj = body.error && typeof body.error === "object" ? body.error : null;
  const rawCode = errObj?.code ?? body.code ?? errObj?.type ?? "";
  const upstreamCode = (typeof rawCode === "string" || typeof rawCode === "number") ? String(rawCode).trim() : "";
  const rawMsg =
    (typeof errObj?.message === "string" && errObj.message) ||
    (typeof body.error === "string" && body.error) ||
    (typeof body.message === "string" && body.message) ||
    (typeof body.msg === "string" && body.msg) ||
    (typeof body.detail === "string" && body.detail) ||
    "";
  const upstreamMessage = sanitizeErrorSnippet(rawMsg, apiKey);
  const codePart = upstreamCode && upstreamCode !== String(status) ? ` (${upstreamCode})` : "";
  if (upstreamMessage) return status ? `HTTP ${status}${codePart}: ${upstreamMessage}` : upstreamMessage;
  return status ? `HTTP ${status}${codePart}` : "";
}

async function readUpstreamErrorInfo(res, apiKey) {
  const status = typeof res?.status === "number" ? res.status : 0;
  let text = "";
  try {
    if (res?.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (total < MAX_ERROR_BODY_BYTES) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            const slice = total + value.byteLength > MAX_ERROR_BODY_BYTES
              ? value.subarray(0, MAX_ERROR_BODY_BYTES - total)
              : value;
            chunks.push(slice);
            total += slice.byteLength;
            if (total >= MAX_ERROR_BODY_BYTES) break;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (chunks.length > 0) {
        text = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
      }
    } else if (typeof res?.text === "function") {
      text = await res.text();
    } else {
      await res?.body?.cancel?.().catch(() => {});
    }
  } catch {
    await res?.body?.cancel?.().catch(() => {});
  }

  let upstreamCode = "";
  let upstreamMessage = "";
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const errObj = parsed.error && typeof parsed.error === "object" ? parsed.error : null;
        const rawCode = errObj?.code ?? parsed.code ?? errObj?.type ?? "";
        if (typeof rawCode === "string" || typeof rawCode === "number") {
          upstreamCode = String(rawCode).trim();
        }
        const rawMsg =
          (typeof errObj?.message === "string" && errObj.message) ||
          (typeof parsed.error === "string" && parsed.error) ||
          (typeof parsed.message === "string" && parsed.message) ||
          (typeof parsed.msg === "string" && parsed.msg) ||
          (typeof parsed.detail === "string" && parsed.detail) ||
          "";
        upstreamMessage = sanitizeErrorSnippet(rawMsg, apiKey);
      }
    } catch {
      upstreamMessage = sanitizeErrorSnippet(trimmed, apiKey);
    }
  } else {
    upstreamMessage = sanitizeErrorSnippet(trimmed, apiKey);
  }

  const codePart = upstreamCode && upstreamCode !== String(status) ? ` (${upstreamCode})` : "";
  const detail = upstreamMessage
    ? `HTTP ${status}${codePart}: ${upstreamMessage}`
    : (status ? `HTTP ${status}${codePart}` : "");

  return { status, upstreamCode, upstreamMessage, detail };
}

function classifyGatewayHttpError(info) {
  const status = info?.status || 0;
  const codeLow = String(info?.upstreamCode || "").trim().toLowerCase();
  const msg = String(info?.upstreamMessage || "");
  if (status === 401 || status === 403) return "E_MODEL_AUTH";
  if (status === 402 || QUOTA_ERROR_CODES.has(codeLow)) return "E_MODEL_QUOTA";
  if (/(余额不足|欠费|资源包|套餐已到期|额度已用完|insufficient[_\s-]*(?:balance|quota|credit)|exceeded your current quota|billing|credit balance is too low)/i.test(msg)) {
    return "E_MODEL_QUOTA";
  }
  if (MODEL_NOT_ALLOWED_CODES.has(codeLow) || /(暂未开放.*权限|模型不存在|model[_\s-]*not[_\s-]*found|unsupported model|not supported for)/i.test(msg)) {
    return "E_MODEL_REJECTED";
  }
  if (status === 429) return "E_MODEL_RATE_LIMIT";
  if (status >= 500 && status <= 599) return "E_MODEL_UPSTREAM";
  return "E_MODEL_REJECTED";
}

function createGatewayError(code, detail, status) {
  const err = new Error(code);
  err.code = code;
  if (typeof detail === "string" && detail.trim()) err.detail = detail.trim();
  if (typeof status === "number" && status > 0) err.status = status;
  return err;
}

function shouldRetryLargerMaxTokens(msg) {
  if (!msg) return false;
  if (/max_completion_tokens|unsupported[_\s-]*parameter/i.test(msg)) return false;
  return /(max_tokens|thinking|budget|token|output)/i.test(msg);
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

function normalizeGatewayInputModalities(raw) {
  if (!Array.isArray(raw)) return undefined;
  let hasText = false;
  let hasImage = false;
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const v = item.trim().toLowerCase();
    if (v === "text") hasText = true;
    else if (v === "image") hasImage = true;
  }
  if (!hasText && !hasImage) return undefined;
  return hasImage ? ["text", "image"] : ["text"];
}

function extractGatewayInputModalities(item) {
  if (!item || typeof item !== "object") return undefined;
  const arch = item.architecture && typeof item.architecture === "object" ? item.architecture : undefined;
  const caps = item.capabilities && typeof item.capabilities === "object" ? item.capabilities : undefined;
  const modelInfo = item.model_info && typeof item.model_info === "object" ? item.model_info : undefined;

  const arrayCandidates = [
    item.input_modalities,
    item.inputModalities,
    arch?.input_modalities,
    arch?.inputModalities,
    caps?.input_modalities,
    caps?.inputModalities,
    caps?.modalities,
    item.modalities,
    modelInfo?.input_modalities,
  ];
  for (const raw of arrayCandidates) {
    const parsed = normalizeGatewayInputModalities(raw);
    if (parsed) return parsed;
  }

  // OpenRouter-style `architecture.modality: "text+image->text"`
  if (typeof arch?.modality === "string" && arch.modality.trim() !== "") {
    const inputSide = arch.modality.split("->")[0] || "";
    const tokens = inputSide.split(/[+,\s/]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    const parsed = normalizeGatewayInputModalities(tokens);
    if (parsed) return parsed;
  }

  const visionFlags = [
    caps?.vision,
    caps?.image,
    caps?.images,
    caps?.image_input,
    caps?.multimodal,
    item.vision,
    item.supports_vision,
    item.supportsVision,
    item.supports_image_input,
    item.supportsImageInput,
    item.supports_images,
    item.multimodal,
    modelInfo?.supports_vision,
    modelInfo?.supports_image_input,
  ];
  if (visionFlags.some((v) => v === true)) {
    return ["text", "image"];
  }
  return undefined;
}

/**
 * Parse OpenAI `{ data: [...] }`, Anthropic `{ data: [...], has_more, last_id }`,
 * Gemini/Ollama `{ models: [...] }`, or bare array responses into `{ id, name?, input? }[]`.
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
    const input = extractGatewayInputModalities(item);
    out.push({
      id,
      ...(name && name !== id ? { name } : {}),
      ...(input ? { input } : {}),
    });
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
  let authDetail = "";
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
        const info = await readUpstreamErrorInfo(r, key);
        if (info.detail && !authDetail) authDetail = info.detail;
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
      if (!parseGatewayModelRows(body, seen, models, maxModels)) {
        if (isJsonAuthEnvelope(body)) {
          sawAuth = true;
          const d = extractEnvelopeDetail(body, r.status, key);
          if (d && !authDetail) authDetail = d;
          continue;
        }
        break;
      }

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

  if (sawAuth) throw createGatewayError("E_MODEL_AUTH", authDetail, 401);
  if (!sawReachable) throw new Error("E_MODEL_UNREACHABLE");
  throw new Error("E_MODELS_UNSUPPORTED");
}

/**
 * Verify model connectivity and detect the effective `wireApi` + canonical base URL.
 * Supports:
 * - Anthropic (`x-api-key` + automatic `Bearer` fallback, canonical `/v1` stripping so `@anthropic-ai/sdk`
 *   never double-prefixes `/v1/v1/messages`, thinking-model `max_tokens` retry, and custom proxy `/messages` fallback)
 * - OpenAI & OpenAI-compatible gateways (`/chat/completions` + `max_completion_tokens` / `max_tokens` retry for reasoning/GPT-5 models + `/responses` fallback)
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
    let lastDetail = "";
    let lastStatus = 0;
    for (let cIdx = 0; cIdx < endpointCandidates.length; cIdx++) {
      const cand = endpointCandidates[cIdx];
      let sawAuthOnCandidate = false;
      let authDetail = "";
      let authStatus = 401;
      let fallbackToNext = false;
      for (const headers of headerVariants) {
        const bodiesToTry = [
          { model, max_tokens: PROBE_MAX_TOKENS, messages: [{ role: "user", content: "Reply OK" }] },
        ];
        let switchHeader = false;
        for (let bIdx = 0; bIdx < bodiesToTry.length; bIdx++) {
          let r;
          try {
            r = await fetchImpl(cand.endpoint, {
              method: "POST",
              headers,
              body: JSON.stringify(bodiesToTry[bIdx]),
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
            const info = await readUpstreamErrorInfo(r, key);
            if (info.detail && !authDetail) {
              authDetail = info.detail;
              authStatus = info.status;
            }
            switchHeader = true;
            break;
          }
          if (r.status === 404 || r.status === 405) {
            const info = await readUpstreamErrorInfo(r, key);
            if (!lastDetail || r.status === 405) {
              lastErr = "E_MODEL_REJECTED";
              lastDetail = info.detail;
              lastStatus = info.status;
            }
            fallbackToNext = true;
            break;
          }
          if (!r.ok) {
            const info = await readUpstreamErrorInfo(r, key);
            if (r.status === 400 && bIdx === 0 && shouldRetryLargerMaxTokens(info.upstreamMessage)) {
              bodiesToTry.push({
                model,
                max_tokens: PROBE_RETRY_MAX_TOKENS,
                messages: [{ role: "user", content: "Reply OK" }],
              });
              continue;
            }
            throw createGatewayError(classifyGatewayHttpError(info), info.detail, info.status);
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
          if (!Array.isArray(j?.content)) {
            if (isJsonAuthEnvelope(j)) {
              sawAuthOnCandidate = true;
              const d = extractEnvelopeDetail(j, r.status, key);
              if (d && !authDetail) authDetail = d;
              switchHeader = true;
              break;
            }
            if (cIdx > 0 && lastStatus === 405 && lastDetail && j?.success === false && /404|not.?found/i.test(String(j?.msg || ""))) {
              throw createGatewayError(lastErr, lastDetail, lastStatus);
            }
            throw createGatewayError("E_MODEL_RESPONSE", extractEnvelopeDetail(j, r.status, key), r.status);
          }
          return { wireApi: "anthropic-messages", effectiveUrl: cand.effectiveUrl };
        }
        if (switchHeader) continue;
        if (fallbackToNext) break;
      }
      if (sawAuthOnCandidate) throw createGatewayError("E_MODEL_AUTH", authDetail, authStatus);
      if (!fallbackToNext) break;
    }
    throw createGatewayError(lastErr, lastDetail, lastStatus);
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
      body: { model, max_tokens: PROBE_MAX_TOKENS, messages: [{ role: "user", content: "Reply OK" }] },
      retryOn400Body: { model, max_completion_tokens: PROBE_MAX_TOKENS, messages: [{ role: "user", content: "Reply OK" }] },
      retryLargerMaxTokensBody: { model, max_tokens: PROBE_RETRY_MAX_TOKENS, messages: [{ role: "user", content: "Reply OK" }] },
      ok: (j) => Array.isArray(j?.choices),
    },
  ];
  const responseAttempts = [
    {
      wireApi: "openai-responses",
      path: "/responses",
      body: { model, input: "Reply OK", max_output_tokens: PROBE_MAX_TOKENS },
      ok: (j) => j?.object === "response" || Array.isArray(j?.output),
    },
  ];
  const protocolAttempts = preferResponses
    ? [...responseAttempts, ...chatAttempts]
    : [...chatAttempts, ...responseAttempts];

  let lastErr = "E_MODEL_REJECTED";
  let lastDetail = "";
  let lastStatus = 0;
  for (const baseCandidate of baseCandidates) {
    let anyEndpointExisted = false;
    let realErr = "";
    let realDetail = "";
    let realStatus = 0;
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
          const info = await readUpstreamErrorInfo(r, key);
          throw createGatewayError("E_MODEL_AUTH", info.detail, info.status);
        }
        if (r.status === 400 && bIdx === 0 && (att.retryOn400Body || att.retryLargerMaxTokensBody)) {
          anyEndpointExisted = true;
          const info = await readUpstreamErrorInfo(r, key);
          const classified = classifyGatewayHttpError(info);
          const codeLow = String(info.upstreamCode || "").trim().toLowerCase();
          if (classified === "E_MODEL_QUOTA" || MODEL_NOT_ALLOWED_CODES.has(codeLow)) {
            throw createGatewayError(classified, info.detail, info.status);
          }
          if (!realErr) {
            realErr = classified;
            realDetail = info.detail;
            realStatus = info.status;
          }
          if (att.retryLargerMaxTokensBody && shouldRetryLargerMaxTokens(info.upstreamMessage)) {
            bodiesToTry.push(att.retryLargerMaxTokensBody);
            if (att.retryOn400Body) bodiesToTry.push(att.retryOn400Body);
          } else if (att.retryOn400Body) {
            bodiesToTry.push(att.retryOn400Body);
          }
          continue;
        }
        if (!r.ok) {
          const info = await readUpstreamErrorInfo(r, key);
          const classified = classifyGatewayHttpError(info);
          if (r.status !== 404 && r.status !== 405) {
            anyEndpointExisted = true;
            if (classified === "E_MODEL_QUOTA" || classified === "E_MODEL_RATE_LIMIT" || classified === "E_MODEL_UPSTREAM") {
              throw createGatewayError(classified, info.detail, info.status);
            }
            const prevWasParamHint = /max_tokens|max_completion_tokens|unsupported[_\s-]*parameter/i.test(realDetail);
            const curIsParamHint = /max_completion_tokens|unsupported[_\s-]*parameter/i.test(info.upstreamMessage);
            if (!realErr || realStatus === 404 || realStatus === 405 || !realDetail || (prevWasParamHint && !curIsParamHint && info.detail)) {
              realErr = classified;
              realDetail = info.detail;
              realStatus = info.status;
            }
          }
          if (!realErr) {
            lastErr = classified;
            if (info.detail && !lastDetail) {
              lastDetail = info.detail;
              lastStatus = info.status;
            }
          }
          break;
        }
        let j;
        try {
          j = await r.json();
        } catch {
          // A 200 non-JSON response (e.g. HTML SPA catch-all when `/v1` was omitted) does NOT prove an API endpoint exists here.
          const ct = String(r.headers?.get?.("content-type") || "").toLowerCase();
          if (ct.includes("json")) anyEndpointExisted = true;
          if (!realErr) lastErr = "E_MODEL_RESPONSE";
          break;
        }
        if (att.ok(j)) {
          return { wireApi: att.wireApi, effectiveUrl: baseCandidate };
        }
        anyEndpointExisted = true;
        if (!realErr) {
          realErr = "E_MODEL_RESPONSE";
          realDetail = extractEnvelopeDetail(j, r.status, key);
          realStatus = r.status;
        }
        break;
      }
    }
    if (realErr) {
      lastErr = realErr;
      lastDetail = realDetail;
      lastStatus = realStatus;
    }
    // If at least one API endpoint existed on bareUrl (e.g. model rejected with 400/500), don't mask it by probing bareUrl/v1.
    if (anyEndpointExisted) break;
  }

  throw createGatewayError(lastErr, lastDetail, lastStatus);
}

module.exports = {
  ANTHROPIC_VERSION,
  DEFAULT_MAX_MODELS,
  normalizeGatewayBaseUrl,
  canonicalGatewayKey,
  sameGatewayUrl,
  hasVersionedOrCompatPath,
  buildModelListCandidates,
  extractGatewayInputModalities,
  parseGatewayModelRows,
  listGatewayModels,
  verifyGatewayModel,
};
