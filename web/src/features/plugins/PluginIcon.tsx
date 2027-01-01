/**
 * Shared Plugin Icon & Tinted Icon Tile (`web/src/features/plugins/`).
 * Strictly lower-layer: zero imports from `pages/*`.
 */
import type { CSSProperties } from 'react'
import {
  Bell,
  Blocks,
  Bookmark,
  BookOpen,
  Bot,
  Calendar,
  CalendarClock,
  CalendarDays,
  CheckSquare,
  FileText,
  Folder,
  FolderSync,
  GitBranch,
  Globe,
  Inbox,
  LayoutGrid,
  Package,
  Plug,
  Plus,
  Puzzle,
  Radio,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Wrench,
  Zap,
  type LucideIcon,
} from 'lucide-react'

const ICON_MAP: Record<string, LucideIcon> = {
  'file-text': FileText,
  'calendar-days': CalendarDays,
  calendar: Calendar,
  'calendar-clock': CalendarClock,
  inbox: Inbox,
  radio: Radio,
  sparkles: Sparkles,
  'git-branch': GitBranch,
  'book-open': BookOpen,
  'shield-check': ShieldCheck,
  'folder-sync': FolderSync,
  puzzle: Puzzle,
  blocks: Blocks,
  package: Package,
  plug: Plug,
  bot: Bot,
  globe: Globe,
  terminal: Terminal,
  wrench: Wrench,
  'layout-grid': LayoutGrid,
  sliders: SlidersHorizontal,
  plus: Plus,
  bookmark: Bookmark,
  'check-square': CheckSquare,
  bell: Bell,
  folder: Folder,
  search: Search,
  settings: Settings,
  zap: Zap,
}

export function resolvePluginIconComponent(name?: string | null): LucideIcon {
  if (!name) return Puzzle
  const key = name.trim().toLowerCase()
  return ICON_MAP[key] ?? Puzzle
}

export function PluginIcon({
  name,
  size = 18,
  strokeWidth = 1.85,
  className,
}: {
  name?: string | null
  size?: number
  strokeWidth?: number
  className?: string
}) {
  const Icon = resolvePluginIconComponent(name)
  return <Icon size={size} strokeWidth={strokeWidth} className={className} aria-hidden />
}

const TILE_DIMS: Record<'xs' | 'sm' | 'md' | 'lg', { box: number; icon: number; radius: number }> = {
  xs: { box: 26, icon: 14, radius: 7 },
  sm: { box: 34, icon: 17, radius: 9 },
  md: { box: 42, icon: 20, radius: 11 },
  lg: { box: 56, icon: 26, radius: 15 },
}

export function PluginIconTile({
  name,
  accent = '#4f46e5',
  size = 'md',
  className,
}: {
  name?: string | null
  accent?: string
  size?: 'xs' | 'sm' | 'md' | 'lg'
  className?: string
}) {
  const dim = TILE_DIMS[size]
  const style: CSSProperties = {
    width: dim.box,
    height: dim.box,
    borderRadius: dim.radius,
    color: accent,
    background: `color-mix(in srgb, ${accent} 13%, var(--surface-card))`,
    border: `1px solid color-mix(in srgb, ${accent} 22%, var(--line))`,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
  }
  return (
    <span className={className} style={style} aria-hidden>
      <PluginIcon name={name} size={dim.icon} strokeWidth={1.85} />
    </span>
  )
}
