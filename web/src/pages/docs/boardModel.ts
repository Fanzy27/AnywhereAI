/**
 * Pure helpers for the docs board view (frontend-only): derive cards from the vault, filter and group them.
 * Imported by the page and by `web/scripts/docs-ui.mjs`.
 */
import type { DocNode } from '../../data/types'
import { isHtmlDocPath, stripHtmlToText } from './docMedia'
import { parseFrontmatter } from './validate'
import type { Flat } from './parts'

export interface BoardCard {
  path: string
  title: string
  type: string
  zone: DocNode['zone']
  /** First `##`-free prose line, shortened for the card. */
  snippet: string
  /** `frontmatter.status` when present (active/reading/done…). */
  status?: string
  by: 'human' | 'agent'
  agent?: string
  /** Minutes since the last change (the page's metaOf). */
  ago: number
  /** Open `- [ ]` tasks in the body. */
  openTodos: number
  /** Top-level folder title (or the document's type when it sits at the root). */
  folder: string
}

const bodyAfterFrontmatter = (body: string): string => {
  const fm = parseFrontmatter(body)
  const start = fm && 'end' in fm ? fm.end + 1 : 0
  return body.split('\n').slice(start).join('\n')
}

function linesOutsideCodeFences(text: string): string[] {
  const out: string[] = []
  let fence: { char: '`' | '~'; len: number } | null = null
  for (const line of text.split('\n')) {
    if (fence) {
      const cm = /^\s*(`{3,}|~{3,})\s*$/.exec(line)
      if (cm && cm[1]![0] === fence.char && cm[1]!.length >= fence.len) fence = null
      continue
    }
    const om = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
    if (om && !(om[1]![0] === '`' && (om[2] ?? '').includes('`'))) {
      fence = { char: om[1]![0] as '`' | '~', len: om[1]!.length }
      continue
    }
    out.push(line)
  }
  return out
}

export function cardSnippet(body: string, max = 140): string {
  const text = linesOutsideCodeFences(bodyAfterFrontmatter(body))
    .filter((line) => !line.startsWith('#') && !line.startsWith('>') && line.trim() !== '')
    .map((line) => line
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/!\[\[[^\]]+\]\]/g, '')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/^\s*[-*+]\s*(\[[ xX]\]\s*)?/, '')
      .replace(/[*`]/g, '')
      .trim())
    .filter(Boolean)
    .join(' ')
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text
}

export function openTodoCount(body: string): number {
  return linesOutsideCodeFences(bodyAfterFrontmatter(body))
    .filter((line) => /^\s*[-*+]\s*\[ \]\s+/.test(line))
    .length
}

function htmlCardSnippet(body: string, max = 140): string {
  const text = stripHtmlToText(body).replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text
}

/** Build one card per document (folders and sealed/system zone stay out of the board). */
export function buildBoardCards(files: readonly Flat[], bodyOf: (f: Flat) => string, metaOf: (f: Flat) => { by: 'human' | 'agent'; ago: number; agent?: string }): BoardCard[] {
  const out: BoardCard[] = []
  for (const f of files) {
    const n = f.node
    if (n.type === 'folder' || n.zone === 'sealed' || n.zone === 'system') continue
    const body = bodyOf(f)
    const isHtml = n.type === 'html' || isHtmlDocPath(n.path)
    const fm = isHtml ? null : parseFrontmatter(body)
    const fields = fm && 'fields' in fm ? (fm.fields as Record<string, unknown>) : {}
    const status = typeof fields['status'] === 'string' ? fields['status'] : undefined
    const meta = metaOf(f)
    const top = f.trail[0]
    out.push({
      path: n.path,
      title: n.title,
      type: n.type,
      zone: n.zone,
      snippet: isHtml ? htmlCardSnippet(body) : cardSnippet(body),
      ...(status ? { status } : {}),
      by: meta.by,
      ...(meta.agent ? { agent: meta.agent } : {}),
      ago: meta.ago,
      openTodos: isHtml ? 0 : openTodoCount(body),
      folder: top?.title ?? n.type,
    })
  }
  return out
}

export type BoardGroupBy = 'folder' | 'type' | 'status' | 'none'
export interface BoardFilters {
  owner: 'all' | 'human' | 'agent'
  type: string | 'all'
  /** Only documents changed in the last N minutes (0 = no time filter). */
  changedWithinMin: number
  q: string
}

export const DEFAULT_BOARD_FILTERS: BoardFilters = { owner: 'all', type: 'all', changedWithinMin: 0, q: '' }

export function filterBoardCards(cards: readonly BoardCard[], filters: BoardFilters): BoardCard[] {
  const q = filters.q.trim().toLowerCase()
  return cards.filter((card) => {
    if (filters.owner !== 'all' && card.by !== filters.owner) return false
    if (filters.type !== 'all' && card.type !== filters.type) return false
    if (filters.changedWithinMin > 0 && card.ago > filters.changedWithinMin) return false
    if (q !== '' && !(card.title.toLowerCase().includes(q) || card.snippet.toLowerCase().includes(q) || card.path.toLowerCase().includes(q))) return false
    return true
  })
}

export interface BoardGroup {
  key: string
  title: string
  cards: BoardCard[]
}

const unknownGroup = (kind: string): string => {
  if (kind === 'status') return '未设置'
  if (kind === 'type') return '其它'
  return '未分类'
}

export function groupBoardCards(cards: readonly BoardCard[], by: BoardGroupBy): BoardGroup[] {
  if (by === 'none') return [{ key: 'all', title: '', cards: [...cards] }]
  const groups = new Map<string, BoardCard[]>()
  for (const card of cards) {
    const value = by === 'folder' ? card.folder : by === 'type' ? card.type : card.status
    const key = value !== undefined && value !== '' ? value : unknownGroup(by)
    const list = groups.get(key)
    if (list) list.push(card)
    else groups.set(key, [card])
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'zh-Hans-CN'))
    .map(([key, list]) => ({ key, title: key, cards: list.sort((x, y) => x.ago - y.ago) }))
}
