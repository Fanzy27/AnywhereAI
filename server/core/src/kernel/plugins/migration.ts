/**
 * Microkernel Symmetric Plugin Data Migration Engine (`0.2.0` Phase 4, design-final.md §3.1, §5.4).
 *
 * Strictly domain-agnostic kernel service:
 *  - Validates `manifest.migration` (`export` / `import` / `fullResyncMethod` + canonical aliases)
 *  - Enforces payload byte limits (`MAX_PLUGIN_MIGRATION_BYTES`), deep prototype-key sanitization,
 *    SHA-256 checksum integrity, dependency checks, and sensitive data / sensitive session boundaries
 *  - Supports both Tier 0 built-in plugins (atomic Postgres transactions via `db.tx`) and Tier 1
 *    out-of-process Sidecars (via verified RPC `sidecars.callMethod`)
 *  - Handles Outbox cursor recovery on `fullResync`
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  MAX_PLUGIN_MIGRATION_BYTES,
  PLUGIN_MIGRATION_FORMAT_VERSION,
  ProtocolError,
  buildMigrationChecksumCanonicalJson,
  canonicalJsonStringify,
  sanitizeMigrationValue,
  validateMigrationCounts,
  validatePluginMigrationContract,
  type MigrationChecksumEnvelope,
  type NormalizedPluginMigrationContract,
  type PluginMigrationBundle,
  type PluginMigrationImportMode,
} from '@anywhereai/protocol'
import type { Db } from '../../db/pool.ts'
import type { KernelOutboxService } from '../outbox.ts'
import { freezeVerifiedContext } from './capability-registry.ts'
import type { PluginManager } from './manager.ts'
import type { SidecarHostManager } from './sidecar.ts'

export { canonicalJsonStringify }

const PLUGIN_MIGRATION_LOCK_NS = 727_055

export function computeMigrationEnvelopeChecksum(envelope: MigrationChecksumEnvelope): string {
  return createHash('sha256').update(buildMigrationChecksumCanonicalJson(envelope), 'utf8').digest('hex')
}

export function computeMigrationPayloadChecksum(payload: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJsonStringify(payload), 'utf8').digest('hex')
}

function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&')
}

function validateAndSanitizeMigrationObject(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProtocolError('E_VALIDATION', `${label} must be a plain object`)
  }
  try {
    const clean = sanitizeMigrationValue(raw)
    if (!clean || typeof clean !== 'object' || Array.isArray(clean)) {
      throw new Error(`${label} must be a plain object`)
    }
    return clean as Record<string, unknown>
  } catch (err) {
    throw new ProtocolError('E_VALIDATION', err instanceof Error ? err.message : `invalid ${label}`)
  }
}

export interface PluginMigrationExportResult {
  ok: true
  pluginId: string
  method: string
  bundle: PluginMigrationBundle
  byteLength: number
}

export interface PluginMigrationImportResult {
  ok: true
  pluginId: string
  method: string
  mode: PluginMigrationImportMode
  dryRun: boolean
  imported: Record<string, number>
  skipped?: Record<string, number>
  missingDependencies?: string[]
}

export interface PluginMigrationResyncResult {
  ok: true
  pluginId: string
  method: string
  cursorsReset: number
  resynced?: Record<string, number>
}

export class PluginMigrationService {
  private readonly db: Db
  private readonly plugins: PluginManager
  private readonly sidecars: SidecarHostManager | undefined
  private readonly outbox: KernelOutboxService | undefined
  private readonly now: () => number
  private readonly inFlightMutations = new Set<string>()

  constructor(opts: {
    db: Db
    plugins: PluginManager
    sidecars?: SidecarHostManager | undefined
    outbox?: KernelOutboxService | undefined
    now?: (() => number) | undefined
  }) {
    this.db = opts.db
    this.plugins = opts.plugins
    this.sidecars = opts.sidecars
    this.outbox = opts.outbox
    this.now = opts.now ?? Date.now
  }

  private resolveContract(pluginId: string): {
    rec: NonNullable<ReturnType<PluginManager['getPlugin']>>
    contract: NormalizedPluginMigrationContract
  } {
    const rec = this.plugins.getPlugin(pluginId)
    if (!rec) {
      throw new ProtocolError('E_NOT_FOUND', `plugin "${pluginId}" not found`, { pluginId })
    }
    if (!rec.manifest.migration) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', `plugin "${pluginId}" does not declare a migration contract`, {
        pluginId,
      })
    }
    const res = validatePluginMigrationContract(rec.manifest.migration)
    if (!res.ok) {
      throw new ProtocolError('E_VALIDATION', `invalid migration contract on "${pluginId}": ${res.issues.join('; ')}`, {
        pluginId,
        issues: res.issues,
      })
    }
    return { rec, contract: res.contract }
  }

  async exportPlugin(
    pluginId: string,
    opts: { includeSensitive?: boolean | undefined; sessionPrivacy?: 'normal' | 'private' | 'sensitive' | undefined } = {},
  ): Promise<PluginMigrationExportResult> {
    const { rec, contract } = this.resolveContract(pluginId)
    if (rec.dataState === 'purged') {
      throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" data has been purged`, { pluginId })
    }
    if (rec.runtimeKind === 'out-of-proc-sidecar' && (!rec.installed || !rec.enabled)) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `sidecar plugin "${pluginId}" must be installed and enabled to export`, { pluginId })
    }
    if (opts.sessionPrivacy === 'sensitive' && rec.trustTier !== 'official') {
      throw new ProtocolError('E_FORBIDDEN', `non-official plugin "${pluginId}" migration export blocked in sensitive session`, {
        pluginId,
        sessionPrivacy: 'sensitive',
      })
    }
    const includeSensitive = opts.includeSensitive === true
    const maxBytes = Math.min(contract.maxPayloadBytes, MAX_PLUGIN_MIGRATION_BYTES)

    let rawResult: { payload: Record<string, unknown>; counts?: Record<string, number> }
    const builtin = this.plugins.getBuiltinRegistration(pluginId)
    if (builtin?.migrationHandlers) {
      rawResult = await builtin.migrationHandlers.export({ includeSensitive })
    } else if (rec.runtimeKind === 'out-of-proc-sidecar' && (this.sidecars ?? this.plugins.sidecars)) {
      const sidecars = (this.sidecars ?? this.plugins.sidecars)!
      const verifiedCtx = freezeVerifiedContext({ callerActor: 'kernel' })
      const out = await sidecars.callMethod(
        pluginId,
        contract.exportMethod,
        {
          includeSensitive,
          schemaVersion: contract.schemaVersion,
          _verifiedContext: verifiedCtx,
        },
        { maxResponseBytes: maxBytes + 256 * 1024 },
      )
      if (!out || typeof out !== 'object' || Array.isArray(out)) {
        throw new ProtocolError('E_INTERNAL', `sidecar "${pluginId}" returned invalid migration export payload`)
      }
      const obj = out as Record<string, unknown>
      const payload = (obj['payload'] && typeof obj['payload'] === 'object' && !Array.isArray(obj['payload'])
        ? obj['payload']
        : obj) as Record<string, unknown>
      rawResult = {
        payload,
        ...(obj['counts'] !== undefined ? { counts: obj['counts'] as Record<string, number> } : {}),
      }
    } else {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', `plugin "${pluginId}" has no migration export handler`, { pluginId })
    }

    const sanitized = validateAndSanitizeMigrationObject(rawResult.payload, `migration export payload for "${pluginId}"`)
    let validatedCounts: Record<string, number> | undefined
    if (rawResult.counts !== undefined) {
      const cRes = validateMigrationCounts(rawResult.counts)
      if (!cRes.ok) {
        throw new ProtocolError('E_VALIDATION', `invalid migration export counts for "${pluginId}": ${cRes.issue}`)
      }
      validatedCounts = cRes.counts
    }
    let canonicalEnvelope: string
    try {
      canonicalEnvelope = buildMigrationChecksumCanonicalJson({
        formatVersion: PLUGIN_MIGRATION_FORMAT_VERSION,
        pluginId: rec.pluginId,
        schemaVersion: contract.schemaVersion,
        includeSensitive,
        payload: sanitized,
      })
    } catch (err) {
      throw new ProtocolError('E_VALIDATION', err instanceof Error ? err.message : 'failed to canonicalize export payload')
    }
    const byteLength = Buffer.byteLength(canonicalEnvelope, 'utf8')
    if (byteLength > maxBytes) {
      throw new ProtocolError(
        'E_PAYLOAD_TOO_LARGE',
        `migration export payload for "${pluginId}" exceeds ${maxBytes} byte cap (${byteLength} bytes)`,
        { pluginId, byteLength, maxBytes },
      )
    }

    const checksumSha256 = createHash('sha256').update(canonicalEnvelope, 'utf8').digest('hex')
    const bundle: PluginMigrationBundle = {
      formatVersion: PLUGIN_MIGRATION_FORMAT_VERSION,
      pluginId: rec.pluginId,
      pluginVersion: rec.version,
      schemaVersion: contract.schemaVersion,
      exportedAt: this.now(),
      includeSensitive,
      checksumSha256,
      ...(validatedCounts ? { counts: validatedCounts } : {}),
      payload: sanitized,
    }
    return {
      ok: true,
      pluginId: rec.pluginId,
      method: contract.exportMethod,
      bundle,
      byteLength,
    }
  }

  async importPlugin(
    pluginId: string,
    input: {
      bundle: PluginMigrationBundle
      mode?: PluginMigrationImportMode | undefined
      allowSensitive?: boolean | undefined
      dryRun?: boolean | undefined
      sessionPrivacy?: 'normal' | 'private' | 'sensitive' | undefined
    },
  ): Promise<PluginMigrationImportResult> {
    const { rec, contract } = this.resolveContract(pluginId)
    if (!rec.installed || !rec.enabled) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" must be installed and enabled to import`, {
        pluginId,
      })
    }
    if (input.sessionPrivacy === 'sensitive' && rec.trustTier !== 'official') {
      throw new ProtocolError('E_FORBIDDEN', `non-official plugin "${pluginId}" migration import blocked in sensitive session`, {
        pluginId,
        sessionPrivacy: 'sensitive',
      })
    }

    const bundle = input.bundle
    if (bundle.pluginId !== pluginId) {
      throw new ProtocolError(
        'E_VALIDATION',
        `migration bundle pluginId "${bundle.pluginId}" does not match target plugin "${pluginId}"`,
        { pluginId, bundlePluginId: bundle.pluginId },
      )
    }
    if (bundle.formatVersion !== PLUGIN_MIGRATION_FORMAT_VERSION) {
      throw new ProtocolError('E_VALIDATION', `unsupported migration formatVersion "${String(bundle.formatVersion)}"`)
    }
    if (!Number.isInteger(bundle.schemaVersion) || bundle.schemaVersion < 1 || bundle.schemaVersion > contract.schemaVersion) {
      throw new ProtocolError(
        'E_VALIDATION',
        `migration bundle schemaVersion ${bundle.schemaVersion} is newer than supported version ${contract.schemaVersion}`,
        { pluginId, bundleSchemaVersion: bundle.schemaVersion, supportedSchemaVersion: contract.schemaVersion },
      )
    }
    if (typeof bundle.includeSensitive !== 'boolean') {
      throw new ProtocolError('E_VALIDATION', 'migration bundle includeSensitive must be an explicit boolean')
    }
    if (bundle.counts !== undefined) {
      const cRes = validateMigrationCounts(bundle.counts)
      if (!cRes.ok) {
        throw new ProtocolError('E_VALIDATION', `invalid migration bundle counts: ${cRes.issue}`)
      }
    }
    // Validate & prototype-sanitize payload BEFORE hashing so the exact validated object is hashed AND imported
    // without mutating domain fields like `source` or `actor`.
    const cleanPayload = validateAndSanitizeMigrationObject(bundle.payload, 'migration bundle payload')
    let canonicalEnvelope: string
    try {
      canonicalEnvelope = buildMigrationChecksumCanonicalJson({
        formatVersion: bundle.formatVersion,
        pluginId: bundle.pluginId,
        schemaVersion: bundle.schemaVersion,
        includeSensitive: bundle.includeSensitive,
        payload: cleanPayload,
      })
    } catch (err) {
      throw new ProtocolError('E_VALIDATION', err instanceof Error ? err.message : 'failed to canonicalize import payload')
    }
    const byteLength = Buffer.byteLength(canonicalEnvelope, 'utf8')
    const maxBytes = Math.min(contract.maxPayloadBytes, MAX_PLUGIN_MIGRATION_BYTES)
    if (byteLength > maxBytes) {
      throw new ProtocolError(
        'E_PAYLOAD_TOO_LARGE',
        `migration import payload for "${pluginId}" exceeds ${maxBytes} byte cap (${byteLength} bytes)`,
        { pluginId, byteLength, maxBytes },
      )
    }
    const computed = createHash('sha256').update(canonicalEnvelope, 'utf8').digest('hex')
    const provided = typeof bundle.checksumSha256 === 'string' ? bundle.checksumSha256.toLowerCase() : ''
    if (
      provided.length !== computed.length
      || !timingSafeEqual(Buffer.from(computed, 'utf8'), Buffer.from(provided, 'utf8'))
    ) {
      throw new ProtocolError('E_VALIDATION', 'migration bundle checksumSha256 mismatch (bundle corrupted or tampered)', {
        pluginId,
      })
    }

    const allowSensitive = input.allowSensitive === true
    if (bundle.includeSensitive && !allowSensitive) {
      throw new ProtocolError(
        'E_FORBIDDEN',
        'bundle contains sensitive/sealed data; pass allowSensitive: true explicitly to import',
        { pluginId, includeSensitive: true },
      )
    }

    const missingDependencies = contract.dependsOn.filter((depId) => !this.plugins.isInstalled(depId))
    const mode: PluginMigrationImportMode = input.mode ?? 'merge'
    const dryRun = input.dryRun === true

    if (this.inFlightMutations.has(pluginId)) {
      throw new ProtocolError('E_CONFLICT', `another migration operation is already in flight for plugin "${pluginId}"`, {
        pluginId,
      })
    }
    this.inFlightMutations.add(pluginId)

    let res: { imported: Record<string, number>; skipped?: Record<string, number>; postCommit?: () => Promise<void> | void }
    const builtin = this.plugins.getBuiltinRegistration(pluginId)
    let succeeded = false
    try {
      if (builtin?.migrationHandlers) {
        await builtin.migrationHandlers.onBeforeImport?.({ mode, dryRun })
        try {
          res = await this.db.tx(async (tx) => {
            await tx.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [PLUGIN_MIGRATION_LOCK_NS, pluginId])
            return builtin.migrationHandlers!.import({
              schemaVersion: bundle.schemaVersion,
              mode,
              allowSensitive,
              dryRun,
              payload: cleanPayload,
              tx,
            })
          })
          succeeded = true
          if (res.postCommit) {
            await Promise.resolve(res.postCommit()).catch(() => undefined)
          }
        } finally {
          await Promise.resolve(builtin.migrationHandlers.onAfterImport?.({ mode, dryRun, succeeded })).catch(() => undefined)
        }
      } else if (rec.runtimeKind === 'out-of-proc-sidecar' && (this.sidecars ?? this.plugins.sidecars)) {
        const sidecars = (this.sidecars ?? this.plugins.sidecars)!
        const verifiedCtx = freezeVerifiedContext({ callerActor: 'kernel' })
        const out = await sidecars.callMethod(pluginId, contract.importMethod, {
          schemaVersion: bundle.schemaVersion,
          mode,
          allowSensitive,
          dryRun,
          payload: cleanPayload,
          _verifiedContext: verifiedCtx,
        })
        const obj = (out && typeof out === 'object' && !Array.isArray(out) ? out : {}) as Record<string, unknown>
        res = {
          imported: (obj['imported'] && typeof obj['imported'] === 'object' && !Array.isArray(obj['imported'])
            ? obj['imported']
            : {}) as Record<string, number>,
          ...(obj['skipped'] && typeof obj['skipped'] === 'object' && !Array.isArray(obj['skipped'])
            ? { skipped: obj['skipped'] as Record<string, number> }
            : {}),
        }
      } else {
        throw new ProtocolError('E_UNSUPPORTED_METHOD', `plugin "${pluginId}" has no migration import handler`, { pluginId })
      }
    } finally {
      this.inFlightMutations.delete(pluginId)
    }

    return {
      ok: true,
      pluginId: rec.pluginId,
      method: contract.importMethod,
      mode,
      dryRun,
      imported: res.imported,
      ...(res.skipped ? { skipped: res.skipped } : {}),
      ...(missingDependencies.length > 0 ? { missingDependencies } : {}),
    }
  }

  async fullResyncPlugin(
    pluginId: string,
    opts: {
      reason?: string | undefined
      resetExpiredCursor?: boolean | undefined
      sessionPrivacy?: 'normal' | 'private' | 'sensitive' | undefined
    } = {},
  ): Promise<PluginMigrationResyncResult> {
    const { rec, contract } = this.resolveContract(pluginId)
    if (!rec.installed || !rec.enabled) {
      throw new ProtocolError('E_PLUGIN_DISABLED', `plugin "${pluginId}" must be installed and enabled to resync`, {
        pluginId,
      })
    }
    if (opts.sessionPrivacy === 'sensitive' && rec.trustTier !== 'official') {
      throw new ProtocolError('E_FORBIDDEN', `non-official plugin "${pluginId}" full-resync blocked in sensitive session`, {
        pluginId,
        sessionPrivacy: 'sensitive',
      })
    }
    if (!contract.fullResyncMethod) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', `plugin "${pluginId}" does not declare migration.fullResyncMethod`, {
        pluginId,
      })
    }
    if (this.inFlightMutations.has(pluginId)) {
      throw new ProtocolError('E_CONFLICT', `another migration operation is already in flight for plugin "${pluginId}"`, {
        pluginId,
      })
    }
    this.inFlightMutations.add(pluginId)

    try {
      // Snapshot the current Outbox head BEFORE running fullResync so:
      //  1) If fullResync fails, expired cursors remain expired (never prematurely marked active).
      //  2) Events emitted concurrently during fullResync are NOT skipped when advancing cursors.
      let preResyncHeadId = 0
      if (opts.resetExpiredCursor !== false && this.outbox) {
        const maxRow = (await this.db.query<{ max_id: number | null }>(`SELECT MAX(id) AS max_id FROM kernel_events`)).rows[0]
        preResyncHeadId = maxRow?.max_id !== null && maxRow?.max_id !== undefined ? Number(maxRow.max_id) : 0
      }

      let resynced: Record<string, number> | undefined
      const builtin = this.plugins.getBuiltinRegistration(pluginId)
      if (builtin?.migrationHandlers?.fullResync) {
        const out = await builtin.migrationHandlers.fullResync({
          ...(opts.reason ? { reason: opts.reason } : {}),
        })
        resynced = out.resynced
      } else if (rec.runtimeKind === 'out-of-proc-sidecar' && (this.sidecars ?? this.plugins.sidecars)) {
        const sidecars = (this.sidecars ?? this.plugins.sidecars)!
        const verifiedCtx = freezeVerifiedContext({ callerActor: 'kernel' })
        const out = await sidecars.callMethod(pluginId, contract.fullResyncMethod, {
          ...(opts.reason ? { reason: opts.reason } : {}),
          _verifiedContext: verifiedCtx,
        })
        const obj = (out && typeof out === 'object' && !Array.isArray(out) ? out : {}) as Record<string, unknown>
        if (obj['resynced'] && typeof obj['resynced'] === 'object' && !Array.isArray(obj['resynced'])) {
          resynced = obj['resynced'] as Record<string, number>
        }
      } else {
        throw new ProtocolError('E_UNSUPPORTED_METHOD', `plugin "${pluginId}" has no fullResync handler`, { pluginId })
      }

      let cursorsReset = 0
      if (opts.resetExpiredCursor !== false && this.outbox) {
        const escId = escapeSqlLike(rec.pluginId)
        const escSlug = escapeSqlLike(rec.slug)
        const expiredRows = (await this.db.query<{ consumer_id: string }>(
          `SELECT consumer_id FROM plugin_event_cursors
            WHERE status = 'expired'
              AND (
                consumer_id = $1
                OR consumer_id LIKE $2 ESCAPE '\\'
                OR consumer_id LIKE $3 ESCAPE '\\'
                OR consumer_id LIKE $4 ESCAPE '\\'
              )`,
          [rec.pluginId, `${escId}.%`, `${escId}:%`, `${escSlug}.%`],
        )).rows
        for (const r of expiredRows) {
          await this.outbox.resetExpiredCursor(r.consumer_id, this.now(), preResyncHeadId)
          cursorsReset++
        }
      }

      return {
        ok: true,
        pluginId: rec.pluginId,
        method: contract.fullResyncMethod,
        cursorsReset,
        ...(resynced ? { resynced } : {}),
      }
    } finally {
      this.inFlightMutations.delete(pluginId)
    }
  }
}
