/**
 * Clean human-readable two-line display formatter for information sources.
 * Splits legacy middle-dot titles (e.g. "Gmail / 邮箱 · alice@example.com") into
 * a crisp primary title and secondary subtitle without repeating account identifiers.
 */
import type { InfoSource, SourceKind } from '../../lib/api/sources'

export interface SourceDisplayParts {
  title: string
  subtitle: string
}

const OPAQUE_PAREN = /\s*[（(]\s*o[A-Za-z0-9_-]{11,}\s*[)）]/g
const MIDDLE_DOT_RE = /\s*[·•]\s*/

function stripOpaqueLabel(label: string | null | undefined): string {
  if (!label) return ''
  const cleaned = label.replace(OPAQUE_PAREN, '').trim()
  return cleaned || label
}

function cleanPlatformTitle(rawTitle: string, source: Pick<InfoSource, 'kind' | 'provider' | 'connectorConfig'>, lang: 'zh' | 'en'): string {
  const trimmed = rawTitle.trim()
  if (!trimmed) return trimmed

  // Normalize legacy bilingual slash labels such as "Gmail / 邮箱" or "飞书 / Lark"
  if (/^gmail\s*\/\s*(邮箱|email)$/i.test(trimmed)) {
    const user = typeof source.connectorConfig?.username === 'string' ? source.connectorConfig.username : ''
    const host = typeof source.connectorConfig?.host === 'string' ? source.connectorConfig.host : ''
    if (source.provider === 'gmail_oauth' || /@gmail\.com$/i.test(user) || /gmail\.com$/i.test(host)) {
      return 'Gmail'
    }
    return lang === 'zh' ? '邮箱' : 'Email'
  }
  if (/^(飞书|feishu)\s*\/\s*lark$/i.test(trimmed)) {
    if (source.connectorConfig?.region === 'lark') return 'Lark'
    return lang === 'zh' ? '飞书' : 'Feishu'
  }
  if (/^outlook\s*\/\s*m365$/i.test(trimmed)) {
    return 'Outlook'
  }
  if (/^(通用接口\s*\/\s*外部桥|generic api\s*\/\s*bridge)$/i.test(trimmed)) {
    return lang === 'zh' ? '通用接口' : 'Generic API'
  }
  return trimmed
}

export function cleanKindTitle(kind: SourceKind, fallbackLabel: string, lang: 'zh' | 'en'): string {
  return cleanPlatformTitle(fallbackLabel, { kind }, lang)
}

export function splitSourceDisplay(
  source: Pick<InfoSource, 'kind' | 'name' | 'accountLabel' | 'provider' | 'connectorConfig'>,
  kindFallback: string,
  lang: 'zh' | 'en',
): SourceDisplayParts {
  const rawName = stripOpaqueLabel(source.name).trim()
  const rawAccount = stripOpaqueLabel(source.accountLabel).trim()
  const configUser =
    typeof source.connectorConfig?.username === 'string'
      ? source.connectorConfig.username.trim()
      : ''

  let title = rawName
  let embeddedSub = ''

  if (MIDDLE_DOT_RE.test(rawName)) {
    const segments = rawName
      .split(MIDDLE_DOT_RE)
      .map((s) => s.trim())
      .filter(Boolean)
    if (segments.length >= 2) {
      title = segments[0]!
      embeddedSub = segments.slice(1).join(' ')
    } else if (segments.length === 1) {
      title = segments[0]!
    }
  }

  const normalizedTitle = cleanPlatformTitle(title || kindFallback, source, lang)
  const candidateSub = rawAccount || embeddedSub || configUser
  const cleanSub = candidateSub.replace(MIDDLE_DOT_RE, ' ').trim()

  const subtitle =
    cleanSub && cleanSub.toLowerCase() !== normalizedTitle.toLowerCase()
      ? cleanSub
      : ''

  return {
    title: normalizedTitle || kindFallback,
    subtitle,
  }
}
