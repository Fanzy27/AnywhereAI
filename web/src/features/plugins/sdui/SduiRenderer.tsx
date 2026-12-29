/**
 * Closed 16-Primitive `sdui/v1` React Renderer (`0.2.0` Phase 2A, `design-final.md` §3.2.A).
 *
 * Implements ALL 16 orthogonal primitives:
 *   4 Layout:      Stack, SplitPane, Tabs, Grid
 *   8 Display:     Text, Markdown, Badge, KeyValueList, DataList (with itemAction), CodeDiffBlock, StatMetric, Image
 *   4 Interactive: Form, ActionButton, SelectFilter, EmptyState
 *
 * Security invariants:
 *  - ZERO `dangerouslySetInnerHTML`, ZERO raw HTML injection, ZERO external image tracking URLs.
 *  - `Image` loads ONLY strictly whitelisted Hub paths via Bearer fetch -> `blob:` object URL (revoked on unmount).
 *  - Validates node tree defensively before rendering.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useLang } from '../../../lib/i18n'
import { getHub } from '../../../lib/api/hub'
import { onTransportReset } from '../../../lib/api/transportReset'
import { resolvePluginText, type LocalizedText } from '../../../lib/api/plugins'
import { cx } from '../../../ui'
import { PluginIcon } from '../PluginIcon'
import {
  interpolateSduiString,
  isSafeSduiNavigateRoute,
  resolveJsonPath,
  resolveSduiTemplateObject,
  resolveWhitelistedSduiImagePath,
  type SduiAction,
  type SduiNode,
} from './types'
import { validateSduiNodeClient } from './validate'
import './sdui.css'

export interface SduiActionDispatchContext {
  data: unknown
  formValues?: Record<string, unknown>
}

export interface SduiRendererProps {
  pluginId: string
  node: SduiNode
  data?: unknown
  routeParams?: Record<string, string | undefined>
  sessionId?: string
  trustTier?: 'official' | 'verified' | 'community_local'
  filterValues?: Record<string, string>
  onFilterChange?: (paramKey: string, value: string) => void
  onAction?: (action: SduiAction, ctx: SduiActionDispatchContext) => Promise<void> | void
  /** Optional custom blob loader for unit tests or offline previews. */
  loadBlobUrl?: (whitelistedApiPath: string) => Promise<string | null>
  lang?: 'zh' | 'en'
}

/** Render safe inline text/links/code without any raw HTML or unsafe URL schemes. */
function renderSafeInlineMarkdown(line: string, keyPrefix: string): ReactNode[] {
  const parts: ReactNode[] = []
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(([^)]+)\))/g
  let last = 0
  let idx = 0
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(line)) !== null) {
    if (m.index > last) {
      parts.push(line.slice(last, m.index))
    }
    const tok = m[0]!
    if (tok.startsWith('`') && tok.endsWith('`')) {
      parts.push(<code key={`${keyPrefix}-c-${idx++}`} className="sdui-inline-code">{tok.slice(1, -1)}</code>)
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      parts.push(<strong key={`${keyPrefix}-b-${idx++}`}>{tok.slice(2, -2)}</strong>)
    } else if (tok.startsWith('[')) {
      const closeLabel = tok.indexOf('](')
      const label = tok.slice(1, closeLabel)
      const href = (m[2] ?? '').trim()
      let safeHref: string | null = null
      if (isSafeSduiNavigateRoute(href)) {
        safeHref = href
      } else if (/^https?:\/\//i.test(href)) {
        try {
          const parsed = new URL(href)
          if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password) {
            safeHref = parsed.href
          }
        } catch {
          safeHref = null
        }
      }
      if (safeHref) {
        parts.push(
          <a
            key={`${keyPrefix}-a-${idx++}`}
            className="sdui-link"
            href={safeHref}
            target={safeHref.startsWith('#/') ? undefined : '_blank'}
            rel={safeHref.startsWith('#/') ? undefined : 'noopener noreferrer'}
          >
            {label}
          </a>,
        )
      } else {
        parts.push(label)
      }
    }
    last = m.index + tok.length
  }
  if (last < line.length) parts.push(line.slice(last))
  return parts
}

function SafeMarkdownBlock({ text, maxHeightPx }: { text: string; maxHeightPx?: number }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const blocks: ReactNode[] = []
  let inCode = false
  let codeLines: string[] = []
  let listItems: string[] = []

  const flushList = (key: number) => {
    if (listItems.length === 0) return
    blocks.push(
      <ul key={`ul-${key}`} className="sdui-md-list">
        {listItems.map((li, i) => <li key={i}>{renderSafeInlineMarkdown(li, `li-${key}-${i}`)}</li>)}
      </ul>,
    )
    listItems = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (line.trim().startsWith('```')) {
      flushList(i)
      if (inCode) {
        blocks.push(<pre key={`pre-${i}`} className="sdui-md-pre"><code>{codeLines.join('\n')}</code></pre>)
        codeLines = []
        inCode = false
      } else {
        inCode = true
      }
      continue
    }
    if (inCode) {
      codeLines.push(line)
      continue
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line)
    if (bullet) {
      listItems.push(bullet[1]!)
      continue
    }
    flushList(i)
    const heading = /^(#{1,3})\s+(.*)$/.exec(line)
    if (heading) {
      const lvl = heading[1]!.length
      const cls = `sdui-md-h${lvl}`
      blocks.push(<div key={`h-${i}`} className={cls}>{renderSafeInlineMarkdown(heading[2]!, `h-${i}`)}</div>)
      continue
    }
    if (!line.trim()) continue
    blocks.push(<p key={`p-${i}`} className="sdui-md-p">{renderSafeInlineMarkdown(line, `p-${i}`)}</p>)
  }
  flushList(lines.length)
  if (inCode && codeLines.length > 0) {
    blocks.push(<pre key="pre-end" className="sdui-md-pre"><code>{codeLines.join('\n')}</code></pre>)
  }

  return (
    <div
      className="sdui-markdown"
      data-sdui-primitive="Markdown"
      style={maxHeightPx ? { maxHeight: `${maxHeightPx}px`, overflowY: 'auto' } : undefined}
    >
      {blocks}
    </div>
  )
}

const SAFE_SDUI_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
])

function SduiSafeImage({
  pluginId,
  node,
  data,
  sessionId,
  trustTier,
  loadBlobUrl,
}: {
  pluginId: string
  node: Extract<SduiNode, { type: 'Image' }>
  data: unknown
  sessionId?: string
  trustTier?: 'official' | 'verified' | 'community_local'
  loadBlobUrl?: (whitelistedApiPath: string) => Promise<string | null>
}) {
  const isOfficial = trustTier === 'official' || (trustTier === undefined && pluginId.startsWith('anywhere.'))
  const apiPath = useMemo(() => {
    const resolved = resolveWhitelistedSduiImagePath(pluginId, node, data)
    // Third-party plugins may ONLY load their own plugin-scoped blobs, never arbitrary Core attachments
    if (resolved && resolved.startsWith('/api/v1/attachments/') && !isOfficial) {
      return null
    }
    return resolved
  }, [pluginId, node, data, isOfficial])
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    let objectUrl: string | null = null
    setSrc(null)
    setFailed(false)
    if (!apiPath) {
      setFailed(true)
      return
    }
    const ctl = new AbortController()
    const offReset = onTransportReset(() => ctl.abort())
    const timer = setTimeout(() => ctl.abort(), 15_000)
    const run = async () => {
      try {
        if (loadBlobUrl) {
          const url = await loadBlobUrl(apiPath)
          if (!cancelled) {
            if (url) setSrc(url)
            else setFailed(true)
          }
          return
        }
        const hub = getHub()
        if (!hub) {
          if (!cancelled) setFailed(true)
          return
        }
        const headers: Record<string, string> = { Authorization: `Bearer ${hub.token}` }
        if (sessionId) headers['X-AA-Session-Id'] = sessionId
        const resp = await fetch(`${hub.url.replace(/\/+$/, '')}${apiPath}`, {
          headers,
          redirect: 'error',
          signal: ctl.signal,
        })
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        const ct = (resp.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
        if (ct && !SAFE_SDUI_IMAGE_MIMES.has(ct)) {
          throw new Error(`Unsafe SDUI image content-type: ${ct}`)
        }
        const blob = await resp.blob()
        objectUrl = URL.createObjectURL(blob)
        if (!cancelled) setSrc(objectUrl)
      } catch {
        if (!cancelled) setFailed(true)
      } finally {
        clearTimeout(timer)
        offReset()
      }
    }
    void run()
    return () => {
      cancelled = true
      clearTimeout(timer)
      offReset()
      ctl.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [apiPath, loadBlobUrl, sessionId])

  const alt = node.alt ? interpolateSduiString(node.alt, data) : ''
  if (!apiPath || failed) {
    return (
      <div className="sdui-image-placeholder" data-sdui-primitive="Image" role="img" aria-label={alt || 'Image unavailable'}>
        {alt || 'Image unavailable'}
      </div>
    )
  }
  if (!src) {
    return <div className="sdui-image-loading" data-sdui-primitive="Image" aria-busy="true" />
  }
  return (
    <img
      className="sdui-image"
      data-sdui-primitive="Image"
      src={src}
      alt={alt}
      loading="lazy"
      style={node.maxHeightPx ? { maxHeight: `${node.maxHeightPx}px` } : undefined}
    />
  )
}

function SduiTabsNode({
  node,
  lang,
  renderChild,
}: {
  node: Extract<SduiNode, { type: 'Tabs' }>
  lang: 'zh' | 'en'
  renderChild: (child: SduiNode) => ReactNode
}) {
  const [activeId, setActiveId] = useState<string>(node.tabs[0]?.id ?? '')
  const activeTab = node.tabs.find((t) => t.id === activeId) ?? node.tabs[0]
  return (
    <div className="sdui-tabs" data-sdui-primitive="Tabs">
      <div className="sdui-tablist" role="tablist">
        {node.tabs.map((tab) => {
          const selected = tab.id === activeTab?.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              className={cx('sdui-tab-btn', selected && 'is-active')}
              onClick={() => setActiveId(tab.id)}
            >
              {resolvePluginText(tab.label, lang)}
            </button>
          )
        })}
      </div>
      {activeTab && (
        <div className="sdui-tab-panel" role="tabpanel">
          {renderChild(activeTab.content)}
        </div>
      )}
    </div>
  )
}

function SduiDataListNode({
  node,
  data,
  lang,
  onAction,
  renderItem,
}: {
  node: Extract<SduiNode, { type: 'DataList' }>
  data: unknown
  lang: 'zh' | 'en'
  onAction?: (action: SduiAction, ctx: SduiActionDispatchContext) => Promise<void> | void
  renderItem: (child: SduiNode, itemData: unknown) => ReactNode
}) {
  const [search, setSearch] = useState('')
  const rawItems = resolveJsonPath(data, node.itemsPath)
  const items = Array.isArray(rawItems) ? rawItems : []

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return items
    return items.filter((item) => JSON.stringify(item).toLowerCase().includes(q))
  }, [items, search])

  const groups = useMemo(() => {
    const groupKey = node.groupBy
    if (!groupKey || groupKey === '__proto__' || groupKey === 'constructor' || groupKey === 'prototype') {
      return [{ key: '', items: filtered }]
    }
    const map = new Map<string, unknown[]>()
    for (const item of filtered) {
      const rawKey = item && typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, groupKey)
        ? (item as Record<string, unknown>)[groupKey]
        : undefined
      const key = rawKey !== undefined && rawKey !== null ? String(rawKey) : ''
      const arr = map.get(key) ?? []
      arr.push(item)
      map.set(key, arr)
    }
    return [...map.entries()].map(([key, list]) => ({ key, items: list }))
  }, [filtered, node.groupBy])

  return (
    <div className="sdui-datalist" data-sdui-primitive="DataList">
      {node.searchable && (
        <input
          type="search"
          className="sdui-search-input"
          value={search}
          placeholder={lang === 'zh' ? '筛选列表…' : 'Filter items…'}
          onChange={(e) => setSearch(e.target.value)}
        />
      )}
      {filtered.length === 0 ? (
        <div className="sdui-datalist-empty">
          {node.emptyText ? resolvePluginText(node.emptyText, lang) : (lang === 'zh' ? '暂无数据' : 'No items')}
        </div>
      ) : (
        groups.map((grp, gi) => (
          <div key={`g-${gi}-${grp.key}`} className="sdui-datalist-group">
            {grp.key && <div className="sdui-datalist-group-title">{grp.key}</div>}
            <ul className="sdui-datalist-items">
              {grp.items.map((item, idx) => {
                const key = (item && typeof item === 'object' && 'id' in item ? String((item as { id: unknown }).id) : String(idx))
                const content = renderItem(node.itemTemplate, item)
                if (node.itemAction && onAction) {
                  return (
                    <li key={key} className="sdui-datalist-row is-clickable">
                      <button
                        type="button"
                        className="sdui-datalist-item-btn"
                        onClick={() => void onAction(node.itemAction!, { data: item })}
                      >
                        {content}
                      </button>
                    </li>
                  )
                }
                return <li key={key} className="sdui-datalist-row">{content}</li>
              })}
            </ul>
          </div>
        ))
      )}
    </div>
  )
}

function SduiFormNode({
  node,
  data,
  lang,
  onAction,
}: {
  node: Extract<SduiNode, { type: 'Form' }>
  data: unknown
  lang: 'zh' | 'en'
  onAction?: (action: SduiAction, ctx: SduiActionDispatchContext) => Promise<void> | void
}) {
  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(node.fields)) {
      if (field.type === 'array' || field.type === 'object') {
        init[key] = field.default !== undefined ? JSON.stringify(field.default, null, 2) : (field.type === 'array' ? '[]' : '{}')
      } else {
        init[key] = field.default ?? (field.type === 'boolean' ? false : (field.type === 'number' || field.type === 'integer') ? 0 : '')
      }
    }
    return init
  })
  const [formErr, setFormErr] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!onAction || submitting) return
    setFormErr(null)
    const parsedValues: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(node.fields)) {
      const raw = values[key]
      if (field.required) {
        const empty = raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())
        if (empty) {
          setFormErr(lang === 'zh' ? `请填写必填项：${resolvePluginText(field.title, lang)}` : `Required field missing: ${resolvePluginText(field.title, lang)}`)
          return
        }
      }
      if (field.type === 'array' || field.type === 'object') {
        if (typeof raw === 'string') {
          const trimmed = raw.trim()
          if (!trimmed) {
            parsedValues[key] = field.type === 'array' ? [] : {}
          } else {
            try {
              const parsed = JSON.parse(trimmed) as unknown
              if (field.type === 'array' && !Array.isArray(parsed)) throw new Error('expected JSON array')
              if (field.type === 'object' && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) throw new Error('expected JSON object')
              parsedValues[key] = parsed
            } catch {
              setFormErr(lang === 'zh' ? `字段「${resolvePluginText(field.title, lang)}」需要合法 JSON` : `Field "${resolvePluginText(field.title, lang)}" requires valid JSON`)
              return
            }
          }
        } else {
          parsedValues[key] = raw
        }
      } else {
        parsedValues[key] = raw
      }
    }
    setSubmitting(true)
    try {
      await onAction(node.submitAction, { data, formValues: parsedValues })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form className="sdui-form" data-sdui-primitive="Form" onSubmit={(e) => void handleSubmit(e)}>
      {formErr && <div className="sdui-error" role="alert">{formErr}</div>}
      {Object.entries(node.fields).map(([key, field]) => {
        const label = resolvePluginText(field.title, lang)
        const desc = field.description ? resolvePluginText(field.description, lang) : ''
        const val = values[key]
        const widget = field.uiWidget
        const isNumeric = field.type === 'number' || field.type === 'integer'
        const isJsonField = field.type === 'array' || field.type === 'object'
        return (
          <label key={key} className="sdui-form-field">
            <span className="sdui-form-label">
              {label}
              {field.required && <span aria-hidden> *</span>}
            </span>
            {desc && <span className="sdui-form-desc">{desc}</span>}
            {field.type === 'boolean' || widget === 'toggle' ? (
              <input
                type="checkbox"
                checked={Boolean(val)}
                onChange={(e) => setValues((prev) => ({ ...prev, [key]: e.target.checked }))}
              />
            ) : Array.isArray(field.enum) && field.enum.length > 0 ? (
              <select
                className="sdui-input"
                required={field.required}
                value={String(val ?? '')}
                onChange={(e) => {
                  const matched = field.enum?.find((opt) => String(opt) === e.target.value)
                  setValues((prev) => ({ ...prev, [key]: matched !== undefined ? matched : e.target.value }))
                }}
              >
                {field.enum.map((opt) => (
                  <option key={String(opt)} value={String(opt)}>{String(opt)}</option>
                ))}
              </select>
            ) : widget === 'textarea' || isJsonField ? (
              <textarea
                className="sdui-textarea"
                rows={3}
                required={field.required}
                value={String(val ?? '')}
                onChange={(e) => setValues((prev) => ({ ...prev, [key]: e.target.value }))}
              />
            ) : (
              <input
                className="sdui-input"
                type={field.secret || widget === 'password' ? 'password' : isNumeric ? 'number' : 'text'}
                required={field.required}
                step={field.type === 'integer' ? 1 : undefined}
                min={field.min ?? field.minimum}
                max={field.max ?? field.maximum}
                value={String(val ?? '')}
                onChange={(e) => setValues((prev) => ({
                  ...prev,
                  [key]: isNumeric ? Number(e.target.value) : e.target.value,
                }))}
              />
            )}
          </label>
        )
      })}
      <button type="submit" className="sdui-btn sdui-btn-primary" disabled={submitting}>
        {resolvePluginText(node.submitLabel, lang)}
      </button>
    </form>
  )
}

function SduiActionButtonNode({
  node,
  data,
  lang,
  onAction,
}: {
  node: Extract<SduiNode, { type: 'ActionButton' }>
  data: unknown
  lang: 'zh' | 'en'
  onAction?: (action: SduiAction, ctx: SduiActionDispatchContext) => Promise<void> | void
}) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const confirmText: LocalizedText | undefined = node.action.kind === 'api' ? node.action.confirm : undefined

  const trigger = async () => {
    if (!onAction || busy) return
    if (confirmText && !confirming) {
      setConfirming(true)
      return
    }
    setConfirming(false)
    setBusy(true)
    try {
      await onAction(node.action, { data })
    } finally {
      setBusy(false)
    }
  }

  return (
    <span className="sdui-action-wrap" data-sdui-primitive="ActionButton">
      <button
        type="button"
        className={cx('sdui-btn', `sdui-btn-${node.variant ?? 'secondary'}`)}
        disabled={busy}
        onClick={() => void trigger()}
      >
        {node.icon && !confirming && <PluginIcon name={node.icon} size={14} />}
        <span>{confirming ? (lang === 'zh' ? '确认执行' : 'Confirm') : resolvePluginText(node.label, lang)}</span>
      </button>
      {confirming && confirmText && (
        <span className="sdui-confirm-inline">
          <span>{resolvePluginText(confirmText, lang)}</span>
          <button type="button" className="sdui-btn sdui-btn-ghost" onClick={() => setConfirming(false)}>
            {lang === 'zh' ? '取消' : 'Cancel'}
          </button>
        </span>
      )}
    </span>
  )
}

function renderNodeInternal(
  node: SduiNode,
  data: unknown,
  ctx: {
    pluginId: string
    lang: 'zh' | 'en'
    routeParams?: Record<string, string | undefined>
    sessionId?: string
    trustTier?: 'official' | 'verified' | 'community_local'
    filterValues?: Record<string, string>
    onFilterChange?: (paramKey: string, value: string) => void
    onAction?: (action: SduiAction, actionCtx: SduiActionDispatchContext) => Promise<void> | void
    loadBlobUrl?: (whitelistedApiPath: string) => Promise<string | null>
  },
  key: string,
): ReactNode {
  const { lang } = ctx

  switch (node.type) {
    // ── 4 Layout Primitives ──────────────────────────────────────────────────────────────────
    case 'Stack':
      return (
        <div
          key={key}
          data-sdui-primitive="Stack"
          className={cx('sdui-stack', `sdui-dir-${node.direction}`, `sdui-gap-${node.gap ?? 'sm'}`)}
        >
          {node.children.map((child, i) => renderNodeInternal(child, data, ctx, `${key}-s-${i}`))}
        </div>
      )

    case 'SplitPane': {
      const pct = Math.round(Math.min(0.85, Math.max(0.15, node.ratio ?? 0.5)) * 100)
      return (
        <div
          key={key}
          data-sdui-primitive="SplitPane"
          className="sdui-split-pane"
          style={{ gridTemplateColumns: `${pct}% 1fr` }}
        >
          <div className="sdui-split-left">{renderNodeInternal(node.left, data, ctx, `${key}-l`)}</div>
          <div className="sdui-split-right">{renderNodeInternal(node.right, data, ctx, `${key}-r`)}</div>
        </div>
      )
    }

    case 'Tabs':
      return (
        <SduiTabsNode
          key={key}
          node={node}
          lang={lang}
          renderChild={(child) => renderNodeInternal(child, data, ctx, `${key}-tab`)}
        />
      )

    case 'Grid':
      return (
        <div key={key} data-sdui-primitive="Grid" className={cx('sdui-grid', `sdui-grid-cols-${node.cols}`)}>
          {node.children.map((child, i) => renderNodeInternal(child, data, ctx, `${key}-g-${i}`))}
        </div>
      )

    // ── 8 Display Primitives ─────────────────────────────────────────────────────────────────
    case 'Text': {
      const text = interpolateSduiString(node.value, data, ctx.routeParams)
      return (
        <div
          key={key}
          data-sdui-primitive="Text"
          className={cx('sdui-text', `sdui-text-${node.variant ?? 'body'}`)}
          style={node.maxLines ? { WebkitLineClamp: node.maxLines, display: '-webkit-box', WebkitBoxOrient: 'vertical', overflow: 'hidden' } : undefined}
        >
          {text}
        </div>
      )
    }

    case 'Markdown':
      return (
        <SafeMarkdownBlock
          key={key}
          text={interpolateSduiString(node.value, data, ctx.routeParams)}
          maxHeightPx={node.maxHeightPx}
        />
      )

    case 'Badge':
      return (
        <span key={key} data-sdui-primitive="Badge" className={cx('sdui-badge', `sdui-tone-${node.tone ?? 'neutral'}`)}>
          {interpolateSduiString(node.label, data, ctx.routeParams)}
        </span>
      )

    case 'KeyValueList':
      return (
        <dl key={key} data-sdui-primitive="KeyValueList" className="sdui-kv-list">
          {node.items.map((item, i) => (
            <div key={i} className="sdui-kv-row">
              <dt className="sdui-kv-key">{resolvePluginText(item.label, lang)}</dt>
              <dd className={cx('sdui-kv-val', item.mono && 'is-mono')}>
                {interpolateSduiString(item.value, data, ctx.routeParams)}
              </dd>
            </div>
          ))}
        </dl>
      )

    case 'DataList':
      return (
        <SduiDataListNode
          key={key}
          node={node}
          data={data}
          lang={lang}
          onAction={ctx.onAction}
          renderItem={(tpl, itemData) => renderNodeInternal(tpl, itemData, ctx, `${key}-item`)}
        />
      )

    case 'CodeDiffBlock': {
      const rawDiff = resolveJsonPath(data, node.diffPath)
      const diffText = typeof rawDiff === 'string' ? rawDiff : ''
      const allLines = diffText ? diffText.replace(/\r\n/g, '\n').split('\n') : []
      const visibleLines = node.maxLines ? allLines.slice(0, node.maxLines) : allLines
      return (
        <div key={key} data-sdui-primitive="CodeDiffBlock" className="sdui-diff-block">
          <div className="sdui-diff-head">
            <span className="sdui-diff-lang">{node.language ?? 'diff'}</span>
            {node.inlineAction && ctx.onAction && (
              <button
                type="button"
                className="sdui-btn sdui-btn-ghost"
                onClick={() => void ctx.onAction!(node.inlineAction!, { data })}
              >
                {lang === 'zh' ? '操作' : 'Action'}
              </button>
            )}
          </div>
          <pre className="sdui-diff-pre">
            {visibleLines.map((line, i) => {
              const cls = line.startsWith('+') && !line.startsWith('+++')
                ? 'is-add'
                : line.startsWith('-') && !line.startsWith('---')
                  ? 'is-del'
                  : line.startsWith('@@')
                    ? 'is-hunk'
                    : ''
              return <div key={i} className={cx('sdui-diff-line', cls)}>{line || ' '}</div>
            })}
          </pre>
        </div>
      )
    }

    case 'StatMetric':
      return (
        <div key={key} data-sdui-primitive="StatMetric" className={cx('sdui-stat', `sdui-tone-${node.tone ?? 'neutral'}`)}>
          <div className="sdui-stat-label">{resolvePluginText(node.label, lang)}</div>
          <div className="sdui-stat-value">{interpolateSduiString(node.value, data, ctx.routeParams)}</div>
          {node.delta && <div className="sdui-stat-delta">{interpolateSduiString(node.delta, data, ctx.routeParams)}</div>}
        </div>
      )

    case 'Image':
      return (
        <SduiSafeImage
          key={key}
          pluginId={ctx.pluginId}
          node={node}
          data={data}
          sessionId={ctx.sessionId}
          trustTier={ctx.trustTier}
          loadBlobUrl={ctx.loadBlobUrl}
        />
      )

    // ── 4 Interactive Primitives ─────────────────────────────────────────────────────────────
    case 'Form':
      return <SduiFormNode key={key} node={node} data={data} lang={lang} onAction={ctx.onAction} />

    case 'ActionButton':
      return <SduiActionButtonNode key={key} node={node} data={data} lang={lang} onAction={ctx.onAction} />

    case 'SelectFilter': {
      const current = ctx.filterValues?.[node.paramKey] ?? node.defaultValue ?? node.options[0]?.value ?? ''
      return (
        <select
          key={key}
          data-sdui-primitive="SelectFilter"
          className="sdui-select-filter"
          aria-label={node.paramKey}
          value={current}
          onChange={(e) => ctx.onFilterChange?.(node.paramKey, e.target.value)}
        >
          {node.options.map((opt) => (
            <option key={opt.value} value={opt.value}>{resolvePluginText(opt.label, lang)}</option>
          ))}
        </select>
      )
    }

    case 'EmptyState':
      return (
        <div key={key} data-sdui-primitive="EmptyState" className="sdui-empty-state">
          {node.icon && <PluginIcon name={node.icon} size={24} className="sdui-empty-icon" />}
          <div className="sdui-empty-title">{resolvePluginText(node.title, lang)}</div>
          {node.description && <div className="sdui-empty-desc">{resolvePluginText(node.description, lang)}</div>}
          {node.primaryAction && ctx.onAction && (
            <button
              type="button"
              className="sdui-btn sdui-btn-primary"
              onClick={() => void ctx.onAction!(node.primaryAction!, { data })}
            >
              {lang === 'zh' ? '继续' : 'Continue'}
            </button>
          )}
        </div>
      )
  }
}

export function SduiRenderer({
  pluginId,
  node,
  data = {},
  routeParams,
  sessionId,
  trustTier,
  filterValues,
  onFilterChange,
  onAction,
  loadBlobUrl,
  lang: langProp,
}: SduiRendererProps) {
  const ctxLang = useLang()
  const lang = langProp ?? ctxLang
  const validation = useMemo(() => validateSduiNodeClient(node), [node])

  if (!validation.ok) {
    return (
      <div className="sdui-error" data-testid="sdui-validation-error" role="alert">
        <strong>{lang === 'zh' ? 'SDUI 视图校验失败' : 'Invalid SDUI view'}</strong>
        <div>{validation.issues[0]}</div>
      </div>
    )
  }

  return (
    <div className="sdui-root" data-plugin-id={pluginId}>
      {renderNodeInternal(node, data, {
        pluginId,
        lang,
        routeParams,
        sessionId,
        trustTier,
        filterValues,
        onFilterChange,
        onAction,
        loadBlobUrl,
      }, 'root')}
    </div>
  )
}

export { resolveSduiTemplateObject }
