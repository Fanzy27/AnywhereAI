// DSH guide layout adapted from ui-sidebar-right/tabs/guide (MIT, Copyright (c) 2026 DeepSeek).
// Platform actions call the current device's filesystem/terminal and the desktop's isolated browser.
import { useState } from 'react'
import { Compass, FolderOpen, Grid2X2Plus, TerminalSquare, Users } from 'lucide-react'
import { Globe } from '../../ui/icons'
import { useT } from '../../lib/i18n'

export type WorkbenchKind = 'workspace' | 'terminal' | 'browser' | 'subagents' | 'files'
export function StartTab({ onOpen }: { onOpen: (kind: WorkbenchKind) => void }) {
  const t = useT()
  const [more, setMore] = useState(false)
  const entries = [
    { kind: 'workspace' as const, icon: FolderOpen, color: 'files', title: 'wb.start.files', description: 'wb.start.filesHint', shortcut: '⌘ P' },
    { kind: 'terminal' as const, icon: TerminalSquare, color: 'terminal', title: 'wb.start.terminal', description: 'wb.start.terminalHint', shortcut: '⌃ `' },
    { kind: 'browser' as const, icon: Globe, color: 'browser', title: 'wb.start.browser', description: 'wb.start.browserHint', shortcut: '⌘ T' },
  ]
  return <div className="wb-start" data-testid="workbench-start">
    <Compass className="wb-start-hero" size={56} strokeWidth={1.6} aria-hidden />
    {entries.map(({ kind, icon: Icon, color, title, description, shortcut }) => <button key={kind} type="button" className="wb-start-entry" onClick={() => onOpen(kind)}>
      <Icon className={`wb-start-icon is-${color}`} size={26} strokeWidth={1.8} aria-hidden />
      <span className="wb-start-copy"><span className="wb-start-title">{t(title)}</span><span className="wb-start-description">{t(description)}</span></span>
      <span className="wb-start-shortcut" aria-hidden>{shortcut}</span>
    </button>)}
    <div className="wb-start-more">
      <button type="button" className="wb-start-entry" aria-expanded={more} aria-haspopup="menu" onClick={() => setMore((value) => !value)}>
        <Grid2X2Plus className="wb-start-icon" size={26} strokeWidth={1.8} aria-hidden /><span className="wb-start-title">{t('wb.start.more')}</span>
      </button>
      {more && <div className="wb-more-menu" role="menu">
        <button type="button" role="menuitem" onClick={() => { setMore(false); onOpen('subagents') }}><Users size={17} aria-hidden />{t('insp.tab.subagents')}</button>
        <button type="button" role="menuitem" onClick={() => { setMore(false); onOpen('files') }}><FolderOpen size={17} aria-hidden />{t('wb.start.deliverables')}</button>
      </div>}
    </div>
  </div>
}
