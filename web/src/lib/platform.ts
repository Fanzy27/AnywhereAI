/**
 * Cross-platform shortcut key formatting and Apple platform detection.
 * Used across Shell, Docs, Inspector, Chat, and the global Shortcuts modal so
 * non-Apple users see `Ctrl+` / `Alt+` instead of hardcoded `⌘` / `⌥`.
 */

export function isApplePlatform(
  nav: { platform?: string; userAgent?: string } | undefined = typeof navigator !== 'undefined' ? navigator : undefined,
): boolean {
  if (!nav) return false
  const p = nav.platform || nav.userAgent || ''
  return /Mac|iPhone|iPad|iPod/i.test(p)
}

/**
 * Formats a normalized shortcut descriptor (e.g. `Mod+K`, `Mod+Shift+B`, `Mod+Enter`, `Ctrl+\``, `Alt+T`, `Mod+/`)
 * for the current platform.
 */
export function formatShortcut(spec: string, apple: boolean = isApplePlatform()): string {
  const parts = spec.split('+').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return spec
  if (apple) {
    return parts
      .map((part) => {
        switch (part.toLowerCase()) {
          case 'mod':
          case 'cmd':
          case 'meta':
            return '⌘'
          case 'shift':
            return '⇧'
          case 'alt':
          case 'opt':
          case 'option':
            return '⌥'
          case 'ctrl':
          case 'control':
            return '⌃'
          case 'enter':
          case 'return':
            return '↵'
          case 'esc':
          case 'escape':
            return 'Esc'
          case 'backspace':
            return '⌫'
          case 'up':
            return '↑'
          case 'down':
            return '↓'
          default:
            return part
        }
      })
      .join('')
  }
  return parts
    .map((part) => {
      switch (part.toLowerCase()) {
        case 'mod':
        case 'cmd':
        case 'meta':
        case 'ctrl':
        case 'control':
          return 'Ctrl'
        case 'shift':
          return 'Shift'
        case 'alt':
        case 'opt':
        case 'option':
          return 'Alt'
        case 'enter':
        case 'return':
          return 'Enter'
        case 'esc':
        case 'escape':
          return 'Esc'
        case 'backspace':
          return 'Backspace'
        case 'up':
          return '↑'
        case 'down':
          return '↓'
        default:
          return part
      }
    })
    .join('+')
}

/**
 * Replaces hardcoded macOS modifier glyphs (`⌘`, `⌥`, `⇧`, `⌃`) inside translated tooltip/label
 * strings with `Ctrl+` / `Alt+` / `Shift+` on Windows/Linux.
 */
export function adaptShortcutText(text: string, apple: boolean = isApplePlatform()): string {
  if (apple || !text) return text
  return text
    .replace(/⌘⇧/g, 'Ctrl+Shift+')
    .replace(/⌘⌥/g, 'Ctrl+Alt+')
    .replace(/⌘↵/g, 'Ctrl+Enter')
    .replace(/⌘Enter/g, 'Ctrl+Enter')
    .replace(/⌘/g, 'Ctrl+')
    .replace(/⌥/g, 'Alt+')
    .replace(/⌃/g, 'Ctrl+')
    .replace(/⇧/g, 'Shift+')
}
