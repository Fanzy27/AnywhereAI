/**
 * Microkernel Generic Worker Runs Drawer Pub/Sub & Run Model (0.2.0 Phase 1).
 *
 * Permanent microkernel primitive: decoupled from `anywhere.reports` so every plugin's
 * `ephemeral_worker` Bot can display run histories and inspect full read-only session traces
 * even when `anywhere.reports` is disabled or uninstalled.
 */

export type WorkerRunPillTone = 'ok' | 'warn' | 'danger' | 'info' | 'accent' | 'agent' | undefined

export interface KernelWorkerRunItem {
  id: string
  /** Optional owning plugin or Bot template label (e.g. `anywhere.reports:reporter`). */
  botTemplateId?: string
  /** Primary status badge (e.g. running / delivered / failed). */
  statusLabel: string
  statusTone: WorkerRunPillTone
  /** Optional secondary badge (e.g. handoff status). */
  secondaryLabel?: string | null
  secondaryTone?: WorkerRunPillTone
  /** Human-readable run title (e.g. `日报 · 2026-12-20`). */
  title: string
  /** Epoch ms for relative timestamp display. */
  timestampMs: number
  /** Optional concise summary / headline. */
  summary?: string | null
  /** Optional error text shown cleanly when failed or degraded. */
  error?: string | null
  /** Underlying read-only worker session ID for full trace inspection. */
  workerSessionId?: string | null
  workerState?: string | null
  targetDocPath?: string | null
  badges?: string[]
  /** Optional retry capability for failed runs or handoffs. */
  canRetry?: boolean
}

export interface KernelWorkerDrawerTarget {
  sessionId: string
  title?: string
  /** Optional subtitle / scope label (e.g. `Daily worker · 2026-12-20`). */
  scopeLabel?: string
  /** Optional plugin / template tags shown as badges in the drawer header. */
  tags?: string[]
  /** Optional target document link for quick navigation. */
  targetDocPath?: string | null
  workerState?: string | null
  /** Back-compat optional fields preserved for legacy `anywhere.reports` callers. */
  scopeKind?: 'daily' | 'weekly' | 'monthly'
  periodLabel?: string
  reportsIncluded?: string[]
}

type Listener = (target: KernelWorkerDrawerTarget | null) => void

let currentTarget: KernelWorkerDrawerTarget | null = null
const listeners = new Set<Listener>()

export function openKernelWorkerDrawer(
  sessionId: string,
  meta: Omit<KernelWorkerDrawerTarget, 'sessionId'> = {},
): void {
  const sid = sessionId.trim()
  if (!sid) return
  currentTarget = { sessionId: sid, ...meta }
  for (const fn of listeners) fn(currentTarget)
}

export function closeKernelWorkerDrawer(): void {
  if (currentTarget === null) return
  currentTarget = null
  for (const fn of listeners) fn(null)
}

export function getKernelWorkerDrawerTarget(): KernelWorkerDrawerTarget | null {
  return currentTarget
}

export function subscribeKernelWorkerDrawer(fn: Listener): () => void {
  listeners.add(fn)
  fn(currentTarget)
  return () => { listeners.delete(fn) }
}
