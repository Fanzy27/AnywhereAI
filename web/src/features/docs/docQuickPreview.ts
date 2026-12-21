/**
 * Global lightweight document quick-preview controller (zero React deps).
 * Lets non-Docs pages (Today, Chat, Inbox, Calendar, Notifications, TodoDetailSheet) preview any
 * Markdown or HTML vault document in a clean overlay without yanking the user into the Docs tab.
 */

import { isPluginEnabled } from '../../kernel/uiRegistry'

export interface DocQuickPreviewTarget {
  path: string
  title?: string
  line?: number
  query?: string
}

export interface DocQuickPreviewState {
  stack: DocQuickPreviewTarget[]
}

type Listener = (state: DocQuickPreviewState) => void

let currentState: DocQuickPreviewState = { stack: [] }
const listeners = new Set<Listener>()

function emit() {
  for (const fn of listeners) fn(currentState)
}

function normalizePath(raw: string): string {
  return raw.trim().replace(/^\/+/, '').replace(/\.md$/i, '')
}

/** Open (or push onto the preview history stack) a vault document in the lightweight preview sheet. */
export function openDocQuickPreview(target: DocQuickPreviewTarget): void {
  if (!isPluginEnabled('anywhere.docs')) return
  const path = normalizePath(target.path)
  if (!path) return
  const normalized: DocQuickPreviewTarget = { ...target, path }
  const top = currentState.stack[currentState.stack.length - 1]
  if (top && top.path === path && top.line === normalized.line) return
  currentState = { stack: [...currentState.stack, normalized] }
  emit()
}

/** Pop back to the previous previewed document, or close when at the root of the stack. */
export function popDocQuickPreview(): void {
  if (currentState.stack.length <= 1) {
    closeDocQuickPreview()
    return
  }
  currentState = { stack: currentState.stack.slice(0, -1) }
  emit()
}

/** Close the quick-preview overlay and clear its navigation stack. */
export function closeDocQuickPreview(): void {
  if (currentState.stack.length === 0) return
  currentState = { stack: [] }
  emit()
}

export function getDocQuickPreviewState(): DocQuickPreviewState {
  return currentState
}

export function subscribeDocQuickPreview(fn: Listener): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
