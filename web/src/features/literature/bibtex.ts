/**
 * Strict BibTeX / arXiv / DOI / PDF input parsing, validation, citation formatting,
 * and browser-side `pdfjs-dist` page/text extraction for `community.literature`.
 */
import type { CitationStyle, LiteratureImportCandidate, LiteratureImportError, LiteraturePaper, PaperPage } from './types'

const ARXIV_ID_RE = /^(?:https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/)?(\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?$/i
const DOI_RE = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)?(10\.\d{4,9}\/[-._;()/:A-Z0-9]+)$/i
const UNSUPPORTED_EXT_RE = /\.(docx?|pptx?|xlsx?|zip|rar|7z|png|jpe?g|gif|webp|mp4|mov|mp3|wav|exe|dmg|app|sh|txt|csv)$/i

export function slugifyPaperId(raw: string, fallbackPrefix = 'paper'): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return ascii || `${fallbackPrefix}-${Date.now().toString(36)}`
}

/** Parse one or more BibTeX entries (`@article{...}`, `@inproceedings{...}`, `@misc{...}`, etc.). */
export function parseBibtexEntries(raw: string): Array<{
  entryType: string
  citeKey: string
  fields: Record<string, string>
}> {
  const entries: Array<{ entryType: string; citeKey: string; fields: Record<string, string> }> = []
  const text = raw.trim()
  let idx = 0
  while (idx < text.length) {
    const at = text.indexOf('@', idx)
    if (at < 0) break
    const headerMatch = /@([a-zA-Z]+)\s*\{\s*([^,\s}]+)\s*,/y
    headerMatch.lastIndex = at
    const m = headerMatch.exec(text)
    if (!m) {
      idx = at + 1
      continue
    }
    const entryType = m[1]!.toLowerCase()
    const citeKey = m[2]!.trim()
    let pos = headerMatch.lastIndex
    let depth = 1
    let bodyEnd = -1
    while (pos < text.length) {
      const ch = text[pos]
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          bodyEnd = pos
          break
        }
      }
      pos++
    }
    if (bodyEnd < 0) break
    const body = text.slice(headerMatch.lastIndex, bodyEnd)
    idx = bodyEnd + 1

    const fields: Record<string, string> = {}
    let fPos = 0
    while (fPos < body.length) {
      while (fPos < body.length && /[\s,]/.test(body[fPos]!)) fPos++
      if (fPos >= body.length) break
      const keyStart = fPos
      while (fPos < body.length && /[a-zA-Z0-9_-]/.test(body[fPos]!)) fPos++
      const key = body.slice(keyStart, fPos).toLowerCase()
      while (fPos < body.length && /\s/.test(body[fPos]!)) fPos++
      if (!key || body[fPos] !== '=') {
        while (fPos < body.length && body[fPos] !== ',') fPos++
        continue
      }
      fPos++
      while (fPos < body.length && /\s/.test(body[fPos]!)) fPos++
      if (fPos >= body.length) break

      let val = ''
      const opener = body[fPos]
      if (opener === '{') {
        fPos++
        let d = 1
        const start = fPos
        while (fPos < body.length && d > 0) {
          if (body[fPos] === '{') d++
          else if (body[fPos] === '}') d--
          if (d > 0) fPos++
        }
        val = body.slice(start, fPos)
        if (body[fPos] === '}') fPos++
      } else if (opener === '"') {
        fPos++
        const start = fPos
        while (fPos < body.length) {
          if (body[fPos] === '"' && body[fPos - 1] !== '\\') break
          fPos++
        }
        val = body.slice(start, fPos)
        if (body[fPos] === '"') fPos++
      } else {
        const start = fPos
        while (fPos < body.length && body[fPos] !== ',' && body[fPos] !== '\n') fPos++
        val = body.slice(start, fPos)
      }
      const cleaned = val
        .replace(/\\["'`^~=.](?:\{([a-zA-Z])\}|([a-zA-Z]))/g, '$1$2')
        .replace(/[{}]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      if (cleaned) fields[key] = cleaned
    }
    if (fields.title) {
      entries.push({ entryType, citeKey, fields })
    }
  }
  return entries
}

export function bibtexEntriesToCandidates(
  raw: string,
  defaultFolder: string,
): LiteratureImportCandidate[] {
  const parsed = parseBibtexEntries(raw)
  return parsed.map((entry, idx) => {
    const f = entry.fields
    const title = f.title || entry.citeKey || `Untitled Paper ${idx + 1}`
    const authors = (f.author ?? 'Unknown Authors').replace(/\s+and\s+/gi, ', ')
    const yearNum = Number.parseInt(f.year ?? '', 10)
    const year = Number.isFinite(yearNum) && yearNum >= 1900 && yearNum <= 2100 ? yearNum : new Date().getFullYear()
    const venue = f.booktitle || f.journal || f.publisher || (f.eprint ? `arXiv ${year}` : `Preprint ${year}`)
    const arxiv = f.eprint?.replace(/^arXiv:/i, '').trim()
    const doi = f.doi?.trim()
    const abstractText = f.abstract || `Imported from BibTeX (${entry.citeKey}): ${title}.`
    const id = slugifyPaperId(entry.citeKey || title, 'bib')
    return {
      id,
      title,
      authors,
      venue,
      year,
      ...(arxiv ? { arxiv } : {}),
      ...(doi ? { doi } : {}),
      folder: defaultFolder,
      tldr: [
        f.abstract
          ? f.abstract.slice(0, 180) + (f.abstract.length > 180 ? '…' : '')
          : `已从 BibTeX（@${entry.entryType}{${entry.citeKey}}）导入元数据，可随时附加 PDF 原文并建立精读笔记。`,
      ],
      pages: [
        {
          page: 1,
          heading: '1. Abstract & Imported Metadata',
          blocks: [{ id: `${id}-p1-1`, type: 'p', text: abstractText }],
        },
      ],
      sourceKind: 'bibtex',
    }
  })
}

export type ClassifiedImportInput =
  | { ok: true; kind: 'arxiv'; arxivId: string }
  | { ok: true; kind: 'doi'; doi: string }
  | { ok: true; kind: 'bibtex'; raw: string }
  | { ok: false; error: LiteratureImportError }

export function classifyImportText(rawInput: string, lang: 'zh' | 'en' = 'zh'): ClassifiedImportInput {
  const trimmed = rawInput.trim()
  if (!trimmed) {
    return {
      ok: false,
      error: {
        code: 'E_EMPTY_INPUT',
        message: lang === 'zh'
          ? '请输入 arXiv 编号/链接、DOI、或粘贴 BibTeX（也支持直接上传本地 .pdf 或 .bib 文件）。'
          : 'Enter an arXiv ID/URL, DOI, or BibTeX entry (or upload a local .pdf / .bib file).',
      },
    }
  }
  if (UNSUPPORTED_EXT_RE.test(trimmed) && !trimmed.includes('@')) {
    return {
      ok: false,
      error: {
        code: 'E_UNSUPPORTED_FORMAT',
        message: lang === 'zh'
          ? `不支持的格式「${trimmed}」：目前仅支持本地 PDF（.pdf）、BibTeX（.bib / @article{...}）、arXiv ID / 链接与 DOI。`
          : `Unsupported format "${trimmed}". Supported inputs: local PDF (.pdf), BibTeX (.bib / @article{...}), arXiv ID/URL, and DOI.`,
      },
    }
  }
  if (trimmed.includes('@') && trimmed.includes('{')) {
    const entries = parseBibtexEntries(trimmed)
    if (entries.length === 0) {
      return {
        ok: false,
        error: {
          code: 'E_INVALID_IDENTIFIER',
          message: lang === 'zh'
            ? '无法解析该 BibTeX：请确认包含 @article{key, title={...}, ...} 完整大括号与 title 字段。'
            : 'Invalid BibTeX syntax: ensure balanced braces and a valid `title={...}` field.',
        },
      }
    }
    return { ok: true, kind: 'bibtex', raw: trimmed }
  }
  const arxivMatch = ARXIV_ID_RE.exec(trimmed)
  if (arxivMatch) {
    return { ok: true, kind: 'arxiv', arxivId: arxivMatch[1]! }
  }
  const doiMatch = DOI_RE.exec(trimmed)
  if (doiMatch) {
    return { ok: true, kind: 'doi', doi: doiMatch[1]! }
  }
  return {
    ok: false,
    error: {
      code: 'E_INVALID_IDENTIFIER',
      message: lang === 'zh'
        ? `无法识别「${trimmed.slice(0, 48)}」：请输入标准 arXiv ID（如 2508.11408）、DOI（如 10.48550/arXiv.2508.11408）或完整 BibTeX。`
        : `Unrecognized input "${trimmed.slice(0, 48)}". Provide a valid arXiv ID (e.g. 2508.11408), DOI, or BibTeX entry.`,
    },
  }
}

export function validateUploadFile(file: File, lang: 'zh' | 'en' = 'zh'):
  | { ok: true; kind: 'pdf' | 'bib' }
  | { ok: false; error: LiteratureImportError } {
  const lower = file.name.toLowerCase()
  if (lower.endsWith('.pdf') || file.type === 'application/pdf') {
    if (file.size > 25 * 1024 * 1024) {
      return {
        ok: false,
        error: {
          code: 'E_IMPORT_FAILED',
          message: lang === 'zh'
            ? `PDF 文件超过 25 MB 上限（当前 ${(file.size / (1024 * 1024)).toFixed(1)} MB）。`
            : `PDF exceeds the 25 MB limit (${(file.size / (1024 * 1024)).toFixed(1)} MB).`,
        },
      }
    }
    return { ok: true, kind: 'pdf' }
  }
  if (lower.endsWith('.bib') || lower.endsWith('.bibtex')) {
    return { ok: true, kind: 'bib' }
  }
  return {
    ok: false,
    error: {
      code: 'E_UNSUPPORTED_FORMAT',
      message: lang === 'zh'
        ? `不支持的文件格式「${file.name}」：请上传 .pdf 论文文件或 .bib BibTeX 引文文件。`
        : `Unsupported file "${file.name}". Please upload a .pdf paper or .bib BibTeX file.`,
    },
  }
}

/** Well-known offline fallback presets when Hub/network lookup is unavailable (e.g. Demo mode). */
export const KNOWN_ARXIV_PRESETS: Readonly<Record<string, Omit<LiteratureImportCandidate, 'sourceKind' | 'folder'>>> = {
  '2501.12948': {
    id: 'deepseek-r1',
    title: 'DeepSeek-R1: Incentivizing Reasoning Capability in LLMs via Reinforcement Learning',
    authors: 'DeepSeek-AI',
    venue: 'arXiv 2025',
    year: 2025,
    arxiv: '2501.12948',
    tldr: [
      'DeepSeek-R1-Zero 证明纯在线 RL 即可自发涌现反思、验证与长思考链。',
      '引入少量冷启动数据 + 多阶段 RL 解决可读性问题，并将推理能力高效蒸馏至小模型。',
    ],
    pseudocode: 'reward = accuracy_reward(y) + format_reward(y)',
    pages: [
      {
        page: 1,
        heading: '1. Pure RL Awakening',
        blocks: [
          {
            id: 'r1-p1-1',
            type: 'p',
            text: 'DeepSeek-R1-Zero demonstrates that reasoning behaviors emerge purely from reinforcement learning without supervised warm-start, naturally developing self-verification and reflection over long chains of thought.',
          },
        ],
      },
    ],
  },
  '2508.11408': {
    id: 'chord-2025',
    title: 'On-Policy RL Meets Off-Policy Experts: Harmonizing Supervised Fine-Tuning and Reinforcement Learning via Dynamic Weighting',
    authors: 'Wenhao Zhang, Yuexiang Xie, Yuchang Sun, Yanxi Chen, Guoyin Wang, Yaliang Li, Bolin Ding, Jingren Zhou',
    venue: 'arXiv 2025',
    year: 2025,
    arxiv: '2508.11408',
    tldr: [
      '提出统一框架 CHORD，将离线专家 SFT 作为动态加权辅助项直接融入在线 RL（PPO / GRPO）训练环，替代割裂的两阶段 SFT → RL。',
      '宏观控制 CHORD-μ 通过动态调度系数平滑过渡；微观控制 CHORD-φ = p_t(1 − p_t) 过滤已掌握或过拟合的刚性 token。',
    ],
    pages: [
      {
        page: 1,
        heading: '1. Introduction',
        blocks: [
          {
            id: 'chord-preset-p1-1',
            type: 'p',
            text: 'We propose CHORD (Controlling Harmonization of Off-policy and On-policy RL via Dynamic Weighting), unifying off-policy SFT and on-policy RL via macro μ decay and micro token weighting φ = p_t(1 - p_t).',
          },
        ],
      },
    ],
  },
  '2310.01889': {
    id: 'ring-attn',
    title: 'Ring Attention with Blockwise Transformers for Near-Infinite Context',
    authors: 'Hao Liu, Matei Zaharia, Pieter Abbeel',
    venue: 'ICLR 2024',
    year: 2024,
    arxiv: '2310.01889',
    tldr: ['环形 P2P 通信与分块注意力计算完全重叠，支持近乎无限长的上下文分布式训练。'],
    pages: [
      {
        page: 1,
        heading: '1. Blockwise Ring Communication',
        blocks: [
          {
            id: 'ring-p1-1',
            type: 'p',
            text: 'Ring Attention distributes long sequences across devices and overlaps KV block communication with local attention computation.',
          },
        ],
      },
    ],
  },
}

/** Format a BibTeX, APA, or IEEE citation string for one or multiple papers. */
export function formatCitation(paper: Pick<LiteraturePaper, 'id' | 'title' | 'authors' | 'venue' | 'year' | 'arxiv' | 'doi'>, style: CitationStyle = 'bibtex'): string {
  const key = paper.id.replace(/[^a-zA-Z0-9_]/g, '_')
  if (style === 'apa') {
    const ref = paper.arxiv ? ` arXiv:${paper.arxiv}.` : paper.doi ? ` https://doi.org/${paper.doi}` : ''
    return `${paper.authors} (${paper.year}). ${paper.title}. ${paper.venue}.${ref}`
  }
  if (style === 'ieee') {
    const ref = paper.arxiv ? ` arXiv:${paper.arxiv}.` : paper.doi ? ` doi: ${paper.doi}.` : ''
    return `${paper.authors}, "${paper.title}," in ${paper.venue}, ${paper.year}.${ref}`
  }
  const lines = [
    `@article{${key},`,
    `  title={${paper.title}},`,
    `  author={${paper.authors}},`,
    `  journal={${paper.venue}},`,
    `  year={${paper.year}}` + (paper.arxiv || paper.doi ? ',' : ''),
  ]
  if (paper.arxiv) lines.push(`  eprint={${paper.arxiv}},` + (paper.doi ? '' : '\n  archivePrefix={arXiv}'))
  if (paper.doi) lines.push(`  doi={${paper.doi}}`)
  lines.push('}')
  return lines.join('\n')
}

/**
 * Extract title, author metadata, and first pages of text directly from a local PDF file in the browser
 * via `pdfjs-dist` (runs completely offline using the bundled worker).
 */
export async function extractPdfMetadataAndPages(
  bytes: Uint8Array,
  fileName: string,
  defaultFolder: string,
): Promise<LiteratureImportCandidate> {
  const cleanStem = fileName.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim() || 'Uploaded Paper'
  const id = slugifyPaperId(cleanStem, 'pdf')
  let title = cleanStem
  let authors = 'Local PDF'
  let year = new Date().getFullYear()
  const pages: PaperPage[] = []

  try {
    const pdfjsLib = await import('pdfjs-dist')
    if (typeof document !== 'undefined' && document.baseURI) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs/pdf.worker.min.mjs', document.baseURI).href
    }
    const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : 'http://localhost/'
    const task = pdfjsLib.getDocument({
      data: bytes.slice(),
      cMapUrl: new URL('pdfjs/cmaps/', base).href,
      cMapPacked: true,
      standardFontDataUrl: new URL('pdfjs/standard_fonts/', base).href,
    })
    const doc = await task.promise
    try {
      const meta = await doc.getMetadata().catch(() => null)
      const info = (meta?.info && typeof meta.info === 'object' ? meta.info : {}) as Record<string, unknown>
      if (typeof info.Title === 'string' && info.Title.trim().length > 2) title = info.Title.trim()
      if (typeof info.Author === 'string' && info.Author.trim().length > 1) authors = info.Author.trim()
      if (typeof info.CreationDate === 'string') {
        const ym = /D:(\d{4})/.exec(info.CreationDate)
        if (ym) {
          const parsedY = Number(ym[1])
          if (parsedY >= 1980 && parsedY <= 2100) year = parsedY
        }
      }

      const maxExtract = Math.min(doc.numPages, 6)
      for (let p = 1; p <= maxExtract; p++) {
        const pageObj = await doc.getPage(p)
        const content = await pageObj.getTextContent()
        const rawText = content.items
          .map((it) => ('str' in it && typeof it.str === 'string' ? it.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
        if (!rawText) continue
        if (p === 1 && title === cleanStem && rawText.length > 20) {
          const firstSentence = rawText.split(/(?<=[.!?])\s+/)[0] ?? ''
          if (firstSentence.length >= 12 && firstSentence.length <= 160) {
            title = firstSentence.replace(/[.!?]+$/, '')
          }
        }
        const chunks: string[] = []
        for (let offset = 0; offset < Math.min(rawText.length, 2400); offset += 480) {
          const slice = rawText.slice(offset, offset + 480).trim()
          if (slice) chunks.push(slice)
        }
        pages.push({
          page: p,
          heading: `Page ${p}`,
          blocks: chunks.map((text, bi) => ({ id: `${id}-p${p}-${bi + 1}`, type: 'p', text })),
        })
      }
    } finally {
      await task.destroy().catch(() => {})
    }
  } catch {
    // Graceful fallback when running in headless test environments without a PDF worker
  }

  if (pages.length === 0) {
    pages.push({
      page: 1,
      heading: '1. PDF Preview',
      blocks: [{ id: `${id}-p1-1`, type: 'p', text: `Local PDF attached (${fileName}). Double-click to open the interactive PDF reader.` }],
    })
  }

  const firstPara = pages[0]?.blocks[0]?.text ?? ''
  return {
    id,
    title,
    authors,
    venue: 'PDF',
    year,
    folder: defaultFolder,
    tldr: [
      firstPara.length > 24
        ? firstPara.slice(0, 180) + (firstPara.length > 180 ? '…' : '')
        : `已上传本地 PDF「${fileName}」，可直接双击阅读原文、划线批注或在右侧会话中提问。`,
    ],
    pages,
    sourceKind: 'pdf',
    pdfBytes: bytes,
  }
}
