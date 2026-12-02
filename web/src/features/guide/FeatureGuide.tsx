import './guide.css'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowRight } from 'lucide-react'
import { BrandIcon, Button, cx } from '../../ui'
import { Check, FileText, MessageCircle, Radio, X } from '../../ui/icons'
import type { PageId } from '../../lib/router'
import { useBreakpoint } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { getPrefs, setPrefs, usePrefs } from '../../pages/settings/prefs'
import {
  GUIDE_FLOWS,
  GUIDE_STEPS,
  advanceGuideStep,
  closeFeatureGuide,
  computePopoverPosition,
  computeSpotlightBox,
  markGuideSampleApproved,
  markGuideSampleDispatched,
  openFeatureGuide,
  selectGuideFlow,
  shouldAutoOpenGuide,
  useGuideState,
  type GuideFlowId,
  type RectBox,
  type SpotlightBox,
} from './guideModel'

function isElementVisible(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false
  const rect = el.getBoundingClientRect()
  if (rect.width < 8 || rect.height < 8) return false
  const style = window.getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
  return true
}

function resolveAnchorRect(
  selectors: readonly string[],
  viewport: { width: number; height: number },
  useCornerPetAnchor: boolean,
  bottomSafe = 4,
): RectBox {
  if (useCornerPetAnchor) {
    return {
      left: Math.max(12, viewport.width - 144),
      top: Math.max(60, viewport.height - 84),
      width: 124,
      height: 70,
    }
  }
  for (const sel of selectors) {
    const el = document.querySelector(sel)
    if (isElementVisible(el)) {
      const r = el.getBoundingClientRect()
      const top = Math.max(4, r.top)
      const left = Math.max(4, r.left)
      const right = Math.min(viewport.width - 4, r.right)
      const bottom = Math.min(viewport.height - bottomSafe, r.bottom)
      if (right - left >= 16 && bottom - top >= 16) {
        return { left, top, width: right - left, height: bottom - top }
      }
    }
  }
  return {
    left: Math.round(viewport.width / 2 - 140),
    top: Math.round(viewport.height / 2 - 80),
    width: 280,
    height: 160,
  }
}

export function FeatureGuide({
  page,
  go,
}: {
  page: PageId
  go: (p: PageId, param?: string) => void
}) {
  const t = useT()
  const bp = useBreakpoint()
  const isPhone = bp === 'phone'
  const prefs = usePrefs()
  const { toast } = useStore()
  const guide = useGuideState()
  const isDesktopApp = typeof window !== 'undefined' && Boolean(window.aaNative)

  const [docPreviewTab, setDocPreviewTab] = useState<'proj' | 'daily' | 'review'>('proj')
  const [spot, setSpot] = useState<SpotlightBox | null>(null)
  const [popPos, setPopPos] = useState<{ left: number; top: number }>({ left: 24, top: 84 })
  const [smooth, setSmooth] = useState(false)
  const popRef = useRef<HTMLDivElement>(null)
  const autoCheckedRef = useRef(false)

  // Auto-open once right after first-run setup finishes (or when `?aa-guide` / `#...?guide=1` is present).
  useEffect(() => {
    if (autoCheckedRef.current) return
    if (!prefs.onboardingDone) return
    if (page === 'settings') return
    if (shouldAutoOpenGuide(prefs, window.location.search, window.location.hash)) {
      autoCheckedRef.current = true
      openFeatureGuide()
    } else {
      autoCheckedRef.current = true
    }
  }, [prefs, page])

  const finishAndPersist = useCallback((showToast = false) => {
    closeFeatureGuide()
    if (!getPrefs().guideDone) setPrefs({ guideDone: true })
    if (showToast) toast(t('guide.toast.done'), { tone: 'ok' })
  }, [toast, t])

  // Escape key closes cleanly from either Picker or Tour.
  useEffect(() => {
    if (guide.phase === 'closed') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        finishAndPersist(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [guide.phase, finishAndPersist])

  const spec = GUIDE_STEPS[guide.flow][guide.step]

  // Navigate the real workspace route when entering or changing tour steps.
  useEffect(() => {
    if (guide.phase !== 'tour') return
    if (page !== spec.page) {
      go(spec.page)
    }
  }, [guide.phase, spec.page, page, go])

  const measure = useCallback((allowSmooth: boolean) => {
    if (guide.phase !== 'tour') return
    const vw = window.innerWidth
    const vh = window.innerHeight
    const selectors = isPhone && spec.phoneSelectors ? spec.phoneSelectors : spec.selectors
    const usePetCorner = Boolean(spec.cornerPetAnchor && isDesktopApp && !isPhone && prefs.desktopPet.enabled)

    // Gently bring real target widget into view when needed.
    if (!usePetCorner) {
      for (const sel of selectors) {
        const el = document.querySelector(sel)
        if (el instanceof HTMLElement && el.closest('.page-slot[data-active="on"]')) {
          const r = el.getBoundingClientRect()
          if (r.top < 72 || r.bottom > vh - (isPhone ? 92 : 24)) {
            el.scrollIntoView({ block: isPhone ? 'center' : 'nearest', behavior: 'instant' })
          }
          break
        }
      }
    }

    const raw = resolveAnchorRect(selectors, { width: vw, height: vh }, usePetCorner, isPhone ? 74 : 4)
    const box = computeSpotlightBox(raw, { width: vw, height: vh }, 6)
    const popEl = popRef.current
    const popW = Math.min(304, vw - 24)
    const popH = popEl?.offsetHeight || 196
    const prefer = isPhone && spec.phonePrefer ? spec.phonePrefer : spec.prefer
    const pos = computePopoverPosition(
      box,
      { width: popW, height: popH },
      { width: vw, height: vh },
      prefer,
      { top: isPhone ? 102 : 84, bottom: isPhone ? 76 : 16 },
    )
    setSmooth(allowSmooth)
    setSpot(box)
    setPopPos(pos)
  }, [guide.phase, isPhone, spec, isDesktopApp, prefs.desktopPet.enabled])

  // Re-measure right after route/step paint, plus short settle ticks for lazy-loaded pages.
  useLayoutEffect(() => {
    if (guide.phase !== 'tour') {
      setSpot(null)
      return
    }
    measure(true)
    const raf = requestAnimationFrame(() => measure(false))
    const t1 = window.setTimeout(() => measure(false), 120)
    const t2 = window.setTimeout(() => measure(false), 320)
    return () => {
      cancelAnimationFrame(raf)
      window.clearTimeout(t1)
      window.clearTimeout(t2)
    }
  }, [guide.phase, guide.flow, guide.step, guide.sampleApproved, docPreviewTab, page, isPhone, measure])

  useEffect(() => {
    if (guide.phase !== 'tour') return
    const onReflow = () => measure(false)
    window.addEventListener('resize', onReflow)
    window.addEventListener('scroll', onReflow, true)
    return () => {
      window.removeEventListener('resize', onReflow)
      window.removeEventListener('scroll', onReflow, true)
    }
  }, [guide.phase, measure])

  if (guide.phase === 'closed') return null

  /* ---------- ① 1-Card Scenario Picker Modal ---------- */
  if (guide.phase === 'picker') {
    const startFlow = (flow: GuideFlowId) => {
      if (!getPrefs().guideDone) setPrefs({ guideDone: true })
      selectGuideFlow(flow, 0)
    }
    return (
      <div className="fg-picker-backdrop" role="dialog" aria-modal="true" aria-labelledby="fg-picker-title">
        <div className="fg-picker-card">
          <div className="fg-pk-head">
            <span className="fg-pk-logo" aria-hidden>
              <BrandIcon brand="anywhere" size={26} />
            </span>
            <div>
              <h2 className="fg-pk-title" id="fg-picker-title">{t('guide.picker.title')}</h2>
              <p className="fg-pk-sub">{t('guide.picker.sub')}</p>
            </div>
          </div>

          <div className="fg-pick-list">
            <button type="button" className="fg-pick-btn" data-guide-pick="daily" onClick={() => startFlow('daily')}>
              <span className="fg-pick-ic" aria-hidden><MessageCircle size={17} strokeWidth={1.85} /></span>
              <span className="fg-pick-copy">
                <div className="fg-pick-name">{t('guide.flow.daily.title')}</div>
                <div className="fg-pick-desc">{t('guide.flow.daily.sub')}</div>
              </span>
              <ArrowRight size={15} className="fg-pick-arrow" aria-hidden />
            </button>

            <button type="button" className="fg-pick-btn is-featured" data-guide-pick="external" onClick={() => startFlow('external')}>
              <span className="fg-pick-ic" aria-hidden><Radio size={17} strokeWidth={1.85} /></span>
              <span className="fg-pick-copy">
                <div className="fg-pick-name">{t('guide.flow.external.title')}</div>
                <div className="fg-pick-desc">{t('guide.flow.external.sub')}</div>
              </span>
              <ArrowRight size={15} className="fg-pick-arrow" aria-hidden />
            </button>

            <button type="button" className="fg-pick-btn" data-guide-pick="project" onClick={() => startFlow('project')}>
              <span className="fg-pick-ic" aria-hidden><FileText size={17} strokeWidth={1.85} /></span>
              <span className="fg-pick-copy">
                <div className="fg-pick-name">{t('guide.flow.project.title')}</div>
                <div className="fg-pick-desc">{t('guide.flow.project.sub')}</div>
              </span>
              <ArrowRight size={15} className="fg-pick-arrow" aria-hidden />
            </button>
          </div>

          <div className="fg-pk-foot">
            <span>{t('guide.picker.foot')}</span>
            <Button variant="ghost" size="sm" onClick={() => finishAndPersist(false)}>
              {t('guide.picker.skip')}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  /* ---------- ② Live Multi-Page In-Place Spotlight Tour ---------- */
  const flowTabLabel = t(`guide.flow.${guide.flow}.tab`)
  const stepBadge = t('guide.step.counter', { flow: flowTabLabel, n: guide.step + 1, m: 2 })

  let title = ''
  let desc = ''
  let nextLabel = ''
  let altLabel = t('guide.action.skip')

  if (guide.flow === 'daily' && guide.step === 0) {
    title = t('guide.daily.s1.title')
    desc = t('guide.daily.s1.desc')
    nextLabel = t('guide.daily.s1.next')
  } else if (guide.flow === 'daily' && guide.step === 1) {
    const showDesktopPet = isDesktopApp && !isPhone
    title = t(showDesktopPet ? 'guide.daily.s2.desktop.title' : 'guide.daily.s2.web.title')
    desc = t(showDesktopPet ? 'guide.daily.s2.desktop.desc' : 'guide.daily.s2.web.desc')
    nextLabel = t('guide.daily.s2.next')
  } else if (guide.flow === 'external' && guide.step === 0) {
    title = t('guide.external.s1.title')
    desc = t('guide.external.s1.desc')
    nextLabel = t('guide.external.s1.next')
  } else if (guide.flow === 'external' && guide.step === 1) {
    title = t('guide.external.s2.title')
    desc = t('guide.external.s2.desc')
    nextLabel = t('guide.external.s2.next')
  } else if (guide.flow === 'project' && guide.step === 0) {
    title = t('guide.project.s1.title')
    desc = t('guide.project.s1.desc')
    nextLabel = t('guide.project.s1.next')
  } else {
    title = t('guide.project.s2.title')
    desc = t('guide.project.s2.desc')
    nextLabel = t('guide.project.s2.next')
    altLabel = t('guide.action.switch')
  }

  const handleNext = () => {
    const res = advanceGuideStep()
    if (res === 'finished') {
      finishAndPersist(true)
      go('today')
    }
  }

  const handleAlt = () => {
    if (guide.flow === 'project' && guide.step === 1) {
      openFeatureGuide()
    } else {
      finishAndPersist(false)
      go('today')
    }
  }

  return (
    <div className="fg-layer" data-guide-flow={guide.flow} data-guide-step={guide.step}>
      {/* Floating Top 3-Flow Switcher Pill */}
      <div className={cx('fg-flow-bar', isPhone && 'is-phone')} role="tablist" aria-label={t('guide.entry.title')}>
        {GUIDE_FLOWS.map((fid) => {
          const active = guide.flow === fid
          const seen = guide.seenFlows.includes(fid)
          return (
            <button
              key={fid}
              type="button"
              role="tab"
              aria-selected={active}
              className={cx('fg-flow-tab', active && 'is-active')}
              onClick={() => selectGuideFlow(fid, 0)}
            >
              {seen && <span className="fg-flow-chk" aria-hidden><Check size={12} strokeWidth={2.5} /></span>}
              <span>{t(`guide.flow.${fid}.tab`)}</span>
            </button>
          )
        })}
      </div>

      {/* Rounded-Cutout SVG Scrim + Terracotta Ring */}
      {spot && (
        <>
          <svg className="fg-spot-svg" aria-hidden="true" preserveAspectRatio="none">
            <defs>
              <mask id="aa-guide-spot-mask">
                <rect x="0" y="0" width="100%" height="100%" fill="white" />
                <rect
                  x={spot.left}
                  y={spot.top}
                  width={spot.width}
                  height={spot.height}
                  rx={spot.radius}
                  ry={spot.radius}
                  fill="black"
                />
              </mask>
            </defs>
            <rect
              x="0"
              y="0"
              width="100%"
              height="100%"
              fill={document.documentElement.dataset.theme === 'dark' ? 'rgba(0,0,0,0.56)' : 'rgba(18,18,18,0.34)'}
              mask="url(#aa-guide-spot-mask)"
            />
          </svg>
          <div
            className={cx('fg-spot-ring', smooth && 'is-smooth')}
            aria-hidden="true"
            style={{
              left: spot.left,
              top: spot.top,
              width: spot.width,
              height: spot.height,
              borderRadius: spot.radius,
            }}
          />
        </>
      )}

      {/* Compact In-Place Coachmark Popover */}
      <div
        ref={popRef}
        className={cx('fg-pop', smooth && 'is-smooth')}
        role="dialog"
        aria-live="polite"
        style={{ left: popPos.left, top: popPos.top }}
      >
        <div className="fg-pop-top">
          <span className="fg-pop-step">{stepBadge}</span>
          <button
            type="button"
            className="fg-pop-close"
            aria-label={t('guide.action.close')}
            onClick={() => finishAndPersist(false)}
          >
            <X size={15} strokeWidth={2} aria-hidden />
          </button>
        </div>

        <h3 className="fg-pop-title">{title}</h3>
        <p className="fg-pop-desc">{desc}</p>

        {/* Flow ① Step 2 (Desktop Electron): Quiet Cat Desktop Pet callout */}
        {guide.flow === 'daily' && guide.step === 1 && isDesktopApp && !isPhone && (
          <div className="fg-pet-chip">
            <BrandIcon brand="anywhere" size={18} />
            <span>{t('guide.daily.s2.desktop.badge')}</span>
          </div>
        )}

        {/* Flow ② Step 1: Zero-pollution 1-click Todo dispatch micro-try */}
        {guide.flow === 'external' && guide.step === 0 && (
          <div className="fg-mini-card">
            <div className="fg-mini-row">
              <div>
                <div className="fg-mini-title">{t('guide.external.s1.sampleTitle')}</div>
                <div className="fg-mini-meta">{t('guide.external.s1.sampleMeta')}</div>
              </div>
              <Button variant="primary" size="sm" onClick={markGuideSampleDispatched}>
                {t('guide.external.s1.tryBtn')}
              </Button>
            </div>
          </div>
        )}

        {/* Flow ② Step 2: Zero-pollution 1-click Inbox acceptance micro-try */}
        {guide.flow === 'external' && guide.step === 1 && (
          guide.sampleApproved ? (
            <div className="fg-mini-card is-ok">{t('guide.external.s2.approved')}</div>
          ) : (
            <div className="fg-mini-card is-terra">
              <div className="fg-mini-title">{t('guide.external.s2.cardTitle')}</div>
              <div className="fg-mini-files">
                <span className="fg-file-chip">experiment-summary.md</span>
                <span className="fg-file-chip">metrics-table.csv</span>
              </div>
              <div className="fg-mini-row" style={{ justifyContent: 'flex-start' }}>
                <Button variant="primary" size="sm" onClick={markGuideSampleApproved}>
                  {t('guide.external.s2.approveBtn')}
                </Button>
                <Button variant="ghost" size="sm" onClick={markGuideSampleApproved}>
                  {t('guide.external.s2.replyBtn')}
                </Button>
              </div>
            </div>
          )
        )}

        {/* Flow ③ Step 1: Visual routing + context carry chip */}
        {guide.flow === 'project' && guide.step === 0 && (
          <div className="fg-route-chip">{t('guide.project.s1.routeChip')}</div>
        )}

        {/* Flow ③ Step 2: Interactive 3-tab preview (Project Doc / Daily / Weekly & Monthly) */}
        {guide.flow === 'project' && guide.step === 1 && (
          <div className="fg-mini-card">
            <div className="fg-doc-tabs" role="tablist">
              {(['proj', 'daily', 'review'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={docPreviewTab === k}
                  className={cx('fg-doc-tab', docPreviewTab === k && 'is-on')}
                  onClick={() => setDocPreviewTab(k)}
                >
                  {t(`guide.project.s2.tab.${k}`)}
                </button>
              ))}
            </div>
            <div className="fg-doc-line">{t(`guide.project.s2.preview.${docPreviewTab}`)}</div>
          </div>
        )}

        <div className="fg-pop-foot">
          <Button variant="ghost" size="sm" onClick={handleAlt}>{altLabel}</Button>
          <Button variant="primary" size="sm" onClick={handleNext}>{nextLabel}</Button>
        </div>
      </div>
    </div>
  )
}
