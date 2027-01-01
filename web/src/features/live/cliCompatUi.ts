import type { CliDiagnostic } from '../../data/types'

export interface CliCompatNoticeInput {
  compatStatus?: string | null | undefined
  compatWarning?: string | null | undefined
  upgradeHint?: string | null | undefined
  minVersionText?: string | null | undefined
}

export interface CliCompatNoticeParts {
  warningText?: string
  upgradeHint?: string
}

/** True only when the CLI version is actively incompatible (`too_old`) or upgrade-recommended (`outdated`). */
export function isCliCompatWarningStatus(status?: string | null): boolean {
  return status === 'too_old' || status === 'outdated'
}

/**
 * Resolve warning text & deduplicated upgrade hint for CLI compatibility notices.
 * Never leaks `upgradeHint` (or `compatWarning`) onto healthy `supported` / `unknown` CLIs,
 * and omits duplicate `upgradeHint` when `warningText` already embeds it.
 */
export function resolveCliCompatNotice(input: CliCompatNoticeInput): CliCompatNoticeParts | null {
  if (!isCliCompatWarningStatus(input.compatStatus)) return null
  const warningText = input.compatWarning?.trim() || input.minVersionText?.trim() || undefined
  const rawHint = input.upgradeHint?.trim() || undefined
  const upgradeHint = rawHint && !(warningText && warningText.includes(rawHint)) ? rawHint : undefined
  if (!warningText && !upgradeHint) return null
  return {
    ...(warningText ? { warningText } : {}),
    ...(upgradeHint ? { upgradeHint } : {}),
  }
}

/** Single-line tooltip text for `too_old` / `outdated` pills and rows (deduplicated). */
export function formatCliCompatTooltip(
  compatStatus?: string | null,
  compatWarning?: string | null,
  upgradeHint?: string | null,
): string | undefined {
  const parts = resolveCliCompatNotice({ compatStatus, compatWarning, upgradeHint })
  if (!parts) return undefined
  return [parts.warningText, parts.upgradeHint].filter(Boolean).join(' · ') || undefined
}

/** Plain-text summary of CLI diagnostics for accessible `title` tooltips. */
export function formatCliDiagnosticsSummary(diagnostics?: readonly CliDiagnostic[] | null): string | undefined {
  if (!diagnostics || diagnostics.length === 0) return undefined
  return diagnostics.map((d) => `${d.code}: ${d.message}`).join('\n')
}

/** True when a CLI binary was found on disk (or probed) and failed version probing for a non-missing reason. */
export function isProbeFailureStatus(probeStatus?: string | null): boolean {
  return probeStatus === 'timeout'
    || probeStatus === 'refused'
    || probeStatus === 'cwd_access_denied'
    || probeStatus === 'output_limit'
}

/** Map non-`ok`, non-`missing` `CliProbeStatus` values to bilingual i18n keys in `live.ts`. */
export function probeStatusLabelKey(probeStatus?: string | null): string | undefined {
  switch (probeStatus) {
    case 'timeout': return 'live.cliCompat.probeTimeout'
    case 'refused': return 'live.cliCompat.probeRefused'
    case 'cwd_access_denied': return 'live.cliCompat.probeCwdDenied'
    case 'output_limit': return 'live.cliCompat.probeOutputLimit'
    case 'unprobed': return 'live.cliCompat.probeUnprobed'
    default: return undefined
  }
}
