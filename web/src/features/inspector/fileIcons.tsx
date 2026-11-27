/**
 * Semantic file-type & folder icons for the Orca-style File Explorer and Source Control panels.
 */
import { File, FileCode2, FileJson, FileSpreadsheet, FileTerminal, FolderOpen, Image, Settings2, type LucideIcon } from 'lucide-react'
import { FileText, Folder } from '../../ui/icons'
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
  py: { Icon: FileCode2, tone: 'is-py' },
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
}

export function FileTypeIcon({ name, size = 14, className }: { name: string; size?: number; className?: string }) {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const ext = dot > 0 ? lower.slice(dot + 1) : ''
  const spec = EXT_SPECS[ext] ?? (lower.startsWith('.env') || lower.endsWith('rc') ? { Icon: Settings2, tone: 'is-cfg' } : { Icon: File, tone: 'is-plain' })
  const Icon = spec.Icon
  return <Icon size={size} strokeWidth={1.75} aria-hidden className={cx('orca-ft-icon', spec.tone, className)} />
}

export function FolderTypeIcon({ open, size = 14, className }: { open: boolean; size?: number; className?: string }) {
  const Icon = open ? FolderOpen : Folder
  return <Icon size={size} strokeWidth={1.75} aria-hidden className={cx('orca-ft-icon is-folder', className)} />
}
