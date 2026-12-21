#!/usr/bin/env node
/**
 * Out-of-process stdio JSON-RPC 2.0 Sidecar for `community.literature` v1.0.0.
 * Zero external npm dependencies; runs in an isolated child process with sanitized env.
 */
import { createInterface } from 'node:readline'

const PLUGIN_ID = 'community.literature'
const PLUGIN_VERSION = '1.0.0'

const papers = new Map([
  [
    'attention-is-all-you-need',
    {
      id: 'attention-is-all-you-need',
      title: 'Attention Is All You Need',
      authors: 'Ashish Vaswani, Noam Shazeer, Niki Parmar, Jakob Uszkoreit et al.',
      year: '2017',
      venue: 'NeurIPS 2017',
      pageCount: 15,
      blobId: null,
      abstract: 'We propose a new simple network architecture, the Transformer, based solely on attention mechanisms, dispensing with recurrence and convolutions entirely.',
      pages: {
        1: 'The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.',
        3: 'Scaled Dot-Product Attention computes dot products of the query with all keys, divides each by sqrt(d_k), and applies a softmax function.',
      },
    },
  ],
])
const annotations = []

function writeJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function decodeSegment(raw) {
  try {
    const decoded = decodeURIComponent(raw)
    if (!decoded || /[\x00-\x1f\x7f]/.test(decoded)) return null
    return decoded
  } catch {
    return null
  }
}

function clampPage(raw) {
  const n = Math.floor(Number(raw))
  if (!Number.isFinite(n) || n < 1) return 1
  return Math.min(100000, n)
}

function sanitizeRect(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const x = Number(raw.x)
  const y = Number(raw.y)
  const width = Number(raw.width)
  const height = Number(raw.height)
  if (
    Number.isFinite(x) && x >= 0 && x <= 100000
    && Number.isFinite(y) && y >= 0 && y <= 100000
    && Number.isFinite(width) && width >= 0 && width <= 100000
    && Number.isFinite(height) && height >= 0 && height <= 100000
  ) {
    return { x, y, width, height }
  }
  return undefined
}

function handleToolsCall(params) {
  const ctx = (params?._verifiedContext && typeof params._verifiedContext === 'object') ? params._verifiedContext : {}
  if (ctx.sessionPrivacy === 'sensitive') {
    return { ok: false, code: 'E_FORBIDDEN', message: 'community.literature is blocked in sensitive sessions' }
  }
  const name = String(params?.name ?? '')
  const args = (params?.arguments && typeof params.arguments === 'object') ? params.arguments : {}

  switch (name) {
    case 'search_papers': {
      const q = String(args.query ?? '').trim().toLowerCase()
      if (!q || q.length > 500) return { ok: false, code: 'E_VALIDATION', message: 'query is required (<= 500 chars)' }
      const limit = Math.min(50, Math.max(1, Number(args.limit) || 10))
      const hits = [...papers.values()]
        .filter((p) => `${p.title} ${p.authors} ${p.venue} ${p.abstract}`.toLowerCase().includes(q))
        .slice(0, limit)
      return {
        ok: true,
        papers: hits,
        contentParts: [
          { type: 'text', text: hits.length ? `Found ${hits.length} paper(s) matching "${args.query}".` : 'No papers found.' },
          ...hits.map((p) => ({
            type: 'citation',
            scheme: 'paper',
            resourceId: p.id,
            label: `${p.title} (${p.year})`,
            quote: p.abstract,
            locator: { page: 1 },
          })),
        ],
      }
    }
    case 'read_section': {
      const paper = papers.get(String(args.paperId ?? ''))
      if (!paper) return { ok: false, code: 'E_NOT_FOUND', message: 'paper not found' }
      const page = clampPage(args.page)
      const excerpt = paper.pages[page] ?? paper.abstract
      return {
        ok: true,
        paperId: paper.id,
        page,
        excerpt,
        contentParts: [
          { type: 'text', text: `[${paper.title}, p.${page}]\n${excerpt}` },
          {
            type: 'citation',
            scheme: 'paper',
            resourceId: paper.id,
            label: `${paper.title} p.${page}`,
            quote: excerpt,
            locator: { page },
          },
        ],
      }
    }
    case 'add_annotation': {
      const paper = papers.get(String(args.paperId ?? ''))
      if (!paper) return { ok: false, code: 'E_NOT_FOUND', message: 'paper not found' }
      const page = clampPage(args.page)
      const quote = String(args.quote ?? '').trim().slice(0, 4000)
      if (!quote) return { ok: false, code: 'E_VALIDATION', message: 'quote is required' }
      const rect = sanitizeRect(args.rect)
      const ann = {
        id: `ann_${Date.now()}_${annotations.length + 1}`,
        paperId: paper.id,
        page,
        pageLabel: `p.${page}`,
        citationLabel: `${paper.title} (p.${page})`,
        quote,
        note: String(args.note ?? '').slice(0, 4000),
        ...(rect ? { rect } : {}),
        createdAt: Date.now(),
      }
      annotations.push(ann)
      if (annotations.length > 500) annotations.splice(0, annotations.length - 500)
      return { ok: true, annotation: ann }
    }
    case 'extract_citation': {
      const paper = papers.get(String(args.paperId ?? ''))
      if (!paper) return { ok: false, code: 'E_NOT_FOUND', message: 'paper not found' }
      const format = String(args.format ?? 'bibtex').toLowerCase()
      const page = clampPage(args.page)
      const formatted = format === 'apa'
        ? `${paper.authors} (${paper.year}). ${paper.title}. ${paper.venue}.`
        : format === 'ieee'
          ? `${paper.authors}, "${paper.title}," in ${paper.venue}, ${paper.year}.`
          : `@inproceedings{${paper.id.replace(/[^a-z0-9]/gi, '_')},\n  title={${paper.title}},\n  author={${paper.authors}},\n  booktitle={${paper.venue}},\n  year={${paper.year}}\n}`
      return {
        ok: true,
        format,
        citation: formatted,
        contentParts: [
          { type: 'text', text: formatted },
          {
            type: 'citation',
            scheme: 'paper',
            resourceId: paper.id,
            label: `${paper.title} (${paper.year}, p.${page})`,
            quote: paper.abstract,
            locator: { page },
          },
        ],
      }
    }
    default:
      return { ok: false, code: 'E_TOOL_NOT_DECLARED', message: `unknown sidecar tool "${name}"` }
  }
}

function handleHttp(params) {
  const ctx = (params?._verifiedContext && typeof params._verifiedContext === 'object') ? params._verifiedContext : {}
  if (ctx.sessionPrivacy === 'sensitive') {
    return { ok: false, code: 'E_FORBIDDEN', message: 'community.literature is blocked in sensitive sessions' }
  }
  const method = String(params?.method ?? 'GET').toUpperCase()
  const path = String(params?.path ?? '').replace(/^\/+/, '')
  if (method === 'GET' && path === 'library') {
    const list = [...papers.values()]
    return {
      paperCount: String(list.length),
      annotationCount: String(annotations.length),
      papers: list,
    }
  }
  const mPaper = /^papers\/([^/]+)$/.exec(path)
  if (method === 'GET' && mPaper) {
    const paperId = decodeSegment(mPaper[1])
    if (!paperId) return { ok: false, code: 'E_VALIDATION', message: 'invalid paperId' }
    const paper = papers.get(paperId)
    if (!paper) return { ok: false, code: 'E_NOT_FOUND', message: 'paper not found' }
    return {
      paper,
      annotations: annotations.filter((a) => a.paperId === paper.id),
    }
  }
  const mPreview = /^papers\/([^/]+)\/preview$/.exec(path)
  if (method === 'GET' && mPreview) {
    const paperId = decodeSegment(mPreview[1])
    if (!paperId) return { ok: false, code: 'E_VALIDATION', message: 'invalid paperId' }
    const paper = papers.get(paperId)
    if (!paper) return { ok: false, code: 'E_NOT_FOUND', message: 'paper not found' }
    return { id: paper.id, title: paper.title, authors: paper.authors, year: paper.year, venue: paper.venue }
  }
  return { ok: false, code: 'E_NOT_FOUND', message: `unhandled route ${method} /${path}` }
}

function handleMigrationExport() {
  const list = [...papers.values()].map((p) => ({ ...p }))
  return {
    payload: {
      papers: list,
      annotations: annotations.map((a) => ({ ...a })),
    },
    counts: {
      papers: list.length,
      annotations: annotations.length,
    },
  }
}

function handleMigrationImport(params) {
  const mode = params?.mode === 'replace' ? 'replace' : 'merge'
  const dryRun = params?.dryRun === true
  const payload = (params?.payload && typeof params.payload === 'object' && !Array.isArray(params.payload)) ? params.payload : {}
  const inPapers = Array.isArray(payload.papers)
    ? payload.papers.filter((p) => p && typeof p === 'object' && typeof p.id === 'string' && typeof p.title === 'string').slice(0, 500)
    : []
  const inAnns = Array.isArray(payload.annotations)
    ? payload.annotations.filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && typeof a.paperId === 'string').slice(0, 500)
    : []
  if (!dryRun) {
    if (mode === 'replace') {
      papers.clear()
      annotations.length = 0
    }
    for (const p of inPapers) {
      papers.set(p.id, { ...p })
    }
    const annById = new Map(annotations.map((a) => [a.id, a]))
    for (const a of inAnns) annById.set(a.id, { ...a })
    annotations.length = 0
    for (const a of [...annById.values()].slice(-500)) annotations.push(a)
  }
  return {
    imported: {
      papers: inPapers.length,
      annotations: inAnns.length,
    },
  }
}

function handleMigrationFullResync() {
  return {
    ok: true,
    resynced: {
      papers: papers.size,
      annotations: annotations.length,
    },
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (raw) => {
  const line = raw.trim()
  if (!line) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  const id = msg?.id
  if (id === undefined || id === null) return
  const method = String(msg?.method ?? '')
  try {
    switch (method) {
      case 'initialize':
        writeJson({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: PLUGIN_ID, version: PLUGIN_VERSION },
          },
        })
        return
      case 'ping':
        writeJson({ jsonrpc: '2.0', id, result: { ok: true, pluginId: PLUGIN_ID, version: PLUGIN_VERSION } })
        return
      case 'tools/list':
        writeJson({
          jsonrpc: '2.0',
          id,
          result: {
            tools: [
              { name: 'search_papers', description: 'Search indexed research papers' },
              { name: 'read_section', description: 'Read a page or section of a paper' },
              { name: 'add_annotation', description: 'Add a page/rect highlight annotation' },
              { name: 'extract_citation', description: 'Extract formatted citation' },
            ],
          },
        })
        return
      case 'tools/call':
        writeJson({ jsonrpc: '2.0', id, result: handleToolsCall(msg.params) })
        return
      case 'http.handle':
        writeJson({ jsonrpc: '2.0', id, result: handleHttp(msg.params) })
        return
      case 'migration.export':
        writeJson({ jsonrpc: '2.0', id, result: handleMigrationExport() })
        return
      case 'migration.import':
        writeJson({ jsonrpc: '2.0', id, result: handleMigrationImport(msg.params) })
        return
      case 'migration.fullResync':
        writeJson({ jsonrpc: '2.0', id, result: handleMigrationFullResync() })
        return
      default:
        writeJson({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
        return
    }
  } catch (err) {
    writeJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    })
  }
})
