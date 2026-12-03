// The home workbench layout as a Markdown document (path `system/home`, frontmatter `type: workbench`).
// Pure functions, no React. Errors are structured like pages/docs/validate.ts: { code, line, params, expected, fix } (expected / fix are
// English prose for agents; the docs page localizes by code: docs.err.<CODE>.{msg,expect,fix}).
//
//   ---
//   type: workbench
//   created: 2026-11-01
//   density: normal        # compact | normal | relaxed
//   accent: default        # default | warm | cool
//   cards: bordered        # bordered | plain | divided
//   greeting: true         # true | false
//   ---
//   ## main                # the wide column; `## side` = the narrow one. Nothing else (max one side).
//   ### 今日日程            # one card per `###`
//
//   ```widget              # a built-in widget: id + optional {settings} (WIDGET_SPECS in lib/workbench.ts)
//   schedule {days: 2}
//   ```
//
//   ```query               # live task list
//   tasks project=论文项目A due=week
//   ```
//
//   Plain Markdown text.   # sandboxed: no raw HTML, no scripts
//
//   ![[projects/paper-a#目标]]   # read-only embed of one section of another document
//
//   - inbox                # legacy shorthand directly under `## main|side`: a card holding one widget
//
// Everything the parser cannot make sense of becomes an `error` block (rendered as an inline error card) that is written back verbatim.
import type { Lang } from './types.ts'
import {
  ACCENTS, CARD_STYLES, DENSITIES, DEFAULT_LAYOUT, HOME_LIMITS, WIDGET_IDS, WIDGET_SPECS, describeSetting, widgetSpec,
  type Accent, type CardBlock, type CardStyle, type Density, type HomeCard, type SettingValue, type WidgetId, type WorkbenchLayout,
} from './workbench.ts'

export const WORKBENCH_PATH = 'system/home'
/** Phone-specific home: the phone uses this doc when it exists (the Agent writes it), else `system/home` minus the cards phones leave out. */
export const WORKBENCH_MOBILE_PATH = 'system/home.mobile'
export const PHONE_HIDDEN_WIDGETS: WidgetId[] = ['calendar', 'agents', 'weekly_digest']

export type WbIssueCode =
  | 'E_FM_MISSING' | 'E_FM_UNCLOSED' | 'E_WB_TYPE' | 'E_WB_FM_VALUE' | 'E_WB_SECTION_UNKNOWN'
  | 'E_WB_ITEM_FORMAT' | 'E_WB_WIDGET_UNKNOWN' | 'E_WB_WIDGET_DUP' | 'E_WB_SETTING_FORMAT'
  | 'E_WB_SETTING_KEY' | 'E_WB_SETTING_VALUE' | 'E_WB_LIMIT' | 'E_WB_HTML' | 'E_WB_EMBED_FORMAT'
export interface WbIssue { code: WbIssueCode; line: number; params: Record<string, string | number>; expected: string; fix: string }

const FM_ENUMS: Record<string, readonly string[]> = {
  density: DENSITIES, accent: ACCENTS, cards: CARD_STYLES, greeting: ['true', 'false'],
}

export interface ParsedWorkbench { layout: WorkbenchLayout; errors: WbIssue[] }

const ITEM_RE = /^\s*(?:[-*]\s+)?([^\s{<]+)\s*(\{[^}]*\})?\s*(?:<!--.*-->)?\s*$/
const BULLET_RE = /^\s*[-*]\s+\S/
const EMBED_RE = /^\s*!\[\[([^\]#|]+?)(?:#([^\]|]+?))?\]\]\s*$/
const HTML_RE = /<\/?[A-Za-z][\w:-]*(?:\s[^>]*)?\/?>|<[A-Za-z][\w-]*\/[A-Za-z][^>]*>|<\/?[A-Za-z][\w:-]*\s*$/
const FENCE_OPEN = /^\s*(`{3,})\s*([\w-]*)\s*$/
const FENCE_ANY = /^\s*(`{3,})/

function parseValue(raw: string): SettingValue {
  const v = raw.trim()
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v)
  if (v === 'true') return true
  if (v === 'false') return false
  return v.replace(/^(['"])(.*)\1$/, '$2')
}

const fmt = (v: unknown) => (typeof v === 'string' && !/^[\w.-]+$/.test(v) ? JSON.stringify(v) : String(v))
const slotLine = (id: string, settings?: Record<string, SettingValue>) => {
  const kv = Object.entries(settings ?? {}).map(([k, v]) => `${k}: ${fmt(v)}`)
  return `${id}${kv.length ? ` {${kv.join(', ')}}` : ''}`
}

export function parseWorkbench(md: string): ParsedWorkbench {
  const errors: WbIssue[] = []
  const err = (code: WbIssueCode, line: number, params: WbIssue['params'], expected: string, fix: string) => errors.push({ code, line, params, expected, fix })
  const overCap = md.length > HOME_LIMITS.docChars
  if (overCap) err('E_WB_LIMIT', 1, { what: 'chars', max: HOME_LIMITS.docChars }, `the document is at most ${HOME_LIMITS.docChars} characters`, 'Shorten it: remove cards or long text')
  const lines = (overCap ? md.slice(0, HOME_LIMITS.docChars) : md).replace(/\r\n?/g, '\n').split('\n')
  const layout: WorkbenchLayout = { ...DEFAULT_LAYOUT, main: [], side: [], preface: { main: [], side: [] }, extra: [] }

  let i = 0
  if (lines[0]?.trim() !== '---') err('E_FM_MISSING', 1, {}, 'the document starts with a --- frontmatter block', 'Add "---\\ntype: workbench\\ncreated: YYYY-MM-DD\\n---" at the top')
  else {
    let closed = false
    for (i = 1; i < lines.length; i++) {
      if (lines[i].trim() === '---') { closed = true; i++; break }
      const m = lines[i].match(/^([A-Za-z_][\w-]*)\s*:\s*([^#]*?)\s*(?:#.*)?$/)
      if (!m) continue
      const [, k, v] = m
      if (k === 'type' && v !== 'workbench') err('E_WB_TYPE', i + 1, { value: v }, 'type: workbench', 'Change the line to "type: workbench"')
      if (FM_ENUMS[k]) {
        if (!FM_ENUMS[k].includes(v)) err('E_WB_FM_VALUE', i + 1, { key: k, value: v || '∅', list: FM_ENUMS[k].join(' | ') }, `${k} is one of ${FM_ENUMS[k].join(' | ')}`, `Set ${k} to one of the listed values`)
        else if (k === 'density') layout.density = v as Density
        else if (k === 'accent') layout.accent = v as Accent
        else if (k === 'cards') layout.cards = v as CardStyle
        else layout.showGreeting = v === 'true'
      }
    }
    if (!closed) { err('E_FM_UNCLOSED', 1, {}, 'the frontmatter ends with a --- line', 'Add a closing ---'); i = lines.length }
  }

  const seenWidget = new Map<string, number>()
  let section: 'main' | 'side' | 'unknown' | null = null
  let seenMainSide = false
  let card = null as HomeCard | null
  let legacy = false                                   // the open card came from a `- id` shorthand line
  let buf = null as { lines: string[]; line: number } | null
  let cardCount = 0

  const target = () => section === 'side' ? layout.side : layout.main
  const openCard = (title: string | undefined, line: number, isLegacy = false) => {
    card = { title, blocks: [], line }; legacy = isLegacy; target().push(card); cardCount++
    if (cardCount === HOME_LIMITS.cards + 1) err('E_WB_LIMIT', line, { what: 'cards', max: HOME_LIMITS.cards }, `at most ${HOME_LIMITS.cards} cards in main + side together`, 'Remove or merge cards')
  }
  const addBlock = (b: CardBlock) => {
    if (!card) openCard(undefined, b.line)
    const c = card!
    c.blocks.push(b)
    if (c.blocks.length === HOME_LIMITS.blocksPerCard + 1) err('E_WB_LIMIT', b.line, { what: 'blocks', max: HOME_LIMITS.blocksPerCard }, `at most ${HOME_LIMITS.blocksPerCard} blocks per card`, 'Split the card in two')
  }
  const flushMd = () => {
    if (!buf) return
    while (buf.lines.length && !buf.lines[buf.lines.length - 1].trim()) buf.lines.pop()
    const b = buf; buf = null
    if (!b.lines.length) return
    const text = b.lines.join('\n')
    // HTML outside code is rejected: markdown in a card is sandboxed to the card chrome
    let fence = 0, bad = ''
    for (const l of b.lines) {
      if (fence) { if (/^\s*(`{3,})\s*$/.test(l) && l.trim().length >= fence) fence = 0; continue }
      const f = FENCE_ANY.exec(l); if (f) { fence = f[1].length; continue }
      const hit = HTML_RE.exec(l.replace(/`[^`]*`/g, ''))
      if (hit) { bad = hit[0]; break }
    }
    if (bad) {
      err('E_WB_HTML', b.line, { found: bad.slice(0, 30) }, 'card text is plain Markdown: no raw HTML tags or scripts', 'Remove the tag, or put it in `inline code` / a code fence')
      addBlock({ kind: 'error', code: 'E_WB_HTML', params: { found: bad.slice(0, 30) }, raw: text, line: b.line }); return
    }
    if (text.length > HOME_LIMITS.mdChars) {
      err('E_WB_LIMIT', b.line, { what: 'text', max: HOME_LIMITS.mdChars }, `a text block is at most ${HOME_LIMITS.mdChars} characters`, 'Shorten it, or link to a document with ![[doc#Section]]')
      addBlock({ kind: 'error', code: 'E_WB_LIMIT', params: { what: 'text', max: HOME_LIMITS.mdChars }, raw: text, line: b.line }); return
    }
    addBlock({ kind: 'md', text, line: b.line })
  }

  /** `id {k: v}` → block; returns an error block instead when invalid. `raw` is what is written back for an error. */
  const widgetBlock = (spec: string, line: number, raw: string): CardBlock => {
    const mk = (code: WbIssueCode, params: WbIssue['params'], expected: string, fix: string): CardBlock => { err(code, line, params, expected, fix); return { kind: 'error', code, params, raw, line } }
    const m = spec.match(ITEM_RE)
    if (!m) return mk('E_WB_ITEM_FORMAT', { found: spec.trim().slice(0, 30) }, 'a widget block holds "id" or "id {key: value, …}"', 'Write e.g. todos {limit: 8}')
    const id = m[1]
    const def = widgetSpec(id)
    if (!def) return mk('E_WB_WIDGET_UNKNOWN', { id, list: WIDGET_IDS.join(', ') }, `a widget id from: ${WIDGET_IDS.join(', ')}`, 'Use the closest valid id or remove the block')
    if (seenWidget.has(id)) return mk('E_WB_WIDGET_DUP', { id, first: seenWidget.get(id)! }, 'each widget appears once in the document', `Remove this block or the one on line ${seenWidget.get(id)}`)
    seenWidget.set(id, line)
    let settings: Record<string, SettingValue> | undefined
    if (m[2]) {
      const inner = m[2].slice(1, -1).trim()
      if (inner) {
        settings = {}
        for (const pair of inner.split(',')) {
          const kv = pair.match(/^\s*([A-Za-z_]\w*)\s*:\s*(\S.*?)\s*$/)
          if (!kv) { err('E_WB_SETTING_FORMAT', line, { found: pair.trim() || '∅' }, 'inside {…}: comma separated "key: value"', 'Write {limit: 8}'); continue }
          const key = kv[1], val = parseValue(kv[2]), sd = def.settings[key]
          if (!sd) { err('E_WB_SETTING_KEY', line, { id, key, list: Object.keys(def.settings).join(', ') || '—' }, `settings of ${id}: ${Object.keys(def.settings).join(', ') || 'none'}`, 'Use a listed key or drop the setting'); continue }
          const okVal = sd.type === 'int' ? typeof val === 'number' && Number.isInteger(val) && val >= sd.min && val <= sd.max
            : sd.type === 'bool' ? typeof val === 'boolean' : typeof val === 'string' && sd.values.includes(val)
          if (!okVal) { err('E_WB_SETTING_VALUE', line, { id, key, value: String(val), expect: describeSetting(sd) }, `${key} is ${describeSetting(sd)} (default ${sd.default})`, `Set ${key} to ${describeSetting(sd)}`); continue }
          settings[key] = val
        }
        if (!Object.keys(settings).length) settings = undefined
      }
    }
    return { kind: 'widget', id: id as WidgetId, ...(settings ? { settings } : {}), line }
  }

  for (; i < lines.length; i++) {
    const raw = lines[i], ln = i + 1
    // fenced block: ```widget / ```query are blocks of the card, every other fence is part of the card's Markdown
    const fo = FENCE_OPEN.exec(raw)
    if (fo || FENCE_ANY.test(raw)) {
      const len = (fo ?? FENCE_ANY.exec(raw)!)[1].length
      const body: string[] = []; let j = i + 1
      while (j < lines.length && !(/^\s*(`{3,})\s*$/.test(lines[j]) && lines[j].trim().length >= len)) body.push(lines[j++])
      const closed = j < lines.length
      const rawBlock = lines.slice(i, closed ? j + 1 : j).join('\n')
      const lang = fo?.[2] ?? ''
      if (section === 'main' || section === 'side') {
        if ((lang === 'widget' || lang === 'query') && closed && len === 3) {
          flushMd()
          if (lang === 'widget') {
            const content = body.filter((l) => l.trim())
            if (content.length !== 1) { err('E_WB_ITEM_FORMAT', ln, { found: content.length ? `${content.length} lines` : '(empty)' }, 'a widget block holds exactly one line: "id" or "id {key: value}"', 'One ```widget block per widget'); addBlock({ kind: 'error', code: 'E_WB_ITEM_FORMAT', params: { found: content.length ? `${content.length} lines` : '(empty)' }, raw: rawBlock, line: ln }) }
            else addBlock(widgetBlock(content[0], ln + 1 + body.indexOf(content[0]), rawBlock))
          } else {
            const text = body.join('\n').trim()
            if (!text) { err('E_WB_ITEM_FORMAT', ln, { found: '(empty query)' }, 'a query block holds one query, e.g. "tasks project=… due=week"', 'Write a query line or remove the block'); addBlock({ kind: 'error', code: 'E_WB_ITEM_FORMAT', params: { found: '(empty query)' }, raw: rawBlock, line: ln }) }
            else addBlock({ kind: 'query', text, line: ln })
          }
        } else {
          if (!card) openCard(undefined, ln)
          else if (legacy) openCard(undefined, ln)
          if (!buf) buf = { lines: [], line: ln }
          buf.lines.push(...lines.slice(i, closed ? j + 1 : j))
        }
      } else if (seenMainSide) layout.extra.push(...lines.slice(i, closed ? j + 1 : j))
      i = closed ? j : j - 1
      continue
    }
    if (/^#\s/.test(raw)) { flushMd(); section = null; card = null; if (seenMainSide) layout.extra.push(raw); continue }
    const h2 = raw.match(/^##\s+(.+?)\s*$/)
    if (h2) {
      flushMd(); card = null
      const name = h2[1].toLowerCase()
      if (name === 'main' || name === 'side') { section = name; seenMainSide = true }
      else {
        section = 'unknown'
        err('E_WB_SECTION_UNKNOWN', ln, { name: h2[1] }, 'only two level-2 headings: "## main" (wide column) and "## side" (narrow column)', 'Rename the heading to main or side, or delete the section')
        if (seenMainSide) layout.extra.push(raw)
      }
      continue
    }
    if (section === null || section === 'unknown') { if (seenMainSide) layout.extra.push(raw); continue }

    const h3 = raw.match(/^###\s+(.+?)\s*$/)
    if (h3) { flushMd(); openCard(h3[1], ln); continue }

    if (!raw.trim()) { if (buf) buf.lines.push(raw); continue }

    const em = EMBED_RE.exec(raw)
    if (em || /^\s*!\[\[/.test(raw)) {
      flushMd()
      if (em) addBlock({ kind: 'embed', target: em[1].trim(), ...(em[2] ? { section: em[2].trim() } : {}), line: ln })
      else { err('E_WB_EMBED_FORMAT', ln, { found: raw.trim().slice(0, 30) }, 'an embed is alone on its line: ![[path-or-title]] or ![[path#Section]]', 'Fix the brackets, or remove the line'); addBlock({ kind: 'error', code: 'E_WB_EMBED_FORMAT', params: { found: raw.trim().slice(0, 30) }, raw, line: ln }) }
      continue
    }

    // legacy shorthand: bullets directly under the column heading = one card per widget
    if (BULLET_RE.test(raw) && (!card || legacy)) {
      flushMd(); openCard(undefined, ln, true)
      const b = widgetBlock(raw, ln, raw)
      card!.blocks.push(b)
      continue
    }
    // preface: quotes / comments before the first card are notes, kept verbatim
    if (!card && !buf && /^\s*(>|<!--)/.test(raw)) {
      (section === 'main' ? layout.preface.main : layout.preface.side).push(raw)
      if (/^\s*<!--/.test(raw) && !raw.includes('-->')) { while (++i < lines.length) { (section === 'main' ? layout.preface.main : layout.preface.side).push(lines[i]); if (lines[i].includes('-->')) break } }
      continue
    }
    if (!card || legacy) openCard(undefined, ln)
    if (!buf) buf = { lines: [], line: ln }
    buf.lines.push(raw)
  }
  flushMd()
  return { layout, errors: errors.sort((a, b) => a.line - b.line) }
}

/** Used by pages/docs/validate.ts when frontmatter says `type: workbench`. */
export const validateWorkbench = (md: string): WbIssue[] =>
  parseWorkbench(md).errors.filter((e) => e.code !== 'E_FM_MISSING' && e.code !== 'E_FM_UNCLOSED')

// ---- serialize --------------------------------------------------------------

const widgetList = WIDGET_SPECS.map((w) => w.id).join(', ')
const INTRO: Record<Lang, string[]> = {
  zh: [
    '# 首页工作台', '',
    '> 这篇文档就是首页：改它，首页立刻变。首页本身只读；要定制，请到「设置 → 首页」让 Agent 帮你改，或直接编辑本文。改之前先读 `system/AGENTS.md`。',
    '> - frontmatter：`density`（compact / normal / relaxed）、`accent`（default / warm / cool）、`cards`（bordered / plain / divided）、`greeting`（true / false）。',
    '> - `## main` 是宽栏，`## side` 是窄栏（最多这两栏）。每个 `###` 标题是一张卡片，卡片里可放：',
    '>   ` ```widget ` 内置组件（`id` 或 `id {设置}`）、` ```query ` 实时查询、普通 Markdown、`![[文档#小节]]` 只读嵌入。',
    '> - 组件 id：' + widgetList + '。',
  ],
  en: [
    '# Home workbench', '',
    '> This document is the home page: edit it and the home page changes at once. The home page itself is read-only; to customize, use Settings → Home (ask the agent) or edit this file. Read `system/AGENTS.md` before changing it.',
    '> - Frontmatter: `density` (compact / normal / relaxed), `accent` (default / warm / cool), `cards` (bordered / plain / divided), `greeting` (true / false).',
    '> - `## main` is the wide column, `## side` the narrow one (those two only). Each `###` heading is a card; a card may hold:',
    '>   a ` ```widget ` built-in widget (`id` or `id {settings}`), a ` ```query ` live query, plain Markdown, or a read-only `![[doc#Section]]` embed.',
    '> - Widget ids: ' + widgetList + '.',
  ],
}

const FM_KEYS = (l: WorkbenchLayout): [string, string][] => [
  ['density', l.density], ['accent', l.accent], ['cards', l.cards], ['greeting', String(l.showGreeting)],
]

const blockText = (b: CardBlock): string => {
  switch (b.kind) {
    case 'widget': return '```widget\n' + slotLine(b.id, b.settings) + '\n```'
    case 'query': return '```query\n' + b.text + '\n```'
    case 'embed': return `![[${b.target}${b.section ? '#' + b.section : ''}]]`
    case 'md': case 'error': return b.kind === 'md' ? b.text : b.raw
  }
}
const cardLines = (c: HomeCard): string[] => {
  const only = c.blocks.length === 1 ? c.blocks[0] : undefined
  if (!c.title && only?.kind === 'widget') return ['- ' + slotLine(only.id, only.settings)]          // legacy shorthand round-trips as itself
  if (!c.title && only?.kind === 'error' && BULLET_RE.test(only.raw)) return [only.raw]
  return [...(c.title ? [`### ${c.title}`] : []), ...c.blocks.flatMap((b, k) => (k || c.title ? ['', blockText(b)] : [blockText(b)]))]
}
const section = (name: string, cards: HomeCard[], preface: string[]): string[] => {
  const out = [`## ${name}`, ...preface, '']
  cards.forEach((c, k) => { out.push(...cardLines(c)); if (k < cards.length - 1) out.push('') })
  return out
}

/**
 * Layout -> Markdown. With `prev` (the current document text) everything before the first `## ` heading
 * (title, intro, extra frontmatter keys, `created`) is kept and only the four frontmatter fields + the two columns are rewritten.
 */
export function serializeWorkbench(layout: WorkbenchLayout, prev?: string, lang: Lang = 'zh'): string {
  let head: string[] | null = null
  if (prev !== undefined) {
    const pl = prev.replace(/\r\n?/g, '\n').split('\n')
    const fmEnd = pl[0]?.trim() === '---' ? pl.findIndex((l, k) => k > 0 && l.trim() === '---') : -1
    let cut = -1, fence = 0
    for (let k = fmEnd + 1; k < pl.length && fmEnd > 0; k++) {
      if (fence) { if (/^\s*(`{3,})\s*$/.test(pl[k]) && pl[k].trim().length >= fence) fence = 0; continue }
      const f = FENCE_ANY.exec(pl[k]); if (f) { fence = f[1].length; continue }
      if (/^##\s/.test(pl[k])) { cut = k; break }
    }
    if (cut > 0) head = pl.slice(0, cut)
  }
  if (!head) head = ['---', 'type: workbench', 'created: 2026-11-01', '---', '', ...INTRO[lang]]
  for (const [k, v] of FM_KEYS(layout)) {
    const fmEnd = head.findIndex((l, n) => n > 0 && l.trim() === '---')
    const idx = head.findIndex((l, n) => n > 0 && n < fmEnd && new RegExp(`^${k}\\s*:`).test(l))
    const comment = idx >= 0 ? (head[idx].match(/\s+#.*$/)?.[0] ?? '') : ''
    if (idx >= 0) head[idx] = `${k}: ${v}${comment}`
    else head.splice(fmEnd, 0, `${k}: ${v}`)
  }
  while (head.length && !head[head.length - 1].trim()) head.pop()
  const extra = layout.extra.length ? ['', ...layout.extra] : []
  while (extra.length && !extra[extra.length - 1].trim()) extra.pop()
  return [...head, '', ...section('main', layout.main, layout.preface.main), '', ...section('side', layout.side, layout.preface.side), ...extra, ''].join('\n')
}

const titled = (cards: HomeCard[], lang: Lang): HomeCard[] =>
  cards.map((c) => { const b = c.blocks[0]; return b?.kind === 'widget' && !c.title ? { ...c, title: widgetSpec(b.id)!.title[lang] } : c })

export const defaultWorkbenchText = (lang: Lang) =>
  serializeWorkbench({ ...DEFAULT_LAYOUT, main: titled(DEFAULT_LAYOUT.main, lang), side: titled(DEFAULT_LAYOUT.side, lang) }, undefined, lang)

/** The default phone home: no calendar card (the tab bar still has the calendar page) and no console shortcut. */
export const defaultMobileWorkbenchText = (lang: Lang) => {
  const keep = (cs: HomeCard[]) => cs.filter((c) => { const b = soleWidget(c); return !(b && PHONE_HIDDEN_WIDGETS.includes(b.id as WidgetId)) })
  return serializeWorkbench({ ...DEFAULT_LAYOUT, main: titled(keep(DEFAULT_LAYOUT.main), lang), side: titled(keep(DEFAULT_LAYOUT.side), lang) }, undefined, lang)
}

/** Same widgets / cards / settings (ignores source line numbers). */
export const sameLayout = (a: WorkbenchLayout, b: WorkbenchLayout) =>
  serializeWorkbench(a, undefined) === serializeWorkbench(b, undefined)

/** The one card = one widget shape ("whole-card widget") the renderer shows without extra chrome. */
export const soleWidget = (c: HomeCard) => (c.blocks.length === 1 && c.blocks[0].kind === 'widget' ? c.blocks[0] : null)

// ---- embeds -----------------------------------------------------------------

/**
 * The text an `![[doc#Section]]` embed shows: the section under the first heading whose text equals `section` (case-insensitive),
 * up to the next heading of the same or a higher level; without `section` the whole body. Frontmatter is dropped, machine comments are
 * left to the Markdown renderer, the result is capped at HOME_LIMITS.embedLines. `null` = the section does not exist.
 */
export function extractSection(body: string, section?: string): { text: string; truncated: boolean } | null {
  let lines = body.replace(/\r\n?/g, '\n').split('\n')
  if (lines[0]?.trim() === '---') { const end = lines.findIndex((l, k) => k > 0 && l.trim() === '---'); if (end > 0) lines = lines.slice(end + 1) }
  if (section) {
    const want = section.trim().toLowerCase()
    let from = -1, level = 0, fence = 0
    const out: string[] = []
    for (let k = 0; k < lines.length; k++) {
      const l = lines[k]
      if (fence) { if (/^\s*(`{3,})\s*$/.test(l) && l.trim().length >= fence) fence = 0; if (from >= 0) out.push(l); continue }
      const f = FENCE_ANY.exec(l); if (f) { fence = f[1].length; if (from >= 0) out.push(l); continue }
      const h = /^(#{1,6})\s+(.+?)\s*(?:<!--.*-->)?\s*$/.exec(l)
      if (h) {
        if (from < 0) { if (h[2].trim().toLowerCase() === want) { from = k; level = h[1].length } continue }
        if (h[1].length <= level) break
      }
      if (from >= 0) out.push(l)
    }
    if (from < 0) return null
    lines = out
  }
  while (lines.length && !lines[0].trim()) lines.shift()
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  const truncated = lines.length > HOME_LIMITS.embedLines
  return { text: lines.slice(0, HOME_LIMITS.embedLines).join('\n'), truncated }
}
