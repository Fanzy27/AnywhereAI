/**
 * Optional Core Integration Bridge for the flagship community plugin `community.literature` v1.0.0.
 *
 * IMPORTANT: `community.literature` is a THIRD-PARTY COMMUNITY PLUGIN (`trustTier: 'community_local'`,
 * `builtin: false`) — NEVER auto-installed as a Tier 0 official built-in plugin!
 *
 * Provides:
 *  - `installLiteraturePlugin(hub, opts?)`: installs `community.literature` v1.0.0 via `PluginManager.installPlugin()`
 *    with `trustTier: 'community_local'` and `webAssetsDir` pointing to `plugins/community-literature/web-dist`.
 *  - Stores PDF assets in `hub.pluginStorage` blobs so Core's HTTP 206 `Range` endpoint streams them cleanly via
 *    `PDFDataRangeTransport`.
 *  - Exposes structured multimodal `PluginContentPart` outputs (`text`, `citation`, `file_ref`) and enforces
 *    `session.privacy === 'sensitive'` defense-in-depth.
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { ProtocolError, type PluginContentPart } from '@anywhereai/protocol'
import type { Hub } from '../../hub/hub.ts'
import { resolveFeaturedPluginDir } from '../../kernel/plugins/registry.ts'
import type { InstalledPluginRecord, PluginManifest } from '../../kernel/plugins/types.ts'

export const LITERATURE_PLUGIN_ID = 'community.literature' as const
export const LITERATURE_PLUGIN_SLUG = 'lit' as const
export const LITERATURE_VERSION = '2.0.0' as const

export interface LiteraturePaperRecord {
  id: string
  title: string
  authors: string
  year: string
  venue: string
  pageCount: number
  abstract: string
  blobId: string | null
  pages: Record<number, string>
}

export interface LiteratureAnnotationRecord {
  id: string
  paperId: string
  page: number
  pageLabel: string
  citationLabel: string
  quote: string
  note: string
  rect?: { x: number; y: number; width: number; height: number }
  createdAt: number
}

export interface LiteratureBridgeState {
  papers: Map<string, LiteraturePaperRecord>
  annotations: LiteratureAnnotationRecord[]
}

export function resolveLiteraturePluginDir(): string {
  const here = fileURLToPath(new URL('.', import.meta.url))
  const { resolvedDir } = resolveFeaturedPluginDir('community-literature', { moduleDir: resolve(here, '../..') })
  if (resolvedDir) return resolvedDir
  return resolve(process.cwd(), 'plugins/community-literature')
}

export function loadLiteratureManifest(pluginDir = resolveLiteraturePluginDir()): PluginManifest {
  const manifestPath = resolve(pluginDir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    throw new ProtocolError('E_NOT_FOUND', `community.literature manifest.json not found at ${manifestPath}`)
  }
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as PluginManifest
}

export async function installLiteraturePlugin(
  hub: Hub,
  opts: {
    enabled?: boolean
    config?: Record<string, unknown>
    manifest?: PluginManifest
    seedPdfBytes?: Buffer
    /** Explicit opt-in for test fixtures needing pre-populated sample papers (defaults to clean empty library). */
    seedSamplePapers?: boolean
  } = {},
): Promise<{ record: InstalledPluginRecord; state: LiteratureBridgeState; sampleBlobId: string | null }> {
  const pluginDir = resolveLiteraturePluginDir()
  const manifest = opts.manifest ?? loadLiteratureManifest(pluginDir)
  if (manifest.id !== LITERATURE_PLUGIN_ID || manifest.distribution?.builtin === true) {
    throw new ProtocolError('E_FORBIDDEN', 'community.literature must remain a non-builtin community plugin')
  }

  const shouldSeedSamples = opts.seedSamplePapers === true || Boolean(opts.seedPdfBytes)
  const state: LiteratureBridgeState = {
    papers: shouldSeedSamples
      ? new Map<string, LiteraturePaperRecord>([
          [
            'chord-2025',
            {
              id: 'chord-2025',
              title: 'On-Policy RL Meets Off-Policy Experts: Harmonizing Supervised Fine-Tuning and Reinforcement Learning via Dynamic Weighting',
              authors: 'Wenhao Zhang, Yuexiang Xie, Yuchang Sun, Yanxi Chen, Guoyin Wang, Yaliang Li, Bolin Ding, Jingren Zhou',
              year: '2025',
              venue: 'arXiv 2025',
              pageCount: 4,
              abstract: 'We propose CHORD (Controlling Harmonization of Off-policy and On-policy RL via Dynamic Weighting), unifying off-policy SFT and on-policy RL via holistic step-level weighting (CHORD-μ) and granular token-level weighting (CHORD-φ = p_t(1 - p_t)).',
              blobId: null,
              pages: {
                1: 'Post-training of Large Language Models typically relies on Supervised Fine-Tuning (SFT) over off-policy expert demonstrations and on-policy RL such as PPO or GRPO.',
                2: 'Rather than executing SFT and RL as disjoint sequential phases, CHORD embeds off-policy SFT directly inside the on-policy RL loop via a dynamic coefficient μ.',
                3: 'At the token level, CHORD-φ modulates each off-policy expert token gradient by φ(y_t*, π_θ) = p_t · (1 - p_t).',
                4: 'Across mathematical reasoning and complex alignment benchmarks, CHORD consistently outperforms sequential SFT -> RL pipelines.',
              },
            },
          ],
          [
            'attention-is-all-you-need',
            {
              id: 'attention-is-all-you-need',
              title: 'Attention Is All You Need',
              authors: 'Ashish Vaswani, Noam Shazeer, Niki Parmar, Jakob Uszkoreit et al.',
              year: '2017',
              venue: 'NeurIPS 2017',
              pageCount: 15,
              abstract: 'We propose a new simple network architecture, the Transformer, based solely on attention mechanisms, dispensing with recurrence and convolutions entirely.',
              blobId: null,
              pages: {
                1: 'The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.',
                3: 'Scaled Dot-Product Attention computes dot products of the query with all keys, divides each by sqrt(d_k), and applies a softmax function.',
              },
            },
          ],
        ])
      : new Map<string, LiteraturePaperRecord>(),
    annotations: [],
  }

  const decodeSegment = (raw: string, field: string): string => {
    try {
      const decoded = decodeURIComponent(raw)
      if (!decoded || /[\x00-\x1f\x7f]/.test(decoded)) {
        throw new ProtocolError('E_VALIDATION', `invalid ${field} path segment`)
      }
      return decoded
    } catch (err) {
      if (err instanceof ProtocolError) throw err
      throw new ProtocolError('E_VALIDATION', `malformed URI encoding in ${field}`)
    }
  }

  const assertNotSensitive = (ctx: { sessionPrivacy?: string } | undefined): void => {
    if (ctx?.sessionPrivacy === 'sensitive') {
      throw new ProtocolError('E_FORBIDDEN', 'community.literature is blocked in sensitive sessions')
    }
  }

  const clampPage = (raw: unknown): number => {
    const n = Math.floor(Number(raw))
    if (!Number.isFinite(n) || n < 1) return 1
    return Math.min(100_000, n)
  }

  const sanitizeRect = (raw: unknown): LiteratureAnnotationRecord['rect'] | undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const r = raw as Record<string, unknown>
    const x = Number(r['x'])
    const y = Number(r['y'])
    const width = Number(r['width'])
    const height = Number(r['height'])
    if (
      Number.isFinite(x) && x >= 0 && x <= 100_000
      && Number.isFinite(y) && y >= 0 && y <= 100_000
      && Number.isFinite(width) && width >= 0 && width <= 100_000
      && Number.isFinite(height) && height >= 0 && height <= 100_000
    ) {
      return { x, y, width, height }
    }
    return undefined
  }

  const record = await hub.plugins.installPlugin({
    manifest,
    trustTier: 'community_local',
    enabled: opts.enabled !== false,
    webAssetsDir: resolve(pluginDir, 'web-dist'),
    ...(opts.config ? { config: opts.config } : {}),
    toolHandlers: {
      search_papers: async (args, ctx) => {
        assertNotSensitive(ctx)
        const q = typeof args['query'] === 'string' ? args['query'].trim().toLowerCase() : ''
        if (!q || q.length > 500) throw new ProtocolError('E_VALIDATION', 'query is required (<= 500 chars)')
        const limit = Math.min(50, Math.max(1, Number(args['limit']) || 10))
        const hits = [...state.papers.values()]
          .filter((p) => `${p.title} ${p.authors} ${p.venue} ${p.abstract}`.toLowerCase().includes(q))
          .slice(0, limit)
        const contentParts: PluginContentPart[] = [
          { type: 'text', text: hits.length ? `Found ${hits.length} paper(s) matching "${args['query']}".` : 'No matching papers found.' },
          ...hits.map((p): PluginContentPart => ({
            type: 'citation',
            scheme: 'paper',
            resourceId: p.id,
            label: `${p.title} (${p.year})`,
            quote: p.abstract,
            locator: { page: 1 },
          })),
        ]
        return { ok: true, papers: hits, contentParts }
      },

      read_section: async (args, ctx) => {
        assertNotSensitive(ctx)
        const paperId = typeof args['paperId'] === 'string' ? args['paperId'].trim() : ''
        const paper = state.papers.get(paperId)
        if (!paper) throw new ProtocolError('E_NOT_FOUND', `paper "${paperId}" not found`)
        const page = clampPage(args['page'])
        const excerpt = paper.pages[page] ?? paper.abstract
        const contentParts: PluginContentPart[] = [
          { type: 'text', text: `[${paper.title}, p.${page}]\n${excerpt}` },
          {
            type: 'citation',
            scheme: 'paper',
            resourceId: paper.id,
            label: `${paper.title} p.${page}`,
            quote: excerpt,
            locator: { page },
          },
          ...(paper.blobId
            ? [{
                type: 'file_ref' as const,
                pluginId: LITERATURE_PLUGIN_ID,
                blobId: paper.blobId,
                label: `${paper.id}.pdf`,
                mimeType: 'application/pdf',
              }]
            : []),
        ]
        return { ok: true, paperId: paper.id, page, excerpt, contentParts }
      },

      add_annotation: async (args, ctx) => {
        assertNotSensitive(ctx)
        const paperId = typeof args['paperId'] === 'string' ? args['paperId'].trim() : ''
        const paper = state.papers.get(paperId)
        if (!paper) throw new ProtocolError('E_NOT_FOUND', `paper "${paperId}" not found`)
        const page = clampPage(args['page'])
        const quote = typeof args['quote'] === 'string' ? args['quote'].trim().slice(0, 4_000) : ''
        if (!quote) throw new ProtocolError('E_VALIDATION', 'quote is required')
        const rect = sanitizeRect(args['rect'])
        const ann: LiteratureAnnotationRecord = {
          id: `ann_${Date.now()}_${state.annotations.length + 1}`,
          paperId: paper.id,
          page,
          pageLabel: `p.${page}`,
          citationLabel: `${paper.title} (p.${page})`,
          quote,
          note: typeof args['note'] === 'string' ? args['note'].slice(0, 4_000) : '',
          ...(rect ? { rect } : {}),
          createdAt: Date.now(),
        }
        state.annotations.push(ann)
        if (state.annotations.length > 500) state.annotations.splice(0, state.annotations.length - 500)
        return { ok: true, annotation: ann }
      },

      extract_citation: async (args, ctx) => {
        assertNotSensitive(ctx)
        const paperId = typeof args['paperId'] === 'string' ? args['paperId'].trim() : ''
        const paper = state.papers.get(paperId)
        if (!paper) throw new ProtocolError('E_NOT_FOUND', `paper "${paperId}" not found`)
        const format = typeof args['format'] === 'string' ? args['format'].toLowerCase() : 'bibtex'
        const page = clampPage(args['page'])
        const citation = format === 'apa'
          ? `${paper.authors} (${paper.year}). ${paper.title}. ${paper.venue}.`
          : format === 'ieee'
            ? `${paper.authors}, "${paper.title}," in ${paper.venue}, ${paper.year}.`
            : `@inproceedings{${paper.id.replace(/[^a-z0-9]/gi, '_')},\n  title={${paper.title}},\n  author={${paper.authors}},\n  booktitle={${paper.venue}},\n  year={${paper.year}}\n}`
        const contentParts: PluginContentPart[] = [
          { type: 'text', text: citation },
          {
            type: 'citation',
            scheme: 'paper',
            resourceId: paper.id,
            label: `${paper.title} (${paper.year}, p.${page})`,
            quote: paper.abstract,
            locator: { page },
          },
        ]
        return { ok: true, format, citation, contentParts }
      },

      compare_papers: async (args, ctx) => {
        assertNotSensitive(ctx)
        const ids = Array.isArray(args['paperIds']) ? args['paperIds'].map((x) => String(x)).slice(0, 8) : []
        const matched = ids.map((id) => state.papers.get(id)).filter((p): p is LiteraturePaperRecord => Boolean(p))
        if (matched.length < 2) throw new ProtocolError('E_VALIDATION', 'at least 2 valid paperIds are required')
        const focus = typeof args['focus'] === 'string' && args['focus'].trim() ? args['focus'].trim() : 'overview'
        const contentParts: PluginContentPart[] = [
          { type: 'text', text: `Comparison (${focus}):\n${matched.map((p) => `- ${p.title} (${p.venue}): ${p.abstract}`).join('\n')}` },
          ...matched.map((p): PluginContentPart => ({
            type: 'citation',
            scheme: 'paper',
            resourceId: p.id,
            label: `${p.title} (${p.year})`,
            quote: p.abstract,
            locator: { page: 1 },
          })),
        ]
        return { ok: true, papers: matched, contentParts }
      },

      'http:*': async (args, ctx) => {
        assertNotSensitive(ctx)
        const method = String(args['method'] ?? 'GET').toUpperCase()
        const path = String(args['path'] ?? '').replace(/^\/+/, '')
        const body = (args['body'] && typeof args['body'] === 'object' && !Array.isArray(args['body'])
          ? args['body']
          : {}) as Record<string, unknown>
        if (method === 'GET' && path === 'library') {
          const list = [...state.papers.values()]
          return {
            paperCount: String(list.length),
            annotationCount: String(state.annotations.length),
            papers: list,
          }
        }
        if (method === 'POST' && path === 'import/resolve') {
          const input = typeof body['input'] === 'string' ? body['input'].trim() : ''
          if (!input) return { ok: false, code: 'E_INVALID_IDENTIFIER', message: 'Input is empty' }
          if (!input.startsWith('@') && /\.(docx?|pptx?|xlsx?|zip|rar|7z|png|jpe?g|gif|webp|mp4|mov|mp3|wav|exe|dmg|app|sh|txt|csv)$/i.test(input)) {
            return { ok: false, code: 'E_UNSUPPORTED_FORMAT', message: `Unsupported format "${input}"` }
          }
          if (input.startsWith('@')) {
            const mTitle = /title\s*=\s*(?:\{([^}]*)\}|"([^"]*)")/i.exec(input)
            const mAuthor = /author\s*=\s*(?:\{([^}]*)\}|"([^"]*)")/i.exec(input)
            const mYear = /year\s*=\s*(?:\{([^}]*)\}|"([^"]*)"|(\d{4}))/i.exec(input)
            const mVenue = /(?:booktitle|journal)\s*=\s*(?:\{([^}]*)\}|"([^"]*)")/i.exec(input)
            const title = (mTitle?.[1] ?? mTitle?.[2] ?? '').replace(/\s+/g, ' ').trim()
            if (!title) return { ok: false, code: 'E_UNSUPPORTED_FORMAT', message: 'Invalid BibTeX entry' }
            const year = (mYear?.[1] ?? mYear?.[2] ?? mYear?.[3] ?? String(new Date().getFullYear())).trim()
            return {
              ok: true,
              paper: {
                id: title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || `bib-${Date.now().toString(36)}`,
                title,
                authors: (mAuthor?.[1] ?? mAuthor?.[2] ?? 'Unknown Authors').replace(/\s+and\s+/gi, ', ').trim(),
                year,
                venue: (mVenue?.[1] ?? mVenue?.[2] ?? `Preprint ${year}`).trim(),
                abstract: `Imported from BibTeX: ${title}`,
              },
            }
          }
          const cleanArxiv = input
            .replace(/^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\//i, '')
            .replace(/^arXiv:/i, '')
            .replace(/\.pdf$/i, '')
            .replace(/v\d+$/i, '')
            .trim()
          if (/^\d{4}\.\d{4,5}$/.test(cleanArxiv)) {
            const yr = `20${cleanArxiv.slice(0, 2)}`
            return {
              ok: true,
              paper: {
                id: `arxiv-${cleanArxiv.replace(/[^a-z0-9]+/g, '-')}`,
                title: `arXiv:${cleanArxiv}`,
                authors: 'arXiv Authors',
                year: yr,
                venue: `arXiv ${yr}`,
                arxiv: cleanArxiv,
                abstract: `Imported from arXiv:${cleanArxiv}.`,
              },
            }
          }
          const cleanDoi = input.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:/i, '').trim()
          if (/^10\.\d{4,9}\/[^\s]+$/.test(cleanDoi)) {
            return {
              ok: true,
              paper: {
                id: `doi-${cleanDoi.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48)}`,
                title: `DOI ${cleanDoi}`,
                authors: 'Research Authors',
                year: String(new Date().getFullYear()),
                venue: 'DOI Publication',
                doi: cleanDoi,
                abstract: `Imported from DOI ${cleanDoi}.`,
              },
            }
          }
          return { ok: false, code: 'E_INVALID_IDENTIFIER', message: `Unsupported input "${input.slice(0, 80)}"` }
        }
        if (method === 'POST' && path === 'papers') {
          const title = typeof body['title'] === 'string' ? body['title'].trim().slice(0, 500) : ''
          if (!title) throw new ProtocolError('E_VALIDATION', 'title is required')
          const rawId = typeof body['id'] === 'string' && body['id'].trim()
            ? body['id'].trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 80)
            : `paper-${Date.now().toString(36)}`
          const paper: LiteraturePaperRecord = {
            id: rawId,
            title,
            authors: typeof body['authors'] === 'string' && body['authors'].trim() ? body['authors'].trim().slice(0, 500) : 'Unknown Authors',
            year: String(body['year'] ?? new Date().getFullYear()).slice(0, 12),
            venue: typeof body['venue'] === 'string' && body['venue'].trim() ? body['venue'].trim().slice(0, 120) : 'Preprint',
            pageCount: Math.max(1, Math.min(5000, Number(body['pageCount']) || 1)),
            abstract: typeof body['abstract'] === 'string' ? body['abstract'].trim().slice(0, 4000) : '',
            blobId: typeof body['blobId'] === 'string' ? body['blobId'] : null,
            pages: body['pages'] && typeof body['pages'] === 'object' && !Array.isArray(body['pages'])
              ? (body['pages'] as Record<number, string>)
              : { 1: typeof body['abstract'] === 'string' ? body['abstract'].trim().slice(0, 4000) : '' },
          }
          state.papers.set(paper.id, paper)
          return { ok: true, paper }
        }
        const mPaper = /^papers\/([^/]+)$/.exec(path)
        if (method === 'GET' && mPaper) {
          const paperId = decodeSegment(mPaper[1]!, 'paperId')
          const paper = state.papers.get(paperId)
          if (!paper) throw new ProtocolError('E_NOT_FOUND', `paper "${paperId}" not found`)
          return {
            paper,
            annotations: state.annotations.filter((a) => a.paperId === paper.id),
          }
        }
        if (method === 'PATCH' && mPaper) {
          const paperId = decodeSegment(mPaper[1]!, 'paperId')
          const paper = state.papers.get(paperId)
          if (!paper) throw new ProtocolError('E_NOT_FOUND', `paper "${paperId}" not found`)
          if (typeof body['title'] === 'string' && body['title'].trim()) paper.title = body['title'].trim().slice(0, 500)
          if (typeof body['authors'] === 'string') paper.authors = body['authors'].trim().slice(0, 500)
          if (typeof body['venue'] === 'string') paper.venue = body['venue'].trim().slice(0, 120)
          if (body['year'] !== undefined) paper.year = String(body['year']).slice(0, 12)
          if (typeof body['abstract'] === 'string') paper.abstract = body['abstract'].trim().slice(0, 4000)
          return { ok: true, paper }
        }
        if (method === 'DELETE' && mPaper) {
          const paperId = decodeSegment(mPaper[1]!, 'paperId')
          if (!state.papers.has(paperId)) throw new ProtocolError('E_NOT_FOUND', `paper "${paperId}" not found`)
          state.papers.delete(paperId)
          state.annotations = state.annotations.filter((a) => a.paperId !== paperId)
          return { ok: true, deletedId: paperId }
        }
        const mAnn = /^papers\/([^/]+)\/annotations$/.exec(path)
        if (method === 'POST' && mAnn) {
          const paperId = decodeSegment(mAnn[1]!, 'paperId')
          const paper = state.papers.get(paperId)
          if (!paper) throw new ProtocolError('E_NOT_FOUND', `paper "${paperId}" not found`)
          const quote = typeof body['quote'] === 'string' ? body['quote'].trim().slice(0, 4_000) : ''
          if (!quote) throw new ProtocolError('E_VALIDATION', 'quote is required')
          const page = clampPage(body['page'])
          const rect = sanitizeRect(body['rect'])
          const ann: LiteratureAnnotationRecord = {
            id: `ann_${Date.now()}_${state.annotations.length + 1}`,
            paperId: paper.id,
            page,
            pageLabel: `p.${page}`,
            citationLabel: `${paper.title} (p.${page})`,
            quote,
            note: typeof body['note'] === 'string' ? body['note'].slice(0, 4_000) : '',
            ...(rect ? { rect } : {}),
            createdAt: Date.now(),
          }
          state.annotations.push(ann)
          return { ok: true, annotation: ann }
        }
        const mAnnDel = /^papers\/([^/]+)\/annotations\/([^/]+)$/.exec(path)
        if (method === 'DELETE' && mAnnDel) {
          const paperId = decodeSegment(mAnnDel[1]!, 'paperId')
          const annId = decodeSegment(mAnnDel[2]!, 'annId')
          const before = state.annotations.length
          state.annotations = state.annotations.filter((a) => !(a.paperId === paperId && a.id === annId))
          return { ok: true, removed: before - state.annotations.length }
        }
        const mPreview = /^papers\/([^/]+)\/preview$/.exec(path)
        if (method === 'GET' && mPreview) {
          const paperId = decodeSegment(mPreview[1]!, 'paperId')
          const paper = state.papers.get(paperId)
          if (!paper) throw new ProtocolError('E_NOT_FOUND', `paper "${paperId}" not found`)
          return { id: paper.id, title: paper.title, authors: paper.authors, year: paper.year, venue: paper.venue }
        }
        throw new ProtocolError('E_NOT_FOUND', `unhandled community.literature route ${method} /${path}`)
      },
    },
  })

  let sampleBlobId: string | null = null
  if (opts.seedPdfBytes && opts.seedPdfBytes.byteLength > 0) {
    const put = await hub.pluginStorage.blobPut(LITERATURE_PLUGIN_ID, opts.seedPdfBytes, 'application/pdf')
    sampleBlobId = put.blobId
    const seeded = state.papers.get('attention-is-all-you-need')
    if (seeded) seeded.blobId = sampleBlobId
  }

  return { record, state, sampleBlobId }
}
