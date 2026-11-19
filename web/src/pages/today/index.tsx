/**
 * HOME / 首页 — a calm, READ-ONLY personal workbench.
 * Route id stays 'today'; nav label is "首页 / Home".
 *
 * Design contract (DESIGN.md):
 *   - Quiet by default: status pill only highlights when something needs you.
 *   - No edit mode, no drag, no size/add controls: customizing the home is a Settings matter (Settings → Home), done by
 *     asking the agent (skill /customize-docs) or editing the document `system/home` (lib/workbenchDoc.ts) by hand.
 *   - The layout is that Markdown document: it is parsed on every change, so edits made anywhere show up at once.
 *     Invalid parts render as inline error cards; a banner says where the first error is.
 *   - Cards only for things that need an action. Widgets use frameless rows. ≤1 accent fill per screen.
 */
import './today.css'
import { useEffect, useMemo, useState } from 'react'
import { CircleAlert, CircleCheck } from 'lucide-react'
import type { PageProps } from '../../App'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { NOW } from '../../data/mock'
import { HOME_LIMITS, takeLegacyLayout } from '../../lib/workbench'
import { WORKBENCH_PATH, WORKBENCH_MOBILE_PATH, defaultMobileWorkbenchText, defaultWorkbenchText, parseWorkbench, serializeWorkbench } from '../../lib/workbenchDoc'
import { Pill, Skeleton, cx } from '../../ui'
import { HomeCardView, useHomeCtx } from './Cards'

// ---- loading skeleton -------------------------------------------------------

function HomeSkeleton({ label }: { label: string }) {
  return (
    <div className="page page-narrow" role="status" aria-label={label}>
      <div className="stack gap-2 mb-4"><Skeleton w={180} h={30} /><Skeleton w={130} h={16} /></div>
      <div className="wb-grid">
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="wb-widget"><Skeleton h={120} /></div>
        ))}
      </div>
    </div>
  )
}

// ---- main page --------------------------------------------------------------

export default function Page({ go }: PageProps) {
  const s = useStore()
  const t = useT()
  const lang = useLang()
  const bp = useBreakpoint()
  const ctx = useHomeCtx(go)

  // fake load
  const [loading, setLoading] = useState(true)
  useEffect(() => { const id = setTimeout(() => setLoading(false), 280); return () => clearTimeout(id) }, [])

  // layout = the document system/home, parsed on every change (the page never writes it)
  const { documentBodies, putDocumentBody } = s
  const phoneHome = bp === 'phone'
  const source = phoneHome ? (documentBodies[WORKBENCH_MOBILE_PATH] ?? defaultMobileWorkbenchText(lang)) : (documentBodies[WORKBENCH_PATH] ?? defaultWorkbenchText(lang))
  const parsed = useMemo(() => parseWorkbench(source), [source])
  const layout = parsed.layout
  const docError = parsed.errors[0]

  // one-off: move the old localStorage layout into the document
  useEffect(() => {
    const legacy = takeLegacyLayout()
    if (legacy && documentBodies[WORKBENCH_PATH] === undefined) putDocumentBody(WORKBENCH_PATH, serializeWorkbench(legacy, undefined, lang))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // greeting
  const hour = NOW.getHours()
  const greetKey = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'
  const dateText = NOW.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'long', day: 'numeric', weekday: 'long',
  })

  // inbox status
  const blocking = s.inbox.filter((i) => i.urgency === 'blocking')
  const pending  = s.inbox.length

  // one main column + at most one side column, side only on wide screens (otherwise it stacks under main)
  const stacked = bp === 'phone' || bp === 'tablet'
  const capped = (cards: typeof layout.main, used: number) => cards.slice(0, Math.max(0, HOME_LIMITS.cards - used))
  const mainCards = capped(layout.main, 0)
  const sideCards = capped(layout.side, mainCards.length)
  const cols: [string, typeof mainCards][] = stacked ? [['main', [...mainCards, ...sideCards]]] : [['main', mainCards], ['side', sideCards]]

  if (loading) return <HomeSkeleton label={t('today.loading')} />

  return (
    <div className={cx('page', 'wb-page', `wb-density-${layout.density}`, `wb-cards-${layout.cards}`)}>
      {/* ---- header ---- */}
      <header className="wb-head">
        <div className="wb-head-left">
          <h1 className="wb-title">{layout.showGreeting ? t(`today.greet.${greetKey}`) : t('today.home.title')}</h1>
          <p className="wb-date">{dateText}</p>
        </div>

        <div className="wb-head-right">
          {/* inbox status pill */}
          {blocking.length > 0 ? (
            <button className="wb-pill-btn" onClick={() => go('inbox')}>
              <Pill tone="warn" icon={CircleAlert}>
                {t('today.pill.blocking', { n: blocking.length })}
              </Pill>
            </button>
          ) : pending > 0 ? (
            <button className="wb-pill-btn wb-pill-plain" onClick={() => go('inbox')}>
              {t('today.pill.pending', { n: pending })}
            </button>
          ) : (
            <span className="wb-pill-plain">
              <CircleCheck size={14} aria-hidden /> {t('today.pill.ok')}
            </span>
          )}
        </div>
      </header>

      {docError && (
        <div className="wb-banner" role="status">
          <span>{t('home.doc.invalid', { line: docError.line, msg: t(`docs.err.${docError.code}.msg`, docError.params) })}</span>
          <button className="wb-banner-btn" onClick={() => go('docs', phoneHome ? WORKBENCH_MOBILE_PATH : WORKBENCH_PATH)}>{t('home.doc.source')}</button>
        </div>
      )}

      {/* ---- cards ---- */}
      <main className={cx('wb-grid', !stacked && sideCards.length > 0 && 'has-side')} aria-label={t('today.home.title')}>
        {cols.map(([name, cards]) => cards.length === 0 ? null : (
          <div key={name} className={name === 'main' ? 'wb-main-col' : 'wb-side-col'}>
            {cards.map((card, k) => <div key={`${card.line}-${k}`} className="wb-slot"><HomeCardView card={card} go={go} ctx={ctx} /></div>)}
          </div>
        ))}
      </main>
    </div>
  )
}
