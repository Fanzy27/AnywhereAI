/**
 * Global Keyboard Shortcuts Cheatsheet Modal (Batch 4 · SHELL-07 / D2).
 * Opened via `Cmd+/` / `Ctrl+/`, safe bare `?`, Command Palette, or Electron Help menu.
 * All keycaps adapt dynamically to Apple (`⌘`/`⌥`/`⇧`) vs Windows/Linux (`Ctrl`/`Alt`/`Shift`).
 */
import { useT } from '../../lib/i18n'
import { formatShortcut, isApplePlatform } from '../../lib/platform'
import { Kbd, Overlay } from '../../ui'

export interface ShortcutRowSpec {
  id: string
  labelKey: string
  keys: readonly string[]
}

export interface ShortcutGroupSpec {
  id: string
  titleKey: string
  items: readonly ShortcutRowSpec[]
}

export const SHORTCUT_GROUPS: readonly ShortcutGroupSpec[] = [
  {
    id: 'global',
    titleKey: 'shortcuts.group.global',
    items: [
      { id: 'cmdK', labelKey: 'shortcuts.item.cmdK', keys: ['Mod+K'] },
      { id: 'quickCapture', labelKey: 'shortcuts.item.quickCapture', keys: ['Mod+J', 'C'] },
      { id: 'toggleSidebar', labelKey: 'shortcuts.item.toggleSidebar', keys: ['Mod+\\'] },
      { id: 'navTabs', labelKey: 'shortcuts.item.navTabs', keys: ['1', '2', '3', '4'] },
      { id: 'backForward', labelKey: 'shortcuts.item.backForward', keys: ['Mod+[', 'Mod+]'] },
      { id: 'shortcutsHelp', labelKey: 'shortcuts.item.shortcutsHelp', keys: ['Mod+/', '?'] },
    ],
  },
  {
    id: 'chat',
    titleKey: 'shortcuts.group.chat',
    items: [
      { id: 'chatFind', labelKey: 'shortcuts.item.chatFind', keys: ['Mod+F'] },
      { id: 'chatSteer', labelKey: 'shortcuts.item.chatSteer', keys: ['Mod+Enter', 'Alt+Enter'] },
      { id: 'chatStop', labelKey: 'shortcuts.item.chatStop', keys: ['Esc'] },
    ],
  },
  {
    id: 'workbench',
    titleKey: 'shortcuts.group.workbench',
    items: [
      { id: 'toggleInspector', labelKey: 'shortcuts.item.toggleInspector', keys: ['Mod+Shift+B'] },
      { id: 'openTerminal', labelKey: 'shortcuts.item.openTerminal', keys: ['Ctrl+`'] },
      { id: 'newWbTab', labelKey: 'shortcuts.item.newWbTab', keys: ['Alt+T'] },
    ],
  },
  {
    id: 'docs',
    titleKey: 'shortcuts.group.docs',
    items: [
      { id: 'docsQuickSwitch', labelKey: 'shortcuts.item.docsQuickSwitch', keys: ['Mod+O'] },
      { id: 'docsUndoRedo', labelKey: 'shortcuts.item.docsUndoRedo', keys: ['Mod+Z', 'Mod+Shift+Z'] },
      { id: 'docsFind', labelKey: 'shortcuts.item.docsFind', keys: ['Mod+F'] },
      { id: 'docsRename', labelKey: 'shortcuts.item.docsRename', keys: ['F2'] },
    ],
  },
  {
    id: 'inbox',
    titleKey: 'shortcuts.group.inbox',
    items: [
      { id: 'inboxNav', labelKey: 'shortcuts.item.inboxNav', keys: ['J', 'K'] },
      { id: 'inboxApprove', labelKey: 'shortcuts.item.inboxApprove', keys: ['A'] },
      { id: 'inboxSnooze', labelKey: 'shortcuts.item.inboxSnooze', keys: ['H'] },
      { id: 'inboxDismiss', labelKey: 'shortcuts.item.inboxDismiss', keys: ['Backspace'] },
    ],
  },
]

export function ShortcutsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT()
  const apple = isApplePlatform()
  if (!open) return null
  return (
    <Overlay open onClose={onClose} title={t('shortcuts.title')} wide>
      <div className="shortcuts-modal" data-testid="shortcuts-modal">
        <p className="shortcuts-hint muted">
          {t('shortcuts.hint', { key: formatShortcut('Mod+/', apple) })}
        </p>
        <div className="shortcuts-grid">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group.id} className="shortcuts-group" aria-labelledby={`sc-g-${group.id}`}>
              <h4 id={`sc-g-${group.id}`} className="shortcuts-group-title">{t(group.titleKey)}</h4>
              <ul className="shortcuts-list">
                {group.items.map((item) => (
                  <li key={item.id} className="shortcuts-row">
                    <span className="shortcuts-row-label">{t(item.labelKey)}</span>
                    <span className="shortcuts-row-keys">
                      {item.keys.map((spec, idx) => (
                        <Kbd key={idx} className="kbd-always">{formatShortcut(spec, apple)}</Kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </Overlay>
  )
}
