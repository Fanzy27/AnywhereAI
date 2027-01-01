/**
 * Unified Outbox Signal & Trigger Dispatcher (`PluginEventDispatcher`).
 *
 * Bridges the durable `KernelOutboxService` (`kernel_events`) to:
 *  1. `core:rules-doc-change` — wires `docs.committed` metadata events to `Rules.fireDocChange()` + `ChiefWakes`.
 *  2. `core:bot-template-triggers` — routes curated public metadata-only events & plugin-emitted `<slug>:*` /
 *     `plugin:<id>:*` events to active `botTemplates[].triggers[kind='event']` instances (strictly honoring
 *     `events:subscribe` permissions, dropping `private`/`sensitive` session events, stamping `external_untrusted`
 *     taint + `<untrusted_data>` framing for non-official plugins, and enforcing cascade depth limits).
 *  3. Subscribed out-of-proc sidecar `events.onEvent` notifications (skipping self-emitted loops).
 *
 * Strictly domain-agnostic kernel module (zero plugin domain imports).
 */
import { CURATED_PUBLIC_EVENT_TOPICS, projectDirOf, type TaintLevel } from '@anywhereai/protocol'
import type { Db } from '../../db/pool.ts'
import type { Log } from '../../util/logger.ts'
import type { KernelOutboxEvent, KernelOutboxService } from '../outbox.ts'
import { wrapUntrustedData } from '../taint.ts'
import type { PluginManager } from './manager.ts'

export interface RulesDocChangeAdapter {
  fireDocChange(
    ev: { path: string; project?: string },
    ctx?: { at?: number; dedupeSuffix?: string },
  ): Promise<Array<{
    kind: 'custom_rule'
    text: string
    priority: number
    dedupeKey: string
    targetAgentId?: string | null
    payload: Record<string, unknown>
  }>>
}

export interface PluginEventDispatcherDeps {
  db: Db
  outbox: KernelOutboxService
  plugins: PluginManager
  rules?: RulesDocChangeAdapter | undefined
  enqueueWake: (input: {
    kind: string
    text: string
    priority?: number
    dedupeKey?: string
    hidden?: boolean
    payload?: Record<string, unknown>
    targetAgentId?: string | null
    taintLevel?: TaintLevel
    sourcePluginId?: string | null
    correlationId?: string | null
    cascadeDepth?: number
  }) => Promise<unknown>
  log?: Log | undefined
  now?: () => number
}

function topicMatchesPattern(topic: string, pattern: string): boolean {
  const cleanPat = pattern.trim()
  if (!cleanPat) return false
  if (cleanPat === topic) return true
  if (cleanPat.endsWith('*')) {
    return topic.startsWith(cleanPat.slice(0, -1))
  }
  return false
}

function pluginCanSubscribeTopic(
  plugin: { pluginId: string; trustTier: string; manifest: { slug: string; permissions?: readonly unknown[] } },
  eventType: string,
): boolean {
  // Own plugin-emitted namespace is always readable by the emitting plugin's own templates.
  if (eventType.startsWith(`plugin:${plugin.pluginId}:`) || eventType.startsWith(`${plugin.manifest.slug}:`)) {
    return true
  }
  const perms = plugin.manifest.permissions ?? []
  for (const p of perms) {
    if (typeof p === 'object' && p !== null && (p as { kind?: unknown }).kind === 'events:subscribe') {
      const topics = (p as { topics?: unknown }).topics
      if (Array.isArray(topics) && topics.some((pat) => typeof pat === 'string' && topicMatchesPattern(eventType, pat))) {
        return true
      }
    }
  }
  return false
}

function isDisclosableEvent(event: KernelOutboxEvent): boolean {
  const p = event.payload ?? {}
  if (p['privacy'] === 'private' || p['privacy'] === 'sensitive') return false
  if (p['sealed'] === true) return false
  const nested = p['data'] && typeof p['data'] === 'object' && !Array.isArray(p['data'])
    ? (p['data'] as Record<string, unknown>)
    : undefined
  if (nested) {
    if (nested['privacy'] === 'private' || nested['privacy'] === 'sensitive') return false
    if (nested['sealed'] === true) return false
  }
  return true
}

function isAllowedTriggerTopic(eventType: string): boolean {
  if ((CURATED_PUBLIC_EVENT_TOPICS as readonly string[]).includes(eventType)) return true
  if (eventType.startsWith('plugin:')) return true
  // Own-slug custom plugin topics (`<slug>:<topic>`) are permitted.
  return /^[a-z0-9][a-z0-9._-]{1,31}:[a-zA-Z0-9._-]+$/.test(eventType)
}

export class PluginEventDispatcher {
  private readonly db: Db
  private readonly outbox: KernelOutboxService
  private readonly plugins: PluginManager
  private readonly rules: RulesDocChangeAdapter | undefined
  private readonly enqueueWake: PluginEventDispatcherDeps['enqueueWake']
  private readonly log: Log | undefined
  private readonly now: () => number
  private unsubs: Array<() => void> = []

  constructor(deps: PluginEventDispatcherDeps) {
    this.db = deps.db
    this.outbox = deps.outbox
    this.plugins = deps.plugins
    this.rules = deps.rules
    this.enqueueWake = deps.enqueueWake
    this.log = deps.log
    this.now = deps.now ?? Date.now
  }

  /**
   * Initialize stateless dispatcher cursors cleanly on boot:
   *  - Fresh upgrades start at current `MAX(id)` so historical `kernel_events` are never replayed into Bot wakes.
   *  - Any `'expired'` cursor (e.g. after >7d downtime + outbox prune) is reset to current `MAX(id)` so dispatch stays alive.
   */
  async init(): Promise<void> {
    const consumerIds = [
      ...(this.rules ? ['core:rules-doc-change'] : []),
      'core:bot-template-triggers',
    ]
    const headRow = (await this.db.query<{ max_id: number | null }>(`SELECT MAX(id) AS max_id FROM kernel_events`).catch(() => ({ rows: [{ max_id: 0 }] }))).rows[0]
    const headId = headRow?.max_id !== null && headRow?.max_id !== undefined ? Number(headRow.max_id) : 0
    for (const cid of consumerIds) {
      const cur = await this.outbox.getCursor(cid).catch(() => null)
      if (!cur) {
        await this.outbox.ensureCursor(cid, headId, this.now()).catch(() => undefined)
      } else if (cur.status === 'expired') {
        await this.outbox.resetExpiredCursor(cid, this.now(), headId).catch(() => undefined)
      }
    }
  }

  start(): void {
    if (this.unsubs.length > 0) return

    if (this.rules) {
      this.unsubs.push(
        this.outbox.registerConsumer('core:rules-doc-change', ['docs.committed'], async (event) => {
          await this.handleDocsCommitted(event)
        }),
      )
    }

    this.unsubs.push(
      this.outbox.registerConsumer('core:bot-template-triggers', '*', async (event) => {
        await this.handleTemplateAndPluginEvent(event)
      }),
    )
  }

  stop(): void {
    for (const off of this.unsubs) off()
    this.unsubs = []
  }

  private async handleDocsCommitted(event: KernelOutboxEvent): Promise<void> {
    if (!this.rules) return
    const p = event.payload ?? {}
    const paths = Array.isArray(p['paths'])
      ? (p['paths'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '')
      : (typeof p['path'] === 'string' && p['path'].trim() !== '' ? [p['path'].trim()] : [])
    if (paths.length === 0) return
    const explicitProject = typeof p['projectId'] === 'string' && p['projectId'].trim() !== '' ? p['projectId'].trim() : undefined
    let cachedProjects: Array<{ id: string; slug: string; doc_path: string | null }> | undefined
    const resolveDocProject = async (docPath: string): Promise<string | undefined> => {
      if (explicitProject) return explicitProject
      if (!cachedProjects) {
        cachedProjects = (await this.db.query<{ id: string; slug: string; doc_path: string | null }>(
          `SELECT id, slug, doc_path FROM projects WHERE status <> 'archived' AND doc_path IS NOT NULL`,
        ).catch(() => ({ rows: [] as Array<{ id: string; slug: string; doc_path: string | null }> }))).rows
      }
      const norm = docPath.replace(/^\/+/, '').replace(/\.md$/i, '')
      let bestProject: string | undefined
      let bestLen = -1
      for (const proj of cachedProjects) {
        if (!proj.doc_path) continue
        const pNorm = proj.doc_path.replace(/^\/+/, '').replace(/\.md$/i, '')
        const pDir = projectDirOf(proj.doc_path)
        if (norm === pNorm && pNorm.length > bestLen) {
          bestLen = pNorm.length
          bestProject = proj.slug || proj.id
        } else if (pDir && (norm === pDir || norm.startsWith(`${pDir}/`)) && pDir.length > bestLen) {
          bestLen = pDir.length
          bestProject = proj.slug || proj.id
        }
      }
      if (bestProject) return bestProject
      return undefined
    }
    for (const docPath of paths) {
      const lower = docPath.toLowerCase()
      if (lower.startsWith('sealed/') || lower === 'sealed') continue
      const project = await resolveDocProject(docPath)
      const actions = await this.rules.fireDocChange(
        { path: docPath, ...(project ? { project } : {}) },
        { at: event.createdAt || this.now(), dedupeSuffix: `${docPath}:${String(event.id)}` },
      )
      for (const action of actions) {
        await this.enqueueWake({
          ...action,
          hidden: true,
          taintLevel: 'user_local',
          correlationId: `evt:${String(event.id)}`,
        }).catch((err: unknown) => {
          this.log?.warn({ eventId: event.id, docPath, err: err instanceof Error ? err.message : String(err) }, 'rules doc_change wake enqueue failed')
        })
      }
    }
  }

  private async handleTemplateAndPluginEvent(event: KernelOutboxEvent): Promise<void> {
    if (!isDisclosableEvent(event)) return
    if (!isAllowedTriggerTopic(event.eventType)) return

    const sourcePluginId = typeof event.payload['sourcePluginId'] === 'string'
      ? event.payload['sourcePluginId']
      : (event.aggregateKind === 'plugin' && event.aggregateId ? event.aggregateId : null)
    const nestedData = event.payload['data'] && typeof event.payload['data'] === 'object' && !Array.isArray(event.payload['data'])
      ? (event.payload['data'] as Record<string, unknown>)
      : undefined
    const eventProjectId = (typeof event.payload['projectId'] === 'string' && event.payload['projectId'].trim() !== ''
      ? event.payload['projectId'].trim()
      : (typeof nestedData?.['projectId'] === 'string' && nestedData['projectId'].trim() !== ''
        ? nestedData['projectId'].trim()
        : null))
    const sourcePluginRec = sourcePluginId ? this.plugins.getPlugin(sourcePluginId) : undefined
    const incomingTaint: TaintLevel =
      event.payload['taintLevel'] === 'external_untrusted'
        ? 'external_untrusted'
        : (sourcePluginId && sourcePluginRec?.trustTier !== 'official' ? 'external_untrusted' : 'trusted_metadata')

    const enabledPlugins = this.plugins.listPlugins({ includeUninstalled: false }).filter((r) => r.enabled)

    for (const rec of enabledPlugins) {
      if (!pluginCanSubscribeTopic(rec, event.eventType)) continue
      const isOfficial = rec.trustTier === 'official'

      // 1) Bot template `event` triggers -> durable `ChiefWakes`
      for (const tpl of rec.manifest.contributes?.botTemplates ?? []) {
        const matchingTriggers = (tpl.triggers ?? []).filter(
          (tr): tr is { kind: 'event'; eventName: string } =>
            tr.kind === 'event' && typeof tr.eventName === 'string' && topicMatchesPattern(event.eventType, tr.eventName),
        )
        if (matchingTriggers.length === 0) continue

        const templateId = `${rec.pluginId}:${tpl.key}`
        const activeBots = (await this.db.query<{ id: string; project_id: string | null }>(
          `SELECT id, project_id FROM bots WHERE template_id = $1 AND status = 'active' ORDER BY created_at ASC LIMIT 20`,
          [templateId],
        ).catch(() => ({ rows: [] as Array<{ id: string; project_id: string | null }> }))).rows
        if (activeBots.length === 0) continue

        const effectiveTaint: TaintLevel =
          !isOfficial || incomingTaint === 'external_untrusted'
            ? 'external_untrusted'
            : 'user_local'

        // Safe metadata-only JSON summary for the wake prompt (bounded to 4 KiB).
        const safePayloadJson = JSON.stringify(event.payload ?? {}).slice(0, 4_000)

        for (const bot of activeBots) {
          if (eventProjectId && bot.project_id && bot.project_id !== eventProjectId) continue
          const promptHeader = `[Event Trigger: ${event.eventType}]\n`
          const framedPayload = effectiveTaint === 'external_untrusted'
            ? wrapUntrustedData(safePayloadJson, { source: `event:${rec.pluginId}`, id: event.id, topic: event.eventType })
            : safePayloadJson
          await this.enqueueWake({
            kind: 'plugin_signal',
            targetAgentId: bot.id,
            dedupeKey: `tpltrigger:${bot.id}:${String(event.id)}`.slice(0, 180),
            text: `${promptHeader}${framedPayload}`.slice(0, 11_500),
            priority: isOfficial ? 68 : 60,
            hidden: true,
            payload: {
              eventId: event.id,
              eventType: event.eventType,
              templateId,
              sourcePluginId: sourcePluginId ?? rec.pluginId,
              taintLevel: effectiveTaint,
            },
            taintLevel: effectiveTaint,
            sourcePluginId: sourcePluginId ?? rec.pluginId,
            correlationId: `evt:${String(event.id)}`,
            cascadeDepth: 1,
          }).catch((err: unknown) => {
            this.log?.warn({ pluginId: rec.pluginId, botId: bot.id, eventId: event.id, err: err instanceof Error ? err.message : String(err) }, 'template event trigger wake failed')
          })
        }
      }

      // 2) Out-of-proc sidecar `events:subscribe` push (skip self-emitted loops!)
      if (
        rec.runtimeKind === 'out-of-proc-sidecar'
        && this.plugins.sidecars
        && sourcePluginId !== rec.pluginId
        && (rec.manifest.permissions ?? []).some(
          (p) => typeof p === 'object' && p !== null && p.kind === 'events:subscribe'
            && Array.isArray(p.topics) && p.topics.some((pat) => topicMatchesPattern(event.eventType, pat)),
        )
      ) {
        void this.plugins.sidecars.callMethod(rec.pluginId, 'events.onEvent', {
          id: event.id,
          eventType: event.eventType,
          topic: event.eventType,
          aggregateKind: event.aggregateKind,
          aggregateId: event.aggregateId,
          payload: event.payload,
          createdAt: event.createdAt,
        }).catch(() => undefined)
      }
    }
  }
}
