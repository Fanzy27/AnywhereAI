/**
 * Pure Markdown formatting & block insertion presets for LiveDoc.
 * Strictly emits plain standard Markdown — zero proprietary syntax.
 */

export type InlineFormatKind = 'bold' | 'italic' | 'code' | 'wikilink'

export interface SelectionResult {
  nextValue: string
  nextStart: number
  nextEnd: number
}

const MARKERS: Record<InlineFormatKind, { open: string; close: string }> = {
  bold: { open: '**', close: '**' },
  italic: { open: '*', close: '*' },
  code: { open: '`', close: '`' },
  wikilink: { open: '[[', close: ']]' },
}

/**
 * Wraps or unwraps the selected range `[start, end]` in a Markdown textarea.
 * - If the selection is already surrounded by the marker (either inside or directly adjacent outside), unwraps cleanly.
 * - If selection is empty, inserts the marker pair with caret centered inside.
 */
export function wrapMarkdownSelection(
  value: string,
  rawStart: number,
  rawEnd: number,
  kind: InlineFormatKind,
): SelectionResult {
  const start = Math.max(0, Math.min(rawStart, value.length))
  const end = Math.max(start, Math.min(rawEnd, value.length))
  const { open, close } = MARKERS[kind]
  const sel = value.slice(start, end)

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
}

export const BLOCK_INSERT_PRESETS: readonly BlockInsertPreset[] = [
  { id: 'h2', labelKey: 'docs.block.h2', shortcut: '##', text: '## ', caret: 3, kind: 'h2' },
  { id: 'h3', labelKey: 'docs.block.h3', shortcut: '###', text: '### ', caret: 4, kind: 'h3' },
  { id: 'todo', labelKey: 'docs.block.todo', shortcut: '[ ]', text: '- [ ] ', caret: 6, kind: 'li' },
  { id: 'bullet', labelKey: 'docs.block.bullet', shortcut: '-', text: '- ', caret: 2, kind: 'li' },
  { id: 'quote', labelKey: 'docs.block.quote', shortcut: '>', text: '> ', caret: 2, kind: 'quote' },
  { id: 'code', labelKey: 'docs.block.code', shortcut: '```', text: '```\n\n```', caret: 4, kind: 'code' },
  { id: 'table', labelKey: 'docs.block.table', shortcut: '| |', text: '| 列 1 | 列 2 |\n| --- | --- |\n|  |  |', caret: 2, kind: 'table' },
  { id: 'divider', labelKey: 'docs.block.divider', shortcut: '---', text: '---', caret: 3, kind: 'p' },
]
