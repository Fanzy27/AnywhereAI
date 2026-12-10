/**
 * Pure domain & grouping models for v4 Inbox Streamlining:
 *  - Top collapsible single-line In-Progress summary (`进行中 N · 等待租约 M ▾`)
 *  - Sibling sub-ticket visual grouping by `parentTaskId` (`父任务名 · X/Y 已就绪`)
 *  - Strict guarantee that `acc:*` NEVER becomes batch-approvable.
 *
 * Zero React/DOM dependencies so unit tests verify every invariant directly.
 */
import type { Task } from '../../data/types'
import type { Acceptance, InboxInProgressTaskDto, InboxWaitingLeaseDto } from '../../lib/api/extraction'

export interface InboxInProgressItem {
  id: string
  kind: 'task' | 'reworking' | 'drafting' | 'waiting_lease' | 'paused_by_human'
  title: string
  subtitle?: string
  sessionId?: string
  acceptanceId?: string
  taskId?: string
  blocked: boolean
  waitingLease: boolean
}

export interface InboxInProgressSummary {
  inProgressCount: number
  waitingLeaseCount: number
  draftingCount: number
  blockedCount: number
  /** True only when blocked, stalled, or waiting on human lease (controls top bar highlight). */
  highlight: boolean
  items: InboxInProgressItem[]
}

export interface TaskLikeForInbox extends Pick<Task, 'id' | 'title'> {
  state: Task['state'] | 'paused_by_human' | string
  parentTaskId?: string | null
  ownerAgentId?: string
  sessionIds?: string[]
  waitingReason?: string
  waitingHumanLease?: boolean
}

export interface AcceptanceLikeForInbox extends Pick<Acceptance, 'id' | 'status' | 'turnState' | 'title' | 'summary' | 'taskId' | 'sessionId' | 'ownerName' | 'projectName'> {
  parentTaskId?: string | null
  parentTaskTitle?: string
  siblingTotalCount?: number
  siblingReadyCount?: number
  livenessState?: string
  taskState?: string
}

/**
 * Summarize active background tasks, reworking/waiting acceptances, drafting cards,
 * and human-lease-queued tasks for Inbox's default-collapsed 1-line bar.
 */
export function buildInboxInProgressSummary(opts: {
  tasks: readonly (TaskLikeForInbox | InboxInProgressTaskDto)[]
  acceptances: readonly AcceptanceLikeForInbox[]
  draftingAcceptances?: readonly AcceptanceLikeForInbox[]
  waitingHumanLease?: readonly InboxWaitingLeaseDto[]
}): InboxInProgressSummary {
  const items: InboxInProgressItem[] = []
  const seenTaskIds = new Set<string>()
  const seenAccIds = new Set<string>()
  let inProgressCount = 0
  let waitingLeaseCount = 0
  let draftingCount = 0
  let blockedCount = 0

  for (const w of opts.waitingHumanLease ?? []) {
    waitingLeaseCount++
    blockedCount++
    if (w.taskId) seenTaskIds.add(w.taskId)
    items.push({
      id: `lease:${w.id}`,
      kind: 'waiting_lease',
      title: w.title,
      ...(w.actor ? { subtitle: w.actor } : {}),
      ...(w.sessionId ? { sessionId: w.sessionId } : {}),
      ...(w.taskId ? { taskId: w.taskId } : {}),
      blocked: true,
      waitingLease: true,
    })
  }

  for (const tk of opts.tasks) {
    if (seenTaskIds.has(tk.id)) continue
    const state = tk.state as string
    const isWaitingLease = Boolean(
      ('waitingHumanLease' in tk && tk.waitingHumanLease)
      || ('waitingReason' in tk && tk.waitingReason === 'waiting_human_lease')
      || state === 'waiting_human_lease',
    )
    const isPausedHuman = state === 'paused_by_human'
    const isActive = state === 'running' || state === 'queued' || state === 'waiting_device' || isWaitingLease
    if (!isActive && !isPausedHuman) continue

    seenTaskIds.add(tk.id)
    if (isWaitingLease) {
      waitingLeaseCount++
      blockedCount++
      items.push({
        id: `tk:${tk.id}`,
        kind: 'waiting_lease',
        title: tk.title,
        sessionId: tk.sessionIds?.[0],
        taskId: tk.id,
        blocked: true,
        waitingLease: true,
      })
    } else if (isPausedHuman) {
      items.push({
        id: `tk:${tk.id}`,
        kind: 'paused_by_human',
        title: tk.title,
        sessionId: tk.sessionIds?.[0],
        taskId: tk.id,
        blocked: false,
        waitingLease: false,
      })
    } else {
      inProgressCount++
      const isBlocked = state === 'waiting_device'
      if (isBlocked) blockedCount++
      items.push({
        id: `tk:${tk.id}`,
        kind: 'task',
        title: tk.title,
        sessionId: tk.sessionIds?.[0],
        taskId: tk.id,
        blocked: isBlocked,
        waitingLease: false,
      })
    }
  }

  const allAccs = [...(opts.draftingAcceptances ?? []), ...opts.acceptances]
  for (const a of allAccs) {
    if (a.status !== 'pending' || seenAccIds.has(a.id)) continue
    seenAccIds.add(a.id)
    const ts = a.turnState as string | undefined
    if (ts === 'drafting') {
      draftingCount++
      inProgressCount++
      items.push({
        id: `acc:${a.id}`,
        kind: 'drafting',
        title: a.title?.trim() || a.summary?.trim() || a.id,
        subtitle: a.ownerName || a.projectName,
        sessionId: a.sessionId,
        acceptanceId: a.id,
        taskId: a.taskId,
        blocked: false,
        waitingLease: false,
      })
    } else if (ts === 'reworking' || ts === 'waiting_agent') {
      if (a.taskId && seenTaskIds.has(a.taskId)) continue
      inProgressCount++
      const stalled = a.livenessState === 'dispatch_error' || a.livenessState === 'stalled_silent'
      if (stalled) blockedCount++
      items.push({
        id: `acc:${a.id}`,
        kind: 'reworking',
        title: a.title?.trim() || a.summary?.trim() || a.id,
        subtitle: a.ownerName || a.projectName,
        sessionId: a.sessionId,
        acceptanceId: a.id,
        taskId: a.taskId,
        blocked: stalled,
        waitingLease: false,
      })
    }
  }

  return {
    inProgressCount,
    waitingLeaseCount,
    draftingCount,
    blockedCount,
    highlight: waitingLeaseCount > 0 || blockedCount > 0,
    items,
  }
}

export type InboxDisplayNode<T> =
  | { kind: 'single'; entry: T }
  | {
      kind: 'sibling_group'
      parentTaskId: string
      parentTitle: string
      readyCount: number
      totalCount: number
      entries: T[]
    }

/**
 * Visually group pending acceptance entries that share the same `parentTaskId` (`父任务名 · X/Y 已就绪`).
 * Order of first appearance is preserved; singletons with no siblings stay flat unless explicitly known
 * to have multiple sibling tasks under the same parent.
 */
export function groupSiblingAcceptanceEntries<T extends { key: string; acceptance?: AcceptanceLikeForInbox }>(
  entries: readonly T[],
  tasks: readonly TaskLikeForInbox[] = [],
  allAcceptances: readonly AcceptanceLikeForInbox[] = [],
): InboxDisplayNode<T>[] {
  const taskById = new Map(tasks.map((tk) => [tk.id, tk]))
  const childrenByParent = new Map<string, TaskLikeForInbox[]>()
  for (const tk of tasks) {
    if (tk.parentTaskId) {
      const list = childrenByParent.get(tk.parentTaskId)
      if (list) list.push(tk)
      else childrenByParent.set(tk.parentTaskId, [tk])
    }
  }

  const parentOfEntry = (entry: T): string | undefined => {
    const a = entry.acceptance
    if (!a) return undefined
    if (a.parentTaskId) return a.parentTaskId
    if (a.taskId) return taskById.get(a.taskId)?.parentTaskId ?? undefined
    return undefined
  }

  // Count how many entries in the list share each parentTaskId
  const bucketMap = new Map<string, T[]>()
  for (const entry of entries) {
    const pid = parentOfEntry(entry)
    if (!pid) continue
    const list = bucketMap.get(pid)
    if (list) list.push(entry)
    else bucketMap.set(pid, [entry])
  }

  const emittedParents = new Set<string>()
  const out: InboxDisplayNode<T>[] = []

  for (const entry of entries) {
    const pid = parentOfEntry(entry)
    if (!pid) {
      out.push({ kind: 'single', entry })
      continue
    }
    const groupEntries = bucketMap.get(pid) ?? [entry]
    const knownChildTasks = childrenByParent.get(pid) ?? []
    const explicitTotal = entry.acceptance?.siblingTotalCount ?? 0
    const totalCount = Math.max(groupEntries.length, knownChildTasks.length, explicitTotal)

    // Only wrap in a sibling group header when >=2 siblings exist under the same parent task.
    if (totalCount < 2 && groupEntries.length < 2) {
      out.push({ kind: 'single', entry })
      continue
    }
    if (emittedParents.has(pid)) continue
    emittedParents.add(pid)

    const parentTask = taskById.get(pid)
    const parentTitle =
      parentTask?.title?.trim()
      || groupEntries.find((e) => e.acceptance?.parentTaskTitle)?.acceptance?.parentTaskTitle?.trim()
      || pid

    const acceptedSiblingCount = allAcceptances.filter((a) => {
      const aPid = a.parentTaskId ?? (a.taskId ? taskById.get(a.taskId)?.parentTaskId : undefined)
      return aPid === pid && a.status === 'accepted'
    }).length

    const readyInGroup = groupEntries.filter((e) => {
      const ts = e.acceptance?.turnState
      return e.acceptance?.status === 'pending' && ts !== 'drafting' && ts !== 'reworking' && ts !== 'waiting_agent'
    }).length

    const readyCount = Math.min(
      totalCount,
      Math.max(
        groupEntries[0]?.acceptance?.siblingReadyCount ?? 0,
        readyInGroup + acceptedSiblingCount,
      ),
    )

    out.push({
      kind: 'sibling_group',
      parentTaskId: pid,
      parentTitle,
      readyCount,
      totalCount,
      entries: groupEntries,
    })
  }

  return out
}

export type DesktopInboxTypeGroup = 'decisions' | 'acceptances' | 'proposals' | 'candidates'
export type DesktopInboxTypeFilter = 'all' | DesktopInboxTypeGroup

export interface DesktopTypeChip {
  id: DesktopInboxTypeGroup
  count: number
}

/**
 * Scheme B dynamic type-chip visibility for the 276px desktop rail:
 * - Only emits types that actually have pending entries (zero dead 0-count chips).
 * - Hides the entire chip strip when fewer than 2 types exist (unless a specific type filter is already active),
 *   eliminating redundant filter rows when the queue is homogeneous (e.g. only delivery reviews).
 */
export function computeDesktopTypeChips(
  counts: Readonly<Record<DesktopInboxTypeGroup, number>>,
  activeFilter: DesktopInboxTypeFilter = 'all',
): { visible: boolean; chips: DesktopTypeChip[] } {
  const order: readonly DesktopInboxTypeGroup[] = ['decisions', 'acceptances', 'proposals', 'candidates']
  const chips: DesktopTypeChip[] = []
  for (const id of order) {
    const count = counts[id] ?? 0
    if (count > 0 || activeFilter === id) {
      chips.push({ id, count })
    }
  }
  const nonEmptyCount = order.filter((id) => (counts[id] ?? 0) > 0).length
  return {
    visible: nonEmptyCount >= 2 || activeFilter !== 'all',
    chips,
  }
}
