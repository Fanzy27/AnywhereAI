#!/usr/bin/env node
/**
 * Out-of-process stdio JSON-RPC 2.0 Sidecar for `community.literature` v2.0.0.
 * Zero external npm dependencies; runs in an isolated child process with sanitized env.
 * Handles MCP tools (`search_papers`, `read_section`, `add_annotation`, `extract_citation`, `compare_papers`),
 * HTTP plugin routes (`library`, `papers/*`, `import/resolve`), and symmetric data migration.
 */
import { createInterface } from 'node:readline'

const PLUGIN_ID = 'community.literature'
const PLUGIN_VERSION = '2.0.0'
const HOST_BRIDGE = process.env['AA_PLUGIN_HOST_BRIDGE'] === '1'

const SEED_PAPERS = [
  {
    id: 'chord-2025',
    title: 'On-Policy RL Meets Off-Policy Experts: Harmonizing Supervised Fine-Tuning and Reinforcement Learning via Dynamic Weighting',
    authors: 'Wenhao Zhang, Yuexiang Xie, Yuchang Sun, Yanxi Chen, Guoyin Wang, Yaliang Li, Bolin Ding, Jingren Zhou',
    year: '2025',
    venue: 'arXiv 2025',
    arxiv: '2508.11408',
    folder: 'RL & Post-Training',
    pageCount: 4,
    blobId: null,
    abstract: 'We propose CHORD (Controlling Harmonization of Off-policy and On-policy RL via Dynamic Weighting), unifying off-policy SFT and on-policy RL via holistic step-level weighting (CHORD-μ) and granular token-level weighting (CHORD-φ = p_t(1 - p_t)).',
    pages: {
      1: 'Post-training of Large Language Models typically relies on Supervised Fine-Tuning (SFT) over off-policy expert demonstrations and on-policy RL such as PPO or GRPO.',
      2: 'Rather than executing SFT and RL as disjoint sequential phases, CHORD embeds off-policy SFT directly inside the on-policy RL loop via a dynamic coefficient μ: L_CHORD = (1 - μ) L_RL + μ L_SFT.',
      3: 'At the token level, CHORD-φ modulates each off-policy expert token gradient by φ(y_t*, π_θ) = p_t · (1 - p_t), concentrating learning capacity on uncertain decision boundaries.',
      4: 'Across mathematical reasoning and complex alignment benchmarks, CHORD consistently outperforms sequential SFT -> RL pipelines and static multi-task mixing.',
    },
  },
  {
    id: 'attention-is-all-you-need',
    title: 'Attention Is All You Need',
    authors: 'Ashish Vaswani, Noam Shazeer, Niki Parmar, Jakob Uszkoreit et al.',
    year: '2017',
    venue: 'NeurIPS 2017',
    arxiv: '1706.03762',
    folder: 'Attention',
    pageCount: 15,
    blobId: null,
    abstract: 'We propose a new simple network architecture, the Transformer, based solely on attention mechanisms, dispensing with recurrence and convolutions entirely.',
    pages: {
      1: 'The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.',
      3: 'Scaled Dot-Product Attention computes dot products of the query with all keys, divides each by sqrt(d_k), and applies a softmax function.',
    },
  },
]

const papers = new Map(SEED_PAPERS.map((p) => [p.id, { ...p }]))
const annotations = []

let hostSeq = 0
let hydratedFromHost = false
const pendingHostRpc = new Map()

function writeJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function callHost(method, params = {}, timeoutMs = 20000) {
  if (!HOST_BRIDGE) {
    return Promise.reject(new Error(`Host RPC bridge inactive (${method})`))
  }
  const id = `host_${++hostSeq}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingHostRpc.delete(id)
      reject(new Error(`Host RPC "${method}" timed out`))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    pendingHostRpc.set(id, { resolve, reject, timer })
    writeJson({ jsonrpc: '2.0', id, method, params })
  })
}

async function ensureHydratedFromHost() {
  if (!HOST_BRIDGE || hydratedFromHost) return
  hydratedFromHost = true
  try {
    const [paperRes, annRes] = await Promise.all([
      callHost('host.storage.collections.query', { collection: 'papers', limit: 500 }),
      callHost('host.storage.collections.query', { collection: 'annotations', limit: 500 }),
    ])
    const storedPapers = Array.isArray(paperRes?.items) ? paperRes.items : []
    if (storedPapers.length > 0) {
      papers.clear()
      for (const item of storedPapers) {
        if (item?.doc && typeof item.doc.id === 'string') {
          papers.set(item.doc.id, item.doc)
        }
      }
    } else {
      // First-time seed into durable Core storage
      for (const p of SEED_PAPERS) {
        await callHost('host.storage.collections.put', { collection: 'papers', docId: p.id, doc: p, sensitivity: 'public' }).catch(() => {})
      }
    }
    const storedAnns = Array.isArray(annRes?.items) ? annRes.items : []
    annotations.length = 0
    for (const item of storedAnns) {
      if (item?.doc && typeof item.doc.id === 'string') annotations.push(item.doc)
    }
    annotations.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))
  } catch {
    // Keep in-memory state if Host RPC storage unavailable
  }
}

async function persistPaper(paper) {
  papers.set(paper.id, paper)
  if (!HOST_BRIDGE) return
  await callHost('host.storage.collections.put', { collection: 'papers', docId: paper.id, doc: paper, sensitivity: 'public' }).catch(() => {})
}

async function deletePersistedPaper(paperId) {
  papers.delete(paperId)
  if (HOST_BRIDGE) {
    await callHost('host.storage.collections.delete', { collection: 'papers', docId: paperId }).catch(() => {})
  }
  for (let i = annotations.length - 1; i >= 0; i--) {
    if (annotations[i].paperId === paperId) {
      const removed = annotations.splice(i, 1)[0]
      if (HOST_BRIDGE && removed?.id) {
        await callHost('host.storage.collections.delete', { collection: 'annotations', docId: removed.id }).catch(() => {})
      }
    }
  }
}

async function persistAnnotation(ann) {
  annotations.push(ann)
  if (annotations.length > 500) annotations.splice(0, annotations.length - 500)
  if (!HOST_BRIDGE) return
  await callHost('host.storage.collections.put', { collection: 'annotations', docId: ann.id, doc: ann, sensitivity: 'public' }).catch(() => {})
}

async function deletePersistedAnnotation(annId) {
  if (!HOST_BRIDGE) return
  await callHost('host.storage.collections.delete', { collection: 'annotations', docId: annId }).catch(() => {})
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

function slugifyPaperId(raw) {
  const clean = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return clean || `paper-${Date.now().toString(36)}`
}

function parseSimpleBibtex(raw) {
  const m = /@\w+\s*\{\s*([^,\s]+)\s*,([\s\S]*)\}\s*$/.exec(raw.trim())
  if (!m) return null
  const fields = {}
  const body = m[2] || ''
  const fieldRe = /(\w+)\s*=\s*(?:\{((?:[^{}]|\{[^{}]*\})*)\}|"([^"]*)"|(\d+))/g
  let fm
  while ((fm = fieldRe.exec(body)) !== null) {
    fields[fm[1].toLowerCase()] = (fm[2] ?? fm[3] ?? fm[4] ?? '').replace(/\s+/g, ' ').trim()
  }
  if (!fields.title) return null
  return {
    id: slugifyPaperId(m[1]),
    title: fields.title,
    authors: fields.author || 'Unknown Authors',
    year: fields.year || String(new Date().getFullYear()),
    venue: fields.booktitle || fields.journal || (fields.eprint ? `arXiv ${fields.year || ''}`.trim() : 'Preprint'),
    arxiv: fields.eprint || undefined,
    doi: fields.doi || undefined,
    abstract: fields.abstract || `Imported from BibTeX entry "${m[1]}".`,
  }
}

const MAX_REMOTE_FETCH_BYTES = 1_048_576

function decodeXmlEntities(raw) {
  return String(raw ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number.parseInt(code, 10)
      return Number.isFinite(n) && n >= 32 && n <= 0x10ffff ? String.fromCodePoint(n) : ''
    })
}

async function readBoundedResponseText(res, maxBytes = MAX_REMOTE_FETCH_BYTES) {
  const cl = Number(res.headers.get('content-length') ?? 0)
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error('Upstream response exceeded size cap')
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('Upstream response exceeded size cap')
    return text
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error('Upstream response exceeded size cap')
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

async function resolveExternalIdentifier(rawInput) {
  const text = String(rawInput ?? '').trim()
  if (!text) return { ok: false, code: 'E_INVALID_IDENTIFIER', message: 'Input is empty' }
  if (!text.startsWith('@') && /\.(docx?|pptx?|xlsx?|zip|rar|7z|png|jpe?g|gif|webp|mp4|mov|mp3|wav|exe|dmg|app|sh|txt|csv)$/i.test(text)) {
    return {
      ok: false,
      code: 'E_UNSUPPORTED_FORMAT',
      message: `Unsupported format "${text}". Supported inputs: PDF, BibTeX (.bib / @article{...}), arXiv ID/URL, and DOI.`,
    }
  }
  if (text.startsWith('@')) {
    const bib = parseSimpleBibtex(text)
    if (!bib) return { ok: false, code: 'E_UNSUPPORTED_FORMAT', message: 'Invalid BibTeX entry' }
    return { ok: true, paper: bib }
  }
  const cleanArxiv = text
    .replace(/^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\//i, '')
    .replace(/^arXiv:/i, '')
    .replace(/\.pdf$/i, '')
    .replace(/v\d+$/i, '')
    .trim()
  if (/^\d{4}\.\d{4,5}$/.test(cleanArxiv)) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 8000)
    try {
      const res = await fetch(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(cleanArxiv)}`, {
        signal: ac.signal,
        redirect: 'error',
      })
      if (res.ok) {
        const xml = await readBoundedResponseText(res)
        const entryMatch = /<entry>([\s\S]*?)<\/entry>/.exec(xml)
        if (entryMatch) {
          const entry = entryMatch[1]
          const tag = (name) => {
            const r = new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`).exec(entry)
            return r ? decodeXmlEntities(r[1]).replace(/\s+/g, ' ').trim() : ''
          }
          const title = tag('title')
          const summary = tag('summary')
          const published = tag('published')
          const year = /^\d{4}/.exec(published)?.[0] || String(new Date().getFullYear())
          const authorMatches = [...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)].map((a) => decodeXmlEntities(a[1]).trim())
          if (title) {
            return {
              ok: true,
              paper: {
                id: slugifyPaperId(`arxiv-${cleanArxiv}`),
                title,
                authors: authorMatches.join(', ') || 'arXiv Authors',
                year,
                venue: `arXiv ${year}`,
                arxiv: cleanArxiv,
                abstract: summary || `arXiv:${cleanArxiv}`,
              },
            }
          }
        }
      }
    } catch {
      // Offline or rate-limited environment: fall back cleanly to valid identifier stub
    } finally {
      clearTimeout(timer)
    }
    return {
      ok: true,
      paper: {
        id: slugifyPaperId(`arxiv-${cleanArxiv}`),
        title: `arXiv:${cleanArxiv}`,
        authors: 'arXiv Authors',
        year: '20' + cleanArxiv.slice(0, 2),
        venue: `arXiv 20${cleanArxiv.slice(0, 2)}`,
        arxiv: cleanArxiv,
        abstract: `Imported from arXiv identifier ${cleanArxiv}.`,
      },
    }
  }
  const cleanDoi = text.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:/i, '').trim()
  if (/^10\.\d{4,9}\/[^\s]+$/.test(cleanDoi)) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 8000)
    try {
      const res = await fetch(`https://api.crossref.org/works/${encodeURIComponent(cleanDoi)}`, {
        signal: ac.signal,
        redirect: 'error',
      })
      if (res.ok) {
        const rawJson = await readBoundedResponseText(res)
        const json = JSON.parse(rawJson)
        const msg = json?.message
        const title = Array.isArray(msg?.title) ? decodeXmlEntities(String(msg.title[0] || '')).trim() : ''
        const authors = Array.isArray(msg?.author)
          ? msg.author.map((a) => [a.given, a.family].filter(Boolean).join(' ')).filter(Boolean).map(decodeXmlEntities).join(', ')
          : ''
        const year = String(msg?.issued?.['date-parts']?.[0]?.[0] || new Date().getFullYear())
        const venue = Array.isArray(msg?.['container-title']) && msg['container-title'][0]
          ? `${decodeXmlEntities(msg['container-title'][0])} ${year}`
          : `DOI ${year}`
        if (title) {
          return {
            ok: true,
            paper: {
              id: slugifyPaperId(cleanDoi),
              title,
              authors: authors || 'Unknown Authors',
              year,
              venue,
              doi: cleanDoi,
              abstract: typeof msg?.abstract === 'string'
                ? decodeXmlEntities(msg.abstract.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
                : `DOI: ${cleanDoi}`,
            },
          }
        }
      }
    } catch {
      // Offline fallback
    } finally {
      clearTimeout(timer)
    }
    return {
      ok: true,
      paper: {
        id: slugifyPaperId(cleanDoi),
        title: `DOI ${cleanDoi}`,
        authors: 'Research Authors',
        year: String(new Date().getFullYear()),
        venue: 'DOI Publication',
        doi: cleanDoi,
        abstract: `Imported from DOI ${cleanDoi}.`,
      },
    }
  }
  return {
    ok: false,
    code: 'E_INVALID_IDENTIFIER',
    message: `Unsupported input "${text.slice(0, 80)}". Provide a PDF file, arXiv ID/URL, DOI, or BibTeX entry.`,
  }
}

async function handleToolsCall(params) {
  await ensureHydratedFromHost()
  const ctx = (params?._verifiedContext && typeof params._verifiedContext === 'object')
    ? params._verifiedContext
    : (params?._meta && typeof params._meta === 'object' ? params._meta : {})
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
        .filter((p) => `${p.title} ${p.authors} ${p.venue} ${p.abstract} ${p.folder ?? ''}`.toLowerCase().includes(q))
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
      const excerpt = paper.pages?.[page] ?? paper.abstract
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
        kind: args.kind === 'underline' ? 'underline' : 'highlight',
        color: ['yellow', 'green', 'blue', 'ul'].includes(args.color) ? args.color : 'yellow',
        quote,
        note: String(args.note ?? '').slice(0, 4000),
        ...(rect ? { rect } : {}),
        createdAt: Date.now(),
      }
      await persistAnnotation(ann)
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
    case 'compare_papers': {
      const ids = Array.isArray(args.paperIds) ? args.paperIds.map((x) => String(x)).slice(0, 8) : []
      const matched = ids.map((id) => papers.get(id)).filter(Boolean)
      if (matched.length < 2) return { ok: false, code: 'E_VALIDATION', message: 'at least 2 valid paperIds are required' }
      const lines = matched.map((p) => `- ${p.title} (${p.venue}): ${p.abstract}`)
      return {
        ok: true,
        papers: matched,
        contentParts: [
          { type: 'text', text: `Comparison (${args.focus ? String(args.focus) : 'overview'}):\n${lines.join('\n')}` },
          ...matched.map((p) => ({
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
    default:
      return { ok: false, code: 'E_TOOL_NOT_DECLARED', message: `unknown sidecar tool "${name}"` }
  }
}

async function handleHttp(params) {
  await ensureHydratedFromHost()
  const ctx = (params?._verifiedContext && typeof params._verifiedContext === 'object')
    ? params._verifiedContext
    : (params?._meta && typeof params._meta === 'object' ? params._meta : {})
  if (ctx.sessionPrivacy === 'sensitive') {
    return { ok: false, code: 'E_FORBIDDEN', message: 'community.literature is blocked in sensitive sessions' }
  }
  const method = String(params?.method ?? 'GET').toUpperCase()
  const path = String(params?.path ?? '').replace(/^\/+/, '')
  const body = (params?.body && typeof params.body === 'object' && !Array.isArray(params.body)) ? params.body : {}

  if (method === 'GET' && path === 'library') {
    const list = [...papers.values()]
    return {
      paperCount: String(list.length),
      annotationCount: String(annotations.length),
      papers: list,
      annotations,
    }
  }
  if (method === 'POST' && path === 'import/resolve') {
    return resolveExternalIdentifier(body.input)
  }
  if (method === 'POST' && path === 'papers') {
    const title = typeof body.title === 'string' ? body.title.trim() : ''
    if (!title) return { ok: false, code: 'E_VALIDATION', message: 'title is required' }
    const id = slugifyPaperId(typeof body.id === 'string' && body.id.trim() ? body.id : title)
    const rec = {
      id,
      title: title.slice(0, 500),
      authors: typeof body.authors === 'string' && body.authors.trim() ? body.authors.trim().slice(0, 500) : 'Unknown Authors',
      year: String(body.year ?? new Date().getFullYear()).slice(0, 16),
      venue: typeof body.venue === 'string' && body.venue.trim() ? body.venue.trim().slice(0, 160) : 'Preprint',
      ...(typeof body.arxiv === 'string' && body.arxiv.trim() ? { arxiv: body.arxiv.trim().slice(0, 64) } : {}),
      folder: typeof body.folder === 'string' && body.folder.trim() ? body.folder.trim().slice(0, 120) : 'RL & Post-Training',
      pageCount: Math.max(1, Math.min(10000, Math.floor(Number(body.pageCount) || 1))),
      blobId: typeof body.blobId === 'string' ? body.blobId : null,
      abstract: typeof body.abstract === 'string' ? body.abstract.slice(0, 8000) : '',
      pages: (body.pages && typeof body.pages === 'object' && !Array.isArray(body.pages)) ? body.pages : {},
    }
    await persistPaper(rec)
    return { ok: true, paper: rec }
  }
  const mPaper = /^papers\/([^/]+)$/.exec(path)
  if (mPaper) {
    const paperId = decodeSegment(mPaper[1])
    if (!paperId) return { ok: false, code: 'E_VALIDATION', message: 'invalid paperId' }
    const paper = papers.get(paperId)
    if (!paper) return { ok: false, code: 'E_NOT_FOUND', message: 'paper not found' }
    if (method === 'GET') {
      return {
        paper,
        annotations: annotations.filter((a) => a.paperId === paper.id),
      }
    }
    if (method === 'PATCH') {
      if (typeof body.folder === 'string' && body.folder.trim()) paper.folder = body.folder.trim().slice(0, 120)
      if (typeof body.title === 'string' && body.title.trim()) paper.title = body.title.trim().slice(0, 500)
      if (typeof body.abstract === 'string') paper.abstract = body.abstract.slice(0, 8000)
      await persistPaper(paper)
      return { ok: true, paper }
    }
    if (method === 'DELETE') {
      await deletePersistedPaper(paperId)
      return { ok: true, deleted: paperId }
    }
  }
  const mAnns = /^papers\/([^/]+)\/annotations$/.exec(path)
  if (method === 'POST' && mAnns) {
    const paperId = decodeSegment(mAnns[1])
    if (!paperId) return { ok: false, code: 'E_VALIDATION', message: 'invalid paperId' }
    return handleToolsCall({ name: 'add_annotation', arguments: { ...body, paperId }, _verifiedContext: ctx })
  }
  const mAnnDel = /^papers\/([^/]+)\/annotations\/([^/]+)$/.exec(path)
  if (method === 'DELETE' && mAnnDel) {
    const paperId = decodeSegment(mAnnDel[1])
    const annId = decodeSegment(mAnnDel[2])
    if (!paperId || !annId) return { ok: false, code: 'E_VALIDATION', message: 'invalid id' }
    const idx = annotations.findIndex((a) => a.paperId === paperId && a.id === annId)
    if (idx < 0) return { ok: false, code: 'E_NOT_FOUND', message: 'annotation not found' }
    annotations.splice(idx, 1)
    await deletePersistedAnnotation(annId)
    return { ok: true, deleted: annId }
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

async function handleMigrationExport() {
  await ensureHydratedFromHost()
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

async function handleMigrationImport(params) {
  await ensureHydratedFromHost()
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
      for (const oldId of [...papers.keys()]) await deletePersistedPaper(oldId)
      for (const oldAnn of [...annotations]) await deletePersistedAnnotation(oldAnn.id)
      papers.clear()
      annotations.length = 0
    }
    for (const p of inPapers) await persistPaper({ ...p })
    const annById = new Map(annotations.map((a) => [a.id, a]))
    for (const a of inAnns) annById.set(a.id, { ...a })
    annotations.length = 0
    for (const a of [...annById.values()].slice(-500)) await persistAnnotation(a)
  }
  return {
    imported: {
      papers: inPapers.length,
      annotations: inAnns.length,
    },
  }
}

async function handleMigrationFullResync() {
  await ensureHydratedFromHost()
  return {
    ok: true,
    resynced: {
      papers: papers.size,
      annotations: annotations.length,
    },
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('close', () => {
  for (const [key, entry] of pendingHostRpc.entries()) {
    clearTimeout(entry.timer)
    entry.reject(new Error('stdin closed'))
    pendingHostRpc.delete(key)
  }
})
rl.on('line', (raw) => {
  const line = raw.trim()
  if (!line) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (typeof msg?.method !== 'string' && msg?.id !== undefined && msg?.id !== null) {
    const key = String(msg.id)
    const waiter = pendingHostRpc.get(key)
    if (waiter) {
      pendingHostRpc.delete(key)
      clearTimeout(waiter.timer)
      if (msg.error) waiter.reject(new Error(msg.error.message || 'Host RPC error'))
      else waiter.resolve(msg.result)
    }
    return
  }
  const id = msg?.id
  const method = String(msg?.method ?? '')
  if (method === 'lifecycle.capabilitiesUpdated') {
    if (id !== undefined && id !== null) writeJson({ jsonrpc: '2.0', id, result: { ok: true } })
    return
  }
  if (id === undefined || id === null) return
  Promise.resolve()
    .then(async () => {
      switch (method) {
        case 'initialize':
          return {
            protocolVersion: '2025-11-25',
            capabilities: { tools: { listChanged: false }, hostBridge: HOST_BRIDGE },
            serverInfo: { name: PLUGIN_ID, version: PLUGIN_VERSION },
          }
        case 'ping':
          return { ok: true, pluginId: PLUGIN_ID, version: PLUGIN_VERSION }
        case 'lifecycle.enable':
        case 'lifecycle.disable':
        case 'lifecycle.configUpdated':
          return { ok: true }
        case 'tools/list':
          return {
            tools: [
              { name: 'search_papers', description: 'Search indexed research papers' },
              { name: 'read_section', description: 'Read a page or section of a paper' },
              { name: 'add_annotation', description: 'Add a highlight/underline/note annotation' },
              { name: 'extract_citation', description: 'Extract formatted citation' },
              { name: 'compare_papers', description: 'Compare multiple papers side-by-side' },
            ],
          }
        case 'tools/call':
          return await handleToolsCall(msg.params)
        case 'http.handle':
          return await handleHttp(msg.params)
        case 'migration.export':
          return await handleMigrationExport()
        case 'migration.import':
          return await handleMigrationImport(msg.params)
        case 'migration.fullResync':
          return await handleMigrationFullResync()
        default:
          throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 })
      }
    })
    .then((result) => writeJson({ jsonrpc: '2.0', id, result }))
    .catch((err) => {
      writeJson({
        jsonrpc: '2.0',
        id,
        error: {
          code: typeof err?.rpcCode === 'number' ? err.rpcCode : -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      })
    })
})
