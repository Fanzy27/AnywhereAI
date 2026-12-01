/**
 * AnywhereAI's own line icons (2026-11-26). Same call shape as lucide-react (size, strokeWidth, className, aria-*),
 * so a file swaps by changing its import; glyphs come from ./icon-paths. Default stroke 1.6 (lucide uses 2).
 * Exported under the lucide names they replace, plus `AiMark` for our own agents (replaces every Sparkles star).
 */
import { forwardRef, type SVGProps } from 'react'
import type { LucideIcon } from 'lucide-react'
import { ICON_PATHS, type IconName } from './icon-paths'

type Props = Omit<SVGProps<SVGSVGElement>, 'ref'> & { size?: number | string; strokeWidth?: number | string; absoluteStrokeWidth?: boolean }

function make(name: IconName, display: string): LucideIcon {
  const Icon = forwardRef<SVGSVGElement, Props>(function Icon({ size = 24, strokeWidth = 1.6, absoluteStrokeWidth: _abs, className, ...rest }, ref) {
    return (
      <svg ref={ref} xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round"
        aria-hidden={rest['aria-label'] ? undefined : true} className={['aa-icon', `aa-icon-${name}`, className].filter(Boolean).join(' ')}
        {...rest} dangerouslySetInnerHTML={{ __html: ICON_PATHS[name] }} />
    )
  })
  Icon.displayName = display
  return Icon as unknown as LucideIcon
}

export const AiMark = make('mark', 'AiMark')
export const House = make('home', 'House')
export const Home = House
export const Inbox = make('inbox', 'Inbox')
export const MessageCircle = make('chat', 'MessageCircle')
export const FileText = make('docs', 'FileText')
export const CalendarDays = make('calendar', 'CalendarDays')
export const Ellipsis = make('more', 'Ellipsis')
export const MoreHorizontal = Ellipsis
export const Radio = make('sources', 'Radio')
export const Settings = make('settings', 'Settings')
export const SlidersHorizontal = make('sliders', 'SlidersHorizontal')
export const Bell = make('bell', 'Bell')
export const Bot = make('bot', 'Bot')
export const Terminal = make('terminal', 'Terminal')
export const Laptop = make('laptop', 'Laptop')
export const Smartphone = make('phone', 'Smartphone')
export const Server = make('server', 'Server')
export const Plug = make('plug', 'Plug')
export const Plus = make('plus', 'Plus')
export const SquarePen = make('compose', 'SquarePen')
export const Search = make('search', 'Search')
export const ArrowUp = make('send', 'ArrowUp')
export const Mic = make('mic', 'Mic')
export const Paperclip = make('attach', 'Paperclip')
export const Check = make('check', 'Check')
export const X = make('close', 'X')
export const ChevronLeft = make('chevronLeft', 'ChevronLeft')
export const ChevronRight = make('chevronRight', 'ChevronRight')
export const ChevronDown = make('chevronDown', 'ChevronDown')
export const Copy = make('copy', 'Copy')
export const Pencil = make('edit', 'Pencil')
export const PenLine = Pencil
export const Archive = make('archive', 'Archive')
export const Pin = make('pin', 'Pin')
export const GitFork = make('fork', 'GitFork')
export const Trash2 = make('trash', 'Trash2')
export const Folder = make('folder', 'Folder')
export const FolderOpen = make('folderOpen', 'FolderOpen')
export const RefreshCw = make('refresh', 'RefreshCw')
export const Globe = make('globe', 'Globe')
export const Lock = make('lock', 'Lock')
export const Info = make('info', 'Info')
export const AlertTriangle = make('warn', 'AlertTriangle')
export const TriangleAlert = AlertTriangle
export const AlertCircle = make('alert', 'AlertCircle')
