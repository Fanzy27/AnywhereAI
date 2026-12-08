/**
 * SSRF-guarded server-side LLM gateway discovery & connectivity verification for Chief Model configuration.
 * Enables Web and Mobile clients to list models, test API keys, and detect `wireApi` over HTTPS against the Hub
 * without depending on Electron's local `window.aaSetup` bridge.
 */
import { ProtocolError } from '@anywhereai/protocol'
import { createSsrfGuardedFetch, McpSsrfError } from '../mcp/ssrf.ts'
import { normalizeUrl, type ChiefModelProtocol, type ChiefWireApi } from './model-config.ts'

const ANTHROPIC_VERSION = '2023-06-01'
const DEFAULT_MAX_MODELS = 200
const MAX_PAGES = 6

export interface GatewayModelItem {
  id: string
  name?: string
}

export interface ListHubModelsResult {
  models: GatewayModelItem[]
  source: 'gateway'
  endpoint: string
}

export interface VerifyHubModelResult {
  ok: true
  latencyMs: number
  wireApi: ChiefWireApi
  effectiveUrl: string
}

function hasVersionedOrCompatPath(bareUrl: string): boolean {
  try {
    const pathname = new URL(bareUrl).pathname.replace(/\/+$/, '')
    return /\/v\d+(?:alpha\d*|beta\d*)?$/i.test(pathname) || /\/openai$/i.test(pathname)
  } catch {
    return false
  }
}

function buildModelListCandidates(rawUrl: string, protocol: ChiefModelProtocol): string[] {
  const bare = normalizeUrl(rawUrl, protocol)
  if (!bare) return []
  const out: string[] = []
  const push = (u: string) => {
    if (u && !out.includes(u)) out.push(u)
  }
  if (protocol === 'anthropic') {
    if (/\/v1$/i.test(bare)) {
      push(`${bare}/models`)
    } else if (hasVersionedOrCompatPath(bare)) {
      push(`${bare}/models`)
      push(`${bare}/v1/models`)
    } else {
      push(`${bare}/v1/models`)
      push(`${bare}/models`)
    }
    return out
  }
  if (hasVersionedOrCompatPath(bare)) {
    push(`${bare}/models`)
  } else {
    push(`${bare}/v1/models`)
    push(`${bare}/models`)
  }
  return out
}

function buildAuthHeaderVariants(protocol: ChiefModelProtocol, key: string): Record<string, string>[] {
  if (protocol === 'anthropic') {
    return [
      { accept: 'application/json', 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION },
      { accept: 'application/json', authorization: `Bearer ${key}`, 'anthropic-version': ANTHROPIC_VERSION },
    ]
  }
  return [{ accept: 'application/json', authorization: `Bearer ${key}` }]
}

function parseGatewayModelRows(
  body: unknown,
  seen: Set<string>,
  out: GatewayModelItem[],
  maxModels: number,
): boolean {
  if (!body || typeof body !== 'object') return false
  const obj = body as Record<string, unknown>
  const rows = Array.isArray(obj['data'])
    ? obj['data']
    : Array.isArray(obj['models'])
      ? obj['models']
      : Array.isArray(body)
        ? body
        : null
  if (!rows) return false
  for (const row of rows) {
    if (out.length >= maxModels) break
    if (typeof row === 'string') {
      const id = row.trim()
      if (id && !seen.has(id)) {
        seen.add(id)
        out.push({ id })
      }
      continue
    }
    if (!row || typeof row !== 'object') continue
    const rec = row as Record<string, unknown>
    const rawId = typeof rec['id'] === 'string'
      ? rec['id']
      : typeof rec['name'] === 'string'
        ? rec['name'].replace(/^models\//, '')
        : ''
    const id = rawId.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const displayName = typeof rec['display_name'] === 'string'
      ? rec['display_name'].trim()
      : typeof rec['displayName'] === 'string'
        ? rec['displayName'].trim()
        : undefined
    out.push(displayName && displayName !== id ? { id, name: displayName } : { id })
  }
  return true
}

function resolveNextPageUrl(endpoint: string, body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const obj = body as Record<string, unknown>
  let base: URL
  try {
    base = new URL(endpoint)
  } catch {
    return null
  }
  if (obj['has_more'] === true) {
    const cursor = typeof obj['last_id'] === 'string' && obj['last_id'].trim()
      ? obj['last_id'].trim()
      : typeof obj['next_cursor'] === 'string' && obj['next_cursor'].trim()
        ? obj['next_cursor'].trim()
        : null
    if (cursor) {
      const next = new URL(base.href)
      next.searchParams.set('after_id', cursor)
      return next.href
    }
  }
  if (typeof obj['nextPageToken'] === 'string' && obj['nextPageToken'].trim()) {
    const next = new URL(base.href)
    next.searchParams.set('pageToken', obj['nextPageToken'].trim())
    return next.href
  }
  if (typeof obj['next_page'] === 'string' && obj['next_page'].trim()) {
    try {
      const next = new URL(obj['next_page'].trim(), base)
      if (next.origin === base.origin) return next.href
    } catch {
      return null
    }
  }
  return null
}

function toGatewayFetch(opts?: { fetchFn?: typeof fetch; timeoutMs?: number; allowPrivateIp?: boolean }): typeof fetch {
  if (opts?.fetchFn) return opts.fetchFn
  const allowPrivateIp = opts?.allowPrivateIp ?? process.env['AA_ALLOW_PRIVATE_MODEL_GATEWAY'] === '1'
  return createSsrfGuardedFetch({
    allowRedirects: false,
    allowPrivateIp,
    timeoutMs: opts?.timeoutMs ?? 12_000,
    maxBytes: 2 * 1024 * 1024,
  })
}

function rethrowIfSsrfRefused(err: unknown): void {
  if (err instanceof McpSsrfError) {
    if (err.code === 'private_endpoint' || err.code === 'embedded_credentials' || err.code === 'insecure' || err.code === 'redirect_origin') {
      throw new ProtocolError('E_VALIDATION', `Model gateway URL blocked by security policy (${err.code})`, {
        reason: err.code,
      })
    }
  }
}

export async function listHubGatewayModels(input: {
  protocol: ChiefModelProtocol
  baseUrl: string
  apiKey: string
  fetchFn?: typeof fetch
  timeoutMs?: number
  allowPrivateIp?: boolean
}): Promise<ListHubModelsResult> {
  const candidates = buildModelListCandidates(input.baseUrl, input.protocol)
  if (candidates.length === 0) {
    throw new ProtocolError('E_VALIDATION', 'Invalid model gateway URL')
  }
  const fetchImpl = toGatewayFetch({
    ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.allowPrivateIp !== undefined ? { allowPrivateIp: input.allowPrivateIp } : {}),
  })
  const headerVariants = buildAuthHeaderVariants(input.protocol, input.apiKey)
  let sawAuth = false
  let sawReachable = false

  for (const endpoint of candidates) {
    for (const headers of headerVariants) {
      let res: Response
      try {
        res = await fetchImpl(endpoint, { method: 'GET', headers, redirect: 'error' })
      } catch (err) {
        rethrowIfSsrfRefused(err)
        break
      }
      sawReachable = true
      if (res.status === 401 || res.status === 403) {
        sawAuth = true
        await res.body?.cancel?.().catch(() => {})
        continue
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {})
        break
      }
      let body: unknown
      try {
        body = await res.json()
      } catch {
        break
      }
      const seen = new Set<string>()
      const models: GatewayModelItem[] = []
      if (!parseGatewayModelRows(body, seen, models, DEFAULT_MAX_MODELS)) break

      const visited = new Set<string>([endpoint])
      let page = 1
      let curBody = body
      while (page < MAX_PAGES && models.length < DEFAULT_MAX_MODELS) {
        const nextUrl = resolveNextPageUrl(endpoint, curBody)
        if (!nextUrl || visited.has(nextUrl)) break
        visited.add(nextUrl)
        page += 1
        let nextRes: Response
        try {
          nextRes = await fetchImpl(nextUrl, { method: 'GET', headers, redirect: 'error' })
        } catch (err) {
          rethrowIfSsrfRefused(err)
          break
        }
        if (!nextRes.ok) {
          await nextRes.body?.cancel?.().catch(() => {})
          break
        }
        let nextJson: unknown
        try {
          nextJson = await nextRes.json()
        } catch {
          break
        }
        const before = models.length
        if (!parseGatewayModelRows(nextJson, seen, models, DEFAULT_MAX_MODELS)) break
        if (models.length === before) break
        curBody = nextJson
      }

      if (models.length > 0) {
        return { models, source: 'gateway', endpoint }
      }
      break
    }
  }

  if (sawAuth) throw new ProtocolError('E_VALIDATION', 'E_MODEL_AUTH: API key rejected by gateway', { gatewayError: 'E_MODEL_AUTH' })
  if (!sawReachable) throw new ProtocolError('E_VALIDATION', 'E_MODEL_UNREACHABLE: Could not reach model gateway', { gatewayError: 'E_MODEL_UNREACHABLE' })
  throw new ProtocolError('E_VALIDATION', 'E_MODELS_UNSUPPORTED: Gateway does not expose a model list endpoint', { gatewayError: 'E_MODELS_UNSUPPORTED' })
}

export async function verifyHubGatewayModel(input: {
  protocol: ChiefModelProtocol
  baseUrl: string
  apiKey: string
  model: string
  fetchFn?: typeof fetch
  timeoutMs?: number
  allowPrivateIp?: boolean
}): Promise<VerifyHubModelResult> {
  const bareUrl = normalizeUrl(input.baseUrl, input.protocol)
  const model = input.model.trim()
  if (!bareUrl || !model) {
    throw new ProtocolError('E_VALIDATION', 'baseUrl and model are required')
  }
  const fetchImpl = toGatewayFetch({
    ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.allowPrivateIp !== undefined ? { allowPrivateIp: input.allowPrivateIp } : {}),
  })
  const startedAt = Date.now()

  if (input.protocol === 'anthropic') {
    const endpointCandidates: { endpoint: string; effectiveUrl: string }[] = []
    if (/\/v1$/i.test(bareUrl)) {
      const canonical = bareUrl.replace(/\/v1$/i, '').replace(/\/+$/, '') || bareUrl
      endpointCandidates.push({ endpoint: `${bareUrl}/messages`, effectiveUrl: canonical })
    } else if (hasVersionedOrCompatPath(bareUrl)) {
      endpointCandidates.push(
        { endpoint: `${bareUrl}/messages`, effectiveUrl: bareUrl },
        { endpoint: `${bareUrl}/v1/messages`, effectiveUrl: bareUrl },
      )
    } else {
      endpointCandidates.push(
        { endpoint: `${bareUrl}/v1/messages`, effectiveUrl: bareUrl },
        { endpoint: `${bareUrl}/messages`, effectiveUrl: bareUrl },
      )
    }
    const headerVariants = [
      { 'content-type': 'application/json', 'x-api-key': input.apiKey, 'anthropic-version': ANTHROPIC_VERSION },
      { 'content-type': 'application/json', authorization: `Bearer ${input.apiKey}`, 'anthropic-version': ANTHROPIC_VERSION },
    ]
    let lastCode = 'E_MODEL_REJECTED'
    for (let cIdx = 0; cIdx < endpointCandidates.length; cIdx++) {
      const cand = endpointCandidates[cIdx]!
      let sawAuth = false
      let fallbackToNext = false
      for (const headers of headerVariants) {
        let res: Response
        try {
          res = await fetchImpl(cand.endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model,
              max_tokens: 8,
              messages: [{ role: 'user', content: 'Reply OK' }],
            }),
            redirect: 'error',
          })
        } catch (err) {
          rethrowIfSsrfRefused(err)
          lastCode = 'E_MODEL_UNREACHABLE'
          fallbackToNext = true
          break
        }
        if (res.status === 401 || res.status === 403) {
          sawAuth = true
          await res.body?.cancel?.().catch(() => {})
          continue
        }
        if (res.status === 404 || res.status === 405) {
          await res.body?.cancel?.().catch(() => {})
          lastCode = 'E_MODEL_REJECTED'
          fallbackToNext = true
          break
        }
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {})
          throw new ProtocolError('E_VALIDATION', 'E_MODEL_REJECTED: Model rejected by gateway', { gatewayError: 'E_MODEL_REJECTED', status: res.status })
        }
        let j: Record<string, unknown>
        try {
          j = (await res.json()) as Record<string, unknown>
        } catch {
          const ct = String(res.headers?.get?.('content-type') || '').toLowerCase()
          if (!ct.includes('json') && cIdx < endpointCandidates.length - 1) {
            lastCode = 'E_MODEL_RESPONSE'
            fallbackToNext = true
            break
          }
          throw new ProtocolError('E_VALIDATION', 'E_MODEL_RESPONSE: Unexpected non-JSON response', { gatewayError: 'E_MODEL_RESPONSE' })
        }
        if (!Array.isArray(j?.['content'])) {
          throw new ProtocolError('E_VALIDATION', 'E_MODEL_RESPONSE: Unexpected Anthropic payload', { gatewayError: 'E_MODEL_RESPONSE' })
        }
        return {
          ok: true,
          latencyMs: Math.max(1, Date.now() - startedAt),
          wireApi: 'anthropic-messages',
          effectiveUrl: cand.effectiveUrl,
        }
      }
      if (sawAuth) {
        throw new ProtocolError('E_VALIDATION', 'E_MODEL_AUTH: API key rejected by gateway', { gatewayError: 'E_MODEL_AUTH' })
      }
      if (!fallbackToNext) break
    }
    throw new ProtocolError('E_VALIDATION', `${lastCode}: Failed to verify model`, { gatewayError: lastCode })
  }

  // OpenAI & OpenAI-compatible gateways
  const preferResponses = /^https:\/\/api\.openai\.com(\/|$)/i.test(bareUrl)
  const baseCandidates = [bareUrl]
  if (!hasVersionedOrCompatPath(bareUrl)) {
    baseCandidates.push(`${bareUrl}/v1`)
  }
  interface Attempt {
    wireApi: ChiefWireApi
    path: string
    body: Record<string, unknown>
    retryOn400Body?: Record<string, unknown>
    ok: (j: Record<string, unknown>) => boolean
  }
  const chatAttempts: Attempt[] = [
    {
      wireApi: 'openai-completions',
      path: '/chat/completions',
      body: { model, max_tokens: 8, messages: [{ role: 'user', content: 'Reply OK' }] },
      retryOn400Body: { model, max_completion_tokens: 16, messages: [{ role: 'user', content: 'Reply OK' }] },
      ok: (j) => Array.isArray(j['choices']),
    },
  ]
  const responseAttempts: Attempt[] = [
    {
      wireApi: 'openai-responses',
      path: '/responses',
      body: { model, input: 'Reply OK', max_output_tokens: 16 },
      ok: (j) => j['object'] === 'response' || Array.isArray(j['output']),
    },
  ]
  const protocolAttempts = preferResponses ? [...responseAttempts, ...chatAttempts] : [...chatAttempts, ...responseAttempts]

  let lastCode = 'E_MODEL_REJECTED'
  for (const baseCandidate of baseCandidates) {
    let anyEndpointExisted = false
    for (const att of protocolAttempts) {
      const endpoint = `${baseCandidate}${att.path}`
      const bodies = [att.body]
      for (let bIdx = 0; bIdx < bodies.length; bIdx++) {
        let res: Response
        try {
          res = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${input.apiKey}`,
            },
            body: JSON.stringify(bodies[bIdx]),
            redirect: 'error',
          })
        } catch (err) {
          rethrowIfSsrfRefused(err)
          lastCode = 'E_MODEL_UNREACHABLE'
          break
        }
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel?.().catch(() => {})
          throw new ProtocolError('E_VALIDATION', 'E_MODEL_AUTH: API key rejected by gateway', { gatewayError: 'E_MODEL_AUTH' })
        }
        if (res.status === 400 && bIdx === 0 && att.retryOn400Body) {
          anyEndpointExisted = true
          await res.body?.cancel?.().catch(() => {})
          bodies.push(att.retryOn400Body)
          continue
        }
        if (!res.ok) {
          if (res.status !== 404 && res.status !== 405) anyEndpointExisted = true
          await res.body?.cancel?.().catch(() => {})
          lastCode = 'E_MODEL_REJECTED'
          break
        }
        let j: Record<string, unknown>
        try {
          j = (await res.json()) as Record<string, unknown>
        } catch {
          const ct = String(res.headers?.get?.('content-type') || '').toLowerCase()
          if (ct.includes('json')) anyEndpointExisted = true
          lastCode = 'E_MODEL_RESPONSE'
          break
        }
        if (att.ok(j)) {
          return {
            ok: true,
            latencyMs: Math.max(1, Date.now() - startedAt),
            wireApi: att.wireApi,
            effectiveUrl: baseCandidate,
          }
        }
        anyEndpointExisted = true
        lastCode = 'E_MODEL_RESPONSE'
        break
      }
    }
    if (anyEndpointExisted) break
  }

  throw new ProtocolError('E_VALIDATION', `${lastCode}: Failed to verify model`, { gatewayError: lastCode })
}
