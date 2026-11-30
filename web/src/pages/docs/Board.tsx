/**
 * Docs board view (frontend-only): one card per document, grouped by folder / type / status, with quick filters.
 * This is the "many notes" view — the reading view stays a single article.
 */
import { useEffect, useMemo, useState } from 'react'
import { FolderTree, RotateCcw, UserRound } from 'lucide-react'
import { FileText, Plus, Search, AiMark } from '../../ui/icons'
import type { DocNode } from '../../data/types'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { Button, IconButton, Segmented, SelectField, cx } from '../../ui'
import { typeIcon, typeLabel, type Flat } from './parts'
import { buildBoardCards, DEFAULT_BOARD_FILTERS, filterBoardCards, groupBoardCards, type BoardCard, type BoardFilters, type BoardGroupBy } from './boardModel'

const BOARD_KEY = 'aa.docs.board.v1'
interface BoardPrefs { groupBy: BoardGroupBy; filters: BoardFilters }
const readPrefs = (): BoardPrefs => {
  try {
    const raw = JSON.parse(localStorage.getItem(BOARD_KEY) || '{}') as Partial<BoardPrefs>
    const groupBy: BoardGroupBy = raw.groupBy === 'folder' || raw.groupBy === 'type' || raw.groupBy === 'status' || raw.groupBy === 'none' ? raw.groupBy : 'folder'
    const f = raw.filters
    return {
      groupBy,
      filters: {
        owner: f?.owner === 'human' || f?.owner === 'agent' ? f.owner : 'all',
        type: typeof f?.type === 'string' && f.type !== '' ? f.type : 'all',
        changedWithinMin: typeof f?.changedWithinMin === 'number' && f.changedWithinMin > 0 ? f.changedWithinMin : 0,
        q: typeof f?.q === 'string' ? f.q : '',
      },
    }
  } catch { return { groupBy: 'folder', filters: DEFAULT_BOARD_FILTERS } }
}

export function Board({ files, bodyOf, metaOf, onOpen, onNew }: {
  files: Flat[]
  bodyOf: (f: Flat) => string
  metaOf: (f: Flat) => { by: 'human' | 'agent'; ago: number; agent?: string }
  onOpen: (path: string) => void
  onNew: () => void
}) {
  const t = useT(); const lang = useLang()
  const [prefs, setPrefs] = useState<BoardPrefs>(readPrefs)
  useEffect(() => { try { localStorage.setItem(BOARD_KEY, JSON.stringify(prefs)) } catch { /* blocked: prefs live for this tab */ } }, [prefs])
  const cards = useMemo(() => buildBoardCards(files, bodyOf, metaOf), [files, bodyOf, metaOf])
  const types = useMemo(() => [...new Set(cards.map((card) => card.type))].sort(), [cards])
  const filtered = useMemo(() => filterBoardCards(cards, prefs.filters), [cards, prefs.filters])
  const groups = useMemo(() => groupBoardCards(filtered, prefs.groupBy), [filtered, prefs.groupBy])
  const setFilters = (patch: Partial<BoardFilters>) => setPrefs((p) => ({ ...p, filters: { ...p.filters, ...patch } }))
  return (
    <div className="docs-home docs-board stack gap-4" data-testid="docs-board">
      <div className="docs-home-heading">
        <h2>{t('docs.board.title')}</h2>
        <span className="row gap-2">
          <Button variant="primary" icon={Plus} onClick={onNew}>{t('docs.board.new')}</Button>
          <IconButton icon={RotateCcw} label={t('docs.board.reset')} onClick={() => setPrefs({ groupBy: 'folder', filters: DEFAULT_BOARD_FILTERS })} />
        </span>
      </div>
      <div className="docs-board-toolbar">
        <Segmented value={prefs.groupBy} label={t('docs.board.groupBy')} onChange={(v) => setPrefs((p) => ({ ...p, groupBy: v as BoardGroupBy }))}
          options={[{ value: 'folder', label: t('docs.board.byFolder') }, { value: 'type', label: t('docs.board.byType') }, { value: 'status', label: t('docs.board.byStatus') }, { value: 'none', label: t('docs.board.byNone') }]} />
        <label className="docs-board-search"><Search size={14} aria-hidden /><input value={prefs.filters.q} onChange={(e) => setFilters({ q: e.target.value })} placeholder={t('docs.board.searchPh')} aria-label={t('docs.board.searchPh')} /></label>
        <SelectField
          variant="compact"
          className="docs-board-select"
          ariaLabel={t('docs.board.filterType')}
          sheetTitle={t('docs.board.filterType')}
          value={prefs.filters.type}
          options={[
            { value: 'all', label: t('docs.board.allTypes') },
            ...types.map((type) => ({ value: type, label: typeLabel(t, type) })),
          ]}
          onChange={(v) => setFilters({ type: v })}
        />
        <SelectField
          variant="compact"
          className="docs-board-select"
          ariaLabel={t('docs.board.filterOwner')}
          sheetTitle={t('docs.board.filterOwner')}
          value={prefs.filters.owner}
          options={[
            { value: 'all', label: t('docs.board.allOwners') },
            { value: 'agent', label: t('docs.board.agentOnly') },
            { value: 'human', label: t('docs.board.humanOnly') },
          ]}
          onChange={(v) => setFilters({ owner: v as BoardFilters['owner'] })}
        />
        <SelectField
          variant="compact"
          className="docs-board-select"
          ariaLabel={t('docs.board.filterTime')}
          sheetTitle={t('docs.board.filterTime')}
          value={String(prefs.filters.changedWithinMin)}
          options={[
            { value: '0', label: t('docs.board.anyTime') },
            { value: '1440', label: t('docs.board.last24h') },
            { value: '10080', label: t('docs.board.last7d') },
          ]}
          onChange={(v) => setFilters({ changedWithinMin: Number(v) })}
        />
        <span className="faint docs-board-count">{t('docs.board.count', { n: filtered.length })}</span>
      </div>
      {filtered.length === 0
        ? <div className="docs-board-empty">{t('docs.board.empty')}</div>
        : <div className="docs-board-groups">
          {groups.map((group) => (
            <section key={group.key} className="docs-board-group" aria-label={group.title || t('docs.board.all')}>
              {group.title !== '' && <div className="docs-board-group-head"><FolderTree size={14} aria-hidden /><span className="grow clamp-1">{group.title}</span><span className="faint">{group.cards.length}</span></div>}
              <div className="docs-board-grid">
                {group.cards.map((card) => <BoardCardView key={card.path} card={card} lang={lang} onOpen={() => onOpen(card.path)} />)}
              </div>
            </section>
          ))}
        </div>}
    </div>
  )
}

function BoardCardView({ card, lang, onOpen }: { card: BoardCard; lang: ReturnType<typeof useLang>; onOpen: () => void }) {
  const t = useT()
  const Ic = typeIcon(card.type)
  return (
    <button className={cx('docs-board-card', card.by === 'agent' && 'is-agent')} data-path={card.path} onClick={onOpen} title={card.path}>
      <span className="docs-board-card-top">
        <Ic size={15} strokeWidth={1.75} aria-hidden />
        <span className="clamp-1 docs-board-card-title">{card.title}</span>
        {card.openTodos > 0 && <span className="docs-board-todo">{card.openTodos}</span>}
      </span>
      <span className="docs-board-card-meta">
        <span className="docs-board-type">{typeLabel(t, card.type)}</span>
        {card.status !== undefined && <span className="docs-board-status">{card.status}</span>}
        <span className="grow" />
        {card.by === 'agent'
          ? <span className="agent-mark"><AiMark size={11} aria-hidden />{card.agent ?? t('common.agent')}</span>
          : <span className="muted"><UserRound size={11} aria-hidden />{t('common.you')}</span>}
        <span className="faint">{relTime(new Date(Date.now() - card.ago * 60_000).toISOString(), lang)}</span>
      </span>
      {card.snippet !== '' && <span className="docs-board-card-snippet">{card.snippet}</span>}
      <span className="docs-board-card-path"><FileText size={11} aria-hidden />{card.path}</span>
    </button>
  )
}
