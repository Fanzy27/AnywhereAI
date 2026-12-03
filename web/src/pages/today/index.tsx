/**
 * HOME / 首页 — 「今天有哪些事需要我推进、注意或拍板？」
 * A calm, READ-ONLY personal workbench.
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
import { useEffect, useMemo } from 'react'
import { CircleCheck } from 'lucide-react'
import { Search } from '../../ui/icons'
import type { PageProps } from '../../App'
import { useStore } from '../../lib/store'
import { getHub, useLiveMode } from '../../lib/api/hub'
import { computeSilentSources, useWeeklyDigest } from '../../lib/api/weeklyDigest'
import { useLang, useT } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { useActivePage } from '../../lib/active'
import { useDocActiveViewing, useReportViewedTarget } from '../../features/notifications/reminderReadStore'
import { NOW } from '../../lib/clock'
import { HOME_LIMITS, takeLegacyLayout } from '../../lib/workbench'
import { WORKBENCH_PATH, WORKBENCH_MOBILE_PATH, defaultMobileWorkbenchText, defaultWorkbenchText, parseWorkbench, serializeWorkbench } from '../../lib/workbenchDoc'
import { IconButton, cx } from '../../ui'
import { HomeCardView, useHomeCtx } from './Cards'
import { StarterChecklist } from './StarterChecklist'

// ---- main page --------------------------------------------------------------

export default function Page({ go }: PageProps) {
  const onActive = useActivePage()
  const s = useStore()
  const t = useT()
  const lang = useLang()
  const bp = useBreakpoint()
  const live = useLiveMode()
  const ctx = useHomeCtx(go)
  const activelyViewingToday = useDocActiveViewing(onActive, bp === 'phone')
  useReportViewedTarget('today', activelyViewingToday ? { kind: 'today' } : null)

  // No artificial loading state: the home layout is parsed synchronously from the document (or the packaged default),
  // so a kept-alive home paints in the same frame as the click.

  // layout = the document system/home, parsed on every change (the page never writes it)
  const { documentBodies, putDocumentBody } = s
  const phoneHome = bp === 'phone'
  // Phone: prefer the phone-specific document, then the REAL desktop home document (its widgets resolve live docs/todos),
  // and only fall back to the packaged phone default when neither document exists.
  const source = phoneHome
    ? (documentBodies[WORKBENCH_MOBILE_PATH] ?? documentBodies[WORKBENCH_PATH] ?? defaultMobileWorkbenchText(lang))
    : (documentBodies[WORKBENCH_PATH] ?? defaultWorkbenchText(lang))
  const parsed = useMemo(() => parseWorkbench(source), [source])
  // The mini calendar is a permanent part of Home, anchored at the BOTTOM of the right (side) column. Whatever the
  // workbench document says, there is exactly one calendar card and it sits last on the side; it is never removed.
  const layout = useMemo(() => {
    const hasCal = (c: { blocks: { kind: string; id?: string }[] }) => c.blocks.some((b) => b.kind === 'widget' && b.id === 'calendar')
    const fromSide = parsed.layout.side.find(hasCal)
    const fromMain = parsed.layout.main.find(hasCal)
    const calendar = fromSide ?? fromMain ?? { title: t('home.widget.calendar'), line: -1, blocks: [{ kind: 'widget' as const, id: 'calendar' as const, line: -1 }] }
    return {
      ...parsed.layout,
      main: parsed.layout.main.filter((c) => !hasCal(c)),
      side: [...parsed.layout.side.filter((c) => !hasCal(c)), calendar],
    }
  }, [parsed, t])
  const docError = parsed.errors[0]

  // one-off: move the old demo localStorage layout into the document (demo mode only; in live mode the hub owns system/home)
  useEffect(() => {
    if (getHub()) return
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
  // Reserve the last side slot for the calendar so a full side column can never clip it.
  const calendarCard = layout.side[layout.side.length - 1]
  const sideOthers = layout.side.slice(0, -1)
  const sideSlots = Math.max(0, HOME_LIMITS.cards - mainCards.length)
  const sideCards = [...sideOthers.slice(0, Math.max(0, sideSlots - 1)), ...(calendarCard ? [calendarCard] : [])]
  const cols: [string, typeof mainCards][] = stacked ? [['main', [...mainCards, ...sideCards]]] : [['main', mainCards], ['side', sideCards]]

  const hasWeeklyDigest = useMemo(
    () => [...mainCards, ...sideCards].some((c) => c.blocks.some((b) => b.kind === 'widget' && b.id === 'weekly_digest')),
    [mainCards, sideCards],
  )
  const weeklyDigest = useWeeklyDigest(7, live && !hasWeeklyDigest)
  const silentFallback = useMemo(
    () => (hasWeeklyDigest ? [] : computeSilentSources({ live, digest: weeklyDigest.data, demoSources: s.sources, nowMs: live ? undefined : NOW.getTime() })),
    [hasWeeklyDigest, live, weeklyDigest.data, s.sources],
  )

  return (
    <div className={cx('page', 'wb-page', `wb-density-${layout.density}`, `wb-cards-${layout.cards}`)}>
      {/* ---- header ---- */}
      <header className="wb-head">
        <div className="wb-head-left">
          <h1 className="wb-title">{layout.showGreeting ? t(`today.greet.${greetKey}`) : t('today.home.title')}</h1>
          <p className="wb-date">{dateText}</p>
        </div>

        <div className="wb-head-right">
          {bp === 'phone' && (
            <IconButton
              className="wb-search-btn"
              icon={Search}
              label={t('shell.search')}
              size={19}
              onClick={() => s.setCommandOpen(true)}
            />
          )}
          {/* inbox status pill (Alabaster Atelier: calm neutral pill + single terracotta dot when blocking) */}
          {blocking.length > 0 ? (
            <button className="wb-pill-btn wb-pill-blocking" onClick={() => go('inbox')}>
              <span className="terra-dot" aria-hidden />
              <span>{t('today.pill.blocking', { n: blocking.length })}</span>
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

      <StarterChecklist go={go} />

      {docError && (
        <div className="wb-banner" role="status">
          <span>{t('home.doc.invalid', { line: docError.line, msg: t(`docs.err.${docError.code}.msg`, docError.params) })}</span>
          <button className="wb-banner-btn" onClick={() => go('docs', phoneHome ? WORKBENCH_MOBILE_PATH : WORKBENCH_PATH)}>{t('home.doc.source')}</button>
        </div>
      )}

      {!hasWeeklyDigest && silentFallback.length > 0 && (
        <div className="wb-silent-alert" role="status">
          <div className="wb-silent-alert-copy">
            <span className="terra-dot" aria-hidden />
            <span className="clamp-1">{t('home.digest.silentBanner', { n: silentFallback.length, names: silentFallback.slice(0, 2).map((x) => x.name).join(' · ') })}</span>
          </div>
          <button
            type="button"
            className="wb-banner-btn"
            onClick={() => {
              const first = silentFallback[0]
              if (first.entityKind === 'calendar_sync') go('calendar', 'sync')
              else go('sources', first.id)
            }}
          >
            {t('home.digest.silentBannerAction')}
          </button>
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
