/**
 * Shared constants, microkernel enablement gates, and lightweight navigation bus
 * for the `Git & Worktree` flagship plugin (wire ID `community.orca-git`, backward-compatible).
 */
import { useUiContributions, type UiContributionSnapshot } from '../../kernel/uiRegistry'
import { onHubChange } from '../../lib/api/hub'

/** Wire plugin ID preserved for backward compatibility with existing DB rows, manifests, and tests. */
export const GIT_WORKTREE_PLUGIN_ID = 'community.orca-git' as const
export const GIT_WORKTREE_INSPECTOR_TAB_ID = 'community.orca-git:worktree-pr' as const

export type GitInspectorSubTab = 'diff' | 'graph' | 'worktrees'

export interface GitInspectorNavIntent {
  id: number
  at: number
  sessionId?: string
  projectId?: string
  subTab: GitInspectorSubTab
  allocationId?: string
  openModal?: 'create' | null
}

/** Pure check: whether Git & Worktree UI affordances are active for a given snapshot & session privacy. */
export function isGitWorktreeActive(
  snap: Pick<UiContributionSnapshot, 'enabledPluginIds' | 'disabledPluginIds'>,
  sessionPrivacy: 'normal' | 'private' | 'sensitive' = 'normal',
): boolean {
  if (sessionPrivacy === 'sensitive') return false
  if (snap.disabledPluginIds.has(GIT_WORKTREE_PLUGIN_ID)) return false
  return snap.enabledPluginIds.has(GIT_WORKTREE_PLUGIN_ID)
}

/** Reactive hook gating all Git & Worktree UI affordances (returns false immediately on disable/uninstall/sensitive). */
export function useGitWorktreeActive(sessionPrivacy: 'normal' | 'private' | 'sensitive' = 'normal'): boolean {
  const ui = useUiContributions()
  return isGitWorktreeActive(ui, sessionPrivacy)
}

export function isGitWorktreeInspectorTabId(tabId?: string | null): boolean {
  return tabId === GIT_WORKTREE_INSPECTOR_TAB_ID || tabId === 'worktree-pr'
}

// ── Cross-panel navigation bus (Left rail / Context bar -> Right `[⎇ Git]` Inspector tab) ────────

type NavListener = (intent: GitInspectorNavIntent) => void
const navListeners = new Set<NavListener>()
let navSeq = 0
let latestNavIntent: GitInspectorNavIntent | null = null

if (typeof window !== 'undefined') {
  onHubChange(() => {
    latestNavIntent = null
  })
}

export function emitGitInspectorNav(input: Omit<GitInspectorNavIntent, 'id' | 'at'>): GitInspectorNavIntent {
  const intent: GitInspectorNavIntent = { ...input, id: ++navSeq, at: Date.now() }
  latestNavIntent = intent
  for (const fn of navListeners) {
    try { fn(intent) } catch { /* isolate listener failure */ }
  }
  return intent
}

export function getLatestGitInspectorNav(): GitInspectorNavIntent | null {
  return latestNavIntent
}

export function consumeLatestGitInspectorNav(id?: number): void {
  if (!latestNavIntent) return
  if (id === undefined || latestNavIntent.id === id) {
    latestNavIntent = null
  }
}

export function clearLatestGitInspectorNav(): void {
  latestNavIntent = null
}

export function subscribeGitInspectorNav(fn: NavListener): () => void {
  navListeners.add(fn)
  return () => { navListeners.delete(fn) }
}
