/**
 * Pure Markdown formatting & block insertion presets for LiveDoc.
 * Strictly emits plain standard Markdown — zero proprietary syntax.
 */

export type InlineFormatKind = 'bold' | 'italic' | 'strike' | 'code' | 'link' | 'wikilink'

export interface SelectionResult {
  nextValue: string
  nextStart: number
  nextEnd: number
}

const MARKERS: Record<Exclude<InlineFormatKind, 'link'>, { open: string; close: string }> = {
  bold: { open: '**', close: '**' },
  italic: { open: '*', close: '*' },
  strike: { open: '~~', close: '~~' },
  code: { open: '`', close: '`' },
  wikilink: { open: '[[', close: ']]' },
}

/**
 * Wraps or unwraps the selected range `[start, end]` in a Markdown textarea.
 * - If the selection is already surrounded by the marker (either inside or directly adjacent outside), unwraps cleanly.
 * - If selection is empty, inserts the marker pair with caret centered inside.
 * - For `link`, wraps `[label](https://)` and selects the URL placeholder for immediate typing/pasting.
 */
export function wrapMarkdownSelection(
  value: string,
  rawStart: number,
  rawEnd: number,
  kind: InlineFormatKind,
): SelectionResult {
  const start = Math.max(0, Math.min(rawStart, value.length))
  const end = Math.max(start, Math.min(rawEnd, value.length))
  const sel = value.slice(start, end)

  if (kind === 'link') {
    if (/^https?:\/\/\S+$/i.test(sel.trim())) {
      const url = sel.trim()
      const nextValue = value.slice(0, start) + `[](${url})` + value.slice(end)
      return { nextValue, nextStart: start + 1, nextEnd: start + 1 }
    }
    const urlPh = 'https://'
    const inserted = `[${sel}](${urlPh})`
    const nextValue = value.slice(0, start) + inserted + value.slice(end)
    if (!sel) {
      return { nextValue, nextStart: start + 1, nextEnd: start + 1 }
    }
    const urlStart = start + sel.length + 3
    return { nextValue, nextStart: urlStart, nextEnd: urlStart + urlPh.length }
  }

  const { open, close } = MARKERS[kind]

  // Case 1: markers sit directly outside the selected range
  const before = value.slice(Math.max(0, start - open.length), start)
  const after = value.slice(end, end + close.length)
  const isItalicInsideBold = kind === 'italic' && value.slice(Math.max(0, start - 2), start) === '**' && value.slice(end, end + 2) === '**'
  if (sel.length > 0 && before === open && after === close && !isItalicInsideBold) {
    const nextValue = value.slice(0, start - open.length) + sel + value.slice(end + close.length)
    return {
      nextValue,
      nextStart: start - open.length,
      nextEnd: end - open.length,
    }
  }

  // Case 2: markers sit inside the selected range itself
  if (sel.length >= open.length + close.length && sel.startsWith(open) && sel.endsWith(close)) {
    const inner = sel.slice(open.length, sel.length - close.length)
    const isBoldWhenTogglingItalic = kind === 'italic' && sel.startsWith('**') && sel.endsWith('**') && !sel.startsWith('***')
    if (!isBoldWhenTogglingItalic) {
      const nextValue = value.slice(0, start) + inner + value.slice(end)
      return {
        nextValue,
        nextStart: start,
        nextEnd: start + inner.length,
      }
    }
  }

  // Case 3: wrap selection (or insert empty pair with centered caret)
  const nextValue = value.slice(0, start) + open + sel + close + value.slice(end)
  return {
    nextValue,
    nextStart: start + open.length,
    nextEnd: start + open.length + sel.length,
  }
}

export interface BlockInsertPreset {
  id: 'h2' | 'h3' | 'todo' | 'bullet' | 'quote' | 'code' | 'table' | 'divider'
  labelKey: string
  shortcut: string
  /** Pure Markdown block text inserted on a new paragraph. */
  text: string
  /** Caret offset inside `text` after insertion. */
  caret: number
  /** Block kind passed to LiveDoc's active editor. */
  kind: string
  /** Bilingual search keywords for `/` slash command filtering. */
  keywords: readonly string[]
}

export const BLOCK_INSERT_PRESETS: readonly BlockInsertPreset[] = [
  { id: 'h2', labelKey: 'docs.block.h2', shortcut: '##', text: '## ', caret: 3, kind: 'h2', keywords: ['h2', 'heading', 'title', '标题', '二级标题'] },
  { id: 'h3', labelKey: 'docs.block.h3', shortcut: '###', text: '### ', caret: 4, kind: 'h3', keywords: ['h3', 'subheading', '小标题', '三级标题'] },
  { id: 'todo', labelKey: 'docs.block.todo', shortcut: '[ ]', text: '- [ ] ', caret: 6, kind: 'li', keywords: ['todo', 'task', 'checkbox', 'check', '待办', '任务'] },
  { id: 'bullet', labelKey: 'docs.block.bullet', shortcut: '-', text: '- ', caret: 2, kind: 'li', keywords: ['bullet', 'list', 'ul', '列表', '无序列表'] },
  { id: 'quote', labelKey: 'docs.block.quote', shortcut: '>', text: '> ', caret: 2, kind: 'quote', keywords: ['quote', 'callout', 'blockquote', '引用', '提示'] },
  { id: 'code', labelKey: 'docs.block.code', shortcut: '```', text: '```\n\n```', caret: 4, kind: 'code', keywords: ['code', 'snippet', 'fence', '代码', '代码块'] },
  { id: 'table', labelKey: 'docs.block.table', shortcut: '| |', text: '| 列 1 | 列 2 |\n| --- | --- |\n|  |  |', caret: 2, kind: 'table', keywords: ['table', 'grid', '表格'] },
  { id: 'divider', labelKey: 'docs.block.divider', shortcut: '---', text: '---', caret: 3, kind: 'p', keywords: ['divider', 'hr', 'line', 'separator', '分割线'] },
]

/** Filter `BLOCK_INSERT_PRESETS` by slash query (matches id, shortcut, localized label, or keywords). */
export function filterSlashPresets(query: string, labelOf: (preset: BlockInsertPreset) => string): BlockInsertPreset[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...BLOCK_INSERT_PRESETS]
  return BLOCK_INSERT_PRESETS.filter((p) => {
    if (p.id.includes(q) || p.shortcut.toLowerCase().includes(q)) return true
    if (labelOf(p).toLowerCase().includes(q)) return true
    return p.keywords.some((kw) => kw.toLowerCase().includes(q))
  })
}
