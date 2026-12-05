import type { Lang } from '../data/types'
import { getPrefs } from '../pages/settings/prefs'

const CHINESE_PRIMARY_SUBTAGS = new Set(['zh', 'yue', 'cmn', 'wuu', 'nan', 'hak'])
const GREATER_CHINA_REGIONS = new Set(['cn', 'hk', 'mo', 'tw'])

const normalizeTag = (raw: string): string => raw.trim().toLowerCase().replace(/_/g, '-')

const extractRegionSubtag = (parts: readonly string[]): string | null => {
  for (let i = 1; i < parts.length; i += 1) {
    const seg = parts[i]!
    if (/^[a-z]{2}$/.test(seg)) return seg
  }
  return null
}

/**
 * Classify a BCP-47 locale tag into a directly supported UI language (`'zh' | 'en'`),
 * or `null` when the tag's primary language is neither Chinese nor English.
 *
 * All Chinese variants across Mainland China, Hong Kong, Macao, Taiwan, Singapore,
 * Simplified/Traditional scripts, and Cantonese (`zh-*`, `yue-*`, etc.) map to `'zh'`.
 * English locales (`en`, `en-US`, `en-HK`, `en-CN`, ...) map to `'en'` so explicit
 * system language preference always wins over region.
 */
export function classifyLocaleTag(rawTag: string): Lang | null {
  if (typeof rawTag !== 'string') return null
  const norm = normalizeTag(rawTag)
  if (!norm) return null
  const primary = norm.split('-')[0]
  if (!primary) return null
  if (CHINESE_PRIMARY_SUBTAGS.has(primary)) return 'zh'
  if (primary === 'en') return 'en'
  return null
}

export interface SystemLocaleInput {
  /** OS-level preferred languages (e.g., Electron `app.getPreferredSystemLanguages()`). */
  systemLocales?: readonly string[]
  /** Browser/WebView `navigator.languages`. */
  languages?: readonly string[]
  /** Browser/WebView `navigator.language`. */
  language?: string
  /** Fallback locale from `Intl.DateTimeFormat().resolvedOptions().locale`. */
  intlLocale?: string
  /** Fallback when no locale tag can be read at all. */
  fallbackLang?: Lang
}

function safeIntlLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || ''
  } catch {
    return ''
  }
}

function collectSystemCandidates(input?: SystemLocaleInput): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (tag: unknown) => {
    if (typeof tag !== 'string') return
    const trimmed = tag.trim()
    if (!trimmed) return
    const key = normalizeTag(trimmed)
    if (seen.has(key)) return
    seen.add(key)
    out.push(trimmed)
  }

  const hasExplicitLocales = Boolean(
    input && (
      'systemLocales' in input
      || 'languages' in input
      || 'language' in input
      || 'intlLocale' in input
    ),
  )

  if (hasExplicitLocales && input) {
    if (Array.isArray(input.systemLocales)) input.systemLocales.forEach(push)
    if (Array.isArray(input.languages)) input.languages.forEach(push)
    push(input.language)
    push(input.intlLocale)
    return out
  }

  try {
    const nativeLocales = typeof window !== 'undefined' ? window.aaPreferences?.systemLocales?.() : undefined
    if (Array.isArray(nativeLocales)) nativeLocales.forEach(push)
  } catch { /* preload unavailable */ }

  try {
    if (typeof navigator !== 'undefined') {
      if (Array.isArray(navigator.languages)) navigator.languages.forEach(push)
      push(navigator.language)
    }
  } catch { /* navigator unavailable */ }

  push(safeIntlLocale())
  return out
}

/**
 * Pure offline system-language detection (no network / IP lookup).
 * Walks the OS/browser preferred language list in order:
 * 1. First directly supported language (`zh` / `en`) wins — system language takes priority.
 * 2. If no preferred language is Chinese or English, maps Greater China region subtags
 *    (`CN / HK / MO / TW`) to `'zh'` and other regions to `'en'`.
 */
export function detectSystemLang(input?: SystemLocaleInput): Lang {
  const candidates = collectSystemCandidates(input)
  for (const tag of candidates) {
    const matched = classifyLocaleTag(tag)
    if (matched) return matched
  }
  for (const tag of candidates) {
    const region = extractRegionSubtag(normalizeTag(tag).split('-'))
    if (region && GREATER_CHINA_REGIONS.has(region)) return 'zh'
  }
  return input?.fallbackLang ?? 'en'
}

export interface InitialLangInput extends SystemLocaleInput {
  search?: string
  prefLang?: Lang | undefined
  savedLang?: string | null
}

/**
 * Unified initial UI language resolution used by both `main.tsx` and `store.tsx`.
 * Precedence: URL `?lang=` > persisted `prefs.lang` > legacy `localStorage['aa.lang']` > OS system language.
 */
export function resolveInitialLang(input?: InitialLangInput): Lang {
  try {
    const search = input?.search !== undefined
      ? input.search
      : (typeof window !== 'undefined' ? window.location.search : '')
    if (search) {
      const q = new URLSearchParams(search).get('lang')
      if (q === 'en' || q === 'zh') return q
    }
  } catch { /* search unavailable */ }

  try {
    const pref = input && 'prefLang' in input ? input.prefLang : getPrefs().lang
    if (pref === 'en' || pref === 'zh') return pref
  } catch { /* prefs unavailable */ }

  try {
    const saved = input && 'savedLang' in input
      ? input.savedLang
      : (typeof localStorage !== 'undefined' ? localStorage.getItem('aa.lang') : null)
    if (saved === 'en' || saved === 'zh') return saved
  } catch { /* storage unavailable */ }

  return detectSystemLang(input)
}
