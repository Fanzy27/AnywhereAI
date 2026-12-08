/**
 * Visual Home Layout & Widget Customizer (TODAY-01).
 * Reads/writes `system/home` cleanly via `parseWorkbench` / `serializeWorkbench` (pure Markdown source of truth),
 * strictly omits retired widgets (`agents`, `weekly_digest`, `calendar`, `inbox`),
 * and can be mounted both inside Today's topbar modal and inline inside Settings > Home.
 */
import { useMemo } from 'react'
import { ArrowDown, ArrowUp, RotateCcw } from 'lucide-react'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import {
  widgetSpec,
  type Accent,
  type CardStyle,
  type Density,
  type HomeCard,
  type WidgetId,
  type WorkbenchLayout,
} from '../../lib/workbench'
import {
  WORKBENCH_PATH,
  defaultWorkbenchText,
  parseWorkbench,
  serializeWorkbench,
  soleWidget,
} from '../../lib/workbenchDoc'
import { Button, Switch, cx } from '../../ui'
import { HOME_RETIRED_WIDGETS } from './todayModel'

/** Active, non-retired home widgets supported by the visual editor. */
export const CUSTOMIZABLE_HOME_WIDGETS: readonly WidgetId[] = [
  'schedule',
  'todos',
  'projects',
  'recent_docs',
  'capture',
  'week_stats',
  'pinned',
  'running',
]

export function isRetiredHomeWidget(id: WidgetId): boolean {
  return HOME_RETIRED_WIDGETS.has(id) || id === 'inbox'
}

/** Filter retired/unsupported widget cards out of a HomeCard column for preview & editing. */
export function filterActiveHomeCards(cards: readonly HomeCard[]): HomeCard[] {
  return cards.filter((c) => {
    const sw = soleWidget(c)
    return !sw || !isRetiredHomeWidget(sw.id)
  })
}

function widgetSettingSpec(id: WidgetId): { key: 'days' | 'limit'; min: number; max: number; def: number } | null {
  if (id === 'schedule') return { key: 'days', min: 1, max: 7, def: 1 }
  if (id === 'todos') return { key: 'limit', min: 3, max: 20, def: 8 }
  if (id === 'projects') return { key: 'limit', min: 2, max: 12, def: 4 }
  if (id === 'recent_docs') return { key: 'limit', min: 3, max: 15, def: 6 }
  return null
}

function defaultCardForWidget(id: WidgetId, lang: 'zh' | 'en'): HomeCard {
  const spec = widgetSpec(id)
  const setting = widgetSettingSpec(id)
  return {
    title: spec?.title[lang] ?? id,
    blocks: [
      {
        kind: 'widget',
        id,
        line: 0,
        ...(setting ? { settings: { [setting.key]: setting.def } } : {}),
      },
    ],
    line: 0,
  }
}

export function HomeLayoutEditor({
  compact,
  onOpenSource,
}: {
  compact?: boolean
  onOpenSource?: () => void
}) {
  const t = useT()
  const lang = useLang()
  const { documentBodies, putDocumentBody, toast } = useStore()

  const source = documentBodies[WORKBENCH_PATH] ?? defaultWorkbenchText(lang)
  const parsed = useMemo(() => parseWorkbench(source), [source])
  const layout = parsed.layout

  const commitLayout = (next: WorkbenchLayout) => {
    const serialized = serializeWorkbench(next, source, lang)
    putDocumentBody(WORKBENCH_PATH, serialized)
  }

  // Gather active single-widget cards in display order (main then side), preserving non-widget custom cards untouched.
  const orderedWidgetCards = useMemo(() => {
    const all = [...layout.main, ...layout.side]
    const active: { id: WidgetId; card: HomeCard; column: 'main' | 'side' }[] = []
    const seen = new Set<WidgetId>()
    for (const c of layout.main) {
      const sw = soleWidget(c)
      if (sw && !isRetiredHomeWidget(sw.id) && !seen.has(sw.id)) {
        seen.add(sw.id)
        active.push({ id: sw.id, card: c, column: 'main' })
      }
    }
    for (const c of layout.side) {
      const sw = soleWidget(c)
      if (sw && !isRetiredHomeWidget(sw.id) && !seen.has(sw.id)) {
        seen.add(sw.id)
        active.push({ id: sw.id, card: c, column: 'side' })
      }
    }
    void all
    return active
  }, [layout.main, layout.side])

  const enabledIds = useMemo(() => new Set(orderedWidgetCards.map((x) => x.id)), [orderedWidgetCards])

  const rebuildWithWidgets = (nextList: { id: WidgetId; card: HomeCard }[]) => {
    // Preserve non-widget custom cards (queries/embeds/md), strip retired widgets
    const keepCustom = (cards: HomeCard[]) => cards.filter((c) => {
      const sw = soleWidget(c)
      return !sw
    })
    const nextMain: HomeCard[] = []
    const nextSide: HomeCard[] = []
    for (const item of nextList) {
      if (item.id === 'schedule' || item.id === 'week_stats' || item.id === 'pinned') {
        nextSide.push(item.card)
      } else {
        nextMain.push(item.card)
      }
    }
    nextMain.push(...keepCustom(layout.main))
    nextSide.push(...keepCustom(layout.side))
    commitLayout({ ...layout, main: nextMain, side: nextSide })
  }

  const toggleWidget = (id: WidgetId, on: boolean) => {
    if (on) {
      if (enabledIds.has(id)) return
      rebuildWithWidgets([...orderedWidgetCards, { id, card: defaultCardForWidget(id, lang) }])
    } else {
      rebuildWithWidgets(orderedWidgetCards.filter((x) => x.id !== id))
    }
  }

  const moveWidget = (id: WidgetId, dir: -1 | 1) => {
    const idx = orderedWidgetCards.findIndex((x) => x.id === id)
    if (idx < 0) return
    const nextIdx = idx + dir
    if (nextIdx < 0 || nextIdx >= orderedWidgetCards.length) return
    const copy = [...orderedWidgetCards]
    const [picked] = copy.splice(idx, 1)
    copy.splice(nextIdx, 0, picked!)
    rebuildWithWidgets(copy)
  }

  const updateWidgetSetting = (id: WidgetId, key: 'days' | 'limit', val: number) => {
    const nextList = orderedWidgetCards.map((item) => {
      if (item.id !== id) return item
      const b0 = item.card.blocks[0]
      if (!b0 || b0.kind !== 'widget') return item
      return {
        ...item,
        card: {
          ...item.card,
          blocks: [{ ...b0, settings: { ...(b0.settings ?? {}), [key]: val } }, ...item.card.blocks.slice(1)],
        },
      }
    })
    rebuildWithWidgets(nextList)
  }

  const resetDefault = () => {
    const prev = source
    putDocumentBody(WORKBENCH_PATH, defaultWorkbenchText(lang))
    toast(t('home.customize.resetDone'), {
      tone: 'ok',
      undo: () => putDocumentBody(WORKBENCH_PATH, prev),
    })
  }

  const densityOptions: Density[] = ['compact', 'normal', 'relaxed']
  const cardStyleOptions: CardStyle[] = ['bordered', 'plain', 'divided']
  const accentOptions: Accent[] = ['default', 'warm', 'cool']

  return (
    <div className={cx('hl-editor', compact && 'is-compact')} data-testid="home-layout-editor">
      {/* Appearance controls */}
      <div className="hl-section">
        <div className="hl-row">
          <div className="hl-row-label">
            <span>{t('home.customize.greeting')}</span>
          </div>
          <Switch
            checked={layout.showGreeting}
            onChange={(v) => commitLayout({ ...layout, showGreeting: v })}
            label={t('home.customize.greeting')}
          />
        </div>

        <div className="hl-row">
          <span className="hl-row-label">{t('home.customize.density')}</span>
          <div className="hl-seg" role="group" aria-label={t('home.customize.density')}>
            {densityOptions.map((d) => (
              <button
                key={d}
                type="button"
                className={cx('hl-seg-btn', layout.density === d && 'active')}
                aria-pressed={layout.density === d}
                onClick={() => commitLayout({ ...layout, density: d })}
                data-testid={`hl-density-${d}`}
              >
                {t(`home.customize.density.${d}`)}
              </button>
            ))}
          </div>
        </div>

        <div className="hl-row">
          <span className="hl-row-label">{t('home.customize.cards')}</span>
          <div className="hl-seg" role="group" aria-label={t('home.customize.cards')}>
            {cardStyleOptions.map((cs) => (
              <button
                key={cs}
                type="button"
                className={cx('hl-seg-btn', layout.cards === cs && 'active')}
                aria-pressed={layout.cards === cs}
                onClick={() => commitLayout({ ...layout, cards: cs })}
                data-testid={`hl-cards-${cs}`}
              >
                {t(`home.customize.cards.${cs}`)}
              </button>
            ))}
          </div>
        </div>

        <div className="hl-row">
          <span className="hl-row-label">{t('home.customize.accent')}</span>
          <div className="hl-seg" role="group" aria-label={t('home.customize.accent')}>
            {accentOptions.map((ac) => (
              <button
                key={ac}
                type="button"
                className={cx('hl-seg-btn', layout.accent === ac && 'active')}
                aria-pressed={layout.accent === ac}
                onClick={() => commitLayout({ ...layout, accent: ac })}
                data-testid={`hl-accent-${ac}`}
              >
                {t(`home.customize.accent.${ac}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Active widget toggles & ordering */}
      <div className="hl-section">
        <div className="hl-sec-head">
          <span className="eyebrow">{t('home.customize.widgets')}</span>
          <span className="faint">{t('home.customize.widgetsHint')}</span>
        </div>

        <ul className="hl-widget-list">
          {orderedWidgetCards.map((item, idx) => {
            const spec = widgetSpec(item.id)
            const setting = widgetSettingSpec(item.id)
            const b0 = item.card.blocks[0]
            const rawVal = b0?.kind === 'widget' ? Number(b0.settings?.[setting?.key ?? 'limit']) : NaN
            const curVal = Number.isFinite(rawVal) && rawVal > 0 ? rawVal : (setting?.def ?? 5)
            return (
              <li key={item.id} className="hl-widget-row" data-testid={`hl-widget-${item.id}`}>
                <Switch
                  checked={true}
                  onChange={(on) => toggleWidget(item.id, on)}
                  label={spec?.title[lang] ?? item.id}
                />
                <span className="hl-widget-name">{spec?.title[lang] ?? item.id}</span>
                {setting && (
                  <label className="hl-widget-num">
                    <span className="faint">{t(`home.customize.setting.${setting.key}`)}</span>
                    <input
                      type="number"
                      min={setting.min}
                      max={setting.max}
                      value={curVal}
                      onChange={(e) => {
                        const n = Math.max(setting.min, Math.min(setting.max, Number(e.target.value) || setting.def))
                        updateWidgetSetting(item.id, setting.key, n)
                      }}
                    />
                  </label>
                )}
                <div className="hl-widget-order">
                  <button
                    type="button"
                    className="hl-ord-btn"
                    disabled={idx === 0}
                    aria-label={t('home.customize.moveUp')}
                    onClick={() => moveWidget(item.id, -1)}
                  >
                    <ArrowUp size={13} aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="hl-ord-btn"
                    disabled={idx === orderedWidgetCards.length - 1}
                    aria-label={t('home.customize.moveDown')}
                    onClick={() => moveWidget(item.id, 1)}
                  >
                    <ArrowDown size={13} aria-hidden />
                  </button>
                </div>
              </li>
            )
          })}
          {CUSTOMIZABLE_HOME_WIDGETS.filter((id) => !enabledIds.has(id)).map((id) => {
            const spec = widgetSpec(id)
            return (
              <li key={id} className="hl-widget-row is-off" data-testid={`hl-widget-${id}`}>
                <Switch
                  checked={false}
                  onChange={(on) => toggleWidget(id, on)}
                  label={spec?.title[lang] ?? id}
                />
                <span className="hl-widget-name">{spec?.title[lang] ?? id}</span>
              </li>
            )
          })}
        </ul>
      </div>

      <div className="hl-foot">
        <Button size="sm" variant="ghost" icon={RotateCcw} onClick={resetDefault} data-testid="hl-reset">
          {t('home.customize.reset')}
        </Button>
        {onOpenSource && (
          <Button size="sm" variant="ghost" onClick={onOpenSource}>
            {t('home.doc.source')}
          </Button>
        )}
      </div>
    </div>
  )
}
