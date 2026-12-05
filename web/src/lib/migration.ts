/**
 * Pure helpers for Local → Remote Server migration inspection, default strategy selection,
 * and post-migration summary formatting. Own work.
 */
import type {
  HubDataSummary,
  MigrationCategories,
  MigrationInspectionResult,
  MigrationPlan,
  MigrationReport,
  SetupBridge,
} from './setup'
import { setupValue } from './setup'
import type { HubConfig } from './api'

export const ALL_MIGRATION_CATEGORIES: MigrationCategories = {
  docs: true,
  projects: true,
  tasks: true,
  sources: true,
  rules: true,
  watchers: true,
  reminders: true,
  mcp: true,
  settings: true,
}

export function shouldPromptMigration(inspection: MigrationInspectionResult | null | undefined): boolean {
  return Boolean(inspection?.needsChoice)
}

export function defaultMigrationPlanFor(inspection: MigrationInspectionResult): MigrationPlan {
  if (inspection.scenario === 'local_only') {
    return {
      strategy: 'merge',
      docConflictPolicy: 'keep_both',
      chiefPolicy: 'keep_server_handoff',
      modelPolicy: 'if_unconfigured',
      categories: { ...ALL_MIGRATION_CATEGORIES },
      archiveRemoteOnlyDocsOnOverride: true,
      createBackup: true,
    }
  }
  return {
    strategy: 'server_only',
    docConflictPolicy: 'keep_both',
    chiefPolicy: 'keep_server_handoff',
    modelPolicy: inspection.remoteSummary.chief.modelConfigured ? 'keep_server' : 'if_unconfigured',
    categories: { ...ALL_MIGRATION_CATEGORIES },
    archiveRemoteOnlyDocsOnOverride: true,
    createBackup: true,
  }
}

export function totalStructuredCount(summary: HubDataSummary): number {
  const s = summary.structured
  return s.projects + s.tasks + s.sources + s.rules + s.watchers + s.reminders + s.mcpServers
}

export function formatMigrationReportToast(
  t: (key: string, params?: Record<string, string | number>) => string,
  report: MigrationReport | null | undefined,
): string {
  if (!report || report.strategy === 'server_only') {
    return t('live.server.join.ok')
  }
  const docsMoved = report.docs.imported + report.docs.updated + report.docs.merged
  const conflictCount = report.docs.conflictCopies.length
  const structuredMoved =
    report.structured.projectsImported
    + report.structured.tasksImported
    + report.structured.sourcesImported
    + report.structured.rulesImported
    + report.structured.watchersImported
    + report.structured.remindersImported
    + report.structured.mcpImported
  if (report.chief.wakeEnqueued) {
    return t('migration.done.toastHandoff', {
      docs: docsMoved,
      conflicts: conflictCount,
      items: structuredMoved,
    })
  }
  return t('migration.done.toastMerged', {
    docs: docsMoved,
    conflicts: conflictCount,
    items: structuredMoved,
  })
}

export type RemoteConnectStartOutcome =
  | { kind: 'connected'; hub: HubConfig; deviceId?: string; report?: MigrationReport | null }
  | { kind: 'needs_choice'; inspection: MigrationInspectionResult }

/**
 * Shared Desktop pre-flight connector:
 * - When `bridge.inspectMigration` is available, inspects Local vs Remote data BEFORE cutting over.
 * - If local has no user data (`needsChoice === false`), completes the switch immediately with zero extra modal.
 * - If local has user data (`needsChoice === true`), returns `{ kind: 'needs_choice', inspection }` so the caller
 *   can show `MigrationConflictModal` without having consumed or wasted the connection code twice.
 * - Falls back cleanly to legacy `joinRemote` / `connectRemote` when `inspectMigration` is absent.
 */
export async function beginDesktopRemoteConnect(
  bridge: SetupBridge,
  input: {
    url: string
    code?: string
    clientToken?: string
    pairingCode?: string
    deviceName?: string
    allowInsecureHttp?: boolean
  },
): Promise<RemoteConnectStartOutcome> {
  if (bridge.inspectMigration && bridge.completeRemoteSwitch) {
    const inspection = await setupValue(bridge.inspectMigration(input))
    if (shouldPromptMigration(inspection)) {
      return { kind: 'needs_choice', inspection }
    }
    const done = await setupValue(
      bridge.completeRemoteSwitch({
        pendingJoinId: inspection.pendingJoinId,
        plan: {
          strategy: 'server_only',
          docConflictPolicy: 'keep_both',
          chiefPolicy: 'discard_local',
          modelPolicy: 'if_unconfigured',
        },
      }),
    )
    return {
      kind: 'connected',
      hub: done.hub,
      ...(done.deviceId ? { deviceId: done.deviceId } : {}),
      ...(done.report !== undefined ? { report: done.report } : {}),
    }
  }

  if (input.code && bridge.joinRemote) {
    const r = await setupValue(
      bridge.joinRemote({
        url: input.url,
        code: input.code,
        ...(input.deviceName ? { deviceName: input.deviceName } : {}),
        ...(input.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
      }),
    )
    return { kind: 'connected', hub: r.hub, deviceId: r.deviceId }
  }

  if (input.clientToken && bridge.connectRemote) {
    const r = await setupValue(
      bridge.connectRemote({
        url: input.url,
        clientToken: input.clientToken,
        ...(input.pairingCode ? { pairingCode: input.pairingCode } : {}),
        ...(input.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
      }),
    )
    return { kind: 'connected', hub: r.hub, ...(r.deviceId ? { deviceId: r.deviceId } : {}) }
  }

  throw new Error('E_DESKTOP_REQUIRED')
}
