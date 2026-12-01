/**
 * One place that turns a session's permission into user-visible text, so the session list, session header,
 * approval cards, dispatch form and settings never disagree with what the CLI actually runs.
 *
 * Rule: show the NATIVE mode the agent reported (`bypassPermissions`, `danger-full-access`, `auto`, …) whenever it is
 * known; the platform tier ("full access") is the secondary explanation. Unknown native ids are shown verbatim —
 * never mapped to a guessed tier — and flagged so the UI can warn.
 */
import {
  nativeModeForTier,
  permissionCatalogFor,
  tierForNativeMode,
  fullModeMechanism,
  type SessionPermissionTier,
} from '../../../../packages/protocol/src/permission-modes.ts'

export type PermissionView = {
  tier: SessionPermissionTier
  /** Native mode id the agent runs with (reported by the device, else the tier's documented default). */
  nativeMode: string | undefined
  /** True when the native mode came from the device report rather than the static table. */
  reported: boolean
  /** True when the reported id is not in the engine's documented catalog (safe fallback: show as-is + warn). */
  unknown: boolean
  /** `full` on an engine that cannot suppress prompts: the UI must say approval cards will still appear. */
  fullNotHonored: boolean
}

/**
 * Engine id for the permission table: the device-reported `runtime` (`claude`, `codex`, `dsh`, `antigravity`, …)
 * wins; otherwise infer from the agent name. ACP agents without a published table resolve to `acp`.
 */
export function permissionEngineOf(agent: { id?: string | undefined; runtime?: string | undefined; name?: string | undefined; kind?: string | undefined } | undefined): string | undefined {
  if (!agent) return undefined
  const rt = agent.runtime?.trim().toLowerCase()
  if (rt && rt !== 'acp') {
    if (rt.startsWith('acp:')) return rt.slice(4) || 'acp'
    return rt === 'claude-code' ? 'claude' : rt
  }
  const idTail = (agent.id ?? '').split(':').pop()?.trim().toLowerCase() ?? ''
  const name = (agent.name ?? '').toLowerCase()
  if (idTail === 'antigravity' || idTail === 'acp-antigravity' || name.includes('antigravity') || /\bagy\b/.test(name) || name.includes('反重力')) return 'antigravity'
  if (idTail === 'cursor' || idTail === 'acp-cursor' || name.includes('cursor')) return 'cursor'
  if (idTail === 'codebuddy' || idTail === 'acp-codebuddy' || name.includes('codebuddy')) return 'codebuddy'
  if (idTail === 'gemini' || idTail === 'acp-gemini' || name.includes('gemini')) return 'gemini'
  if (idTail === 'kimi' || idTail === 'acp-kimi' || /\bkimi\b/.test(name)) return 'kimi'
  if (idTail === 'qwen-code' || idTail === 'acp-qwen-code' || name.includes('qwen')) return 'qwen-code'
  if (idTail === 'goose' || idTail === 'acp-goose' || /\bgoose\b/.test(name)) return 'goose'
  if (idTail === 'hermes' || idTail === 'acp-hermes' || /\bhermes\b/.test(name)) return 'hermes'
  if (idTail === 'devin' || idTail === 'acp-devin' || /\bdevin\b/.test(name)) return 'devin'
  if (idTail === 'droid' || idTail === 'acp-droid' || /\bdroid\b/.test(name)) return 'droid'
  if (idTail === 'claude' || idTail === 'claude-code' || name.includes('claude')) return 'claude'
  if (idTail === 'codex' || name.includes('codex')) return 'codex'
  if (idTail === 'dsh' || name.includes('dsh') || agent.kind === 'super' || agent.kind === 'server-bot') return 'dsh'
  return rt || (agent.kind === 'cli' ? 'acp' : undefined)
}

export function permissionView(input: { engine: string | undefined; tier: SessionPermissionTier | undefined; modeId?: string | undefined; planMode?: boolean | undefined }): PermissionView {
  const tier = input.tier ?? 'write'
  const reportedId = input.planMode ? undefined : input.modeId
  const cat = permissionCatalogFor(input.engine)
  const known = reportedId !== undefined && cat !== undefined && cat.modes.some((m) => m.id === reportedId)
  const nativeMode = reportedId ?? nativeModeForTier(input.engine, tier)
  return {
    tier: (reportedId && tierForNativeMode(input.engine, reportedId)) || tier,
    nativeMode,
    reported: reportedId !== undefined,
    unknown: reportedId !== undefined && cat !== undefined && !known,
    fullNotHonored: tier === 'full' && fullModeMechanism(input.engine) === 'unsupported',
  }
}

/** "Full access · bypassPermissions" — tier label first for scanning, native id second for truth. */
export function permissionLabel(view: PermissionView, t: (k: string) => string): string {
  const tierText = t(`cx.perm.${view.tier}`)
  return view.nativeMode ? `${tierText} · ${view.nativeMode}` : tierText
}

/** Tooltip/description line: which native mode, and whether it was reported live or inferred from the table. */
export function permissionTitle(view: PermissionView, t: (k: string, v?: Record<string, string>) => string): string {
  if (!view.nativeMode) return t('cx.perm.native.none')
  if (view.unknown) return t('cx.perm.native.unknown', { mode: view.nativeMode })
  if (view.fullNotHonored) return t('cx.perm.native.fullNotHonored', { mode: view.nativeMode })
  return t(view.reported ? 'cx.perm.native.reported' : 'cx.perm.native.default', { mode: view.nativeMode })
}
