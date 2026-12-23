/**
 * Pure, zero-React menu builders for File Artifact and Right-Sidebar Tab context menus.
 *
 * Enforces consistent action order across chat bubbles, tool outputs, acceptance cards,
 * launcher artifact rows, and right-sidebar tabs:
 *  - File artifacts: Copy absolute path (primary) -> Open -> Open in new tab -> [sep] -> Reveal in OS file manager.
 *  - Right-sidebar tabs: Copy absolute path -> Reveal in OS file manager -> Open in new tab -> [sep] -> Close / Close others.
 */
import type { WorkspaceTab } from './workspaceTabs.ts'
import { currentFileEntry } from './workspaceTabs.ts'

export type ArtifactMenuActionId = 'copy-path' | 'open' | 'open-newtab' | 'reveal'
export type WorkspaceTabMenuActionId =
  | 'copy-path'
  | 'reveal'
  | 'open-newtab'
  | 'copy-url'
  | 'open-external'
  | 'close-tab'
  | 'close-others'

export interface MenuDescriptor<TId extends string = string> {
  id: TId
  labelKey: string
  hint?: string
  disabled?: boolean
  separatorBefore?: boolean
}

export interface BuildArtifactMenuInput {
  hasAbsolutePath: boolean
  canOpen?: boolean
  canOpenNewTab?: boolean
  revealLabelKey: 'wb.reveal.macos' | 'wb.reveal.windows' | 'wb.reveal.linux'
  revealHint: string
  canRevealNative: boolean
}

export function buildArtifactMenuDescriptors(input: BuildArtifactMenuInput): MenuDescriptor<ArtifactMenuActionId>[] {
  const items: MenuDescriptor<ArtifactMenuActionId>[] = []
  if (input.hasAbsolutePath) {
    items.push({
      id: 'copy-path',
      labelKey: 'wb.reveal.copyAbsolutePath',
    })
  }
  if (input.canOpen !== false) {
    items.push({
      id: 'open',
      labelKey: 'wb.reveal.openFile',
    })
  }
  if (input.canOpenNewTab) {
    items.push({
      id: 'open-newtab',
      labelKey: 'wb.fe.openInNewTab',
    })
  }
  if (input.hasAbsolutePath) {
    items.push({
      id: 'reveal',
      labelKey: input.revealLabelKey,
      hint: input.revealHint,
      disabled: !input.canRevealNative,
      separatorBefore: items.length > 0,
    })
  }
  return items
}

export interface BuildWorkspaceTabMenuInput {
  tab: WorkspaceTab
  totalTabs: number
  hasConcreteWorkspaceCwd?: boolean
  canCopyPath?: boolean
  revealLabelKey: 'wb.reveal.macos' | 'wb.reveal.windows' | 'wb.reveal.linux'
  revealHint: string
  canRevealNative: boolean
}

export function buildWorkspaceTabMenuDescriptors(input: BuildWorkspaceTabMenuInput): MenuDescriptor<WorkspaceTabMenuActionId>[] {
  const items: MenuDescriptor<WorkspaceTabMenuActionId>[] = []
  const { tab, totalTabs } = input

  if (tab.kind === 'files') {
    const entry = currentFileEntry(tab)
    if (entry.view === 'file') {
      if (input.canCopyPath !== false) {
        items.push({
          id: 'copy-path',
          labelKey: 'wb.reveal.copyAbsolutePath',
        })
        items.push({
          id: 'reveal',
          labelKey: input.revealLabelKey,
          hint: input.revealHint,
          disabled: !input.canRevealNative,
        })
      }
      items.push({
        id: 'open-newtab',
        labelKey: 'wb.ws.tabMenu.openInNewTab',
      })
    } else if (input.hasConcreteWorkspaceCwd) {
      items.push({
        id: 'copy-path',
        labelKey: 'wb.reveal.copyWorkspacePath',
      })
      items.push({
        id: 'reveal',
        labelKey: input.revealLabelKey,
        hint: input.revealHint,
        disabled: !input.canRevealNative,
      })
    }
  } else if (tab.kind === 'browser') {
    const url = (tab.url || tab.initialUrl || '').trim()
    if (url) {
      items.push({
        id: 'copy-url',
        labelKey: 'wb.ws.tabMenu.copyUrl',
      })
      items.push({
        id: 'open-external',
        labelKey: 'wb.ws.tabMenu.openExternal',
      })
    }
  }

  items.push({
    id: 'close-tab',
    labelKey: 'wb.ws.tabMenu.close',
    separatorBefore: items.length > 0,
  })
  items.push({
    id: 'close-others',
    labelKey: 'wb.ws.tabMenu.closeOthers',
    disabled: totalTabs <= 1,
  })

  return items
}
