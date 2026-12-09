// Resolve the exact inclusive DSH native event seq (`atSeq`) for node-level session forks.
// Dependency-free so ordinary-host.mjs and unit tests can share the exact boundary logic.

/**
 * Scan native DSH session events (`{ type, seq, time, data }`) for completed turns and return
 * the inclusive `atSeq` (`turn/end` seq) matching a node-level fork request.
 *
 * Returns `{ atSeq: undefined }` for session-level forks (no `upToAt` and no `upToTurn`) so DSH
 * uses its own `latestCompletedPrefixBoundary`. Throws `E_FORK_UNSUPPORTED` rather than silently
 * forking from the latest turn if a historical cut point cannot be resolved.
 */
export function resolveDshForkAtSeq(events, opts = {}) {
  const hasUpToAt = typeof opts?.upToAt === 'number' && Number.isFinite(opts.upToAt)
  const hasUpToTurn = typeof opts?.upToTurn === 'number' && Number.isSafeInteger(opts.upToTurn) && opts.upToTurn >= 1
  if (!hasUpToAt && !hasUpToTurn) {
    return { atSeq: undefined }
  }

  const list = Array.isArray(events) ? events : []
  const completedTurns = []
  let openStartSeq
  let openStartTime
  let openMinTime

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue
    const seq = typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) && ev.seq >= 0 ? ev.seq : undefined
    const time = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : undefined
    if (ev.type === 'user/message' && ev.surfaceOp !== 'edit') {
      if (openStartSeq === undefined && seq !== undefined) {
        openStartSeq = seq
        openStartTime = time
      }
      if (time !== undefined && (openMinTime === undefined || time < openMinTime)) openMinTime = time
      continue
    }
    if (ev.type === 'turn/start') {
      if (openStartSeq === undefined && seq !== undefined) {
        openStartSeq = seq
        openStartTime = time
      }
      if (time !== undefined && (openMinTime === undefined || time < openMinTime)) openMinTime = time
      continue
    }
    if (time !== undefined && openStartSeq !== undefined && (openMinTime === undefined || time < openMinTime)) {
      openMinTime = time
    }
    if (ev.type === 'turn/end' && seq !== undefined) {
      const startTime = openStartTime ?? openMinTime ?? time
      completedTurns.push({
        startSeq: openStartSeq ?? seq,
        endSeq: seq,
        startTime,
        endTime: time,
      })
      openStartSeq = undefined
      openStartTime = undefined
      openMinTime = undefined
    }
  }

  const totalCompleted = typeof opts?.totalCompletedTurns === 'number' && Number.isSafeInteger(opts.totalCompletedTurns)
    ? opts.totalCompletedTurns
    : undefined

  // 1. Exact 1-based ordinal match when Hub completed turn count matches DSH completed turn count.
  if (hasUpToTurn && totalCompleted !== undefined && totalCompleted === completedTurns.length && opts.upToTurn <= completedTurns.length) {
    return { atSeq: completedTurns[opts.upToTurn - 1].endSeq }
  }

  // 2. Timestamp enclosing-turn match (DSH event `time` is epoch ms from Date.now()).
  if (hasUpToAt && completedTurns.length > 0) {
    let selected = -1
    let tiedCount = 0
    for (let i = 0; i < completedTurns.length; i++) {
      const t = completedTurns[i]
      const anchor = t.startTime ?? t.endTime
      if (anchor !== undefined && anchor <= opts.upToAt) {
        if (selected >= 0 && (completedTurns[selected].startTime ?? completedTurns[selected].endTime) === anchor) {
          tiedCount += 1
        } else {
          tiedCount = 0
        }
        selected = i
      }
    }
    if (tiedCount > 0 && hasUpToTurn && opts.upToTurn <= completedTurns.length) {
      return { atSeq: completedTurns[opts.upToTurn - 1].endSeq }
    }
    if (selected >= 0) {
      return { atSeq: completedTurns[selected].endSeq }
    }
  }

  // 3. Fallback ordinal match if turn index is in range.
  if (hasUpToTurn && opts.upToTurn <= completedTurns.length) {
    return { atSeq: completedTurns[opts.upToTurn - 1].endSeq }
  }

  // 4. Never silently fork from latest when cutting historically.
  if (opts?.historicalCut === false) {
    return { atSeq: undefined }
  }
  throw Object.assign(
    new Error('Could not resolve the selected turn in DSH session history; refusing to fork from the latest turn'),
    { code: 'E_FORK_UNSUPPORTED', details: { reason: 'fork_point_unresolved' } },
  )
}
