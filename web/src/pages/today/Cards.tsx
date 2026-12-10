/**
 * Renders the cards of the home document (lib/workbenchDoc.ts). Read-only: no edit affordances.
 *   - a card that is just one widget → the widget itself (it brings its own header)
 *   - otherwise a card shell with the `###` title and its blocks: widget / query / markdown / embed / inline error card
 * Markdown and embeds are sandboxed to the card chrome: the docs renderer never emits raw HTML, only http(s) links, no scripts.
 */
import { useCallback, useMemo } from 'react'
import { CircleAlert, ExternalLink } from 'lucide-react'
import type { PageProps } from '../../App'
import { useStore } from '../../lib/store'
import { useDemoMode } from '../../lib/api/hub'
import { useLang, useT } from '../../lib/i18n'
import { HOME_LIMITS, type CardBlock, type HomeCard } from '../../lib/workbench'
import { WORKBENCH_PATH, extractSection, soleWidget } from '../../lib/workbenchDoc'
import { stripTemplatePlaceholderLines } from '../../lib/templates'
import { WIDGET_COMPONENTS } from '../../widgets'
import { BODIES } from '../docs/data'
import { Markdown, QueryBlock, type MdCtx } from '../docs/markdown'
import { SectionHeader, cx } from '../../ui'
import '../docs/docs.css'
import type { DocNode } from '../../data/types'
import { redirectPath } from '../../lib/shard'
import { openDocQuickPreview } from '../../features/docs/docQuickPreview'
import { truncateLines } from './todayModel'

const flat = (nodes: DocNode[]): DocNode[] => nodes.flatMap((n) => [n, ...(n.children ? flat(n.children) : [])])

export function useDocLookup() {
  const { docs, documentBodies } = useStore()
  const lang = useLang()
  const demo = useDemoMode()
  const files = useMemo(() => flat(docs).filter((n) => n.type !== 'folder'), [docs])
  const find = useCallback((target: string) => {
    const lc = target.toLowerCase()
    return files.find((n) => n.path === redirectPath(target)) ?? files.find((n) => n.title.toLowerCase() === lc) ?? null
  }, [files])
  const bodyOf = useCallback((path: string) => documentBodies[path] ?? (demo ? BODIES[lang][path] : undefined), [documentBodies, lang, demo])
  return { find, bodyOf }
}

function ErrorCard({ block, go }: { block: Extract<CardBlock, { kind: 'error' }>; go: PageProps['go'] }) {
  const t = useT()
  return (
    <div className="wb-errcard" role="alert">
      <div className="wb-errcard-h"><CircleAlert size={14} aria-hidden /> {t(`docs.err.${block.code}.msg`, block.params)}</div>
      <div className="wb-errcard-fix">{t(`docs.err.${block.code}.fix`, block.params)} · {t('home.doc.line', { line: block.line })}</div>
      <code>{block.raw.split('\n')[0].slice(0, 80)}</code>
      <div><button className="wb-banner-btn" onClick={() => go('docs', WORKBENCH_PATH)}>{t('home.doc.fix')}</button></div>
    </div>
  )
}

function Embed({ block, ctx, maxLines }: { block: Extract<CardBlock, { kind: 'embed' }>; ctx: MdCtx; maxLines?: number }) {
  const t = useT()
  const { find, bodyOf } = useDocLookup()
  const node = find(block.target)
  const body = node ? bodyOf(node.path) : undefined
  const got = body !== undefined ? extractSection(body, block.section) : null
  const label = `${node?.title ?? block.target}${block.section ? ` › ${block.section}` : ''}`
  if (!node || !got) return <p className="wb-embed-missing" role="status">{t(node ? 'home.embed.noSection' : 'home.embed.noDoc', { target: label })}</p>
  const cleaned = stripTemplatePlaceholderLines(got.text)
  if (!cleaned) return null
  const trimmed = maxLines !== undefined ? truncateLines(cleaned, maxLines) : { text: cleaned, truncated: false }
  const truncated = got.truncated || trimmed.truncated
  return (
    <div className="stack gap-2">
      <div className="row between"><span className="eyebrow">{label}</span>
        <button className="wb-embed-src" onClick={() => openDocQuickPreview({ path: node.path, title: node.title })}><ExternalLink size={12} aria-hidden /> {t('home.embed.open')}</button></div>
      <Markdown body={trimmed.text} ctx={ctx} />
      {truncated && <button className="wb-embed-src" onClick={() => openDocQuickPreview({ path: node.path, title: node.title })}>{t('home.embed.more')}</button>}
    </div>
  )
}

function Block({
  block, go, ctx, maxItems, maxEmbedLines, hideHeader,
}: {
  block: CardBlock
  go: PageProps['go']
  ctx: MdCtx
  maxItems?: number
  maxEmbedLines?: number
  hideHeader?: boolean
}) {
  switch (block.kind) {
    case 'widget': {
      const C = WIDGET_COMPONENTS[block.id]
      return C ? <C go={go} settings={block.settings} maxItems={maxItems} hideHeader={hideHeader} /> : null
    }
    case 'query': return <QueryBlock text={block.text} ctx={ctx} maxItems={maxItems} />
    case 'md': return <Markdown body={block.text} ctx={ctx} />
    case 'embed': return <Embed block={block} ctx={ctx} maxLines={maxEmbedLines} />
    case 'error': return <ErrorCard block={block} go={go} />
  }
}

export function HomeCardView({
  card, go, ctx, maxItems, maxEmbedLines, hideHeader,
}: {
  card: HomeCard
  go: PageProps['go']
  ctx: MdCtx
  maxItems?: number
  maxEmbedLines?: number
  hideHeader?: boolean
}) {
  const sole = soleWidget(card)
  if (sole) return <Block block={sole} go={go} ctx={ctx} maxItems={maxItems} maxEmbedLines={maxEmbedLines} hideHeader={hideHeader} />
  const blocks = card.blocks.slice(0, HOME_LIMITS.blocksPerCard)
  const onlyError = blocks.length > 0 && blocks.every((b) => b.kind === 'error')
  if (onlyError && !card.title) return <>{blocks.map((b, k) => <Block key={k} block={b} go={go} ctx={ctx} />)}</>
  if (hideHeader) {
    return (
      <div className="wb-card-body">
        {blocks.map((b, k) => <Block key={k} block={b} go={go} ctx={ctx} maxItems={maxItems} maxEmbedLines={maxEmbedLines} hideHeader />)}
      </div>
    )
  }
  return (
    <section className={cx('wb-widget', 'wb-card')} aria-label={card.title}>
      {card.title && <SectionHeader title={card.title} />}
      <div className="wb-card-body">{blocks.map((b, k) => <Block key={k} block={b} go={go} ctx={ctx} maxItems={maxItems} maxEmbedLines={maxEmbedLines} />)}</div>
    </section>
  )
}

export function useHomeCtx(_go?: PageProps['go']): MdCtx {
  const { find } = useDocLookup()
  return useMemo(() => ({
    resolve: (target: string) => { const n = find(target); return n ? { path: n.path, title: n.title } : null },
    open: (path: string) => openDocQuickPreview({ path }),
  }), [find])
}
