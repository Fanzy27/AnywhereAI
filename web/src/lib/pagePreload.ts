// Page registry: the lazy component per page id + chunk prefetch.
//
// Lives outside App.tsx so the shell can prefetch a page on nav hover without importing App (App imports the shell).
// Each page directory default-exports a component: ({ param, go }) => JSX.
import { lazy, type ComponentType } from 'react'
import type { PageId } from './router'

export interface PageProps { param?: string; go: (p: PageId, param?: string) => void }

// Vite turns this into one dynamic chunk per page; `key` is the page id.
const modules = import.meta.glob('../pages/*/index.tsx') as Record<string, () => Promise<{ default: ComponentType<PageProps> }>>
const keyOf = (id: PageId) => `../pages/${id}/index.tsx`
const comps: Partial<Record<PageId, ComponentType<PageProps>>> = {}
const pending = new Map<PageId, Promise<unknown>>()

const fallback = () => Promise.resolve({ default: (() => null) as unknown as ComponentType<PageProps> })

/** The lazy component for a page (stable identity, so React never remounts a keep-alive slot). */
export const loadPage = (id: PageId): ComponentType<PageProps> => (comps[id] ??= lazy(modules[keyOf(id)] ?? fallback))

/** Start downloading the page's chunk now (idempotent; the module map itself caches). */
export function prefetchPage(id: PageId): void {
  const imp = modules[keyOf(id)]
  if (!imp || pending.has(id)) return
  pending.set(id, imp().catch(() => { pending.delete(id) }))   // a failed prefetch must not poison the real load
}

/** Prefetch several pages when the machine is idle (called once by the app, after first paint). */
export const PREFETCH_ORDER: PageId[] = ['inbox', 'chat', 'calendar', 'docs', 'today', 'console', 'settings']
