/**
 * External Bot Integration Service (`ExternalBotService`, Batch 3). Own work.
 *
 * Architecture:
 *   Platform stays resident -> cold-wakes External Bot via Routine Webhook POST
 *   -> External Bot connects back via Remote MCP (`/api/v1/bots/:id/external/mcp`, or `/api/v1/mcp` + `/api/v1/bots/:id/mcp`)
 *   with its own independent revocable bearer token -> claims task (receiving unified pre-turn injection bundle + receipt)
 *   -> executes using strictly role-scoped tools -> reports completion & emits acceptance cards.
 *
 * Mandatory invariants enforced here:
 *   1. Role gate: ONLY `custom`, `external`, `chief`, and `project` roles are permitted; `monitor` and `reporter`
 *      are hard-rejected (`E_EXTERNAL_ROLE_LOCKED`) until multi-concurrency stateless isolation & terminal tool
 *      execution rate are empirically validated.
 *   2. External executor only: never hosts the platform (`executionMode: 'server'`); acts via platform/relay callback.
 *   3. HTTP 2xx accepted != execution success: webhook 2xx enters `accepted_awaiting_callback` with strict
 *      `callback_deadline_at`; only Remote MCP `external_task_complete` marks completion and acks linked wakes.
 *   4. Readable anomaly states & bounded retries (zero silent failures, zero infinite loops):
 *      - `wake_timeout`: HTTP trigger timeout, bounded exponential backoff up to `maxRetries`
 *      - `rate_limited`: HTTP 429, honors `Retry-After` cooldown + bounded retries
 *      - `callback_timeout`: Webhook 2xx accepted but Bot never called back via Remote MCP in time, bounded retries
 *      - `wake_failed`: 4xx/SSRF non-retryable terminal failure; 5xx/network bounded retries
 *      - `execution_interrupted`: Bot claimed task then froze/timed out or called `external_task_fail`; terminal (no blind side-effect replay!)
 *   5. Thorough isolation: independent revocable callback token per connector, encrypted outbound webhook secret,
 *      independent session timeline & job ledger, zero personal config inheritance, full Batch 1 security gates.
 */
import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { z } from 'zod'
import { CHIEF_BOT_ID } from '@anywhereai/protocol'
import { resolveEffectiveBotPolicy } from './policy.ts'
import {
  EXTERNAL_BOT_LIFECYCLE_TOOLS,
  PROJECT_BOT_TOOLS,
  ProtocolError,
  isExternalBotRoleAllowed,
  type BotRegistryRecord,
  type BotSwitchModeResult,
  type DeliverResult,
  type ExternalBotConnectorView,
  type ExternalBotJobStatus,
  type ExternalBotJobView,
  type ExternalBotProvider,
  type ExternalTriggerAuthSummary,
  type ExternalTriggerPayloadMode,
  type ExternalWakeState,
  type JsonValue,
} from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Config } from '../config.ts'
import type { Log } from '../util/logger.ts'
import type { Hub, DeliverInput } from '../hub/hub.ts'
import type { Principal } from '../auth/service.ts'
import type { SessionRow } from '../store/rows.ts'
import type { ToolRouter } from '../chief/tools.ts'
import type { WakeRow } from '../chief/wakes.ts'
import { notifyForAckedWake } from '../chief/wake-dispatcher.ts'
import { MCP_VERSIONS, toMcpResult } from '../chief/mcp.ts'
import { SecretVault } from '../kernel/secrets.ts'
import {
  McpSsrfError,
  createSsrfGuardedFetch,
  isLoopbackHost,
  isMetadataIp,
  isPublicIp,
  type AddressLookup,
} from '../util/ssrf.ts'
import { newId } from '../util/ids.ts'
import type { BotRegistryService } from './registry.ts'
import type { BotInjectionService } from './injection.ts'
import { BotMemoryMcpServer } from './memory-mcp.ts'

const FORBIDDEN_HEADER_NAMES = new Set([
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'upgrade',
  'proxy-authorization',
])

const VALID_HEADER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,119}$/

interface ConnectorRow {
  bot_id: string
  provider: ExternalBotProvider
  trigger_url: string
  trigger_method: 'POST'
  trigger_payload_mode: ExternalTriggerPayloadMode
  trigger_custom_payload: Record<string, unknown> | null
  trigger_auth_enc: string | null
  trigger_auth_meta: ExternalTriggerAuthSummary | null
  mcp_callback_url: string | null
  mcp_token_id: string | null
  mcp_token_prefix: string | null
  mcp_token_issued_at: number | null
  mcp_token_revoked_at: number | null
  wake_timeout_ms: number
  callback_timeout_ms: number
  execution_timeout_ms: number
  max_retries: number
  base_backoff_ms: number
  rate_limit_cooldown_until: number | null
  consecutive_failures: number
  last_wake_state: ExternalWakeState
  last_wake_error: string | null
  last_wake_at: number | null
  last_callback_at: number | null
  last_completed_at: number | null
  verified_at: number | null
  created_at: number
  updated_at: number
}

interface JobRow {
  id: string
  bot_id: string
  session_id: string | null
  wake_id: number | null
  client_message_id: string | null
  source_kind: 'user_message' | 'wake' | 'manual_wake'
  prompt_text: string
  metadata: Record<string, unknown> | null
  status: ExternalBotJobStatus
  attempts: number
  max_attempts: number
  next_retry_at: number | null
  last_http_status: number | null
  last_error_code: string | null
  last_error: string | null
  webhook_accepted_at: number | null
  callback_deadline_at: number | null
  claimed_at: number | null
  claim_token: string | null
  heartbeat_at: number | null
  execution_deadline_at: number | null
  injection_receipt_id: string | null
  result_summary: string | null
  acceptance_card_id: string | null
  created_at: number
  updated_at: number
  finished_at: number | null
}

interface DecryptedTriggerAuth {
  scheme: 'none' | 'bearer' | 'header'
  headerName?: string | undefined
  secret?: string | undefined
}

export interface ConfigureExternalConnectorInput {
  provider?: ExternalBotProvider | undefined
  triggerUrl: string
  triggerPayloadMode?: ExternalTriggerPayloadMode | undefined
  triggerCustomPayload?: Record<string, unknown> | null | undefined
  triggerAuth?: {
    scheme: 'none' | 'bearer' | 'header'
    headerName?: string | null | undefined
    secret?: string | undefined
    clearSecret?: boolean | undefined
  } | undefined
  mcpCallbackUrl?: string | null | undefined
  wakeTimeoutMs?: number | undefined
  callbackTimeoutMs?: number | undefined
  executionTimeoutMs?: number | undefined
  maxRetries?: number | undefined
  baseBackoffMs?: number | undefined
  /** Issue a fresh independent callback token (defaults to true when no active token exists). */
  issueCallbackToken?: boolean | undefined
  /** Also switch the Bot's active executor to `server` / `external-mcp` through the capability parity gate. */
  activateExecutor?: boolean | undefined
  force?: boolean | undefined
  reason?: string | undefined
}

export interface ExternalBotServiceDeps {
  db: Db
  hub: Hub
  cfg: Config
  log: Log
  registry: BotRegistryService
  injection: BotInjectionService
  router: ToolRouter
  getHubBaseUrl: () => string
  vault?: SecretVault | undefined
  now?: (() => number) | undefined
  fetchFn?: typeof fetch | undefined
  lookup?: AddressLookup | undefined
  allowLoopbackWebhooks?: boolean | undefined
  sweepIntervalMs?: number | undefined
  tokenize?: ((text: string) => string) | undefined
  docNow?: (() => number) | undefined
}

const CONNECTOR_COLS = `bot_id, provider, trigger_url, trigger_method, trigger_payload_mode, trigger_custom_payload,
  trigger_auth_enc, trigger_auth_meta, mcp_callback_url, mcp_token_id, mcp_token_prefix, mcp_token_issued_at,
  mcp_token_revoked_at, wake_timeout_ms, callback_timeout_ms, execution_timeout_ms, max_retries, base_backoff_ms,
  rate_limit_cooldown_until, consecutive_failures, last_wake_state, last_wake_error, last_wake_at, last_callback_at,
  last_completed_at, verified_at, created_at, updated_at`

const JOB_COLS = `id, bot_id, session_id, wake_id, client_message_id, source_kind, prompt_text, metadata, status,
  attempts, max_attempts, next_retry_at, last_http_status, last_error_code, last_error, webhook_accepted_at,
  callback_deadline_at, claimed_at, claim_token, heartbeat_at, execution_deadline_at, injection_receipt_id,
  result_summary, acceptance_card_id, created_at, updated_at, finished_at`

function maskSecretHint(secret: string): string {
  const s = secret.trim()
  if (s.length <= 8) return '****'
  return `${s.slice(0, 4)}...${s.slice(-4)}`
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function parseRetryAfterMs(res: Response, bodyText: string, nowMs: number, fallbackMs: number, minMs: number, maxMs = 600_000): number {
  const clamp = (ms: number): number => Math.max(minMs, Math.min(maxMs, Math.round(ms)))
  const hdr = res.headers.get('retry-after')?.trim()
  if (hdr) {
    if (/^\d+(\.\d+)?$/.test(hdr)) {
      const sec = Number(hdr)
      if (Number.isFinite(sec) && sec >= 0) return clamp(sec * 1_000)
    } else {
      const parsedDate = Date.parse(hdr)
      if (Number.isFinite(parsedDate)) {
        return clamp(parsedDate - nowMs)
      }
    }
  }
  if (bodyText.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(bodyText) as Record<string, unknown>
      if (typeof obj['retryAfterMs'] === 'number' && Number.isFinite(obj['retryAfterMs'])) {
        return clamp(obj['retryAfterMs'])
      }
      if (typeof obj['retry_after_ms'] === 'number' && Number.isFinite(obj['retry_after_ms'])) {
        return clamp(obj['retry_after_ms'])
      }
      if (typeof obj['retry_after'] === 'number' && Number.isFinite(obj['retry_after'])) {
        return clamp(obj['retry_after'] * 1_000)
      }
    } catch { /* ignore */ }
  }
  return clamp(fallbackMs)
}

function formatMsShort(ms: number): string {
  if (ms < 1_000) return `${String(ms)}ms`
  const sec = Math.round(ms / 100) / 10
  return `${String(sec)}s`
}

// ── External Lifecycle MCP Tool Schemas & Definitions ────────────────────────────────────────────────────────

const McpReqSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().min(1).max(100),
  params: z.unknown().optional(),
})

type McpResp = {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

const mcpErr = (id: string | number | null, code: number, message: string, data?: unknown): McpResp => ({
  jsonrpc: '2.0',
  id,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
})

const toExternalToolResult = (payload: Record<string, unknown>, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(payload) }],
  structuredContent: payload,
  isError,
})

const ClaimArgsSchema = z.object({
  job_id: z.string().min(1).max(120).optional(),
  verified_tools: z.array(z.string().min(1).max(120)).max(200).optional(),
  verified_memory_tools: z.array(z.string().min(1).max(120)).max(50).optional(),
}).strict()

const HeartbeatArgsSchema = z.object({
  job_id: z.string().min(1).max(120),
  claim_token: z.string().min(1).max(120),
  progress: z.string().max(1_000).optional(),
}).strict()

const ExternalUsageSchema = z.object({
  input_tokens: z.number().nonnegative().finite().optional(),
  output_tokens: z.number().nonnegative().finite().optional(),
  cache_read_tokens: z.number().nonnegative().finite().optional(),
  cache_write_tokens: z.number().nonnegative().finite().optional(),
  reasoning_tokens: z.number().nonnegative().finite().optional(),
  input: z.number().nonnegative().finite().optional(),
  output: z.number().nonnegative().finite().optional(),
  cacheRead: z.number().nonnegative().finite().optional(),
  cacheWrite: z.number().nonnegative().finite().optional(),
  reasoning: z.number().nonnegative().finite().optional(),
  inputTokens: z.number().nonnegative().finite().optional(),
  outputTokens: z.number().nonnegative().finite().optional(),
  cachedReadTokens: z.number().nonnegative().finite().optional(),
  cachedWriteTokens: z.number().nonnegative().finite().optional(),
  thoughtTokens: z.number().nonnegative().finite().optional(),
}).strict()

const CompleteArgsSchema = z.object({
  job_id: z.string().min(1).max(120),
  claim_token: z.string().min(1).max(120),
  reply: z.string().max(40_000),
  receipt_id: z.string().min(1).max(120).optional(),
  applied_bundle_hash: z.string().min(1).max(128).optional(),
  applied_contract_hash: z.string().min(1).max(128).optional(),
  applied_sections: z.array(z.string().max(64)).max(32).optional(),
  mounted_tools: z.array(z.string().max(120)).max(300).optional(),
  mounted_memory_tools: z.array(z.string().max(120)).max(50).optional(),
  acceptance_card_id: z.string().min(1).max(120).optional(),
  usage: ExternalUsageSchema.optional(),
}).strict()

const FailArgsSchema = z.object({
  job_id: z.string().min(1).max(120),
  claim_token: z.string().min(1).max(120),
  error: z.string().min(1).max(2_000),
  code: z.string().min(1).max(80).optional(),
}).strict()

const EXTERNAL_LIFECYCLE_TOOL_DEFS = [
  {
    name: 'external_task_claim',
    description: 'Claim the pending woken job for this External Bot after Routine Webhook wakeup. Returns the job prompt, unique claim_token lease, pre-turn context envelope (time/board/memory/conventions), role-scoped tool surface, and injection receipt_id.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Optional specific jobId received in the Routine Webhook payload; omit to claim the oldest pending/accepted job for this Bot.' },
        verified_tools: { type: 'array', items: { type: 'string' }, description: 'Optional list of Hub MCP tool names mounted by the external executor.' },
        verified_memory_tools: { type: 'array', items: { type: 'string' }, description: 'Optional list of Memory MCP tool names mounted by the external executor.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'external_task_heartbeat',
    description: 'Extend the execution lease and optionally report progress while executing a claimed external task.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        claim_token: { type: 'string' },
        progress: { type: 'string' },
      },
      required: ['job_id', 'claim_token'],
      additionalProperties: false,
    },
  },
  {
    name: 'external_task_complete',
    description: 'Complete a claimed external task, acknowledge the pre-turn injection receipt, append the final reply to the Bot session timeline (or suppress when reply is "[NO_REPLY]"), and acknowledge any linked platform wake.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        claim_token: { type: 'string' },
        reply: { type: 'string', description: 'Final reply to post to the Bot timeline, or exact "[NO_REPLY]" to complete silently.' },
        receipt_id: { type: 'string' },
        applied_bundle_hash: { type: 'string' },
        applied_contract_hash: { type: 'string' },
        applied_sections: { type: 'array', items: { type: 'string' } },
        mounted_tools: { type: 'array', items: { type: 'string' } },
        mounted_memory_tools: { type: 'array', items: { type: 'string' } },
        acceptance_card_id: { type: 'string', description: 'Optional acceptance card ID (acc_...) emitted via review_request during this job.' },
        usage: {
          type: 'object',
          description: 'Optional LLM token usage reported by the external executor for this job (input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens).',
          properties: {
            input_tokens: { type: 'number' },
            output_tokens: { type: 'number' },
            cache_read_tokens: { type: 'number' },
            cache_write_tokens: { type: 'number' },
            reasoning_tokens: { type: 'number' },
          },
        },
      },
      required: ['job_id', 'claim_token', 'reply'],
      additionalProperties: false,
    },
  },
  {
    name: 'external_task_fail',
    description: 'Report an unrecoverable execution failure or duration-limit interruption for a claimed external task so the platform surfaces a clear execution_interrupted state instead of waiting for timeout.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        claim_token: { type: 'string' },
        error: { type: 'string' },
        code: { type: 'string' },
      },
      required: ['job_id', 'claim_token', 'error'],
      additionalProperties: false,
    },
  },
] as const

const EXTERNAL_LIFECYCLE_TOOL_SET = new Set<string>(EXTERNAL_BOT_LIFECYCLE_TOOLS)

export class ExternalBotService {
  private readonly db: Db
  private readonly hub: Hub
  private readonly cfg: Config
  private readonly log: Log
  private readonly registry: BotRegistryService
  private readonly injection: BotInjectionService
  private readonly router: ToolRouter
  private readonly memoryMcp: BotMemoryMcpServer
  private readonly getHubBaseUrl: () => string
  private readonly vault: SecretVault
  private readonly now: () => number
  private readonly fetchFn: typeof fetch | undefined
  private readonly lookup: AddressLookup | undefined
  private readonly allowLoopbackWebhooks: boolean
  private readonly sweepIntervalMs: number

  private timer: ReturnType<typeof setInterval> | undefined
  private running: Promise<void> | null = null
  private dirty = false
  private stopped = false

  constructor(deps: ExternalBotServiceDeps) {
    this.db = deps.db
    this.hub = deps.hub
    this.cfg = deps.cfg
    this.log = deps.log
    this.registry = deps.registry
    this.injection = deps.injection
    this.router = deps.router
    this.getHubBaseUrl = deps.getHubBaseUrl
    this.vault = deps.vault ?? SecretVault.fromDataDir(deps.cfg.AA_DATA_DIR, deps.cfg.AA_SOURCE_SECRET_KEY)
    this.now = deps.now ?? Date.now
    this.fetchFn = deps.fetchFn
    this.lookup = deps.lookup
    this.allowLoopbackWebhooks = deps.allowLoopbackWebhooks === true
    this.sweepIntervalMs = deps.sweepIntervalMs ?? 1_000
    this.memoryMcp = new BotMemoryMcpServer({
      db: deps.db,
      hub: deps.hub,
      log: deps.log,
      registry: deps.registry,
      ...(deps.tokenize ? { tokenize: deps.tokenize } : {}),
      ...(deps.docNow ? { docNow: deps.docNow } : {}),
    })
  }

  start(): void {
    this.stopped = false
    if (this.timer) return
    this.timer = setInterval(() => { this.kick() }, this.sweepIntervalMs)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    while (this.running !== null) {
      const p = this.running
      await p.catch(() => undefined)
    }
  }

  /** Trigger a coalesced single-flight deadline sweep & wakeup dispatch pass. */
  kick(): void {
    if (this.stopped) return
    if (this.running !== null) {
      this.dirty = true
      return
    }
    this.running = (async () => {
      try {
        do {
          this.dirty = false
          await this.tickOnce()
        } while (this.dirty && !this.stopped)
      } catch (err) {
        if (!this.stopped) {
          this.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'external bot dispatcher tick failed')
        }
      } finally {
        this.running = null
      }
    })()
  }

  /** Deterministically run deadline reconciliation and one dispatch sweep (also callable directly by tests). */
  async tickOnce(): Promise<{ expiredCallbacks: number; interruptedRuns: number; triggered: number }> {
    const { expiredCallbacks, interruptedRuns } = await this.reconcileDeadlines()
    const triggered = await this.dispatchDueJobs()
    return { expiredCallbacks, interruptedRuns, triggered }
  }

  private resolveMcpEndpoints(botId: string, mcpCallbackUrl?: string | null): {
    externalMcpUrl: string
    hubMcpUrl: string
    memoryMcpUrl: string
  } {
    const base = (mcpCallbackUrl && mcpCallbackUrl.trim() !== '' ? mcpCallbackUrl.trim() : this.getHubBaseUrl()).replace(/\/+$/, '')
    const encId = encodeURIComponent(botId)
    return {
      externalMcpUrl: `${base}/api/v1/bots/${encId}/external/mcp`,
      hubMcpUrl: `${base}/api/v1/mcp`,
      memoryMcpUrl: `${base}/api/v1/bots/${encId}/mcp`,
    }
  }

  private rowToConnectorView(r: ConnectorRow): ExternalBotConnectorView {
    const tokenActive = Boolean(r.mcp_token_id && r.mcp_token_revoked_at === null)
    return {
      botId: r.bot_id,
      provider: r.provider,
      triggerUrl: r.trigger_url,
      triggerMethod: r.trigger_method,
      triggerPayloadMode: r.trigger_payload_mode,
      triggerAuth: r.trigger_auth_meta ?? { configured: false, scheme: 'none' },
      mcpCallbackUrl: r.mcp_callback_url,
      mcpEndpoints: this.resolveMcpEndpoints(r.bot_id, r.mcp_callback_url),
      mcpToken: {
        active: tokenActive,
        tokenId: r.mcp_token_id,
        prefix: r.mcp_token_prefix,
        issuedAt: r.mcp_token_issued_at !== null ? Number(r.mcp_token_issued_at) : null,
        revokedAt: r.mcp_token_revoked_at !== null ? Number(r.mcp_token_revoked_at) : null,
      },
      wakeTimeoutMs: Number(r.wake_timeout_ms),
      callbackTimeoutMs: Number(r.callback_timeout_ms),
      executionTimeoutMs: Number(r.execution_timeout_ms),
      maxRetries: Number(r.max_retries),
      baseBackoffMs: Number(r.base_backoff_ms),
      rateLimitCooldownUntil: r.rate_limit_cooldown_until !== null ? Number(r.rate_limit_cooldown_until) : null,
      consecutiveFailures: Number(r.consecutive_failures),
      lastWakeState: r.last_wake_state,
      lastWakeError: r.last_wake_error,
      lastWakeAt: r.last_wake_at !== null ? Number(r.last_wake_at) : null,
      lastCallbackAt: r.last_callback_at !== null ? Number(r.last_callback_at) : null,
      lastCompletedAt: r.last_completed_at !== null ? Number(r.last_completed_at) : null,
      verifiedAt: r.verified_at !== null ? Number(r.verified_at) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }
  }

  private rowToJobView(r: JobRow): ExternalBotJobView {
    return {
      id: r.id,
      botId: r.bot_id,
      sessionId: r.session_id,
      wakeId: r.wake_id !== null ? Number(r.wake_id) : null,
      clientMessageId: r.client_message_id,
      sourceKind: r.source_kind,
      promptPreview: r.prompt_text.replace(/\s+/g, ' ').trim().slice(0, 240),
      status: r.status,
      attempts: Number(r.attempts),
      maxAttempts: Number(r.max_attempts),
      nextRetryAt: r.next_retry_at !== null ? Number(r.next_retry_at) : null,
      lastHttpStatus: r.last_http_status !== null ? Number(r.last_http_status) : null,
      lastErrorCode: r.last_error_code,
      lastError: r.last_error,
      webhookAcceptedAt: r.webhook_accepted_at !== null ? Number(r.webhook_accepted_at) : null,
      callbackDeadlineAt: r.callback_deadline_at !== null ? Number(r.callback_deadline_at) : null,
      claimedAt: r.claimed_at !== null ? Number(r.claimed_at) : null,
      heartbeatAt: r.heartbeat_at !== null ? Number(r.heartbeat_at) : null,
      executionDeadlineAt: r.execution_deadline_at !== null ? Number(r.execution_deadline_at) : null,
      injectionReceiptId: r.injection_receipt_id,
      resultSummary: r.result_summary,
      acceptanceCardId: r.acceptance_card_id,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      finishedAt: r.finished_at !== null ? Number(r.finished_at) : null,
    }
  }

  /** Validate Routine Webhook URL strictly against SSRF (embedded creds, non-HTTPS, private/metadata IPs). */
  validateTriggerUrl(rawUrl: string): URL {
    let url: URL
    try {
      url = new URL(rawUrl.trim())
    } catch {
      throw new ProtocolError('E_VALIDATION', 'invalid Routine Webhook triggerUrl')
    }
    if (url.username || url.password) {
      throw new ProtocolError('E_VALIDATION', 'Routine Webhook triggerUrl must not contain embedded credentials')
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new ProtocolError('E_VALIDATION', 'Routine Webhook triggerUrl must use https:// (or http:// on loopback in test mode)')
    }
    const bare = stripBrackets(url.hostname)
    if (isIP(bare) !== 0 && isMetadataIp(bare)) {
      throw new ProtocolError('E_VALIDATION', 'Routine Webhook triggerUrl cannot target cloud metadata endpoints')
    }
    const loopback = isLoopbackHost(url.hostname)
    if (loopback) {
      if (!this.allowLoopbackWebhooks) {
        throw new ProtocolError('E_VALIDATION', 'Routine Webhook triggerUrl must be a public https:// endpoint (loopback disallowed)')
      }
      return url
    }
    if (url.protocol !== 'https:') {
      throw new ProtocolError('E_VALIDATION', 'Routine Webhook triggerUrl must use https:// for non-loopback hosts')
    }
    if (isIP(bare) !== 0 && !isPublicIp(bare)) {
      throw new ProtocolError('E_VALIDATION', 'Routine Webhook triggerUrl cannot target private/reserved IP ranges')
    }
    return url
  }

  private validateCallbackUrl(rawUrl: string | null | undefined): string | null {
    if (rawUrl === undefined || rawUrl === null || rawUrl.trim() === '') return null
    let url: URL
    try {
      url = new URL(rawUrl.trim())
    } catch {
      throw new ProtocolError('E_VALIDATION', 'invalid mcpCallbackUrl')
    }
    if (url.username || url.password) {
      throw new ProtocolError('E_VALIDATION', 'mcpCallbackUrl must not contain embedded credentials')
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new ProtocolError('E_VALIDATION', 'mcpCallbackUrl must use https:// or http://')
    }
    return url.origin + url.pathname.replace(/\/+$/, '')
  }

  private async getConnectorRow(botId: string): Promise<ConnectorRow | undefined> {
    return (await this.db.query<ConnectorRow>(`SELECT ${CONNECTOR_COLS} FROM bot_external_connectors WHERE bot_id = $1`, [botId])).rows[0]
  }

  async getConnectorView(botId: string): Promise<ExternalBotConnectorView | null> {
    const row = await this.getConnectorRow(botId)
    return row ? this.rowToConnectorView(row) : null
  }

  async getConnectorViewsForBots(botIds: readonly string[]): Promise<Map<string, ExternalBotConnectorView>> {
    const out = new Map<string, ExternalBotConnectorView>()
    if (botIds.length === 0) return out
    const rows = (await this.db.query<ConnectorRow>(
      `SELECT ${CONNECTOR_COLS} FROM bot_external_connectors WHERE bot_id = ANY($1::text[])`,
      [botIds],
    )).rows
    for (const r of rows) out.set(r.bot_id, this.rowToConnectorView(r))
    return out
  }

  /** List active external-mcp bots managed by Routine Webhook (used by WakeDispatcher). */
  async listRoutineWebhookTargets(): Promise<Array<{ botId: string; kind: BotRegistryRecord['kind']; sessionId: string | null }>> {
    const rows = (await this.db.query<{ id: string; kind: BotRegistryRecord['kind']; primary_session_id: string | null }>(
      `SELECT b.id, b.kind, b.primary_session_id
         FROM bots b
         JOIN bot_external_connectors c ON c.bot_id = b.id
        WHERE b.status = 'active'
          AND b.executor_kind = 'external-mcp'
          AND (b.runtime_health IS NULL OR b.runtime_health <> 'circuit_open')
          AND c.mcp_token_id IS NOT NULL
          AND c.mcp_token_revoked_at IS NULL
          AND b.kind IN ('chief', 'project', 'custom', 'external')
        ORDER BY (b.id = 'chief') DESC, b.created_at ASC, b.id ASC`,
    )).rows
    return rows.map((r) => ({ botId: r.id, kind: r.kind, sessionId: r.primary_session_id }))
  }

  private decryptTriggerAuth(row: ConnectorRow): DecryptedTriggerAuth {
    if (!row.trigger_auth_enc) {
      return { scheme: row.trigger_auth_meta?.scheme ?? 'none' }
    }
    try {
      const parsed = this.vault.decryptJson(row.trigger_auth_enc) as unknown as DecryptedTriggerAuth
      if (parsed && typeof parsed === 'object') return parsed
    } catch (err) {
      this.log.warn({ botId: row.bot_id, err: err instanceof Error ? err.message : String(err) }, 'failed to decrypt external bot trigger auth')
    }
    return { scheme: 'none' }
  }

  /**
   * Ensure a Managed Project Bot linked via `projects.bot_agent_id` has `kind: 'project'` + `projectId`
   * synced in the `bots` registry before issuing its role-scoped Remote MCP callback token.
   */
  private async syncBotProjectBinding(bot: BotRegistryRecord): Promise<BotRegistryRecord> {
    const proj = (await this.db.query<{ id: string }>(
      `SELECT id FROM projects WHERE bot_agent_id = $1 AND status <> 'archived' LIMIT 1`,
      [bot.id],
    )).rows[0]
    if (!proj) return bot
    if (bot.kind === 'project' && bot.projectId === proj.id) return bot
    return this.registry.upsertBot({
      id: bot.id,
      kind: 'project',
      name: bot.name,
      role: bot.role,
      instructions: bot.instructions,
      color: bot.color,
      projectId: proj.id,
      reportsTo: bot.reportsTo,
      executionMode: bot.executionMode,
      executorKind: bot.executorKind,
      executorEngine: bot.executorEngine,
      hostDeviceId: bot.hostDeviceId,
      hostAgentId: bot.hostAgentId,
      primarySessionId: bot.primarySessionId,
      model: bot.model,
      effort: bot.effort,
      legacyMirrorSource: 'server_api',
    })
  }

  /**
   * Configure or update an External Bot's Routine Webhook + Remote MCP connector.
   * Enforces the Batch 3 role gate (custom/external, chief, project ONLY; monitor & reporter hard-rejected).
   */
  async configureConnector(
    botId: string,
    input: ConfigureExternalConnectorInput,
    by: Principal,
  ): Promise<{
    connector: ExternalBotConnectorView
    callbackToken?: string
    switchResult?: BotSwitchModeResult
    mcpSetupSnippet: Record<string, unknown>
  }> {
    let bot = await this.registry.getBot(botId)
    if (!bot && botId === CHIEF_BOT_ID) bot = await this.registry.ensureChiefRow()
    if (!bot || bot.status === 'deleted') {
      throw new ProtocolError('E_NOT_FOUND', 'bot not found', { botId })
    }
    bot = await this.syncBotProjectBinding(bot)
    if (!isExternalBotRoleAllowed(bot.kind)) {
      throw new ProtocolError(
        'E_EXTERNAL_ROLE_LOCKED',
        `外部 Bot 首批仅开放自建 Bot、总管、项目管家三类角色；「${bot.kind === 'monitor' ? '监控' : '日报'}」类暂未开放，须待多并发无状态隔离与终态工具执行率实测达标后解锁`,
        {
          botId: bot.id,
          botKind: bot.kind,
          allowedRoles: ['chief', 'project', 'custom', 'external'],
          lockedRoles: ['monitor', 'reporter'],
        },
      )
    }

    const triggerUrl = this.validateTriggerUrl(input.triggerUrl).toString()
    const mcpCallbackUrl = this.validateCallbackUrl(input.mcpCallbackUrl)
    const existing = await this.getConnectorRow(bot.id)
    const now = this.now()

    const provider: ExternalBotProvider = input.provider ?? existing?.provider ?? 'routine_webhook'
    const triggerPayloadMode: ExternalTriggerPayloadMode = input.triggerPayloadMode ?? existing?.trigger_payload_mode ?? 'anywhere_wake_v1'
    const triggerCustomPayload = input.triggerCustomPayload !== undefined
      ? input.triggerCustomPayload
      : (existing?.trigger_custom_payload ?? null)
    const wakeTimeoutMs = input.wakeTimeoutMs ?? existing?.wake_timeout_ms ?? 15_000
    const callbackTimeoutMs = input.callbackTimeoutMs ?? existing?.callback_timeout_ms ?? 120_000
    const executionTimeoutMs = input.executionTimeoutMs ?? existing?.execution_timeout_ms ?? 300_000
    const maxRetries = input.maxRetries ?? existing?.max_retries ?? 3
    const baseBackoffMs = input.baseBackoffMs ?? existing?.base_backoff_ms ?? 5_000

    // Resolve outbound webhook auth (encrypted at rest; never stored/returned in plaintext)
    let triggerAuthEnc = existing?.trigger_auth_enc ?? null
    let triggerAuthMeta: ExternalTriggerAuthSummary = existing?.trigger_auth_meta ?? { configured: false, scheme: 'none' }
    if (input.triggerAuth !== undefined) {
      const scheme = input.triggerAuth.scheme
      if (scheme === 'none' || input.triggerAuth.clearSecret === true) {
        triggerAuthEnc = null
        triggerAuthMeta = { configured: false, scheme: 'none', headerName: null, keyHint: null, updatedAt: now }
      } else {
        let headerName: string | undefined
        if (scheme === 'header') {
          const rawHeader = (input.triggerAuth.headerName ?? existing?.trigger_auth_meta?.headerName ?? '').trim()
          if (!rawHeader || !VALID_HEADER_NAME_RE.test(rawHeader) || FORBIDDEN_HEADER_NAMES.has(rawHeader.toLowerCase())) {
            throw new ProtocolError('E_VALIDATION', 'invalid webhook auth headerName')
          }
          headerName = rawHeader
        }
        const prevDecrypted = existing ? this.decryptTriggerAuth(existing) : undefined
        const secret = input.triggerAuth.secret !== undefined ? input.triggerAuth.secret.trim() : prevDecrypted?.secret
        if (!secret) {
          throw new ProtocolError('E_VALIDATION', 'webhook auth secret is required for bearer/header scheme')
        }
        if (/[\r\n]/.test(secret)) {
          throw new ProtocolError('E_VALIDATION', 'webhook auth secret must not contain CR/LF characters')
        }
        const payload: DecryptedTriggerAuth = {
          scheme,
          ...(headerName ? { headerName } : {}),
          secret,
        }
        triggerAuthEnc = this.vault.encryptJson(payload as unknown as Record<string, unknown>)
        triggerAuthMeta = {
          configured: true,
          scheme,
          headerName: headerName ?? null,
          keyHint: maskSecretHint(secret),
          updatedAt: now,
        }
      }
    }

    // Issue independent revocable Remote MCP callback bearer token if requested or none active
    let mcpTokenId = existing?.mcp_token_id ?? null
    let mcpTokenPrefix = existing?.mcp_token_prefix ?? null
    let mcpTokenIssuedAt = existing?.mcp_token_issued_at ?? null
    let mcpTokenRevokedAt = existing?.mcp_token_revoked_at ?? null
    let rawCallbackToken: string | undefined

    const needsToken = input.issueCallbackToken === true
      || (input.issueCallbackToken !== false && (!mcpTokenId || mcpTokenRevokedAt !== null))
    if (needsToken) {
      // Ensure Managed Project Bots bound directly to an External Bot always have their canonical
      // 18-tool `PROJECT_BOT_TOOLS` policy rows (strictly project-scoped, never exceeding PROJECT_BOT_TOOLS).
      if (bot.kind === 'project') {
        await this.ensureProjectBotToolPolicies(bot.id, now)
      }
      const issued = await this.hub.auth.issueExecutorBotToken({
        botId: bot.id,
        botKind: bot.kind,
        deviceId: bot.hostDeviceId,
        projectId: bot.projectId,
        ...(mcpTokenId && mcpTokenRevokedAt === null ? { previousTokenId: mcpTokenId } : {}),
      })
      mcpTokenId = issued.tokenId
      mcpTokenPrefix = issued.token.slice(0, 8)
      mcpTokenIssuedAt = now
      mcpTokenRevokedAt = null
      rawCallbackToken = issued.token
    }

    const nextWakeState: ExternalWakeState = mcpTokenId && mcpTokenRevokedAt === null
      ? (existing?.last_wake_state === 'revoked' ? 'idle' : (existing?.last_wake_state ?? 'idle'))
      : 'revoked'

    const savedRow = (await this.db.query<ConnectorRow>(
      `INSERT INTO bot_external_connectors(
         bot_id, provider, trigger_url, trigger_method, trigger_payload_mode, trigger_custom_payload,
         trigger_auth_enc, trigger_auth_meta, mcp_callback_url, mcp_token_id, mcp_token_prefix,
         mcp_token_issued_at, mcp_token_revoked_at, wake_timeout_ms, callback_timeout_ms,
         execution_timeout_ms, max_retries, base_backoff_ms, last_wake_state, created_at, updated_at
       ) VALUES ($1,$2,$3,'POST',$4,$5::jsonb,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$19)
       ON CONFLICT (bot_id) DO UPDATE SET
         provider = EXCLUDED.provider,
         trigger_url = EXCLUDED.trigger_url,
         trigger_payload_mode = EXCLUDED.trigger_payload_mode,
         trigger_custom_payload = EXCLUDED.trigger_custom_payload,
         trigger_auth_enc = EXCLUDED.trigger_auth_enc,
         trigger_auth_meta = EXCLUDED.trigger_auth_meta,
         mcp_callback_url = EXCLUDED.mcp_callback_url,
         mcp_token_id = EXCLUDED.mcp_token_id,
         mcp_token_prefix = EXCLUDED.mcp_token_prefix,
         mcp_token_issued_at = EXCLUDED.mcp_token_issued_at,
         mcp_token_revoked_at = EXCLUDED.mcp_token_revoked_at,
         wake_timeout_ms = EXCLUDED.wake_timeout_ms,
         callback_timeout_ms = EXCLUDED.callback_timeout_ms,
         execution_timeout_ms = EXCLUDED.execution_timeout_ms,
         max_retries = EXCLUDED.max_retries,
         base_backoff_ms = EXCLUDED.base_backoff_ms,
         last_wake_state = EXCLUDED.last_wake_state,
         last_wake_error = CASE WHEN EXCLUDED.last_wake_state = 'idle' THEN NULL ELSE bot_external_connectors.last_wake_error END,
         updated_at = EXCLUDED.updated_at
       RETURNING ${CONNECTOR_COLS}`,
      [
        bot.id,
        provider,
        triggerUrl,
        triggerPayloadMode,
        triggerCustomPayload !== null ? JSON.stringify(triggerCustomPayload) : null,
        triggerAuthEnc,
        JSON.stringify(triggerAuthMeta),
        mcpCallbackUrl,
        mcpTokenId,
        mcpTokenPrefix,
        mcpTokenIssuedAt,
        mcpTokenRevokedAt,
        wakeTimeoutMs,
        callbackTimeoutMs,
        executionTimeoutMs,
        maxRetries,
        baseBackoffMs,
        nextWakeState,
        now,
      ],
    )).rows[0]!

    const connector = this.rowToConnectorView(savedRow)

    let switchResult: BotSwitchModeResult | undefined
    const actor = by.kind === 'token' ? by.tokenId : 'admin'
    if (input.activateExecutor === true) {
      switchResult = await this.hub.switchBotExecutionMode(
        bot.id,
        {
          executionMode: 'server',
          executorKind: 'external-mcp',
          targetDeviceId: null,
          targetAgentId: bot.id,
          force: input.force === true,
          reason: input.reason ?? 'external_connector_activate',
        },
        actor,
      )
    } else if (bot.executorKind === 'external-mcp') {
      await this.registry.refreshExternalCapabilityState(bot.id, {
        wakeTransport: 'routine_webhook',
        webhookConfigured: true,
        callbackReachable: true,
        authReady: connector.mcpToken.active,
        isolatedRuntime: true,
        offlineCapable: connector.mcpToken.active,
      })
    } else {
      this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId: bot.id, at: now })
    }

    await this.hub.auth.audit(by, 'bot.external.configure', 'bot', bot.id, {
      provider,
      kind: bot.kind,
      tokenIssued: rawCallbackToken !== undefined,
      activated: input.activateExecutor === true,
    })

    const mcpSetupSnippet = {
      transport: 'streamable-http',
      url: connector.mcpEndpoints.externalMcpUrl,
      headers: {
        Authorization: `Bearer ${rawCallbackToken ?? `${connector.mcpToken.prefix ?? 'aat_'}…`}`,
      },
      splitEndpoints: {
        hubMcp: connector.mcpEndpoints.hubMcpUrl,
        memoryMcp: connector.mcpEndpoints.memoryMcpUrl,
      },
    }

    return {
      connector,
      ...(rawCallbackToken !== undefined ? { callbackToken: rawCallbackToken } : {}),
      ...(switchResult ? { switchResult } : {}),
      mcpSetupSnippet,
    }
  }

  /** Rotate an External Bot's independent Remote MCP callback token (atomically revokes the previous token). */
  async rotateToken(botId: string, by: Principal): Promise<{ connector: ExternalBotConnectorView; callbackToken: string }> {
    let bot = await this.registry.getBot(botId)
    if (!bot || bot.status === 'deleted') throw new ProtocolError('E_NOT_FOUND', 'bot not found', { botId })
    bot = await this.syncBotProjectBinding(bot)
    const existing = await this.getConnectorRow(botId)
    if (!existing) throw new ProtocolError('E_NOT_FOUND', 'external bot connector is not configured', { botId })
    if (!isExternalBotRoleAllowed(bot.kind)) {
      throw new ProtocolError('E_EXTERNAL_ROLE_LOCKED', 'external bot role is locked in this release batch', { botId, botKind: bot.kind })
    }
    const now = this.now()
    if (bot.kind === 'project') {
      await this.ensureProjectBotToolPolicies(bot.id, now)
    }
    const issued = await this.hub.auth.issueExecutorBotToken({
      botId: bot.id,
      botKind: bot.kind,
      deviceId: bot.hostDeviceId,
      projectId: bot.projectId,
      ...(existing.mcp_token_id && existing.mcp_token_revoked_at === null ? { previousTokenId: existing.mcp_token_id } : {}),
    })
    const row = (await this.db.query<ConnectorRow>(
      `UPDATE bot_external_connectors
          SET mcp_token_id = $2,
              mcp_token_prefix = $3,
              mcp_token_issued_at = $4,
              mcp_token_revoked_at = NULL,
              last_wake_state = CASE WHEN last_wake_state = 'revoked' THEN 'idle' ELSE last_wake_state END,
              last_wake_error = CASE WHEN last_wake_state = 'revoked' THEN NULL ELSE last_wake_error END,
              updated_at = $4
        WHERE bot_id = $1
       RETURNING ${CONNECTOR_COLS}`,
      [botId, issued.tokenId, issued.token.slice(0, 8), now],
    )).rows[0]!

    if (bot.executorKind === 'external-mcp') {
      await this.registry.refreshExternalCapabilityState(bot.id, {
        wakeTransport: 'routine_webhook',
        webhookConfigured: true,
        authReady: true,
        offlineCapable: true,
      })
    } else {
      this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId, at: now })
    }
    await this.hub.auth.audit(by, 'bot.external.token_rotate', 'bot', botId, { tokenId: issued.tokenId })
    return { connector: this.rowToConnectorView(row), callbackToken: issued.token }
  }

  private async ensureProjectBotToolPolicies(botId: string, now: number): Promise<void> {
    await this.db.tx(async (c) => {
      const existing = (await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM agent_tool_policies WHERE agent_id = $1 AND allowed = true`,
        [botId],
      )).rows[0]
      if (Number(existing?.n ?? 0) > 0) return
      for (const tool of PROJECT_BOT_TOOLS) {
        await c.query(
          `INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at)
           VALUES ($1,$2,true,$3)
           ON CONFLICT (agent_id, tool) DO UPDATE SET allowed = true, updated_at = EXCLUDED.updated_at`,
          [botId, tool, now],
        )
      }
    })
  }

  /** Independently revoke ONLY this External Bot connector's callback token without affecting any other Bot or Chief token. */
  async revokeToken(
    botId: string,
    by: Principal | null,
    reason = 'external_bot_token_revoked',
  ): Promise<{ connector: ExternalBotConnectorView | null; revoked: boolean }> {
    const existing = await this.getConnectorRow(botId)
    if (!existing) return { connector: null, revoked: false }
    const now = this.now()
    let revoked = false
    if (existing.mcp_token_id) {
      revoked = await this.hub.auth.revokeTokenById(existing.mcp_token_id, reason)
    }
    const row = (await this.db.query<ConnectorRow>(
      `UPDATE bot_external_connectors
          SET mcp_token_revoked_at = COALESCE(mcp_token_revoked_at, $2),
              last_wake_state = 'revoked',
              last_wake_error = $3,
              updated_at = $2
        WHERE bot_id = $1
       RETURNING ${CONNECTOR_COLS}`,
      [botId, now, '独立回调凭据已吊销；在重新签发凭据前将拒绝唤醒与远程 MCP 回连。'],
    )).rows[0]!

    await this.cancelPendingJobsForBot(botId, 'external_token_revoked')

    const bot = await this.registry.getBot(botId)
    if (bot && bot.executorKind === 'external-mcp') {
      await this.registry.refreshExternalCapabilityState(bot.id, {
        wakeTransport: 'routine_webhook',
        webhookConfigured: true,
        authReady: false,
        offlineCapable: false,
      })
    } else {
      this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId, at: now })
    }
    if (by) {
      await this.hub.auth.audit(by, 'bot.external.token_revoke', 'bot', botId, { tokenId: existing.mcp_token_id, reason, revoked })
    }
    return { connector: this.rowToConnectorView(row), revoked }
  }

  async onSwitchedAway(botId: string, reason = 'executor_switched'): Promise<void> {
    await this.revokeToken(botId, null, reason).catch(() => undefined)
  }

  async onBotDeleted(botId: string): Promise<void> {
    await this.revokeToken(botId, null, 'bot_deleted').catch(() => undefined)
  }

  private async cancelPendingJobsForBot(botId: string, reason: string): Promise<void> {
    const now = this.now()
    const rows = (await this.db.query<{ id: string; wake_id: number | null }>(
      `UPDATE bot_external_jobs
          SET status = 'cancelled',
              next_retry_at = NULL,
              last_error_code = 'E_CONFLICT',
              last_error = $2,
              updated_at = $3,
              finished_at = $3
        WHERE bot_id = $1
          AND finished_at IS NULL
          AND status IN ('queued', 'waking', 'accepted_awaiting_callback', 'wake_timeout', 'rate_limited', 'wake_failed', 'callback_timeout')
       RETURNING id, wake_id`,
      [botId, reason, now],
    )).rows
    for (const r of rows) {
      if (r.wake_id !== null && this.hub.wakes) {
        await this.hub.wakes.ack(Number(r.wake_id), false, reason, { terminal: true }).catch(() => undefined)
      }
    }
  }

  /** Assert connector exists, Bot is active, role allowed, and callback token is active before accepting new work. */
  private async requireReadyConnector(botId: string): Promise<{ bot: BotRegistryRecord; conn: ConnectorRow }> {
    const bot = await this.registry.getBot(botId)
    if (!bot || bot.status === 'deleted') {
      throw new ProtocolError('E_NOT_FOUND', 'bot not found', { botId })
    }
    if (bot.status === 'disabled') {
      throw new ProtocolError('E_CONFLICT', 'bot is currently disabled; re-enable it before waking', { botId, reason: 'bot_disabled' })
    }
    if (bot.runtimeHealth === 'circuit_open' || bot.circuitBreaker?.open === true) {
      throw new ProtocolError('E_BOT_CIRCUIT_OPEN', bot.circuitBreaker?.reason ?? 'bot executor circuit breaker is open', { botId })
    }
    if (!isExternalBotRoleAllowed(bot.kind)) {
      throw new ProtocolError('E_EXTERNAL_ROLE_LOCKED', `external bot role "${bot.kind}" is locked in this release batch`, { botId, botKind: bot.kind })
    }
    const conn = await this.getConnectorRow(bot.id)
    if (!conn) {
      throw new ProtocolError('E_CAPABILITY_UNSUPPORTED', 'external bot Routine Webhook connector is not configured', { botId })
    }
    if (!conn.mcp_token_id || conn.mcp_token_revoked_at !== null) {
      throw new ProtocolError('E_TOKEN_REVOKED', 'external bot callback token is revoked or missing; rotate/issue a new token first', { botId })
    }
    return { bot, conn }
  }

  /**
   * Deliver a chat message into an External Bot's durable session timeline and schedule a cold wakeup job.
   * Called from `Hub.deliver` when `s.bot_id && s.executor_kind === 'external-mcp'`.
   */
  async deliverToSession(
    s: SessionRow,
    input: DeliverInput,
    opts?: { preTurnContext?: string; authorizedReferences?: DeliverInput['references'] },
  ): Promise<DeliverResult & { delivery: 'landed' | 'rejected' }> {
    const botId = s.bot_id
    if (!botId) {
      throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no bound external bot')
    }
    const { conn } = await this.requireReadyConnector(botId)

    const inputId = input.inputId ?? randomUUID()
    const cmid = input.clientMessageId ?? inputId
    const ph = createHash('sha256').update(JSON.stringify({
      t: input.text,
      w: input.when,
      a: input.attachments ?? null,
      ...(input.references?.length ? { r: input.references } : {}),
      o: input.origin ?? null,
      ...(input.preview !== undefined && input.preview.trim() !== '' ? { p: input.preview.trim().slice(0, 400) } : {}),
      ...(input.hidden === true ? { h: true } : {}),
      i: input.inputId ?? null,
    })).digest('hex')
    const now = this.now()
    const deliveryPayload = {
      text: input.text,
      when: input.when,
      ...(input.attachments ? { attachments: input.attachments } : {}),
      ...(input.references?.length ? { references: input.references } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.preview !== undefined && input.preview.trim() !== '' ? { preview: input.preview.trim().slice(0, 400) } : {}),
      ...(input.hidden === true ? { hidden: true } : {}),
    }

    const ins = await this.db.query(
      `INSERT INTO deliveries(session_id, client_message_id, input_id, params_hash, status, payload, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'sending',$5::jsonb,$6,$6) ON CONFLICT DO NOTHING`,
      [s.id, cmid, inputId, ph, JSON.stringify(deliveryPayload), now],
    )
    if ((ins.rowCount ?? 0) === 0) {
      const ex = (await this.db.query<{ input_id: string; params_hash: string; status: string; result: DeliverResult | null }>(
        `SELECT input_id, params_hash, status, result FROM deliveries WHERE session_id=$1 AND client_message_id=$2`,
        [s.id, cmid],
      )).rows[0]
      if (!ex) throw new ProtocolError('E_INTERNAL', 'delivery ledger race')
      if (ex.params_hash !== ph) throw new ProtocolError('E_CONFLICT', 'clientMessageId reused with different content')
      if ((ex.status === 'landed' || ex.status === 'rejected') && ex.result) return { ...ex.result, delivery: ex.status }
      if (ex.status === 'unknown') throw new ProtocolError('E_OUTCOME_UNKNOWN', 'an earlier attempt with this clientMessageId has an unknown outcome')
      if (ex.status === 'sending') throw new ProtocolError('E_CONFLICT', 'a delivery with this clientMessageId is still in flight')
      await this.db.query(`UPDATE deliveries SET status='sending', updated_at=$3 WHERE session_id=$1 AND client_message_id=$2 AND status='failed'`, [s.id, cmid, now])
    }

    if (input.hidden !== true) {
      await this.hub.store.append(null, s.id, [{
        sessionId: s.id,
        agentPath: [],
        kind: 'user_message',
        input: input.text,
        inputId,
        evidence: 'acknowledged',
        ...(input.origin ? { origin: input.origin } : {}),
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        ...(input.reviewComments?.length ? { reviewComments: input.reviewComments } : {}),
        ...(input.quoteRefs?.length ? { quoteRefs: input.quoteRefs } : {}),
        receivedAt: now,
      }])
    }

    const preTurnPrefix = opts?.preTurnContext?.trim()
    const effectivePromptText = preTurnPrefix
      ? (input.text.trim() === '' ? preTurnPrefix : `${preTurnPrefix}\n\n${input.text}`)
      : input.text

    const jobReferences = opts && 'authorizedReferences' in opts ? opts.authorizedReferences : input.references
    const job = await this.enqueueJob({
      botId,
      sessionId: s.id,
      clientMessageId: cmid,
      sourceKind: 'user_message',
      promptText: effectivePromptText,
      maxAttempts: 1 + Number(conn.max_retries),
      metadata: {
        inputId,
        ...(input.origin ? { origin: input.origin } : {}),
        ...(input.attachments?.length
          ? {
              attachments: input.attachments.map((a) => ({
                id: a.id,
                name: a.name,
                kind: a.kind,
                ...(a.mediaType ? { mediaType: a.mediaType } : {}),
                ...(a.size !== undefined ? { size: a.size } : {}),
                ...(a.ref ? { ref: a.ref } : {}),
              })),
            }
          : {}),
        ...(jobReferences?.length ? { references: jobReferences } : {}),
        ...(input.reviewComments?.length ? { reviewComments: input.reviewComments } : {}),
        ...(input.quoteRefs?.length ? { quoteRefs: input.quoteRefs } : {}),
        ...(input.hidden === true ? { hidden: true } : {}),
      },
    })

    const result: DeliverResult = {
      sessionId: s.id,
      inputId,
      landed: 'queue',
      queued: true,
      mode: 'queue',
      supportedModes: ['queue'],
      externalJobId: job.id,
    } as DeliverResult
    await this.db.query(
      `UPDATE deliveries SET status='landed', result=$3, updated_at=$4 WHERE session_id=$1 AND client_message_id=$2`,
      [s.id, cmid, JSON.stringify(result), this.now()],
    )
    this.kick()
    return { ...result, delivery: 'landed' }
  }

  /** Enqueue a durable platform wake (`chief_wakes`) as an External Bot wakeup job. */
  async enqueueForWake(botId: string, sessionId: string | null, wake: WakeRow): Promise<ExternalBotJobView | null> {
    const conn = await this.getConnectorRow(botId)
    if (!conn || !conn.mcp_token_id || conn.mcp_token_revoked_at !== null) return null
    const existing = (await this.db.query<JobRow>(
      `SELECT ${JOB_COLS} FROM bot_external_jobs WHERE wake_id = $1 AND status <> 'cancelled' ORDER BY created_at DESC, id DESC LIMIT 1`,
      [wake.id],
    )).rows[0]
    if (existing) {
      // Already completed job: recover from crash between completion and wake ack so wake doesn't loop 5x.
      if (existing.status === 'completed') {
        await this.hub.wakes?.ack(wake.id, true).catch(() => undefined)
        return this.rowToJobView(existing)
      }
      // Active in-flight job: idempotent return.
      if (existing.finished_at === null) {
        return this.rowToJobView(existing)
      }
      // Finished failed job: only spawn a fresh job if the user explicitly retried the wake AFTER the job finished;
      // otherwise break the zombie loop immediately by marking the wake terminally failed!
      const retriedAt = typeof wake.payload?.['retriedAt'] === 'number' ? Number(wake.payload['retriedAt']) : 0
      if (retriedAt <= Number(existing.finished_at)) {
        await this.hub.wakes?.ack(wake.id, false, existing.last_error ?? `external_job_${existing.status}`, { terminal: true }).catch(() => undefined)
        return null
      }
    }

    const job = await this.enqueueJob({
      botId,
      sessionId,
      wakeId: wake.id,
      sourceKind: 'wake',
      promptText: wake.text,
      maxAttempts: 1 + Number(conn.max_retries),
      metadata: {
        wakeKind: wake.kind,
        priority: wake.priority,
        hidden: wake.hidden,
        ...(wake.taintLevel ? { taintLevel: wake.taintLevel } : {}),
        payload: wake.payload,
      },
    })
    this.kick()
    return job
  }

  /** Check if a Bot currently has any non-terminal external job (used by WakeDispatcher for serialization/backpressure). */
  async hasActiveJob(botId: string): Promise<boolean> {
    const r = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM bot_external_jobs WHERE bot_id = $1 AND finished_at IS NULL`,
      [botId],
    )
    return Number(r.rows[0]?.n ?? 0) > 0
  }

  /** Trigger a manual on-demand cold wakeup job (and execute the first trigger pass immediately). */
  async triggerManualWake(
    botId: string,
    input: { prompt: string; sessionId?: string | undefined; metadata?: Record<string, unknown> | undefined },
  ): Promise<{ job: ExternalBotJobView; connector: ExternalBotConnectorView }> {
    const { bot, conn } = await this.requireReadyConnector(botId)
    const sessionId = input.sessionId ?? bot.primarySessionId ?? null
    const created = await this.enqueueJob({
      botId: bot.id,
      sessionId,
      sourceKind: 'manual_wake',
      promptText: input.prompt,
      maxAttempts: 1 + Number(conn.max_retries),
      metadata: input.metadata ?? {},
    })
    await this.tickOnce()
    const freshJob = await this.getJob(bot.id, created.id)
    const freshConn = await this.getConnectorView(bot.id)
    return {
      job: freshJob ?? created,
      connector: freshConn!,
    }
  }

  private async enqueueJob(opts: {
    botId: string
    sessionId: string | null
    wakeId?: number | null | undefined
    clientMessageId?: string | null | undefined
    sourceKind: 'user_message' | 'wake' | 'manual_wake'
    promptText: string
    maxAttempts: number
    metadata?: Record<string, unknown> | undefined
  }): Promise<ExternalBotJobView> {
    const id = newId('extjob')
    const now = this.now()
    const row = (await this.db.query<JobRow>(
      `INSERT INTO bot_external_jobs(
         id, bot_id, session_id, wake_id, client_message_id, source_kind, prompt_text, metadata,
         status, attempts, max_attempts, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'queued',0,$9,$10,$10)
       RETURNING ${JOB_COLS}`,
      [
        id,
        opts.botId,
        opts.sessionId,
        opts.wakeId ?? null,
        opts.clientMessageId ?? null,
        opts.sourceKind,
        opts.promptText.slice(0, 24_000),
        JSON.stringify(opts.metadata ?? {}),
        Math.max(1, Math.min(11, opts.maxAttempts)),
        now,
      ],
    )).rows[0]!
    return this.rowToJobView(row)
  }

  async getJob(botId: string, jobId: string): Promise<ExternalBotJobView | null> {
    const row = (await this.db.query<JobRow>(
      `SELECT ${JOB_COLS} FROM bot_external_jobs WHERE id = $1 AND bot_id = $2`,
      [jobId, botId],
    )).rows[0]
    return row ? this.rowToJobView(row) : null
  }

  async listJobs(botId: string, limit = 25): Promise<ExternalBotJobView[]> {
    const rows = (await this.db.query<JobRow>(
      `SELECT ${JOB_COLS} FROM bot_external_jobs WHERE bot_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
      [botId, Math.max(1, Math.min(100, limit))],
    )).rows
    return rows.map((r) => this.rowToJobView(r))
  }

  /** Explicitly retry a failed/timed-out/interrupted job (resets retry budget cleanly; never loops automatically). */
  async retryJob(botId: string, jobId: string): Promise<{ job: ExternalBotJobView; connector: ExternalBotConnectorView }> {
    const { conn } = await this.requireReadyConnector(botId)
    const row = (await this.db.query<JobRow>(
      `SELECT ${JOB_COLS} FROM bot_external_jobs WHERE id = $1 AND bot_id = $2`,
      [jobId, botId],
    )).rows[0]
    if (!row) throw new ProtocolError('E_NOT_FOUND', 'external bot job not found', { botId, jobId })
    if (row.status === 'completed' || row.status === 'claimed_running' || row.status === 'waking') {
      throw new ProtocolError('E_CONFLICT', `job in status "${row.status}" cannot be retried`, { jobId, status: row.status })
    }
    const now = this.now()
    await this.db.query(
      `UPDATE bot_external_jobs
          SET status = 'queued',
              attempts = 0,
              max_attempts = $3,
              next_retry_at = NULL,
              webhook_accepted_at = NULL,
              callback_deadline_at = NULL,
              claimed_at = NULL,
              claim_token = NULL,
              heartbeat_at = NULL,
              execution_deadline_at = NULL,
              last_error_code = NULL,
              last_error = NULL,
              finished_at = NULL,
              updated_at = $4
        WHERE id = $1 AND bot_id = $2`,
      [jobId, botId, 1 + Number(conn.max_retries), now],
    )
    await this.db.query(
      `UPDATE bot_external_connectors SET rate_limit_cooldown_until = NULL, updated_at = $2 WHERE bot_id = $1`,
      [botId, now],
    )
    await this.tickOnce()
    const freshJob = (await this.getJob(botId, jobId))!
    const freshConn = (await this.getConnectorView(botId))!
    return { job: freshJob, connector: freshConn }
  }

  /** Cancel a pending/running external job. */
  async cancelJob(botId: string, jobId: string, reason = 'cancelled_by_user'): Promise<ExternalBotJobView> {
    const now = this.now()
    const row = (await this.db.query<JobRow>(
      `UPDATE bot_external_jobs
          SET status = 'cancelled',
              next_retry_at = NULL,
              last_error_code = 'E_CONFLICT',
              last_error = $3,
              updated_at = $4,
              finished_at = $4
        WHERE id = $1 AND bot_id = $2 AND finished_at IS NULL
       RETURNING ${JOB_COLS}`,
      [jobId, botId, reason, now],
    )).rows[0]
    if (!row) throw new ProtocolError('E_NOT_FOUND', 'active external bot job not found', { botId, jobId })
    if (row.session_id && row.claimed_at !== null) {
      await this.hub.store.append(null, row.session_id, [{
        sessionId: row.session_id,
        agentPath: [],
        kind: 'turn_ended',
        outcome: { kind: 'aborted' },
        receivedAt: now,
      }]).catch(() => undefined)
    }
    if (row.wake_id !== null && this.hub.wakes) {
      await this.hub.wakes.ack(Number(row.wake_id), false, reason, { terminal: true }).catch(() => undefined)
    }
    this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId, at: now })
    return this.rowToJobView(row)
  }

  // ── Deadline Reconciliation & Bounded Retry Dispatcher ─────────────────────────────────────────────────────

  private computeBackoffMs(baseBackoffMs: number, attempts: number): number {
    const exp = Math.max(0, attempts - 1)
    return Math.min(300_000, Math.round(baseBackoffMs * Math.pow(2, Math.min(exp, 6))))
  }

  private async emitSessionNotice(sessionId: string | null, code: string, text: string, opts: { endTurnOutcome?: 'failed' | 'aborted' } = {}): Promise<void> {
    if (!sessionId) return
    const now = this.now()
    const events: import('@anywhereai/protocol').SessionEventDraft[] = [{
      sessionId,
      agentPath: [],
      kind: 'notice',
      tone: 'error',
      code,
      text,
      receivedAt: now,
    }]
    if (opts.endTurnOutcome === 'failed') {
      events.push({
        sessionId,
        agentPath: [],
        kind: 'turn_ended',
        outcome: { kind: 'failed', failure: 'runtime_exited', reason: text.slice(0, 500) },
        receivedAt: now,
      })
    } else if (opts.endTurnOutcome === 'aborted') {
      events.push({
        sessionId,
        agentPath: [],
        kind: 'turn_ended',
        outcome: { kind: 'aborted' },
        receivedAt: now,
      })
    }
    await this.hub.store.append(null, sessionId, events).catch(() => undefined)
  }

  /** Reconcile expired callback windows (`callback_timeout`) and frozen running executions (`execution_interrupted`). */
  async reconcileDeadlines(): Promise<{ expiredCallbacks: number; interruptedRuns: number }> {
    const now = this.now()
    let expiredCallbacks = 0
    let interruptedRuns = 0

    // 1. Webhook returned 2xx accepted, but External Bot never connected back via Remote MCP before deadline!
    const overdueCallbacks = (await this.db.query<JobRow & { base_backoff_ms: number; callback_timeout_ms: number }>(
      `SELECT j.${JOB_COLS.replace(/,\s*/g, ', j.')}, c.base_backoff_ms, c.callback_timeout_ms
         FROM bot_external_jobs j
         JOIN bot_external_connectors c ON c.bot_id = j.bot_id
        WHERE j.status = 'accepted_awaiting_callback'
          AND j.finished_at IS NULL
          AND j.callback_deadline_at IS NOT NULL
          AND j.callback_deadline_at <= $1
        ORDER BY j.callback_deadline_at ASC
        LIMIT 50`,
      [now],
    )).rows

    for (const job of overdueCallbacks) {
      expiredCallbacks++
      const attempts = Number(job.attempts)
      const maxAttempts = Number(job.max_attempts)
      const canRetry = attempts < maxAttempts
      const backoffMs = this.computeBackoffMs(Number(job.base_backoff_ms), attempts)
      const msg = canRetry
        ? `Routine Webhook 已返回受理，但外部 Bot 在 ${formatMsShort(Number(job.callback_timeout_ms))} 内未通过远程 MCP 回连认领任务；将在 ${formatMsShort(backoffMs)} 后重试唤醒（第 ${String(attempts)}/${String(maxAttempts)} 次）。`
        : `Routine Webhook 已返回受理，但外部 Bot 连续 ${String(attempts)}/${String(maxAttempts)} 次未通过远程 MCP 回连认领任务（回连超时，已停止自动重试）。请检查外部服务的远程 MCP 地址与独立凭据配置后手工重试。`

      const updated = await this.db.query(
        `UPDATE bot_external_jobs
            SET status = 'callback_timeout',
                last_error_code = 'E_EXTERNAL_WAKE_TIMEOUT',
                last_error = $2,
                next_retry_at = $3,
                finished_at = $4,
                updated_at = $5
          WHERE id = $1 AND status = 'accepted_awaiting_callback' AND finished_at IS NULL`,
        [job.id, msg, canRetry ? now + backoffMs : null, canRetry ? null : now, now],
      )
      if ((updated.rowCount ?? 0) === 0) continue

      await this.db.query(
        `UPDATE bot_external_connectors
            SET last_wake_state = 'callback_timeout',
                last_wake_error = $2,
                consecutive_failures = consecutive_failures + 1,
                updated_at = $3
          WHERE bot_id = $1`,
        [job.bot_id, msg, now],
      )
      if (canRetry) {
        if (job.wake_id !== null && this.hub.wakes) {
          await this.hub.wakes.extendLease(Number(job.wake_id), now + backoffMs + 60_000).catch(() => undefined)
        }
      } else {
        await this.emitSessionNotice(job.session_id, 'E_EXTERNAL_WAKE_TIMEOUT', `外部 Bot 回连失败：${msg}`)
        if (job.wake_id !== null && this.hub.wakes) {
          await this.hub.wakes.ack(Number(job.wake_id), false, msg, { terminal: true }).catch(() => undefined)
        }
      }
      this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId: job.bot_id, at: now })
    }

    // 2. External Bot claimed the task via Remote MCP, then froze/slept/hit duration cap without completing!
    const overdueRuns = (await this.db.query<JobRow & { execution_timeout_ms: number }>(
      `SELECT j.${JOB_COLS.replace(/,\s*/g, ', j.')}, c.execution_timeout_ms
         FROM bot_external_jobs j
         JOIN bot_external_connectors c ON c.bot_id = j.bot_id
        WHERE j.status = 'claimed_running'
          AND j.finished_at IS NULL
          AND j.execution_deadline_at IS NOT NULL
          AND j.execution_deadline_at <= $1
        ORDER BY j.execution_deadline_at ASC
        LIMIT 50`,
      [now],
    )).rows

    for (const job of overdueRuns) {
      interruptedRuns++
      const msg = `外部 Bot 认领任务后超过 ${formatMsShort(Number(job.execution_timeout_ms))} 未回报完成（疑似服务休眠、进程冻结或触发单次执行时长上限），已标记为执行中断；为避免重复副作用不再自动重试，请确认现状后决定是否手工重试。`
      const updated = await this.db.query(
        `UPDATE bot_external_jobs
            SET status = 'execution_interrupted',
                last_error_code = 'E_EXTERNAL_WAKE_TIMEOUT',
                last_error = $2,
                next_retry_at = NULL,
                finished_at = $3,
                updated_at = $3
          WHERE id = $1 AND status = 'claimed_running' AND finished_at IS NULL`,
        [job.id, msg, now],
      )
      if ((updated.rowCount ?? 0) === 0) continue

      await this.db.query(
        `UPDATE bot_external_connectors
            SET last_wake_state = 'execution_interrupted',
                last_wake_error = $2,
                consecutive_failures = consecutive_failures + 1,
                updated_at = $3
          WHERE bot_id = $1`,
        [job.bot_id, msg, now],
      )
      await this.emitSessionNotice(job.session_id, 'E_EXTERNAL_WAKE_TIMEOUT', `外部 Bot 执行中断：${msg}`, { endTurnOutcome: 'failed' })
      if (job.wake_id !== null && this.hub.wakes) {
        await this.hub.wakes.ack(Number(job.wake_id), false, msg, { terminal: true }).catch(() => undefined)
      }
      this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId: job.bot_id, at: now })
    }

    return { expiredCallbacks, interruptedRuns }
  }

  /** Trigger Routine Webhook POST for due queued/retryable jobs (serialized per Bot, honoring 429 cooldowns). */
  private async dispatchDueJobs(): Promise<number> {
    const now = this.now()
    const candidates = (await this.db.query<JobRow>(
      `SELECT DISTINCT ON (j.bot_id) j.${JOB_COLS.replace(/,\s*/g, ', j.')}
         FROM bot_external_jobs j
         JOIN bots b ON b.id = j.bot_id
         JOIN bot_external_connectors c ON c.bot_id = j.bot_id
        WHERE j.finished_at IS NULL
          AND j.status IN ('queued', 'wake_timeout', 'rate_limited', 'wake_failed', 'callback_timeout')
          AND (j.next_retry_at IS NULL OR j.next_retry_at <= $1)
          AND (c.rate_limit_cooldown_until IS NULL OR c.rate_limit_cooldown_until <= $1)
          AND b.status = 'active'
          AND (b.runtime_health IS NULL OR b.runtime_health <> 'circuit_open')
          AND c.mcp_token_id IS NOT NULL
          AND c.mcp_token_revoked_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM bot_external_jobs active
             WHERE active.bot_id = j.bot_id
               AND active.finished_at IS NULL
               AND active.status IN ('waking', 'accepted_awaiting_callback', 'claimed_running')
          )
        ORDER BY j.bot_id, j.created_at ASC, j.id ASC
        LIMIT 16`,
      [now],
    )).rows

    let triggered = 0
    for (const job of candidates) {
      if (this.stopped) break
      const ok = await this.dispatchOneJob(job)
      if (ok) triggered++
    }
    return triggered
  }

  private async dispatchOneJob(job: JobRow): Promise<boolean> {
    const now = this.now()
    const claimed = (await this.db.query<JobRow>(
      `UPDATE bot_external_jobs
          SET status = 'waking',
              attempts = attempts + 1,
              next_retry_at = NULL,
              updated_at = $2
        WHERE id = $1
          AND finished_at IS NULL
          AND status IN ('queued', 'wake_timeout', 'rate_limited', 'wake_failed', 'callback_timeout')
       RETURNING ${JOB_COLS}`,
      [job.id, now],
    )).rows[0]
    if (!claimed) return false

    const conn = await this.getConnectorRow(claimed.bot_id)
    const bot = await this.registry.getBot(claimed.bot_id)
    if (!conn || !bot || !conn.mcp_token_id || conn.mcp_token_revoked_at !== null) {
      await this.finishJobFailure(claimed, {
        status: 'wake_failed',
        errorCode: 'E_TOKEN_REVOKED',
        error: '外部 Bot 连接器未配置或独立回调凭据已吊销，已终止唤醒。',
        retryable: false,
        baseBackoffMs: conn?.base_backoff_ms ?? 5_000,
      })
      return true
    }

    // Security (ADR-4): check session privacy fail-closed BEFORE sending outbound Routine Webhook!
    let sessionPrivacy: 'normal' | 'private' | 'sensitive' = claimed.session_id ? 'sensitive' : 'normal'
    if (claimed.session_id) {
      try {
        const sRow = await this.hub.store.getRow(claimed.session_id)
        if (sRow) sessionPrivacy = sRow.privacy
      } catch {
        sessionPrivacy = 'sensitive'
      }
    }
    if (sessionPrivacy === 'sensitive') {
      await this.finishJobFailure(claimed, {
        status: 'wake_failed',
        errorCode: 'E_FORBIDDEN',
        error: '敏感会话禁止向外部 Bot Routine Webhook 投递。',
        retryable: false,
        baseBackoffMs: conn.base_backoff_ms,
      })
      return true
    }
    const safePromptPreview = sessionPrivacy === 'private'
      ? '[private turn]'
      : claimed.prompt_text.replace(/\s+/g, ' ').trim().slice(0, 240)

    await this.db.query(
      `UPDATE bot_external_connectors SET last_wake_state = 'waking', last_wake_at = $2, updated_at = $2 WHERE bot_id = $1`,
      [bot.id, now],
    )

    const endpoints = this.resolveMcpEndpoints(bot.id, conn.mcp_callback_url)
    let bodyObj: Record<string, unknown>
    if (conn.trigger_payload_mode === 'minimal_prompt') {
      bodyObj = {
        prompt: `AnywhereAI task ${claimed.id}: connect to Remote MCP (${endpoints.externalMcpUrl}), call external_task_claim(job_id="${claimed.id}"), execute the claimed task, and call external_task_complete.`,
        jobId: claimed.id,
        botId: bot.id,
        mcpEndpoint: endpoints.externalMcpUrl,
      }
    } else if (conn.trigger_payload_mode === 'custom_json' && conn.trigger_custom_payload) {
      bodyObj = {
        ...conn.trigger_custom_payload,
        jobId: claimed.id,
        botId: bot.id,
        sessionId: claimed.session_id,
        mcpEndpoint: endpoints.externalMcpUrl,
        promptPreview: safePromptPreview,
      }
    } else {
      bodyObj = {
        protocol: 'anywhere.external_wake.v1',
        event: 'task.wakeup',
        jobId: claimed.id,
        botId: bot.id,
        botName: bot.name,
        botKind: bot.kind,
        sessionId: claimed.session_id,
        sourceKind: claimed.source_kind,
        attempt: Number(claimed.attempts),
        maxAttempts: Number(claimed.max_attempts),
        promptPreview: safePromptPreview,
        mcpEndpoint: endpoints.externalMcpUrl,
        instructions: `Call external_task_claim(job_id="${claimed.id}") via Remote MCP (${endpoints.externalMcpUrl}) using this Bot's independent Bearer token, execute the task with your role-scoped tools, and finish with external_task_complete.`,
        issuedAt: now,
      }
    }

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'AnywhereAI-ExternalBot-Wakeup/0.1',
      'x-anywhere-job-id': claimed.id,
      'x-anywhere-bot-id': bot.id,
      'x-anywhere-attempt': String(claimed.attempts),
    }
    const auth = this.decryptTriggerAuth(conn)
    if (auth.scheme === 'bearer' && auth.secret) {
      headers['authorization'] = `Bearer ${auth.secret}`
    } else if (auth.scheme === 'header' && auth.headerName && auth.secret) {
      headers[auth.headerName] = auth.secret
    }

    try {
      this.validateTriggerUrl(conn.trigger_url)
    } catch (err) {
      await this.finishJobFailure(claimed, {
        status: 'wake_failed',
        errorCode: 'E_EXTERNAL_WAKE_FAILED',
        error: `Routine Webhook 地址校验失败（不可自动重试）：${err instanceof Error ? err.message : String(err)}`,
        retryable: false,
        baseBackoffMs: Number(conn.base_backoff_ms),
      })
      return true
    }

    const guardedFetch = createSsrfGuardedFetch({
      resourceUrl: conn.trigger_url,
      allowRedirects: false,
      blockCrossOriginRedirects: true,
      timeoutMs: Number(conn.wake_timeout_ms),
      maxBytes: 256 * 1024,
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
      ...(this.lookup ? { lookup: this.lookup } : {}),
    })

    try {
      const res = await guardedFetch(conn.trigger_url, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
      })
      const respText = await res.text().catch(() => '')
      const doneAt = this.now()

      if (res.status >= 200 && res.status < 300) {
        const cbDeadline = doneAt + Number(conn.callback_timeout_ms)
        const upd = await this.db.query(
          `UPDATE bot_external_jobs
              SET status = 'accepted_awaiting_callback',
                  last_http_status = $2,
                  last_error_code = NULL,
                  last_error = NULL,
                  webhook_accepted_at = $3,
                  callback_deadline_at = $4,
                  updated_at = $3
            WHERE id = $1 AND status = 'waking' AND finished_at IS NULL`,
          [claimed.id, res.status, doneAt, cbDeadline],
        )
        // Wake P1-B: if job was cancelled/revoked while webhook was in flight, never overwrite connector state or extend wake lease!
        if ((upd.rowCount ?? 0) === 0) return true
        await this.db.query(
          `UPDATE bot_external_connectors
              SET last_wake_state = 'accepted_awaiting_callback',
                  last_wake_error = NULL,
                  rate_limit_cooldown_until = NULL,
                  updated_at = $2
            WHERE bot_id = $1`,
          [bot.id, doneAt],
        )
        if (claimed.wake_id !== null && this.hub.wakes) {
          await this.hub.wakes.extendLease(Number(claimed.wake_id), cbDeadline + 60_000).catch(() => undefined)
        }
        this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId: bot.id, at: doneAt })
        return true
      }

      if (res.status === 429) {
        const retryAfterMs = parseRetryAfterMs(
          res,
          respText,
          doneAt,
          this.computeBackoffMs(Number(conn.base_backoff_ms), Number(claimed.attempts)),
          Number(conn.base_backoff_ms),
        )
        await this.db.query(
          `UPDATE bot_external_connectors SET rate_limit_cooldown_until = $2, updated_at = $3 WHERE bot_id = $1`,
          [bot.id, doneAt + retryAfterMs, doneAt],
        )
        await this.finishJobFailure(claimed, {
          status: 'rate_limited',
          httpStatus: 429,
          errorCode: 'E_RATE_LIMITED',
          error: `Routine Webhook 触发限流（HTTP 429），冷却 ${formatMsShort(retryAfterMs)}`,
          retryable: true,
          retryDelayMs: retryAfterMs,
          baseBackoffMs: Number(conn.base_backoff_ms),
        })
        return true
      }

      if (res.status >= 400 && res.status < 500) {
        await this.finishJobFailure(claimed, {
          status: 'wake_failed',
          httpStatus: res.status,
          errorCode: 'E_EXTERNAL_WAKE_FAILED',
          error: `Routine Webhook 拒绝唤醒请求（HTTP ${String(res.status)}，不可自动重试）：${respText.slice(0, 200) || res.statusText}`,
          retryable: false,
          baseBackoffMs: Number(conn.base_backoff_ms),
        })
        return true
      }

      // HTTP 5xx: retryable up to max_attempts
      await this.finishJobFailure(claimed, {
        status: 'wake_failed',
        httpStatus: res.status,
        errorCode: 'E_EXTERNAL_WAKE_FAILED',
        error: `Routine Webhook 服务端异常（HTTP ${String(res.status)}）：${respText.slice(0, 200) || res.statusText}`,
        retryable: true,
        baseBackoffMs: Number(conn.base_backoff_ms),
      })
      return true
    } catch (err) {
      const isSsrfTimeout = err instanceof McpSsrfError && err.code === 'timeout'
      const isAbortTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError' || /timed out|timeout|aborted/i.test(err.message))
      if (isSsrfTimeout || isAbortTimeout) {
        await this.finishJobFailure(claimed, {
          status: 'wake_timeout',
          errorCode: 'E_EXTERNAL_WAKE_TIMEOUT',
          error: `Routine Webhook 唤醒请求超时（>${formatMsShort(Number(conn.wake_timeout_ms))}）`,
          retryable: true,
          baseBackoffMs: Number(conn.base_backoff_ms),
        })
        return true
      }
      if (err instanceof McpSsrfError) {
        await this.finishJobFailure(claimed, {
          status: 'wake_failed',
          errorCode: 'E_EXTERNAL_WAKE_FAILED',
          error: `Routine Webhook 安全校验拦截（${err.code}，不可自动重试）：${err.message}`,
          retryable: false,
          baseBackoffMs: Number(conn.base_backoff_ms),
        })
        return true
      }
      const msg = err instanceof Error ? err.message : String(err)
      await this.finishJobFailure(claimed, {
        status: 'wake_failed',
        errorCode: 'E_EXTERNAL_WAKE_FAILED',
        error: `Routine Webhook 网络请求失败：${msg.slice(0, 300)}`,
        retryable: true,
        baseBackoffMs: Number(conn.base_backoff_ms),
      })
      return true
    }
  }

  private async finishJobFailure(
    job: JobRow,
    info: {
      status: 'wake_timeout' | 'rate_limited' | 'wake_failed'
      httpStatus?: number | undefined
      errorCode: string
      error: string
      retryable: boolean
      retryDelayMs?: number | undefined
      baseBackoffMs: number
    },
  ): Promise<void> {
    const now = this.now()
    const attempts = Number(job.attempts)
    const maxAttempts = Number(job.max_attempts)
    const willRetry = info.retryable && attempts < maxAttempts
    const delayMs = info.retryDelayMs ?? this.computeBackoffMs(info.baseBackoffMs, attempts)
    const fullError = willRetry
      ? `${info.error}；将在 ${formatMsShort(delayMs)} 后重试（第 ${String(attempts)}/${String(maxAttempts)} 次）。`
      : info.retryable
        ? `${info.error}；已达重试上限（${String(attempts)}/${String(maxAttempts)} 次），停止自动重试。`
        : info.error

    const upd = await this.db.query(
      `UPDATE bot_external_jobs
          SET status = $2,
              last_http_status = COALESCE($3, last_http_status),
              last_error_code = $4,
              last_error = $5,
              next_retry_at = $6,
              finished_at = $7,
              updated_at = $8
        WHERE id = $1 AND status = 'waking' AND finished_at IS NULL`,
      [
        job.id,
        info.status,
        info.httpStatus ?? null,
        info.errorCode,
        fullError,
        willRetry ? now + delayMs : null,
        willRetry ? null : now,
        now,
      ],
    )
    // Wake P1-B: if job was cancelled/revoked while in flight, never resurrect it or overwrite connector state!
    if ((upd.rowCount ?? 0) === 0) return
    await this.db.query(
      `UPDATE bot_external_connectors
          SET last_wake_state = $2,
              last_wake_error = $3,
              consecutive_failures = consecutive_failures + 1,
              updated_at = $4
        WHERE bot_id = $1`,
      [job.bot_id, info.status, fullError, now],
    )

    if (willRetry) {
      if (job.wake_id !== null && this.hub.wakes) {
        await this.hub.wakes.extendLease(Number(job.wake_id), now + delayMs + 60_000).catch(() => undefined)
      }
    } else {
      await this.emitSessionNotice(job.session_id, info.errorCode, `外部 Bot 唤醒失败：${fullError}`)
      if (job.wake_id !== null && this.hub.wakes) {
        await this.hub.wakes.ack(Number(job.wake_id), false, fullError, { terminal: true }).catch(() => undefined)
      }
    }
    this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId: job.bot_id, at: now })
  }

  // ── External Task Lifecycle Handlers (invoked via Remote MCP callback) ─────────────────────────────────────

  private async markCallbackVerified(botId: string): Promise<void> {
    const now = this.now()
    await this.db.query(
      `UPDATE bot_external_connectors
          SET last_callback_at = $2,
              verified_at = COALESCE(verified_at, $2),
              updated_at = $2
        WHERE bot_id = $1`,
      [botId, now],
    ).catch(() => undefined)
  }

  private async handleTaskClaim(bot: BotRegistryRecord, principal: Principal, rawArgs: Record<string, unknown>) {
    const parsed = ClaimArgsSchema.safeParse(rawArgs)
    if (!parsed.success) {
      return toExternalToolResult({
        ok: false,
        code: 'E_VALIDATION',
        message: 'invalid external_task_claim arguments',
        issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        retryable: false,
      }, true)
    }
    const conn = await this.getConnectorRow(bot.id)
    if (!conn) {
      return toExternalToolResult({ ok: false, code: 'E_NOT_FOUND', message: 'external bot connector is not configured', retryable: false }, true)
    }
    const now = this.now()
    await this.markCallbackVerified(bot.id)

    const targetJobId = parsed.data.job_id
    const claimToken = newId('clm')
    const execDeadline = now + Number(conn.execution_timeout_ms)

    const claimedRow = targetJobId
      ? (await this.db.query<JobRow>(
          `UPDATE bot_external_jobs
              SET status = 'claimed_running',
                  claimed_at = $3,
                  claim_token = $4,
                  heartbeat_at = $3,
                  execution_deadline_at = $5,
                  next_retry_at = NULL,
                  updated_at = $3
            WHERE id = $1
              AND bot_id = $2
              AND finished_at IS NULL
              AND status IN ('queued', 'waking', 'accepted_awaiting_callback', 'callback_timeout')
           RETURNING ${JOB_COLS}`,
          [targetJobId, bot.id, now, claimToken, execDeadline],
        )).rows[0]
      : (await this.db.query<JobRow>(
          `UPDATE bot_external_jobs
              SET status = 'claimed_running',
                  claimed_at = $2,
                  claim_token = $3,
                  heartbeat_at = $2,
                  execution_deadline_at = $4,
                  next_retry_at = NULL,
                  updated_at = $2
            WHERE id = (
              SELECT id FROM bot_external_jobs
               WHERE bot_id = $1
                 AND finished_at IS NULL
                 AND status IN ('accepted_awaiting_callback', 'queued', 'waking', 'callback_timeout')
               ORDER BY (status = 'accepted_awaiting_callback') DESC, created_at ASC, id ASC
               LIMIT 1
               FOR UPDATE SKIP LOCKED
            )
           RETURNING ${JOB_COLS}`,
          [bot.id, now, claimToken, execDeadline],
        )).rows[0]

    if (!claimedRow) {
      if (targetJobId) {
        const existing = (await this.db.query<{ status: string; bot_id: string }>(
          `SELECT status, bot_id FROM bot_external_jobs WHERE id = $1`,
          [targetJobId],
        )).rows[0]
        if (!existing || existing.bot_id !== bot.id) {
          return toExternalToolResult({ ok: false, code: 'E_NOT_FOUND', message: 'job not found for this bot', retryable: false }, true)
        }
        return toExternalToolResult({
          ok: false,
          code: 'E_CONFLICT',
          message: `job ${targetJobId} cannot be claimed in status "${existing.status}"`,
          status: existing.status,
          retryable: false,
        }, true)
      }
      return toExternalToolResult({ ok: true, job: null })
    }

    const sessionId = claimedRow.session_id ?? bot.primarySessionId ?? undefined
    let turnNumber = 1
    if (sessionId) {
      const srow = await this.hub.store.getRow(sessionId).catch(() => undefined)
      turnNumber = (srow ? Number(srow.turn_count) : 0) + 1
    }

    // Run Unified Pre-Turn Capability Injection Layer (Batch 2!) so External Bot gets identical
    // role contract, time/board/memory/conventions deltas, tool surface, and verifiable receiptId!
    const bundle = await this.injection.prepare(
      bot.id,
      {
        ...(sessionId ? { sessionId } : {}),
        turn: turnNumber,
        executionMode: 'server',
        executorKind: 'external-mcp',
        declaredCapabilities: {
          mcpClient: true,
          memoryMcpClient: true,
          serverDocsApi: true,
          wakeTransport: 'routine_webhook',
          webhookConfigured: true,
          callbackReachable: true,
          callbackVerified: true,
          authReady: true,
          isolatedRuntime: true,
          offlineCapable: true,
          ...(parsed.data.verified_tools ? { verifiedTools: parsed.data.verified_tools } : {}),
          ...(parsed.data.verified_memory_tools ? { verifiedMemoryTools: parsed.data.verified_memory_tools } : {}),
        },
        clientState: { reset: true },
      },
      principal,
    )

    await this.db.query(
      `UPDATE bot_external_jobs SET injection_receipt_id = $2, updated_at = $3 WHERE id = $1`,
      [claimedRow.id, bundle.receiptId, now],
    )
    await this.db.query(
      `UPDATE bot_external_connectors
          SET last_wake_state = 'claimed_running',
              last_wake_error = NULL,
              last_callback_at = $2,
              verified_at = COALESCE(verified_at, $2),
              consecutive_failures = 0,
              updated_at = $2
        WHERE bot_id = $1`,
      [bot.id, now],
    )

    if (claimedRow.wake_id !== null && this.hub.wakes) {
      await this.hub.wakes.extendLease(Number(claimedRow.wake_id), execDeadline + 60_000).catch(() => undefined)
    }

    if (sessionId) {
      const metaObj = (claimedRow.metadata ?? {}) as Record<string, unknown>
      if (metaObj['taintLevel'] === 'external_untrusted') {
        await this.hub.sessionTaint.markUntrusted(sessionId, `external_wake:${String(metaObj['wakeKind'] ?? 'wake')}`, { sticky: false }).catch(() => undefined)
      }
      await this.hub.store.append(null, sessionId, [{
        sessionId,
        agentPath: [],
        kind: 'turn_started',
        turn: turnNumber,
        trigger: claimedRow.source_kind === 'wake' ? 'task_notification' : 'user',
        receivedAt: now,
      }]).catch(() => undefined)
    }

    this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId: bot.id, at: now })

    return toExternalToolResult({
      ok: true,
      job: {
        ...this.rowToJobView(claimedRow),
        injectionReceiptId: bundle.receiptId,
        promptText: claimedRow.prompt_text,
        metadata: claimedRow.metadata ?? {},
      },
      claimToken,
      receiptId: bundle.receiptId,
      bundleHash: bundle.bundleHash,
      contractHash: bundle.contract.hash,
      contract: bundle.contract,
      contextDeltas: bundle.contextDeltas,
      toolSurface: bundle.toolSurface,
      conventions: bundle.conventions,
      executionDeadlineAt: execDeadline,
    })
  }

  private async handleTaskHeartbeat(bot: BotRegistryRecord, rawArgs: Record<string, unknown>) {
    const parsed = HeartbeatArgsSchema.safeParse(rawArgs)
    if (!parsed.success) {
      return toExternalToolResult({ ok: false, code: 'E_VALIDATION', message: 'invalid external_task_heartbeat arguments', retryable: false }, true)
    }
    const conn = await this.getConnectorRow(bot.id)
    const now = this.now()
    const row = (await this.db.query<JobRow>(
      `SELECT ${JOB_COLS} FROM bot_external_jobs WHERE id = $1 AND bot_id = $2`,
      [parsed.data.job_id, bot.id],
    )).rows[0]
    if (!row) {
      return toExternalToolResult({ ok: false, code: 'E_NOT_FOUND', message: 'job not found for this bot', retryable: false }, true)
    }
    if (row.status !== 'claimed_running' || row.claim_token !== parsed.data.claim_token) {
      return toExternalToolResult({
        ok: false,
        code: 'E_CONFLICT',
        message: `cannot heartbeat job in status "${row.status}" or claim_token mismatch`,
        status: row.status,
        retryable: false,
      }, true)
    }
    const execMs = Number(conn?.execution_timeout_ms ?? 300_000)
    const hardCap = Number(row.claimed_at ?? now) + execMs * 3
    const nextDeadline = Math.min(now + execMs, hardCap)
    const hbUpd = await this.db.query(
      `UPDATE bot_external_jobs
          SET heartbeat_at = $2,
              execution_deadline_at = $3,
              result_summary = COALESCE($4, result_summary),
              updated_at = $2
        WHERE id = $1 AND status = 'claimed_running' AND claim_token = $5 AND finished_at IS NULL`,
      [row.id, now, nextDeadline, parsed.data.progress ?? null, parsed.data.claim_token],
    )
    if ((hbUpd.rowCount ?? 0) === 0) {
      return toExternalToolResult({ ok: false, code: 'E_CONFLICT', message: 'job is no longer claimed_running', retryable: false }, true)
    }
    await this.markCallbackVerified(bot.id)
    if (row.wake_id !== null && this.hub.wakes) {
      await this.hub.wakes.extendLease(Number(row.wake_id), nextDeadline + 60_000).catch(() => undefined)
    }
    return toExternalToolResult({ ok: true, jobId: row.id, heartbeatAt: now, executionDeadlineAt: nextDeadline })
  }

  private async handleTaskComplete(bot: BotRegistryRecord, principal: Principal, rawArgs: Record<string, unknown>) {
    const parsed = CompleteArgsSchema.safeParse(rawArgs)
    if (!parsed.success) {
      return toExternalToolResult({
        ok: false,
        code: 'E_VALIDATION',
        message: 'invalid external_task_complete arguments',
        issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        retryable: false,
      }, true)
    }
    const a = parsed.data
    const now = this.now()
    const row = (await this.db.query<JobRow>(
      `SELECT ${JOB_COLS} FROM bot_external_jobs WHERE id = $1 AND bot_id = $2`,
      [a.job_id, bot.id],
    )).rows[0]
    if (!row) {
      return toExternalToolResult({ ok: false, code: 'E_NOT_FOUND', message: 'job not found for this bot', retryable: false }, true)
    }
    if (row.status !== 'claimed_running' || row.claim_token !== a.claim_token) {
      return toExternalToolResult({
        ok: false,
        code: 'E_CONFLICT',
        message: `cannot complete job in status "${row.status}" or claim_token mismatch (stale callback rejected)`,
        status: row.status,
        retryable: false,
      }, true)
    }

    // Optional verifiable injection receipt ack (drift detection!)
    let driftReport: import('@anywhereai/protocol').InjectionDriftReport | undefined
    const receiptId = a.receipt_id ?? row.injection_receipt_id ?? undefined
    if (receiptId && a.applied_bundle_hash && a.applied_contract_hash) {
      driftReport = await this.injection.ack(
        bot.id,
        {
          receiptId,
          ...(row.session_id ? { sessionId: row.session_id } : {}),
          appliedBundleHash: a.applied_bundle_hash,
          appliedContractHash: a.applied_contract_hash,
          appliedSections: a.applied_sections ?? [],
          mountedTools: a.mounted_tools ?? bot.permissionProfile.allowedTools,
          ...(a.mounted_memory_tools ? { mountedMemoryTools: a.mounted_memory_tools } : {}),
          isolated: true,
          liveVerified: true,
          executorKind: 'external-mcp',
          executionMode: 'server',
        },
        principal,
      ).catch(() => undefined)
    }

    const trimmedReply = a.reply.trim()
    const silent = trimmedReply === '[NO_REPLY]'
    const summary = silent ? '[NO_REPLY]' : trimmedReply.slice(0, 1_500)
    const finalCardId = a.acceptance_card_id ?? row.acceptance_card_id ?? null

    const compUpd = await this.db.query(
      `UPDATE bot_external_jobs
          SET status = 'completed',
              result_summary = $2,
              acceptance_card_id = COALESCE($3, acceptance_card_id),
              last_error_code = NULL,
              last_error = NULL,
              updated_at = $4,
              finished_at = $4
        WHERE id = $1
          AND bot_id = $5
          AND status = 'claimed_running'
          AND claim_token = $6
          AND finished_at IS NULL`,
      [row.id, summary, finalCardId, now, bot.id, a.claim_token],
    )
    if ((compUpd.rowCount ?? 0) === 0) {
      return toExternalToolResult({
        ok: false,
        code: 'E_CONFLICT',
        message: 'job is no longer in claimed_running state (already completed, cancelled, or timed out)',
        retryable: false,
      }, true)
    }
    await this.db.query(
      `UPDATE bot_external_connectors
          SET last_wake_state = 'completed',
              last_wake_error = NULL,
              last_callback_at = $2,
              last_completed_at = $2,
              verified_at = COALESCE(verified_at, $2),
              consecutive_failures = 0,
              updated_at = $2
        WHERE bot_id = $1`,
      [bot.id, now],
    )

    if (row.session_id) {
      const evs: import('@anywhereai/protocol').SessionEventDraft[] = []
      if (!silent && trimmedReply !== '') {
        evs.push({
          sessionId: row.session_id,
          agentPath: [],
          kind: 'text_delta',
          text: trimmedReply,
          receivedAt: now,
        })
      }
      if (a.usage) {
        const u = a.usage
        const inp = Math.round(u.input_tokens ?? u.inputTokens ?? u.input ?? 0)
        const out = Math.round(u.output_tokens ?? u.outputTokens ?? u.output ?? 0)
        const cr = Math.round(u.cache_read_tokens ?? u.cachedReadTokens ?? u.cacheRead ?? 0)
        const cw = Math.round(u.cache_write_tokens ?? u.cachedWriteTokens ?? u.cacheWrite ?? 0)
        const rs = Math.round(u.reasoning_tokens ?? u.thoughtTokens ?? u.reasoning ?? 0)
        const totalIn = inp >= cr + cw ? inp : inp + cr + cw
        if (totalIn > 0 || out > 0) {
          evs.push({
            sessionId: row.session_id,
            agentPath: [],
            kind: 'usage',
            usage: {
              tokens: {
                input: totalIn,
                output: out,
                ...(cr > 0 ? { cacheRead: cr } : {}),
                ...(cw > 0 ? { cacheWrite: cw } : {}),
                ...(rs > 0 ? { reasoning: rs } : {}),
              },
            },
            receivedAt: now,
          })
        }
      }
      evs.push({
        sessionId: row.session_id,
        agentPath: [],
        kind: 'turn_ended',
        outcome: { kind: 'completed' },
        receivedAt: now,
      })
      await this.hub.store.append(null, row.session_id, evs).catch(() => undefined)
    }

    if (row.wake_id !== null && this.hub.wakes) {
      const acked = await this.hub.wakes.ack(Number(row.wake_id), true).catch(() => undefined)
      if (acked) await notifyForAckedWake(this.hub, acked).catch(() => undefined)
    }

    this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId: bot.id, at: now })
    // Drain any next queued job for this bot
    this.kick()

    return toExternalToolResult({
      ok: true,
      jobId: row.id,
      status: 'completed',
      silent,
      ...(finalCardId ? { acceptanceCardId: finalCardId } : {}),
      ...(driftReport ? { driftReport } : {}),
    })
  }

  private async handleTaskFail(bot: BotRegistryRecord, rawArgs: Record<string, unknown>) {
    const parsed = FailArgsSchema.safeParse(rawArgs)
    if (!parsed.success) {
      return toExternalToolResult({ ok: false, code: 'E_VALIDATION', message: 'invalid external_task_fail arguments', retryable: false }, true)
    }
    const a = parsed.data
    const now = this.now()
    const row = (await this.db.query<JobRow>(
      `SELECT ${JOB_COLS} FROM bot_external_jobs WHERE id = $1 AND bot_id = $2`,
      [a.job_id, bot.id],
    )).rows[0]
    if (!row) {
      return toExternalToolResult({ ok: false, code: 'E_NOT_FOUND', message: 'job not found for this bot', retryable: false }, true)
    }
    if (row.status !== 'claimed_running' || row.claim_token !== a.claim_token) {
      return toExternalToolResult({
        ok: false,
        code: 'E_CONFLICT',
        message: `cannot fail job in status "${row.status}" or claim_token mismatch`,
        status: row.status,
        retryable: false,
      }, true)
    }
    const errCode = a.code ?? 'E_EXECUTION_INTERRUPTED'
    const failUpd = await this.db.query(
      `UPDATE bot_external_jobs
          SET status = 'execution_interrupted',
              last_error_code = $2,
              last_error = $3,
              next_retry_at = NULL,
              updated_at = $4,
              finished_at = $4
        WHERE id = $1
          AND bot_id = $5
          AND status = 'claimed_running'
          AND claim_token = $6
          AND finished_at IS NULL`,
      [row.id, errCode, a.error, now, bot.id, a.claim_token],
    )
    if ((failUpd.rowCount ?? 0) === 0) {
      return toExternalToolResult({
        ok: false,
        code: 'E_CONFLICT',
        message: 'job is no longer in claimed_running state (already completed, cancelled, or timed out)',
        retryable: false,
      }, true)
    }
    await this.db.query(
      `UPDATE bot_external_connectors
          SET last_wake_state = 'execution_interrupted',
              last_wake_error = $2,
              last_callback_at = $3,
              consecutive_failures = consecutive_failures + 1,
              updated_at = $3
        WHERE bot_id = $1`,
      [bot.id, a.error, now],
    )
    await this.emitSessionNotice(row.session_id, errCode, `外部 Bot 执行中断：${a.error}`, { endTurnOutcome: 'failed' })
    if (row.wake_id !== null && this.hub.wakes) {
      await this.hub.wakes.ack(Number(row.wake_id), false, a.error, { terminal: true }).catch(() => undefined)
    }
    this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId: bot.id, at: now })
    return toExternalToolResult({ ok: true, jobId: row.id, status: 'execution_interrupted' })
  }

  // ── Unified External Bot Remote MCP Server (`POST /api/v1/bots/:agentId/external/mcp`) ─────────────────────

  /** Enforce connector-bound credential & role constraints before serving any External Remote MCP JSON-RPC call. */
  async assertExternalMcpAuthorized(bot: BotRegistryRecord, principal: Principal): Promise<void> {
    if (bot.status !== 'active') {
      throw new ProtocolError('E_FORBIDDEN', 'bot is not active', { botId: bot.id, status: bot.status })
    }
    if (!isExternalBotRoleAllowed(bot.kind)) {
      throw new ProtocolError('E_EXTERNAL_ROLE_LOCKED', `external bot role "${bot.kind}" is locked in this release batch`, { botId: bot.id, botKind: bot.kind })
    }
    if (principal.kind === 'admin') return
    const conn = await this.getConnectorRow(bot.id)
    if (conn?.mcp_token_revoked_at !== null && conn?.mcp_token_revoked_at !== undefined) {
      throw new ProtocolError('E_TOKEN_REVOKED', 'external bot callback token was revoked', { botId: bot.id })
    }
    if (conn?.mcp_token_id && principal.tokenId !== conn.mcp_token_id) {
      throw new ProtocolError('E_FORBIDDEN', 'token does not match this external bot connector active credential', { botId: bot.id })
    }
  }

  private async handleOneMcpMessage(msg: unknown, bot: BotRegistryRecord, principal: Principal): Promise<McpResp | undefined> {
    const p = McpReqSchema.safeParse(msg)
    if (!p.success) return mcpErr(null, -32600, 'Invalid Request')
    const { id, method, params } = p.data
    const isNotification = id === undefined
    const docsEnabled = this.hub.plugins?.isActiveOrUnbootstrapped('anywhere.docs') ?? true
    let botProject: { id: string; codeWritePolicy?: string | null } | null = null
    if (bot.projectId) {
      const pRow = (await this.db.query<{ id: string; code_write_policy: string | null }>(
        `SELECT id, code_write_policy FROM projects WHERE id = $1 LIMIT 1`,
        [bot.projectId],
      ).catch(() => ({ rows: [] as Array<{ id: string; code_write_policy: string | null }> }))).rows[0]
      if (pRow) botProject = { id: pRow.id, codeWritePolicy: pRow.code_write_policy }
    }
    const effPolicyForMem = resolveEffectiveBotPolicy({
      bot,
      project: botProject,
      docsEnabled,
      plugins: this.hub.plugins,
      capabilities: this.hub.plugins?.capabilities,
    })
    const memoryToolSet = new Set<string>(effPolicyForMem.allowedMemoryTools)

    try {
      switch (method) {
        case 'initialize': {
          await this.markCallbackVerified(bot.id)
          const want = (params as { protocolVersion?: string } | undefined)?.protocolVersion
          const v = (MCP_VERSIONS as readonly string[]).includes(want ?? '') ? (want as string) : MCP_VERSIONS[0]
          return {
            jsonrpc: '2.0',
            id: id ?? null,
            result: {
              protocolVersion: v,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'anywhere-external-bot', version: '0.1.0' },
              instructions: `AnywhereAI Unified Remote MCP server for External Bot "${bot.id}" (${bot.kind}). After Routine Webhook wakeup: 1) call external_task_claim to claim your job and receive pre-turn context + receiptId; 2) inspect sessions, read/write memory (${bot.memoryPath}), dispatch/stop agents, and emit acceptance/inbox cards strictly within your role permissions; 3) call external_task_complete (or external_task_fail on interruption) with your claimToken.`,
            },
          }
        }
        case 'ping':
          await this.markCallbackVerified(bot.id)
          return isNotification ? undefined : { jsonrpc: '2.0', id, result: {} }
        case 'resources/list':
          return isNotification ? undefined : { jsonrpc: '2.0', id, result: { resources: [] } }
        case 'resources/templates/list':
          return isNotification ? undefined : { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }
        case 'tools/list': {
          if (isNotification) return undefined
          await this.markCallbackVerified(bot.id)
          const [hubTools, memListResp] = await Promise.all([
            this.router.listFor(principal),
            this.memoryMcp.handle({ jsonrpc: '2.0', id: 'mem', method: 'tools/list', params: {} }, bot),
          ])
          const memTools = ((memListResp.body as { result?: { tools?: Array<Record<string, unknown>> } } | undefined)?.result?.tools ?? [])
          const tools = [
            ...EXTERNAL_LIFECYCLE_TOOL_DEFS,
            ...hubTools.map((t) => ({ name: t.name, description: `${t.description} [permission: ${t.tier}]`, inputSchema: t.inputSchema })),
            ...memTools,
          ]
          return { jsonrpc: '2.0', id, result: { tools } }
        }
        case 'tools/call': {
          const q = z.object({ name: z.string().min(1).max(64), arguments: z.record(z.string(), z.unknown()).optional() }).safeParse(params)
          if (!q.success) {
            return isNotification ? undefined : mcpErr(id, -32602, 'Invalid params', { issues: q.error.issues.map((i) => i.message) })
          }
          const toolName = q.data.name
          const args = q.data.arguments ?? {}

          if (EXTERNAL_LIFECYCLE_TOOL_SET.has(toolName)) {
            let out: Record<string, unknown>
            if (toolName === 'external_task_claim') out = await this.handleTaskClaim(bot, principal, args)
            else if (toolName === 'external_task_heartbeat') out = await this.handleTaskHeartbeat(bot, args)
            else if (toolName === 'external_task_complete') out = await this.handleTaskComplete(bot, principal, args)
            else out = await this.handleTaskFail(bot, args)
            return isNotification ? undefined : { jsonrpc: '2.0', id, result: out }
          }

          if (memoryToolSet.has(toolName)) {
            const memRes = await this.memoryMcp.handle(
              { jsonrpc: '2.0', id: id ?? 'mem', method: 'tools/call', params: { name: toolName, arguments: args } },
              bot,
            )
            const body = memRes.body as McpResp | undefined
            if (isNotification) return undefined
            return body ? { ...body, id } : mcpErr(id, -32603, 'Memory MCP returned empty response')
          }

          // Delegate strictly to Core ToolRouter with verified cryptographic Principal (full Batch 1 Gate 1 enforcement!)
          const outcome = await this.router.call(toolName, args, principal)
          // Automatically link emitted acceptance cards to the bot's active claimed job for end-to-end traceability!
          if (toolName === 'review_request' && outcome.ok === true) {
            const cardObj = outcome['card'] && typeof outcome['card'] === 'object' ? (outcome['card'] as Record<string, unknown>) : undefined
            const cardId = typeof outcome['acceptance_id'] === 'string'
              ? outcome['acceptance_id']
              : typeof outcome['card_id'] === 'string'
                ? outcome['card_id']
                : typeof outcome['card'] === 'string'
                  ? outcome['card']
                  : typeof cardObj?.['id'] === 'string'
                    ? (cardObj['id'] as string)
                    : typeof outcome['id'] === 'string'
                      ? outcome['id']
                      : typeof outcome['acceptanceId'] === 'string'
                        ? outcome['acceptanceId']
                        : undefined
            if (cardId) {
              await this.db.query(
                `UPDATE bot_external_jobs
                    SET acceptance_card_id = COALESCE(acceptance_card_id, $2),
                        updated_at = $3
                  WHERE id = (
                    SELECT id FROM bot_external_jobs
                     WHERE bot_id = $1 AND status = 'claimed_running' AND finished_at IS NULL
                     ORDER BY claimed_at DESC LIMIT 1
                  )`,
                [bot.id, cardId, this.now()],
              ).catch(() => undefined)
            }
          }
          return isNotification ? undefined : { jsonrpc: '2.0', id, result: toMcpResult(outcome) }
        }
        default:
          if (isNotification || method.startsWith('notifications/')) return undefined
          return mcpErr(id, -32601, `Method not found: ${method}`)
      }
    } catch (err) {
      if (err instanceof ProtocolError) {
        return isNotification ? undefined : {
          jsonrpc: '2.0',
          id,
          result: toExternalToolResult({
            ok: false,
            code: err.code,
            message: err.message,
            retryable: false,
            ...(err.details !== undefined ? { details: err.details as JsonValue } : {}),
          }, true),
        }
      }
      this.log.warn({ botId: bot.id, method, err: err instanceof Error ? err.message : String(err) }, 'external bot MCP call failed')
      return isNotification ? undefined : mcpErr(id, -32603, 'Internal error')
    }
  }

  async handleExternalMcp(body: unknown, bot: BotRegistryRecord, principal: Principal): Promise<{ status: number; body?: unknown }> {
    await this.assertExternalMcpAuthorized(bot, principal)
    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > 50) return { status: 400, body: mcpErr(null, -32600, 'Invalid Request') }
      const out = (await Promise.all(body.map((m) => this.handleOneMcpMessage(m, bot, principal)))).filter((r): r is McpResp => r !== undefined)
      return out.length === 0 ? { status: 202 } : { status: 200, body: out }
    }
    if (body === null || typeof body !== 'object') return { status: 400, body: mcpErr(null, -32700, 'Parse error') }
    if ('result' in (body as object) || 'error' in (body as object)) return { status: 202 }
    const r = await this.handleOneMcpMessage(body, bot, principal)
    return r === undefined ? { status: 202 } : { status: 200, body: r }
  }
}
