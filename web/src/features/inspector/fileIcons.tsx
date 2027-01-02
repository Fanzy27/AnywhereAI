/**
 * Semantic file-type, folder, and OS file manager icons for File Explorer, Breadcrumbs, and Overflow Menus.
 */
import {
  File,
  FileArchive,
  FileAudio,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileTerminal,
  FileVideo,
  FolderOpen,
  Image,
  Settings2,
  type LucideIcon,
} from 'lucide-react'
import { FileText, Folder } from '../../ui/icons'
import type { DesktopRevealOs } from '../../lib/fileRevealModel'
import { cx } from '../../ui'

interface FileIconSpec {
  Icon: LucideIcon
  tone: string
}

const EXT_SPECS: Record<string, FileIconSpec> = {
  ts: { Icon: FileCode2, tone: 'is-ts' },
  tsx: { Icon: FileCode2, tone: 'is-ts' },
  mts: { Icon: FileCode2, tone: 'is-ts' },
  cts: { Icon: FileCode2, tone: 'is-ts' },
  js: { Icon: FileCode2, tone: 'is-js' },
  jsx: { Icon: FileCode2, tone: 'is-js' },
  mjs: { Icon: FileCode2, tone: 'is-js' },
  cjs: { Icon: FileCode2, tone: 'is-js' },
  json: { Icon: FileJson, tone: 'is-json' },
  jsonc: { Icon: FileJson, tone: 'is-json' },
  jsonl: { Icon: FileJson, tone: 'is-json' },
  md: { Icon: FileText, tone: 'is-md' },
  mdx: { Icon: FileText, tone: 'is-md' },
  tex: { Icon: FileText, tone: 'is-plain' },
  bib: { Icon: FileText, tone: 'is-plain' },
  txt: { Icon: FileText, tone: 'is-plain' },
  css: { Icon: FileCode2, tone: 'is-css' },
  scss: { Icon: FileCode2, tone: 'is-css' },
  less: { Icon: FileCode2, tone: 'is-css' },
  html: { Icon: FileCode2, tone: 'is-html' },
  htm: { Icon: FileCode2, tone: 'is-html' },
  xml: { Icon: FileCode2, tone: 'is-html' },
  svg: { Icon: Image, tone: 'is-img' },
  png: { Icon: Image, tone: 'is-img' },
  jpg: { Icon: Image, tone: 'is-img' },
  jpeg: { Icon: Image, tone: 'is-img' },
  webp: { Icon: Image, tone: 'is-img' },
  gif: { Icon: Image, tone: 'is-img' },
  avif: { Icon: Image, tone: 'is-img' },
  py: { Icon: FileCode2, tone: 'is-py' },
  ipynb: { Icon: FileCode2, tone: 'is-py' },
  go: { Icon: FileCode2, tone: 'is-go' },
  rs: { Icon: FileCode2, tone: 'is-rs' },
  sh: { Icon: FileTerminal, tone: 'is-sh' },
  zsh: { Icon: FileTerminal, tone: 'is-sh' },
  bash: { Icon: FileTerminal, tone: 'is-sh' },
  yml: { Icon: Settings2, tone: 'is-cfg' },
  yaml: { Icon: Settings2, tone: 'is-cfg' },
  toml: { Icon: Settings2, tone: 'is-cfg' },
  env: { Icon: Settings2, tone: 'is-cfg' },
  csv: { Icon: FileSpreadsheet, tone: 'is-sh' },
  tsv: { Icon: FileSpreadsheet, tone: 'is-sh' },
  xls: { Icon: FileSpreadsheet, tone: 'is-sh' },
  xlsx: { Icon: FileSpreadsheet, tone: 'is-sh' },
  mp4: { Icon: FileVideo, tone: 'is-img' },
  webm: { Icon: FileVideo, tone: 'is-img' },
  mov: { Icon: FileVideo, tone: 'is-img' },
  mp3: { Icon: FileAudio, tone: 'is-img' },
  wav: { Icon: FileAudio, tone: 'is-img' },
  m4a: { Icon: FileAudio, tone: 'is-img' },
  zip: { Icon: FileArchive, tone: 'is-cfg' },
  tar: { Icon: FileArchive, tone: 'is-cfg' },
  gz: { Icon: FileArchive, tone: 'is-cfg' },
  mmd: { Icon: FileCode2, tone: 'is-diagram' },
  mermaid: { Icon: FileCode2, tone: 'is-diagram' },
  drawio: { Icon: FileCode2, tone: 'is-diagram' },
  excalidraw: { Icon: FileCode2, tone: 'is-diagram' },
}

/** Crisp PDF document icon with subtle Acrobat-style ribbon glyph. */
function PdfFileIcon({ size, className }: { size: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
      className={cx('orca-ft-icon is-pdf', className)}
    >
      <path
        d="M4.2 1.75h6.1l3.95 3.95v9.8a1.25 1.25 0 0 1-1.25 1.25H4.2a1.25 1.25 0 0 1-1.25-1.25V3a1.25 1.25 0 0 1 1.25-1.25Z"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinejoin="round"
      />
      <path d="M10.1 1.9V5.9h4" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <path
        d="M6.1 12.6c1.5-.35 3.95-1.05 5.45-1.15.6-.04.9.25.65.58-.28.36-1.15.32-1.85-.16-.95-.65-1.7-2.05-2.05-3.4-.15-.6.05-1.12.42-1.12.38 0 .56.55.34 1.38-.38 1.4-1.38 3.25-2.25 4.05-.42.38-.82.46-.95.22-.12-.22.05-.34.24-.4Z"
        stroke="currentColor"
        strokeWidth="1.15"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** Crisp blue `M↓` glyph for Markdown files (matches reference breadcrumb dropdown). */
function MarkdownFileIcon({ size, className }: { size: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
      className={cx('orca-ft-icon is-md', className)}
    >
      <path
        d="M2.2 12.6V5.4h1.65l2.2 3.35 2.2-3.35H9.9v7.2H8.35V8.15L6.05 11.4 3.75 8.15v4.45H2.2Z"
        fill="currentColor"
      />
      <path
        d="M13.55 5.4v5.15m0 0-1.95-2m1.95 2 1.95-2"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** Crisp amber node-tree glyph for diagram/sketch files (`.drawio`, `.excalidraw`, `.mmd`, `.mermaid`). */
function DiagramFileIcon({ size, className }: { size: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
      className={cx('orca-ft-icon is-diagram', className)}
    >
      <rect x="6.5" y="2.2" width="5" height="3.8" rx="1" fill="currentColor" />
      <rect x="2.2" y="11.8" width="4.8" height="3.8" rx="1" fill="currentColor" />
      <rect x="11" y="11.8" width="4.8" height="3.8" rx="1" fill="currentColor" />
      <path
        d="M9 6v2.9m0 0H4.6V11.8m4.4-2.9h4.4V11.8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function FileTypeIcon({ name, size = 14, className }: { name: string; size?: number; className?: string }) {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const ext = dot > 0 ? lower.slice(dot + 1) : ''
  if (ext === 'pdf') {
    return <PdfFileIcon size={size} className={className} />
  }
  if (ext === 'md' || ext === 'mdx') {
    return <MarkdownFileIcon size={size} className={className} />
  }
  if (ext === 'drawio' || ext === 'excalidraw' || ext === 'mmd' || ext === 'mermaid') {
    return <DiagramFileIcon size={size} className={className} />
  }
  const spec = EXT_SPECS[ext] ?? (lower.startsWith('.env') || lower.endsWith('rc') ? { Icon: Settings2, tone: 'is-cfg' } : { Icon: File, tone: 'is-plain' })
  const Icon = spec.Icon
  return <Icon size={size} strokeWidth={1.75} aria-hidden className={cx('orca-ft-icon', spec.tone, className)} />
}

export function FolderTypeIcon({ open, size = 14, className }: { open: boolean; size?: number; className?: string }) {
  const Icon = open ? FolderOpen : Folder
  return <Icon size={size} strokeWidth={1.75} aria-hidden className={cx('orca-ft-icon is-folder', className)} />
}

/** Platform-native file manager icon for the preview overflow menu (Finder on macOS, Explorer on Windows, Folder on Linux). */
export function OsRevealIcon({ os, size = 15 }: { os: DesktopRevealOs; size?: number }) {
  if (os === 'darwin') {
    return (
      <svg width={size} height={size} viewBox="0 0 18 18" fill="none" aria-hidden="true" className="aa-os-reveal-ic is-finder">
        <rect x="1.5" y="1.5" width="15" height="15" rx="3.8" className="aa-finder-bg-right" />
        <path d="M5.3 1.5h4.3c-.9 2.4-1.35 4.8-1.45 7.4h1.65l-.35 2.05H8.05c.1 1.95.55 3.8 1.55 5.55H5.3A3.8 3.8 0 0 1 1.5 12.7V5.3A3.8 3.8 0 0 1 5.3 1.5Z" className="aa-finder-bg-left" />
        <path d="M6.2 6.2v1.6M11.8 6.2v1.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" className="aa-finder-ink" />
        <path d="M5.4 11.4c1.1 1.25 2.3 1.8 3.6 1.8s2.5-.55 3.6-1.8" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" className="aa-finder-ink" />
      </svg>
    )
  }
  if (os === 'win32') {
    return <FolderOpen size={size} strokeWidth={1.75} aria-hidden className="aa-os-reveal-ic is-explorer" />
  }
  return <FolderOpen size={size} strokeWidth={1.75} aria-hidden className="aa-os-reveal-ic" />
}
