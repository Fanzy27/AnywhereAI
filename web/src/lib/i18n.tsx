import { createContext, useContext, useMemo, type ReactNode } from 'react'
import type { Lang } from '../data/types'

// Every file in src/i18n/<lang>/*.ts default-exports a flat Record<string,string>.
const zhFiles = import.meta.glob('../i18n/zh/*.ts', { eager: true, import: 'default' }) as Record<string, Record<string, string>>
const enFiles = import.meta.glob('../i18n/en/*.ts', { eager: true, import: 'default' }) as Record<string, Record<string, string>>
const merge = (files: Record<string, Record<string, string>>) => Object.assign({}, ...Object.values(files)) as Record<string, string>
const dict: Record<Lang, Record<string, string>> = { zh: merge(zhFiles), en: merge(enFiles) }

export type TFn = (key: string, params?: Record<string, string | number>) => string

export function translate(lang: Lang, key: string, params?: Record<string, string | number>): string {
  let s = dict[lang][key] ?? dict.zh[key] ?? key
  if (params) for (const [k, v] of Object.entries(params)) s = s.split(`{${k}}`).join(String(v))
  return s
}

const Ctx = createContext<{ lang: Lang; t: TFn }>({ lang: 'zh', t: (k) => k })
export function I18nProvider({ lang, children }: { lang: Lang; children: ReactNode }) {
  const value = useMemo(() => ({ lang, t: ((k, p) => translate(lang, k, p)) as TFn }), [lang])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
export const useT = () => useContext(Ctx).t
export const useLang = () => useContext(Ctx).lang
