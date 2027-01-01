/**
 * Domain types for the Literature Management plugin (`community.literature`).
 * Strictly lower-layer (`web/src/features/literature/`): zero imports from `pages/*`.
 */

export type LiteratureSideMode = 'info' | 'notes' | 'ai'
export type LiteratureViewMode = 'library' | 'reader'
export type LiteratureSwitcherPosition = 'circles' | 'top'
export type LiteratureChatScope = 'paper' | 'library'
export type CitationStyle = 'bibtex' | 'apa' | 'ieee'
export type AnnotationKind = 'highlight' | 'underline'
export type AnnotationColor = 'yellow' | 'green' | 'blue' | 'ul'

export interface PaperPageBlock {
  id: string
  type: 'p' | 'eq'
  text: string
}

export interface PaperPage {
  page: number
  heading: string
  blocks: PaperPageBlock[]
}

export interface PaperAnnotation {
  id: string
  page: number
  paraId?: string
  kind: AnnotationKind
  color: AnnotationColor
  quote: string
  note: string
  createdAt?: number
}

export interface LiteraturePaper {
  id: string
  title: string
  authors: string
  venue: string
  year: number
  arxiv?: string
  doi?: string
  folder: string
  unread: boolean
  starred: boolean
  tldr: string[]
  pseudocode?: string
  /** Optional Vault asset path for an uploaded local PDF binary (`literature/_assets/<id>.pdf`). */
  pdfAssetPath?: string
  /** Optional original PDF file name when uploaded from local disk. */
  pdfFileName?: string
  annotations: PaperAnnotation[]
  pages: PaperPage[]
  updatedAt?: number
}

export interface DedicatedPaperDoc {
  /** Vault document path (e.g. `knowledge/papers/chord-repro-plan`). */
  path: string
  paperId: string
  title: string
  body: string
  updatedAt?: string
}

export interface PaperChatCitation {
  paperId: string
  label: string
  page: number
  paraId?: string
}

export interface PaperChatMessage {
  id: string
  role: 'you' | 'ai'
  text: string
  quote?: { text: string; page: number; paraId?: string } | null
  mentions?: string[]
  citations?: PaperChatCitation[]
  table?: { headers: string[]; rows: string[][] }
  code?: string
  modelLabel?: string
  createdAt: number
}

export interface LiteratureImportCandidate {
  id: string
  title: string
  authors: string
  venue: string
  year: number
  arxiv?: string
  doi?: string
  folder: string
  tldr: string[]
  pseudocode?: string
  pages: PaperPage[]
  sourceKind: 'arxiv' | 'doi' | 'bibtex' | 'pdf'
  /** Present when imported from a local `.pdf` file. */
  pdfFile?: File
  pdfBytes?: Uint8Array
}

export interface LiteratureImportError {
  code: 'E_EMPTY_INPUT' | 'E_UNSUPPORTED_FORMAT' | 'E_INVALID_IDENTIFIER' | 'E_IMPORT_FAILED'
  message: string
}
