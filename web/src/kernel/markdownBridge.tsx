/**
 * Kernel Markdown rendering bridge (Inversion-of-Control seam for `anywhere.docs` plugin extraction).
 *
 * `features/*` (e.g. `BotInfoTab`, `DocQuickPreviewSheet`, `TodoDetailSheet`) depend ONLY on this
 * kernel interface — never directly on `pages/docs/markdown`. The docs module (or app entry root)
 * registers the full Docs Markdown renderer via `registerMarkdownRenderer` / `registerMarkdownRendererLoader`.
 * When no rich renderer is registered (e.g. Pure Microkernel Mode or isolated SSR tests), falls back
 * gracefully to a lightweight built-in plain-text Markdown view.
 */
import { useEffect, useState, type ComponentType } from 'react'
import type { TodoItem } from '../data/types'

export interface MdCtx {
  resolve: (target: string) => { path: string; title: string } | null
  open: (path: string) => void
  /** Read a loaded Vault document body (used by inline HTML / CSV embeds). */
  readDocBody?: (path: string) => string | undefined
  /** Document path currently rendered in Docs page, used to bind task lines and resolve relative images. */
  docPath?: string
  /** Open the TodoDetailSheet for a task item directly from the Docs page / QueryBlock. */
  onOpenTodoDetail?: (todo: TodoItem) => void
  /** Launch a todo directly into an agent session (opens TodoLaunchPopover). */
  onStartTodo?: (todo: TodoItem) => void
  /** Jump to the live chat session bound to a todo. */
  onOpenTodoSession?: (sessionId: string) => void
  /** Provided only in reading mode: removes the lines an agent wrote. */
  onUndoAgent?: (from: number, to: number, agent: string) => void
  /** Open the fullscreen image lightbox when clicking an embedded image. */
  onPreviewImage?: (img: { src: string; alt: string; title?: string; path?: string }) => void
  /** Explain why an invalid/unparseable wikilink cannot be opened (never fail silently). */
  onInvalidLink?: (target: string) => void
}

export type MarkdownComponent = ComponentType<{ body: string; ctx: MdCtx }>

let registeredRenderer: MarkdownComponent | null = null
let rendererLoader: (() => Promise<MarkdownComponent>) | null = null
let loadPromise: Promise<void> | null = null
const listeners = new Set<() => void>()

function notifyListeners() {
  for (const fn of [...listeners]) {
    try { fn() } catch { /* ignore */ }
  }
}

export function registerMarkdownRenderer(renderer: MarkdownComponent): void {
  registeredRenderer = renderer
  notifyListeners()
}

export function registerMarkdownRendererLoader(loader: () => Promise<MarkdownComponent>): void {
  rendererLoader = loader
}

function ensureLoaded(): void {
  if (registeredRenderer || !rendererLoader || loadPromise) return
  loadPromise = rendererLoader()
    .then((comp) => {
      if (comp) {
        registeredRenderer = comp
        notifyListeners()
      }
    })
    .catch(() => { /* keep fallback renderer */ })
    .finally(() => { loadPromise = null })
}

function stripFrontmatterText(body: string): string {
  const norm = body.replace(/\r\n/g, '\n')
  if (!norm.startsWith('---\n')) return norm
  const end = norm.indexOf('\n---', 3)
  if (end < 0) return norm
  const next = norm.indexOf('\n', end + 4)
  return next < 0 ? '' : norm.slice(next + 1)
}

export function Markdown({ body, ctx }: { body: string; ctx: MdCtx }) {
  const [, setTick] = useState(0)

  useEffect(() => {
    if (registeredRenderer) return
    const onChange = () => setTick((n) => n + 1)
    listeners.add(onChange)
    ensureLoaded()
    return () => { listeners.delete(onChange) }
  }, [])

  const Impl = registeredRenderer
  if (Impl) return <Impl body={body} ctx={ctx} />

  const text = stripFrontmatterText(body).trim()
  return (
    <div className="docs-md">
      <pre className="docs-pre" style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', margin: 0 }}>{text}</pre>
    </div>
  )
}
