/**
 * Pure, zero-React session output artifacts aggregator for the Right Sidebar New Tab (Launcher).
 *
 * Aggregates every concrete file artifact produced by the current session across:
 *  1. Explicitly delivered / presented files (`present`, `deliverable`, acceptance card deliverables)
 *  2. Created / modified files (`deriveSessionChanges` + write/create/export tool calls)
 *  3. Files linked or cited in Assistant replies (Markdown file links, `<file://...>`, inline-code file paths)
 *
 * Excludes files that were merely read/grepped during exploration, enriches each artifact with available
 * size / mtime / source turn / diff line counts / description metadata, and keeps multi-device or Hub-hosted
 * deliverables cleanly attributed so cross-device reveal remains fail-closed.
 */
import { foldEvents, toolDiffs, type AgentEvent, type TNode } from '../../lib/agentEvents.ts'
import { resolveRevealTargetPath } from '../../lib/fileRevealModel.ts'
import { extractMarkdownFileRefs, resolveChatFilePath } from '../chat/fileLinks.ts'
import { baseName, commandFilePath, toolFilePaths, type PresentedFile, type SessionFileChange } from './model.ts'
import { classifyFileKind, fileExtensionOf, type ViewerKind } from './viewers/fileKind.ts'
import type { DirEntry, OpenFile } from './useInspector.ts'

export type SessionArtifactSource = 'delivered' | 'created' | 'modified' | 'mentioned'

export interface SessionArtifactItem {
  key: string
  path: string
  /** Absolute or baseDir-resolved path (used for tooltip, Copy Absolute Path, and Reveal). */
  absolutePath: string
  /** Display path relative to `cwd` when inside the session workspace, otherwise `absolutePath`. */
  relativePath: string
  name: string
  ext: string
  viewerKind: ViewerKind
  sourceKind: SessionArtifactSource
  sources: SessionArtifactSource[]
  at: number
  mtimeMs?: number
  byteSize?: number
  /** 1-based conversation turn number that produced or last updated this artifact. */
  turn?: number
  added?: number
  removed?: number
  description?: string
  presentedKey?: string
  deviceId?: string
  deviceName?: string
  attachmentId?: string
  mimeType?: string
}

export interface DeriveSessionArtifactsInput {
  events?: readonly AgentEvent[]
  presented?: readonly PresentedFile[]
  changes?: readonly SessionFileChange[]
  openFiles?: readonly OpenFile[]
  dirCache?: Readonly<Record<string, { entries: readonly DirEntry[] }>>
  cwd?: string
}

const SOURCE_PRIORITY: Record<SessionArtifactSource, number> = {
  delivered: 0,
  created: 1,
  modified: 2,
  mentioned: 3,
}

const WRITE_LIKE_TOOL_RE = /(?:^|[._:-])(?:write|create|save|export|generate|render|output|notebook|edit|patch|apply_patch)(?:$|[._:-])|(?:write_file|create_file|save_file|edit_file|multi_edit|str_replace|apply_diff|write_to_file)/i
const CREATE_TOOL_RE = /(?:^|[._:-])(?:write|create|save|export|generate|render|output)(?:$|[._:-])|(?:write_file|create_file|save_file|write_to_file)/i

function stableFileKey(item: { id?: string; path?: string; deviceId?: string; attachmentId?: string }): string {
  if (item.id) return item.id
  if (item.deviceId && item.path) return `device:${item.deviceId}:${item.path}`
  if (item.attachmentId) return `att:${item.attachmentId}`
  return item.path ?? ''
}

function relativeDisplayOf(absPath: string, cwd?: string): string {
  const cleanRoot = cwd && cwd !== '.' && cwd !== '/' ? cwd.replace(/[\\/]+$/, '') : ''
  if (!cleanRoot) return absPath
  const normRoot = cleanRoot.replace(/\\/g, '/')
  const normPath = absPath.replace(/\\/g, '/')
  if (normPath.startsWith(`${normRoot}/`)) return absPath.slice(cleanRoot.length + 1)
  return absPath
}

function normalizeLookupPath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/\/+$/, '')
}

function joinDirPath(dir: string, name: string): string {
  if (!dir || dir === '.') return name
  return dir.endsWith('/') || dir.endsWith('\\') ? `${dir}${name}` : `${dir}/${name}`
}

/** Human-friendly concise file type badge (e.g. `PDF`, `MD`, `HTML`, `TS`, `PNG`, `JSON`). */
export function formatArtifactKindLabel(viewerKind: ViewerKind, ext: string): string {
  const cleanExt = ext.startsWith('.') ? ext.slice(1).toUpperCase() : ext.toUpperCase()
  if (cleanExt && cleanExt.length <= 6) return cleanExt
  switch (viewerKind) {
    case 'pdf': return 'PDF'
    case 'image': return 'IMG'
    case 'svg': return 'SVG'
    case 'audio': return 'AUDIO'
    case 'video': return 'VIDEO'
    case 'markdown': return 'MD'
    case 'csv': return 'CSV'
    case 'ipynb': return 'IPYNB'
    case 'mermaid': return 'MMD'
    case 'html': return 'HTML'
    case 'json': return 'JSON'
    case 'code': return 'CODE'
    case 'binary': return 'BIN'
    default: return 'FILE'
  }
}

export function deriveSessionArtifacts(input: DeriveSessionArtifactsInput): SessionArtifactItem[] {
  const events = input.events ?? []
  const presented = input.presented ?? []
  const changes = input.changes ?? []
  const openFiles = input.openFiles ?? []
  const dirCache = input.dirCache
  const cwd = input.cwd

  // 1. Build stat/metadata enrichment maps from dirCache & openFiles.
  const metaByPath = new Map<string, { size?: number; mtimeMs?: number; mimeType?: string; title?: string }>()
  if (dirCache) {
    for (const [dir, entry] of Object.entries(dirCache)) {
      if (!entry || !Array.isArray(entry.entries)) continue
      for (const item of entry.entries) {
        if (item.kind !== 'file') continue
        const full = joinDirPath(dir, item.name)
        const resolved = resolveRevealTargetPath(full, cwd) || full
        const meta = {
          ...(item.size !== undefined ? { size: item.size } : {}),
          ...(item.mtimeMs !== undefined ? { mtimeMs: item.mtimeMs } : {}),
        }
        metaByPath.set(normalizeLookupPath(full), meta)
        metaByPath.set(normalizeLookupPath(resolved), meta)
      }
    }
  }
  for (const f of openFiles) {
    const abs = resolveRevealTargetPath(f.path, cwd) || f.path
    const prev = metaByPath.get(normalizeLookupPath(abs)) ?? metaByPath.get(normalizeLookupPath(f.path))
    const merged = {
      size: f.byteSize ?? prev?.size,
      mtimeMs: prev?.mtimeMs,
      mimeType: f.mimeType ?? prev?.mimeType,
      title: f.title ?? prev?.title,
    }
    metaByPath.set(normalizeLookupPath(f.path), merged)
    metaByPath.set(normalizeLookupPath(abs), merged)
  }

  // 2. Scan folded transcript nodes once to collect:
  //    - knownPaths (so bare/relative citations in assistant text resolve cleanly)
  //    - toolId -> 1-based turn index
  //    - edit/write tool calls (including binary/non-diff writes)
  //    - assistant reply file references
  const knownPaths: string[] = []
  const knownSeen = new Set<string>()
  const pushKnown = (raw: string) => {
    const clean = raw.trim()
    if (!clean || knownSeen.has(clean)) return
    knownSeen.add(clean)
    knownPaths.push(clean)
  }
  for (const p of presented) pushKnown(p.path)
  for (const c of changes) pushKnown(c.path)

  const toolTurnById = new Map<string, number>()
  const changeTurnByPath = new Map<string, number>()
  const writeToolArtifacts: Array<{ path: string; isNew: boolean; at: number; turn?: number }> = []
  const assistantMessages: Array<{ text: string; at: number; turn?: number }> = []

  if (events.length > 0) {
    const tr = foldEvents([...events])
    // Assign contiguous 1-based display turn numbers (handles 0-based or non-contiguous raw turn keys gracefully).
    const rawTurns = Object.keys(tr.turns).map(Number).filter((n) => Number.isFinite(n)).sort((a, b) => a - b)
    const displayTurnOf = (rawTurn: number | undefined): number | undefined => {
      if (rawTurn === undefined || !Number.isFinite(rawTurn)) return undefined
      const idx = rawTurns.indexOf(rawTurn)
      if (idx >= 0) return idx + 1
      return rawTurn >= 1 ? rawTurn : rawTurn + 1
    }

    const visit = (nodes: readonly TNode[]) => {
      for (const n of nodes) {
        if (n.k === 'agent') {
          visit(n.nodes)
          continue
        }
        if (n.k === 'tool') {
          const turn = displayTurnOf(n.turn)
          if (turn !== undefined) toolTurnById.set(n.id, turn)
          const tPaths = toolFilePaths(n.input, n.locations)
          for (const p of tPaths) pushKnown(p)
          const cmdPath = commandFilePath(n.input)
          if (cmdPath) pushKnown(cmdPath)
          const diffs = toolDiffs(n)
          for (const d of diffs) {
            const dp = d.path?.trim()
            if (!dp) continue
            pushKnown(dp)
            if (turn !== undefined) {
              const abs = resolveRevealTargetPath(dp, cwd) || dp
              changeTurnByPath.set(normalizeLookupPath(dp), turn)
              changeTurnByPath.set(normalizeLookupPath(abs), turn)
            }
          }
          if (n.status !== 'failed' && n.status !== 'stopped') {
            const isWriteTool = n.kind === 'edit' || WRITE_LIKE_TOOL_RE.test(n.rawTool || n.name)
            if (isWriteTool && tPaths.length > 0 && diffs.length === 0) {
              const isNew = CREATE_TOOL_RE.test(n.rawTool || n.name)
              for (const tp of tPaths) {
                writeToolArtifacts.push({ path: tp, isNew, at: n.endAt ?? n.at ?? 0, turn })
              }
            }
          }
          continue
        }
        if (n.k === 'assistant' && n.text) {
          assistantMessages.push({
            text: n.text,
            at: n.at ?? 0,
            turn: displayTurnOf(n.turn),
          })
        }
      }
    }
    visit(tr.nodes)
  }

  // 3. Merge all artifact entries into a deduplicated map.
  const byKey = new Map<string, SessionArtifactItem>()

  const upsert = (cand: {
    rawPath: string
    sourceKind: SessionArtifactSource
    at: number
    turn?: number
    added?: number
    removed?: number
    description?: string
    title?: string
    presentedKey?: string
    deviceId?: string
    deviceName?: string
    attachmentId?: string
    byteSize?: number
    mtimeMs?: number
    mimeType?: string
  }) => {
    const trimmed = cand.rawPath.trim()
    if (!trimmed) return
    const resolvedChat = (cand.deviceId || cand.attachmentId)
      ? { path: trimmed }
      : resolveChatFilePath(trimmed, { cwd, knownPaths })
    const canonicalPath = resolvedChat.path || trimmed
    const absolutePath = (cand.attachmentId && !cand.deviceId)
      ? canonicalPath
      : (resolveRevealTargetPath(canonicalPath, cwd) || canonicalPath)
    if (!absolutePath) return

    const mergeKey = (cand.deviceId || cand.attachmentId)
      ? stableFileKey({ path: absolutePath, deviceId: cand.deviceId, attachmentId: cand.attachmentId })
      : normalizeLookupPath(absolutePath)

    const meta = metaByPath.get(normalizeLookupPath(absolutePath)) ?? metaByPath.get(normalizeLookupPath(canonicalPath))
    const classified = classifyFileKind(absolutePath, cand.mimeType ?? meta?.mimeType)
    const ext = fileExtensionOf(absolutePath)
    const name = cand.title?.trim() || meta?.title?.trim() || baseName(absolutePath)
    const relativePath = cand.deviceName
      ? `${cand.deviceName} · ${absolutePath}`
      : relativeDisplayOf(absolutePath, cwd)

    const existing = byKey.get(mergeKey)
    if (!existing) {
      byKey.set(mergeKey, {
        key: mergeKey,
        path: canonicalPath,
        absolutePath,
        relativePath,
        name,
        ext,
        viewerKind: classified.kind,
        sourceKind: cand.sourceKind,
        sources: [cand.sourceKind],
        at: cand.at,
        ...(cand.mtimeMs ?? meta?.mtimeMs ? { mtimeMs: cand.mtimeMs ?? meta?.mtimeMs } : {}),
        ...(cand.byteSize !== undefined ? { byteSize: cand.byteSize } : meta?.size !== undefined ? { byteSize: meta.size } : {}),
        ...(cand.turn !== undefined ? { turn: cand.turn } : {}),
        ...(cand.added !== undefined ? { added: cand.added } : {}),
        ...(cand.removed !== undefined ? { removed: cand.removed } : {}),
        ...(cand.description ? { description: cand.description } : {}),
        ...(cand.presentedKey ? { presentedKey: cand.presentedKey } : {}),
        ...(cand.deviceId ? { deviceId: cand.deviceId } : {}),
        ...(cand.deviceName ? { deviceName: cand.deviceName } : {}),
        ...(cand.attachmentId ? { attachmentId: cand.attachmentId } : {}),
        mimeType: cand.mimeType ?? meta?.mimeType ?? classified.mimeType,
      })
      return
    }

    const nextSources = existing.sources.includes(cand.sourceKind)
      ? existing.sources
      : [...existing.sources, cand.sourceKind]
    const bestSource = SOURCE_PRIORITY[cand.sourceKind] < SOURCE_PRIORITY[existing.sourceKind]
      ? cand.sourceKind
      : existing.sourceKind
    const nextTurn = cand.turn !== undefined && (existing.turn === undefined || cand.turn >= existing.turn)
      ? cand.turn
      : existing.turn

    byKey.set(mergeKey, {
      ...existing,
      name: cand.title?.trim() || existing.name,
      sourceKind: bestSource,
      sources: nextSources,
      at: Math.max(existing.at, cand.at),
      ...(cand.mtimeMs !== undefined ? { mtimeMs: Math.max(existing.mtimeMs ?? 0, cand.mtimeMs) } : {}),
      ...(cand.byteSize !== undefined ? { byteSize: cand.byteSize } : {}),
      ...(nextTurn !== undefined ? { turn: nextTurn } : {}),
      ...(cand.added !== undefined ? { added: cand.added } : {}),
      ...(cand.removed !== undefined ? { removed: cand.removed } : {}),
      ...(cand.description && !existing.description ? { description: cand.description } : {}),
      ...(cand.presentedKey && !existing.presentedKey ? { presentedKey: cand.presentedKey } : {}),
      ...(cand.deviceId && !existing.deviceId ? { deviceId: cand.deviceId } : {}),
      ...(cand.deviceName && !existing.deviceName ? { deviceName: cand.deviceName } : {}),
      ...(cand.attachmentId && !existing.attachmentId ? { attachmentId: cand.attachmentId } : {}),
      ...(cand.mimeType ? { mimeType: cand.mimeType } : {}),
    })
  }

  // Priority A: explicitly presented / delivered artifacts
  for (const p of presented) {
    const pKey = stableFileKey(p)
    upsert({
      rawPath: p.path,
      sourceKind: 'delivered',
      at: p.at || 0,
      turn: p.toolId ? toolTurnById.get(p.toolId) : undefined,
      description: p.description,
      title: p.title,
      presentedKey: pKey,
      deviceId: p.deviceId,
      deviceName: p.deviceName,
      attachmentId: p.attachmentId,
      byteSize: p.byteSize,
      mtimeMs: p.mtimeMs,
      mimeType: p.mimeType,
    })
  }

  // Priority B: applied file edits/creations from session changes
  for (const c of changes) {
    const abs = resolveRevealTargetPath(c.path, cwd) || c.path
    const turn = changeTurnByPath.get(normalizeLookupPath(c.path)) ?? changeTurnByPath.get(normalizeLookupPath(abs))
    upsert({
      rawPath: c.path,
      sourceKind: c.isNew ? 'created' : 'modified',
      at: c.at || 0,
      turn,
      added: c.added,
      removed: c.removed,
    })
  }

  // Priority C: non-diff write/create/export tool calls (e.g. generated binaries, images, PDFs)
  for (const w of writeToolArtifacts) {
    upsert({
      rawPath: w.path,
      sourceKind: w.isNew ? 'created' : 'modified',
      at: w.at,
      turn: w.turn,
    })
  }

  // Priority D: file links / inline-code file paths cited in assistant replies
  for (const msg of assistantMessages) {
    const refs = extractMarkdownFileRefs(msg.text, knownPaths)
    for (const ref of refs) {
      upsert({
        rawPath: ref.path,
        sourceKind: 'mentioned',
        at: msg.at,
        turn: msg.turn,
      })
    }
  }

  return [...byKey.values()].sort((a, b) => {
    const diffAt = (b.at || 0) - (a.at || 0)
    if (diffAt !== 0) return diffAt
    const diffPrio = SOURCE_PRIORITY[a.sourceKind] - SOURCE_PRIORITY[b.sourceKind]
    if (diffPrio !== 0) return diffPrio
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  })
}
