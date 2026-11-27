// "All files": the vault as a plain path tree, independent of the navigation (spec custom-modules.md §3.5).
// Shows every directory and document, marks top-level directories as in / not in the navigation (system/nav) and, for the latter,
// offers "Ask the agent to mount it" (the chief chat opens with the request typed in; nothing is changed from here).
import { useMemo, useState } from 'react'
import { FolderOpen, FolderTree } from 'lucide-react'
import { ChevronDown, ChevronRight, Folder, AiMark } from '../../ui/icons'
import type { FileRow } from '../../lib/allFiles'
import { unmountedTopDirs } from '../../lib/allFiles'
import { useT } from '../../lib/i18n'
import { Button, Pill, cx } from '../../ui'
import { typeIcon } from './parts'

export function AllFiles({ rows, onOpen, onAsk, onBack }: { rows: FileRow[]; onOpen: (path: string) => void; onAsk: (dir: string) => void; onBack: () => void }) {
  const t = useT()
  const [q, setQ] = useState('')
  const [closed, setClosed] = useState<Set<string>>(() => new Set())
  const files = rows.filter((r) => !r.isDir).length, dirs = rows.filter((r) => r.isDir).length, unmounted = unmountedTopDirs(rows).length
  const s = q.trim().toLowerCase()
  const shown = useMemo(() => {
    if (!s) return rows.filter((r) => { const parts = r.path.split('/'); return !parts.slice(0, -1).some((_, i) => closed.has(parts.slice(0, i + 1).join('/'))) })
    const hit = rows.filter((r) => !r.isDir && (r.path.toLowerCase().includes(s) || (r.title ?? '').toLowerCase().includes(s)))
    const keep = new Set<string>()
    for (const h of hit) { const parts = h.path.split('/'); for (let i = 1; i <= parts.length; i++) keep.add(parts.slice(0, i).join('/')) }
    return rows.filter((r) => keep.has(r.path))
  }, [rows, s, closed])
  const toggle = (p: string) => setClosed((c) => { const n = new Set(c); if (n.has(p)) n.delete(p); else n.add(p); return n })
  return (
    <div className="docs-home stack gap-4 docs-all">
      <div className="docs-home-heading"><h2><FolderTree size={20} aria-hidden /> {t('docs.all.title')}</h2><Button variant="ghost" onClick={onBack}>{t('docs.all.back')}</Button></div>
      <p className="muted">{t('docs.all.desc')}</p>
      <p className="faint" aria-live="polite">{t('docs.all.count', { n: files, d: dirs, u: unmounted })}</p>
      <input className="input" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('docs.all.search')} aria-label={t('docs.all.search')} />
      <ul className="docs-all-list" aria-label={t('docs.all.title')}>
        {shown.map((r) => {
          const Ic = r.isDir ? (closed.has(r.path) ? Folder : FolderOpen) : typeIcon(r.type ?? 'note')
          const top = r.depth === 0 && r.isDir
          return (
            <li key={r.path} className={cx('docs-all-row', !r.mounted && 'is-unmounted')} style={{ ['--depth' as string]: r.depth }} data-path={r.path} data-mounted={r.mounted ? 'yes' : 'no'}>
              {r.isDir
                ? <button className="docs-all-name" onClick={() => toggle(r.path)} aria-expanded={!closed.has(r.path)} aria-label={t(closed.has(r.path) ? 'docs.all.expand' : 'docs.all.collapse', { name: r.name })}>
                    {closed.has(r.path) ? <ChevronRight size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}<Ic size={16} aria-hidden /><span className="clamp-1">{r.name}</span>
                  </button>
                : <button className="docs-all-name" onClick={() => onOpen(r.path)}><span className="docs-all-gap" aria-hidden /><Ic size={16} aria-hidden /><span className="clamp-1">{r.title ?? r.name}</span><span className="faint clamp-1 docs-all-path">{r.path}</span></button>}
              {top && <Pill tone={r.mounted ? 'ok' : 'warn'}>{t(r.mounted ? 'docs.all.mounted' : 'docs.all.unmounted')}</Pill>}
              {top && !r.mounted && <Button icon={AiMark} onClick={() => onAsk(r.path)} title={t('docs.all.askHint')}>{t('docs.all.ask')}</Button>}
            </li>
          )
        })}
      </ul>
      {!shown.length && <p className="muted">{t('docs.all.empty')}</p>}
    </div>
  )
}
