// Page registry: the component per page id + chunk prefetch.
//
// Lives outside App.tsx so the shell can prefetch a page on nav hover without importing App (App imports the shell).
// Each page directory default-exports a component: ({ param, go }) => JSX.
//
// Why not `React.lazy` per page: with lazy, the *first* activation of a kept-alive slot renders the Suspense fallback and
// waits for React's retry pass — measured at ~300 ms per page in e2e/perf-browser-qa.mjs even when the chunk was already
// in memory. Here the module registry is the source of truth: a page renders synchronously in the same frame as the
// click once its chunk is loaded (chunks are preloaded right after the first paint), and the calm cold placeholder is
// only used during the brief window before that. The host component identity is stable per page, so React never
// remounts a slot (state survives) — no lazy/real component identity switch either.
import { createElement, useEffect, useState, type ComponentType } from 'react'
import { PAGES, type GoOptions, type PageId } from './router'

export interface PageProps { param?: string; query?: string; go: (p: PageId, param?: string, opts?: GoOptions) => void }

// Vite turns this into one dynamic chunk per page; `key` is the page id.
const modules = import.meta.glob('../pages/*/index.tsx') as Record<string, () => Promise<{ default: ComponentType<PageProps> }>>
const keyOf = (id: PageId) => `../pages/${id}/index.tsx`

const resolved: Partial<Record<PageId, ComponentType<PageProps>>> = {}
const hosts: Partial<Record<PageId, ComponentType<PageProps>>> = {}
const pending = new Map<PageId, Promise<void>>()
const listeners = new Map<PageId, Set<() => void>>()

function notify(id: PageId): void {
  const set = listeners.get(id)
  if (set) for (const cb of [...set]) cb()
}

/** Download (or re-use) one page chunk and keep its component in memory. Idempotent; a failed attempt is retried by
 *  the next caller (and by the next mount). */
function ensure(id: PageId): Promise<void> {
  const running = pending.get(id)
  if (running) return running
  const imp = modules[keyOf(id)]
  if (!imp) return Promise.resolve()
  const p = imp()
    .then((m) => { resolved[id] = m.default; notify(id) })
    .catch(() => { /* a failed prefetch must not poison the page: the next mount retries */ })
    .finally(() => { pending.delete(id) })
  pending.set(id, p)
  return p
}

/** Start downloading the page's chunk now (idempotent). */
export function prefetchPage(id: PageId): void { void ensure(id) }

/** Every routable page, in nav order — the full prefetch set. */
export const ALL_PAGES: PageId[] = [...PAGES]

/** Compile-time view of what will be prefetched (docs and tests may read it). */
export const PREFETCH_ORDER: PageId[] = ALL_PAGES

/**
 * Fetch every page chunk concurrently. Called right after the first paint (and again from an idle callback as a
 * low-end fallback). Concurrent on purpose: the chunks are small, and a serial chain would leave the last pages cold.
 */
export function preloadAllPages(): void {
  for (const id of ALL_PAGES) void ensure(id)
}

/**
 * Stable component for a page. Renders the real page synchronously when its module is in memory (the normal case after
 * the preloader ran), otherwise the app's calm cold placeholder while it loads — never a skeleton theatre and never a
 * Suspense retry hop.
 */
export function loadPage(id: PageId): ComponentType<PageProps> {
  const host = (props: PageProps) => {
    const [ready, setReady] = useState(() => resolved[id] !== undefined)
    useEffect(() => {
      if (resolved[id]) { setReady(true); return }
      let alive = true
      const cb = () => { if (alive) setReady(true) }
      let set = listeners.get(id)
      if (!set) { set = new Set(); listeners.set(id, set) }
      set.add(cb)
      void ensure(id)
      return () => { alive = false; set.delete(cb) }
    }, [])
    const Page = resolved[id]
    return Page ? createElement(Page, props) : createElement('div', { className: 'page page-cold', 'aria-busy': true })
  }
  return (hosts[id] ??= host)
}
