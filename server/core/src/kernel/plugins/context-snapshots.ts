/**
 * Push-First Plugin Context Snapshot Store (`plugin_context_snapshots`).
 *
 * Design invariants (design-final.md §3.5.A):
 * - O(1) in-memory read-through cache backed by Postgres `plugin_context_snapshots` so `Hub.deliver()`
 *   reads in <2ms with zero cold-start latency.
 * - Kernel-derived taint promotion: plugins with `network:outbound` or `oauth:connector` permissions
 *   automatically promote snapshots to `'external_untrusted'`; plugins can raise taint, NEVER lower it.
 * - Untrusted snapshots are wrapped in `<untrusted_data plugin="..." provider="...">...</untrusted_data>`
 *   with closing-tag escaping so untrusted content cannot break out of its XML envelope.
 * - `session.privacy === 'sensitive'` hard-skips ALL non-official plugin snapshots.
 * - SHA-256 delta gating skips unchanged snapshots across turns; water-bucket token budgeting
 *   allocates `minTokens` first and trims/drops cleanly within `maxTotalTokens`.
 */
import { createHash } from 'node:crypto'
import type { Db, SqlRunner } from '../../db/pool.ts'
import { estimateTokens, type TaintLevel } from './types.ts'

export interface ContextSnapshotRecord {
  pluginId: string
  providerId: string
  scopeKey: string
  contentText: string
  contentHash: string
  taintLevel: TaintLevel
  tokenEstimate: number
  updatedAt: number
}

export interface PutContextSnapshotInput {
  pluginId: string
  providerId: string
  scopeKey: string
  contentText: string
  taintLevel?: TaintLevel | undefined
  /** Kernel-derived flag: true if the plugin has `network:outbound` or `oauth:connector` permissions. */
  hasExternalSource?: boolean | undefined
  now?: number | undefined
}

export interface ContextSnapshotBudget {
  minTokens: number
  maxTokens: number
  truncationMode: 'tail_lines' | 'drop'
}

export interface ReadTurnSnapshotsInput {
  scopeKeys: readonly string[]
  activePluginIds: ReadonlySet<string>
  officialPluginIds: ReadonlySet<string>
  sessionPrivacy: 'normal' | 'private' | 'sensitive'
  /** Previously injected snapshot hashes keyed by `${pluginId}:${providerId}:${scopeKey}`. */
  prevHashes?: Readonly<Record<string, string>> | undefined
  /** Optional per-provider budget overrides keyed by `${pluginId}:${providerId}`. */
  budgets?: ReadonlyMap<string, ContextSnapshotBudget> | undefined
  maxTotalTokens?: number | undefined
}

export interface TurnContextChunk {
  key: string
  pluginId: string
  providerId: string
  scopeKey: string
  text: string
  hash: string
  taintLevel: TaintLevel
  tokens: number
  truncated: boolean
}

export interface ReadTurnSnapshotsResult {
  chunks: TurnContextChunk[]
  nextHashes: Record<string, string>
  skippedUnchanged: string[]
  skippedPrivacyPluginIds: string[]
  totalTokens: number
  perPluginTokens: Record<string, number>
  hasExternalUntrustedTaint: boolean
}

interface SnapshotRow {
  plugin_id: string
  provider_id: string
  scope_key: string
  content_text: string
  content_hash: string
  taint_level: TaintLevel
  token_estimate: number
  updated_at: number
}

const TAINT_RANK: Record<TaintLevel, number> = {
  trusted_metadata: 0,
  user_local: 1,
  external_untrusted: 2,
}

const DEFAULT_SNAPSHOT_BUDGET: ContextSnapshotBudget = {
  minTokens: 60,
  maxTokens: 450,
  truncationMode: 'tail_lines',
}

const DEFAULT_TOTAL_CONTEXT_TOKEN_BUDGET = 2_000
const MAX_CACHE_SCOPES = 2_000

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

export function promoteTaintLevel(
  requested: TaintLevel | undefined,
  opts: { minTaint?: TaintLevel; hasExternalSource?: boolean } = {},
): TaintLevel {
  let effective: TaintLevel = requested ?? 'user_local'
  if (opts.minTaint && TAINT_RANK[opts.minTaint] > TAINT_RANK[effective]) {
    effective = opts.minTaint
  }
  if (opts.hasExternalSource) {
    effective = 'external_untrusted'
  }
  return effective
}

/** Escape closing `</untrusted_data>` and `</plugin_instructions>` tags (case-insensitive, including malformed whitespace/attributes). */
export function escapeUntrustedDataTags(text: string): string {
  return text
    .replace(/<\s*\/\s*untrusted_data\b[^>]*>/gi, '&lt;/untrusted_data&gt;')
    .replace(/<\s*\/\s*plugin_instructions\b[^>]*>/gi, '&lt;/plugin_instructions&gt;')
}

export function wrapUntrustedSnapshot(pluginId: string, providerId: string, text: string): string {
  const safePlugin = pluginId.replace(/[^a-zA-Z0-9._:-]/g, '_')
  const safeProvider = providerId.replace(/[^a-zA-Z0-9._:-]/g, '_')
  return `<untrusted_data plugin="${safePlugin}" provider="${safeProvider}">\n${escapeUntrustedDataTags(text)}\n</untrusted_data>`
}

function truncateTailLinesToTokens(text: string, maxTokens: number): { text: string; tokens: number; truncated: boolean } {
  const cur = estimateTokens(text)
  if (cur <= maxTokens) return { text, tokens: cur, truncated: false }
  if (maxTokens <= 0) return { text: '', tokens: 0, truncated: true }
  const lines = text.split('\n')
  const kept: string[] = []
  let used = 0
  const marker = '\n… [truncated]'
  const markerTokens = estimateTokens(marker)
  const budget = Math.max(1, maxTokens - markerTokens)
  for (const line of lines) {
    const lt = estimateTokens(line + '\n')
    if (used + lt > budget) {
      if (kept.length === 0) {
        // Single very long line: slice by estimated chars
        const charBudget = Math.max(8, Math.floor(budget * 2.5))
        kept.push(Array.from(line).slice(0, charBudget).join(''))
      }
      break
    }
    kept.push(line)
    used += lt
  }
  const out = kept.join('\n') + marker
  return { text: out, tokens: estimateTokens(out), truncated: true }
}

function rowToRecord(r: SnapshotRow): ContextSnapshotRecord {
  return {
    pluginId: r.plugin_id,
    providerId: r.provider_id,
    scopeKey: r.scope_key,
    contentText: r.content_text,
    contentHash: r.content_hash,
    taintLevel: r.taint_level,
    tokenEstimate: Number(r.token_estimate),
    updatedAt: Number(r.updated_at),
  }
}

export class PluginContextSnapshotStore {
  private readonly db: Db
  private readonly now: () => number
  private readonly resolvePluginTaintFloor:
    | ((pluginId: string, providerId: string) => { hasExternalSource: boolean; minTaint?: TaintLevel } | undefined)
    | undefined
  /** O(1) read-through cache: `scopeKey -> Map<"${pluginId}:${providerId}", ContextSnapshotRecord>`. */
  private readonly byScope = new Map<string, Map<string, ContextSnapshotRecord>>()

  constructor(opts: {
    db: Db
    now?: (() => number) | undefined
    resolvePluginTaintFloor?:
      | ((pluginId: string, providerId: string) => { hasExternalSource: boolean; minTaint?: TaintLevel } | undefined)
      | undefined
  }) {
    this.db = opts.db
    this.now = opts.now ?? Date.now
    this.resolvePluginTaintFloor = opts.resolvePluginTaintFloor
  }

  /** Warm in-memory cache from Postgres on boot so `Hub.deliver` reads in O(1) without DB roundtrips. */
  async warmFromDb(limit = 5_000): Promise<number> {
    const res = await this.db.query<SnapshotRow>(
      `SELECT plugin_id, provider_id, scope_key, content_text, content_hash, taint_level, token_estimate, updated_at
         FROM plugin_context_snapshots
        ORDER BY updated_at DESC
        LIMIT $1`,
      [limit],
    )
    this.byScope.clear()
    for (const r of res.rows) {
      this.cachePut(rowToRecord(r))
    }
    return res.rows.length
  }

  private cachePut(rec: ContextSnapshotRecord): void {
    let bucket = this.byScope.get(rec.scopeKey)
    if (!bucket) {
      if (this.byScope.size >= MAX_CACHE_SCOPES) {
        const oldest = this.byScope.keys().next().value
        if (oldest !== undefined) this.byScope.delete(oldest)
      }
      bucket = new Map()
      this.byScope.set(rec.scopeKey, bucket)
    }
    bucket.set(`${rec.pluginId}:${rec.providerId}`, rec)
  }

  /** Upsert one pushed plugin context snapshot to DB and O(1) memory cache. */
  async putSnapshot(input: PutContextSnapshotInput, q: SqlRunner = this.db): Promise<ContextSnapshotRecord> {
    const now = input.now ?? this.now()
    const cleanText = input.contentText.replace(/\r\n/g, '\n').trim()
    const contentHash = sha256(cleanText)
    const kernelFloor = this.resolvePluginTaintFloor?.(input.pluginId, input.providerId)
    const taintLevel = promoteTaintLevel(input.taintLevel, {
      ...(kernelFloor?.minTaint ? { minTaint: kernelFloor.minTaint } : {}),
      hasExternalSource: Boolean(input.hasExternalSource || kernelFloor?.hasExternalSource),
    })
    const tokenEstimate = estimateTokens(cleanText)
    await q.query(
      `INSERT INTO plugin_context_snapshots (
         plugin_id, provider_id, scope_key, content_text, content_hash, taint_level, token_estimate, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (plugin_id, provider_id, scope_key)
       DO UPDATE SET
         content_text = EXCLUDED.content_text,
         content_hash = EXCLUDED.content_hash,
         taint_level = EXCLUDED.taint_level,
         token_estimate = EXCLUDED.token_estimate,
         updated_at = EXCLUDED.updated_at`,
      [input.pluginId, input.providerId, input.scopeKey, cleanText, contentHash, taintLevel, tokenEstimate, now],
    )
    const rec: ContextSnapshotRecord = {
      pluginId: input.pluginId,
      providerId: input.providerId,
      scopeKey: input.scopeKey,
      contentText: cleanText,
      contentHash,
      taintLevel,
      tokenEstimate,
      updatedAt: now,
    }
    this.cachePut(rec)
    return rec
  }

  /** Evict in-memory cache entries for a plugin (call after transaction commit for rollback safety). */
  evictPluginCache(pluginId: string): void {
    for (const [scopeKey, bucket] of this.byScope.entries()) {
      for (const key of [...bucket.keys()]) {
        if (key.startsWith(`${pluginId}:`)) bucket.delete(key)
      }
      if (bucket.size === 0) this.byScope.delete(scopeKey)
    }
  }

  /** Remove all persisted (and optionally cached) snapshots belonging to a plugin (used on `uninstall(purge)`). */
  async purgePlugin(pluginId: string, q: SqlRunner = this.db, opts: { deferCacheEvict?: boolean } = {}): Promise<number> {
    const res = await q.query(`DELETE FROM plugin_context_snapshots WHERE plugin_id = $1`, [pluginId])
    if (!opts.deferCacheEvict) {
      this.evictPluginCache(pluginId)
    }
    return res.rowCount ?? 0
  }

  /** Remove a specific snapshot. */
  async deleteSnapshot(pluginId: string, providerId: string, scopeKey: string, q: SqlRunner = this.db): Promise<void> {
    await q.query(
      `DELETE FROM plugin_context_snapshots WHERE plugin_id = $1 AND provider_id = $2 AND scope_key = $3`,
      [pluginId, providerId, scopeKey],
    )
    const bucket = this.byScope.get(scopeKey)
    if (bucket) {
      bucket.delete(`${pluginId}:${providerId}`)
      if (bucket.size === 0) this.byScope.delete(scopeKey)
    }
  }

  /**
   * Synchronous O(1) read of pushed context snapshots for a turn, applying:
   *  1) `session.privacy === 'sensitive'` hard skip for non-official plugins,
   *  2) SHA-256 delta gating against `prevHashes`,
   *  3) water-bucket token budgeting (`minTokens` guaranteed, proportional fit to `maxTotalTokens`),
   *  4) `<untrusted_data>` wrapping for `external_untrusted` snapshots.
   */
  readForTurn(input: ReadTurnSnapshotsInput): ReadTurnSnapshotsResult {
    const maxTotal = Math.max(64, input.maxTotalTokens ?? DEFAULT_TOTAL_CONTEXT_TOKEN_BUDGET)
    const prevHashes = input.prevHashes ?? {}
    const nextHashes: Record<string, string> = { ...prevHashes }
    const skippedUnchanged: string[] = []
    const skippedPrivacySet = new Set<string>()
    const candidates: Array<{
      key: string
      rec: ContextSnapshotRecord
      budget: ContextSnapshotBudget
      rawTokens: number
    }> = []

    const seenKeys = new Set<string>()
    for (const scopeKey of input.scopeKeys) {
      const bucket = this.byScope.get(scopeKey)
      if (!bucket) continue
      for (const rec of bucket.values()) {
        if (!rec.contentText) continue
        if (!input.activePluginIds.has(rec.pluginId)) continue
        const isOfficial = input.officialPluginIds.has(rec.pluginId)
        if (input.sessionPrivacy === 'sensitive' && !isOfficial) {
          skippedPrivacySet.add(rec.pluginId)
          continue
        }
        const fullKey = `${rec.pluginId}:${rec.providerId}:${rec.scopeKey}`
        if (seenKeys.has(fullKey)) continue
        seenKeys.add(fullKey)

        if (prevHashes[fullKey] === rec.contentHash) {
          skippedUnchanged.push(fullKey)
          continue
        }
        const budget = input.budgets?.get(`${rec.pluginId}:${rec.providerId}`) ?? DEFAULT_SNAPSHOT_BUDGET
        const cappedRaw = Math.min(rec.tokenEstimate, budget.maxTokens)
        candidates.push({ key: fullKey, rec, budget, rawTokens: cappedRaw })
      }
    }

    // Deterministic order: official first, then most recently updated, then key.
    candidates.sort((a, b) => {
      const aOff = input.officialPluginIds.has(a.rec.pluginId) ? 0 : 1
      const bOff = input.officialPluginIds.has(b.rec.pluginId) ? 0 : 1
      if (aOff !== bOff) return aOff - bOff
      if (b.rec.updatedAt !== a.rec.updatedAt) return b.rec.updatedAt - a.rec.updatedAt
      return a.key.localeCompare(b.key)
    })

    // Water-bucket token allocation:
    // Phase 1: reserve min(rawTokens, minTokens) for each candidate while room permits.
    // Phase 2: distribute remaining tokens proportionally up to each candidate's maxTokens.
    const allocated = new Map<string, number>()
    let remaining = maxTotal
    for (const c of candidates) {
      const wantMin = Math.min(c.rawTokens, c.budget.minTokens)
      if (remaining >= wantMin) {
        allocated.set(c.key, wantMin)
        remaining -= wantMin
      } else {
        allocated.set(c.key, 0)
      }
    }
    if (remaining > 0) {
      const extras = candidates
        .map((c) => ({ c, need: Math.max(0, c.rawTokens - (allocated.get(c.key) ?? 0)) }))
        .filter((x) => x.need > 0 && (allocated.get(x.c.key) ?? 0) > 0)
      const totalNeed = extras.reduce((s, x) => s + x.need, 0)
      if (totalNeed > 0) {
        for (const x of extras) {
          const grant = totalNeed <= remaining
            ? x.need
            : Math.floor((x.need / totalNeed) * remaining)
          allocated.set(x.c.key, (allocated.get(x.c.key) ?? 0) + grant)
        }
      }
    }

    const chunks: TurnContextChunk[] = []
    const perPluginTokens: Record<string, number> = {}
    let totalTokens = 0
    let hasExternalUntrustedTaint = false

    for (const c of candidates) {
      const cap = Math.min(c.budget.maxTokens, allocated.get(c.key) ?? 0)
      if (cap <= 0) continue
      let body = c.rec.contentText
      let truncated = false
      if (c.rec.tokenEstimate > cap) {
        if (c.budget.truncationMode === 'drop') continue
        const cut = truncateTailLinesToTokens(body, cap)
        body = cut.text
        truncated = cut.truncated
      }
      if (!body.trim()) continue
      const kernelFloor = this.resolvePluginTaintFloor?.(c.rec.pluginId, c.rec.providerId)
      const effectiveTaint = promoteTaintLevel(c.rec.taintLevel, {
        ...(kernelFloor?.minTaint ? { minTaint: kernelFloor.minTaint } : {}),
        hasExternalSource: Boolean(kernelFloor?.hasExternalSource),
      })
      const finalText = effectiveTaint === 'external_untrusted'
        ? wrapUntrustedSnapshot(c.rec.pluginId, c.rec.providerId, body)
        : body
      if (effectiveTaint === 'external_untrusted') {
        hasExternalUntrustedTaint = true
      }
      const tokens = estimateTokens(finalText)
      chunks.push({
        key: c.key,
        pluginId: c.rec.pluginId,
        providerId: c.rec.providerId,
        scopeKey: c.rec.scopeKey,
        text: finalText,
        hash: c.rec.contentHash,
        taintLevel: effectiveTaint,
        tokens,
        truncated,
      })
      nextHashes[c.key] = c.rec.contentHash
      totalTokens += tokens
      perPluginTokens[c.rec.pluginId] = (perPluginTokens[c.rec.pluginId] ?? 0) + tokens
    }

    return {
      chunks,
      nextHashes,
      skippedUnchanged,
      skippedPrivacyPluginIds: [...skippedPrivacySet],
      totalTokens,
      perPluginTokens,
      hasExternalUntrustedTaint,
    }
  }

  /** Read cached snapshots across the given scopes with kernel-enforced effective taint levels. */
  readForScopes(scopeKeys: readonly string[]): ContextSnapshotRecord[] {
    const out: ContextSnapshotRecord[] = []
    const seen = new Set<string>()
    for (const scopeKey of scopeKeys) {
      const bucket = this.byScope.get(scopeKey)
      if (!bucket) continue
      for (const rec of bucket.values()) {
        const key = `${rec.pluginId}:${rec.providerId}:${rec.scopeKey}`
        if (seen.has(key)) continue
        seen.add(key)
        const kernelFloor = this.resolvePluginTaintFloor?.(rec.pluginId, rec.providerId)
        const effectiveTaint = promoteTaintLevel(rec.taintLevel, {
          ...(kernelFloor?.minTaint ? { minTaint: kernelFloor.minTaint } : {}),
          hasExternalSource: Boolean(kernelFloor?.hasExternalSource),
        })
        out.push(effectiveTaint === rec.taintLevel ? rec : { ...rec, taintLevel: effectiveTaint })
      }
    }
    return out
  }

  /** Inspect total cached snapshot tokens per plugin for given scopes (used by Injection Summary Pill). */
  estimateScopeTokensByPlugin(scopeKeys: readonly string[]): Record<string, number> {
    const out: Record<string, number> = {}
    const seen = new Set<string>()
    for (const scopeKey of scopeKeys) {
      const bucket = this.byScope.get(scopeKey)
      if (!bucket) continue
      for (const rec of bucket.values()) {
        const key = `${rec.pluginId}:${rec.providerId}:${rec.scopeKey}`
        if (seen.has(key)) continue
        seen.add(key)
        out[rec.pluginId] = (out[rec.pluginId] ?? 0) + rec.tokenEstimate
      }
    }
    return out
  }
}
