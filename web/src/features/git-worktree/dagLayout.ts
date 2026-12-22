/**
 * Pure deterministic multi-lane Git commit DAG layout engine for inline SVG rendering.
 *
 * Assigns each commit row a stable horizontal lane (keeping `main`/`master` anchored on lane 0
 * when present), produces smooth parent & merge edges, and builds a compact branch legend.
 */

export interface DagCommitInput {
  sha: string
  shortSha: string
  subject: string
  authorName: string
  authorEmail?: string
  authoredAt: string
  parents?: readonly string[]
  refs?: readonly string[]
  files?: readonly { path: string; added: number; removed: number }[]
}

export interface DagNode {
  commit: DagCommitInput
  row: number
  lane: number
  colorVar: string
  isMerge: boolean
  isHead: boolean
  branchRefs: string[]
}

export interface DagEdge {
  fromSha: string
  toSha: string
  fromRow: number
  fromLane: number
  toRow: number
  toLane: number
  colorVar: string
  isMergeEdge: boolean
}

export interface DagLegendItem {
  name: string
  colorVar: string
  lane: number
  isCurrent: boolean
}

export interface DagLayoutResult {
  nodes: DagNode[]
  edges: DagEdge[]
  laneCount: number
  legend: DagLegendItem[]
}

const LANE_COLORS = [
  'var(--gw-lane-0, #2556bd)',
  'var(--gw-lane-1, #16734a)',
  'var(--gw-lane-2, #6855a6)',
  'var(--gw-lane-3, #c45b39)',
  'var(--gw-lane-4, #0e7490)',
  'var(--gw-lane-5, #9a5b13)',
] as const

export function laneColorVar(lane: number): string {
  const idx = ((lane % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length
  return LANE_COLORS[idx]!
}

function cleanBranchRefs(refs: readonly string[] | undefined): { isHead: boolean; branches: string[] } {
  if (!refs || refs.length === 0) return { isHead: false, branches: [] }
  let isHead = false
  const branches: string[] = []
  const seen = new Set<string>()
  for (const raw of refs) {
    const tok = raw.trim()
    if (!tok) continue
    if (tok === 'HEAD') {
      isHead = true
      continue
    }
    const headArrow = /^HEAD\s*->\s*(.+)$/.exec(tok)
    if (headArrow?.[1]) {
      isHead = true
      const b = headArrow[1].trim()
      if (b && !seen.has(b)) {
        seen.add(b)
        branches.push(b)
      }
      continue
    }
    if (tok.startsWith('origin/HEAD')) continue
    if (!seen.has(tok)) {
      seen.add(tok)
      branches.push(tok)
    }
  }
  return { isHead, branches }
}

/**
 * Compute deterministic lane indices and SVG edge coordinates for a topological list of commits.
 * Default branch (`main` / `master`) is pinned to lane 0 whenever reachable.
 */
export function computeCommitDagLayout(
  commits: readonly DagCommitInput[],
  opts: {
    defaultBranch?: string
    currentBranch?: string | null
  } = {},
): DagLayoutResult {
  if (commits.length === 0) {
    return { nodes: [], edges: [], laneCount: 1, legend: [] }
  }

  const defaultBranch = opts.defaultBranch ?? 'main'
  const bySha = new Map<string, DagCommitInput>()
  const rowBySha = new Map<string, number>()
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i]!
    bySha.set(c.sha, c)
    rowBySha.set(c.sha, i)
  }

  // Trace first-parent spine of main/master so it cleanly anchors lane 0 whenever present.
  const mainSpineShas = new Set<string>()
  const mainTip = commits.find((c) => {
    const { branches } = cleanBranchRefs(c.refs)
    return branches.includes(defaultBranch) || branches.includes('main') || branches.includes('master')
  })
  if (mainTip) {
    let cursor: string | undefined = mainTip.sha
    let guard = 0
    while (cursor && !mainSpineShas.has(cursor) && guard++ < commits.length + 2) {
      mainSpineShas.add(cursor)
      cursor = bySha.get(cursor)?.parents?.[0]
    }
  }

  // Active lane slots: each index holds the next expected commit SHA in that lane (or null when free),
  // plus `reservedUntilRow[lane]` so a lane whose curve descends to an ancestor is never reused by a sibling branch above that ancestor.
  const activeLanes: Array<string | null> = mainSpineShas.size > 0 ? [mainTip?.sha ?? null] : []
  const reservedUntilRow: number[] = mainSpineShas.size > 0 ? [0] : []
  const nodeBySha = new Map<string, DagNode>()
  const nodes: DagNode[] = []
  const legendMap = new Map<string, DagLegendItem>()

  const findFreeLane = (preferZero: boolean, currentRow: number): number => {
    const start = preferZero ? 0 : (mainSpineShas.size > 0 ? 1 : 0)
    for (let i = start; i < activeLanes.length; i++) {
      if (activeLanes[i] === null && (reservedUntilRow[i] ?? 0) <= currentRow) return i
    }
    activeLanes.push(null)
    reservedUntilRow.push(0)
    return activeLanes.length - 1
  }

  let maxLane = 0

  for (let row = 0; row < commits.length; row++) {
    const c = commits[row]!
    const { isHead, branches } = cleanBranchRefs(c.refs)
    const parents = c.parents ?? []
    const isOnMainSpine = mainSpineShas.has(c.sha)

    let lane = activeLanes.indexOf(c.sha)
    if (isOnMainSpine) {
      if (lane !== 0) {
        if (lane > 0) activeLanes[lane] = null
        if (activeLanes.length === 0) {
          activeLanes.push(c.sha)
          reservedUntilRow.push(row)
        } else if (activeLanes[0] !== null && activeLanes[0] !== c.sha) {
          // Move displaced non-main expected commit to a free lane.
          const displaced = activeLanes[0]
          const free = findFreeLane(false, row)
          activeLanes[free] = displaced
        }
        lane = 0
      }
    } else if (lane < 0) {
      lane = findFreeLane(false, row)
    }

    // Clear any duplicate lanes expecting the same SHA (converged branch lines).
    for (let i = 0; i < activeLanes.length; i++) {
      if (i !== lane && activeLanes[i] === c.sha) activeLanes[i] = null
    }

    // Advance lane expectations to parents.
    const firstParent = parents[0]
    if (firstParent && bySha.has(firstParent)) {
      const existingFirst = activeLanes.indexOf(firstParent)
      if (existingFirst >= 0 && existingFirst !== lane) {
        // Parent is already tracked in another lane (e.g. main spine lane 0) -> release expected SHA,
        // but keep this lane visually reserved until `parentRow` so sibling branches don't overlap the curve!
        activeLanes[lane] = null
        reservedUntilRow[lane] = Math.max(reservedUntilRow[lane] ?? 0, rowBySha.get(firstParent) ?? row)
      } else {
        activeLanes[lane] = firstParent
      }
    } else {
      activeLanes[lane] = null
    }

    // Secondary parents (merge commits) reserve their own lane if not already tracked.
    for (let pi = 1; pi < parents.length; pi++) {
      const pSha = parents[pi]!
      if (!bySha.has(pSha)) continue
      if (activeLanes.includes(pSha)) continue
      const pLane = mainSpineShas.has(pSha) ? 0 : findFreeLane(false, row)
      if (activeLanes[pLane] === null || activeLanes[pLane] === undefined) {
        activeLanes[pLane] = pSha
      } else {
        const fallback = findFreeLane(false, row)
        activeLanes[fallback] = pSha
      }
    }

    if (lane > maxLane) maxLane = lane
    const colorVar = laneColorVar(lane)
    const node: DagNode = {
      commit: c,
      row,
      lane,
      colorVar,
      isMerge: parents.length > 1,
      isHead,
      branchRefs: branches,
    }
    nodes.push(node)
    nodeBySha.set(c.sha, node)

    for (const br of branches) {
      if (br.startsWith('tag: ')) continue
      if (!legendMap.has(br)) {
        legendMap.set(br, {
          name: br,
          colorVar,
          lane,
          isCurrent: Boolean(opts.currentBranch && br === opts.currentBranch) || isHead,
        })
      }
    }
  }

  const edges: DagEdge[] = []
  for (const node of nodes) {
    const parents = node.commit.parents ?? []
    for (let pi = 0; pi < parents.length; pi++) {
      const target = nodeBySha.get(parents[pi]!)
      if (!target) continue
      const isMergeEdge = pi > 0
      // Color branch curves using the feature (non-zero) lane when curving to/from main.
      const edgeColor = node.lane !== target.lane
        ? (node.lane > 0 ? node.colorVar : target.colorVar)
        : node.colorVar
      edges.push({
        fromSha: node.commit.sha,
        toSha: target.commit.sha,
        fromRow: node.row,
        fromLane: node.lane,
        toRow: target.row,
        toLane: target.lane,
        colorVar: edgeColor,
        isMergeEdge,
      })
    }
  }

  const legend = [...legendMap.values()].sort((a, b) => a.lane - b.lane || a.name.localeCompare(b.name))
  return {
    nodes,
    edges,
    laneCount: Math.max(1, maxLane + 1),
    legend,
  }
}

/** Build a smooth SVG cubic Bézier path between two DAG grid coordinates. */
export function buildDagEdgePath(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): string {
  if (fromX === toX) return `M ${fromX} ${fromY} L ${toX} ${toY}`
  const midY = (fromY + toY) / 2
  return `M ${fromX} ${fromY} C ${fromX} ${midY}, ${toX} ${midY}, ${toX} ${toY}`
}
