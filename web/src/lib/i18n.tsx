import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Lang } from '../data/types'

// Every file in src/i18n/<lang>/*.ts default-exports a flat Record<string,string>.
// zh is eager: it is the fallback dictionary for every lookup and the primary UI language. en (~440 KB of source) is
// loaded on demand so it stays out of the entry chunk; `main.tsx` awaits `ensureLang()` before the first render when
// the initial language is en, and `I18nProvider` keeps showing the previous language until a switched-to one loads,
// so raw keys never flash. (Test harnesses may substitute either glob with an eager object map; both shapes work.)
type DictModule = Record<string, string>
type GlobEntry = DictModule | (() => Promise<DictModule>)
const zhFiles = import.meta.glob('../i18n/zh/*.ts', { eager: true, import: 'default' }) as Record<string, GlobEntry>
const enFiles = import.meta.glob('../i18n/en/*.ts', { import: 'default' }) as Record<string, GlobEntry>

const files: Record<Lang, Record<string, GlobEntry>> = { zh: zhFiles, en: enFiles }
const dict: Partial<Record<Lang, Record<string, string>>> = {}
const pending: Partial<Record<Lang, Promise<void>>> = {}

const isEager = (m: Record<string, GlobEntry>) => Object.values(m).every((v) => typeof v !== 'function')
const merge = (mods: DictModule[]) => Object.assign({}, ...mods) as Record<string, string>
for (const l of ['zh', 'en'] as const) if (isEager(files[l])) dict[l] = merge(Object.values(files[l]) as DictModule[])

export const isLangLoaded = (lang: Lang): boolean => dict[lang] !== undefined

/** Load a language dictionary (no-op when already loaded). Safe to call repeatedly and concurrently. */
export function ensureLang(lang: Lang): Promise<void> {
  if (dict[lang]) return Promise.resolve()
  return (pending[lang] ??= Promise.all(
    Object.values(files[lang]).map((v) => (typeof v === 'function' ? v() : Promise.resolve(v))),
  ).then((mods) => { dict[lang] = merge(mods) }).catch((e: unknown) => { delete pending[lang]; throw e }))
}

export type TFn = (key: string, params?: Record<string, string | number>) => string

export function translate(lang: Lang, key: string, params?: Record<string, string | number>): string {
  let s = dict[lang]?.[key] ?? dict.zh?.[key] ?? key
  if (params) for (const [k, v] of Object.entries(params)) s = s.split(`{${k}}`).join(String(v))
  return s
}

const Ctx = createContext<{ lang: Lang; t: TFn }>({ lang: 'zh', t: (k) => k })
export function I18nProvider({ lang, children }: { lang: Lang; children: ReactNode }) {
  // The language actually rendered: stays on the previous loaded language while a newly selected one loads.
  const [shown, setShown] = useState<Lang>(() => (isLangLoaded(lang) ? lang : 'zh'))
  useEffect(() => {
    if (isLangLoaded(lang)) { setShown(lang); return }
    let live = true
    ensureLang(lang).then(() => { if (live) setShown(lang) }, () => { /* keep the loaded language on failure */ })
    return () => { live = false }
  }, [lang])
  const effective = isLangLoaded(lang) ? lang : shown
  const value = useMemo(() => ({ lang: effective, t: ((k, p) => translate(effective, k, p)) as TFn }), [effective])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
export const useT = () => useContext(Ctx).t
export const useLang = () => useContext(Ctx).lang
