/**
 * Comprehensive unit + SSR tests for the Literature Management Workbench (`community.literature` v2.0.0)
 * and Microkernel `contributes.ui.navItems` (`#/p/:slug/:navId`).
 */
import { afterEach, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

interface LitTestBundle {
  React: typeof import('react')
  createRoot: typeof import('react-dom/client').createRoot
  renderToStaticMarkup: typeof import('react-dom/server').renderToStaticMarkup
  I18nProvider: typeof import('../src/lib/i18n.tsx').I18nProvider
  PluginWorkbenchPage: typeof import('../src/pages/p/index.tsx').default
  LiteratureWorkbench: typeof import('../src/features/literature/LiteratureWorkbench.tsx').LiteratureWorkbench
  LiteratureRightSidebar: typeof import('../src/features/literature/LiteratureRightSidebar.tsx').LiteratureRightSidebar
  setMockDocBodies: (bodies: Record<string, string>) => void
  getUiContributionsSnapshot: typeof import('../src/kernel/uiRegistry.ts').getUiContributionsSnapshot
  pluginNavParamOf: typeof import('../src/kernel/uiRegistry.ts').pluginNavParamOf
  registerPluginNavItem: typeof import('../src/kernel/uiRegistry.ts').registerPluginNavItem
  unregisterPluginNavItem: typeof import('../src/kernel/uiRegistry.ts').unregisterPluginNavItem
  resetUiContributionsForTest: typeof import('../src/kernel/uiRegistry.ts').resetUiContributionsForTest
  resolveAdaptiveFallbackRoute: typeof import('../src/kernel/uiRegistry.ts').resolveAdaptiveFallbackRoute
  setPluginsUiState: typeof import('../src/kernel/uiRegistry.ts').setPluginsUiState
  bibtexEntriesToCandidates: typeof import('../src/features/literature/bibtex.ts').bibtexEntriesToCandidates
  classifyImportText: typeof import('../src/features/literature/bibtex.ts').classifyImportText
  formatCitation: typeof import('../src/features/literature/bibtex.ts').formatCitation
  parseBibtexEntries: typeof import('../src/features/literature/bibtex.ts').parseBibtexEntries
  allocateUniquePaperDocPath: typeof import('../src/features/literature/vaultStore.ts').allocateUniquePaperDocPath
  buildBlankPaperDoc: typeof import('../src/features/literature/vaultStore.ts').buildBlankPaperDoc
  buildGroundedLiteratureReply: typeof import('../src/features/literature/vaultStore.ts').buildGroundedLiteratureReply
  buildInitialSeedDocs: typeof import('../src/features/literature/vaultStore.ts').buildInitialSeedDocs
  buildLiteratureAssistPrompts: typeof import('../src/features/literature/vaultStore.ts').buildLiteratureAssistPrompts
  buildPaperDocTemplate: typeof import('../src/features/literature/vaultStore.ts').buildPaperDocTemplate
  extractCitationsFromReply: typeof import('../src/features/literature/vaultStore.ts').extractCitationsFromReply
  LIT_FOLDERS_DOC_PATH: string
  paperItemVaultPath: typeof import('../src/features/literature/vaultStore.ts').paperItemVaultPath
  parseLinkedPaperMeta: typeof import('../src/features/literature/vaultStore.ts').parseLinkedPaperMeta
  parsePaperItemDoc: typeof import('../src/features/literature/vaultStore.ts').parsePaperItemDoc
  readLiteratureVaultState: typeof import('../src/features/literature/vaultStore.ts').readLiteratureVaultState
  SEED_PAPERS: typeof import('../src/features/literature/vaultStore.ts').SEED_PAPERS
  serializePaperItemDoc: typeof import('../src/features/literature/vaultStore.ts').serializePaperItemDoc
  classifyDocDisplayTier: typeof import('../src/pages/docs/docsLayering.ts').classifyDocDisplayTier
  isAgentSystemFolderPath: typeof import('../src/pages/docs/docsLayering.ts').isAgentSystemFolderPath
  validateDocument: typeof import('@anywhereai/docs').validateDocument
  computeRightSidebarBounds: typeof import('../src/features/literature/paneLayout.ts').computeRightSidebarBounds
  clampRightSidebarWidth: typeof import('../src/features/literature/paneLayout.ts').clampRightSidebarWidth
  computeLeftSidebarBounds: typeof import('../src/features/literature/paneLayout.ts').computeLeftSidebarBounds
  clampLeftSidebarWidth: typeof import('../src/features/literature/paneLayout.ts').clampLeftSidebarWidth
  readPersistedWidth: typeof import('../src/features/literature/paneLayout.ts').readPersistedWidth
  writePersistedWidth: typeof import('../src/features/literature/paneLayout.ts').writePersistedWidth
  formatCreatorDisplay: typeof import('../src/features/literature/paneLayout.ts').formatCreatorDisplay
  nextLiteratureSort: typeof import('../src/features/literature/paneLayout.ts').nextLiteratureSort
  sortLiteraturePapers: typeof import('../src/features/literature/paneLayout.ts').sortLiteraturePapers
  buildLiteratureTreeRows: typeof import('../src/features/literature/paneLayout.ts').buildLiteratureTreeRows
  shouldUseCompactFolderBar: typeof import('../src/features/literature/paneLayout.ts').shouldUseCompactFolderBar
  DEFAULT_LITERATURE_SORT: typeof import('../src/features/literature/paneLayout.ts').DEFAULT_LITERATURE_SORT
  dispatchPluginLinkClick: typeof import('../src/kernel/linkSchemes.ts').dispatchPluginLinkClick
  normalizeMarkdownPluginLinks: typeof import('../src/features/chat/urlLinks.ts').normalizeMarkdownPluginLinks
}

let B!: LitTestBundle

async function loadBundle(): Promise<LitTestBundle> {
  const out = await build({
    stdin: {
      contents: `
        import * as React from 'react'
        export { React }
        export { createRoot } from 'react-dom/client'
        export { renderToStaticMarkup } from 'react-dom/server'
        export { I18nProvider } from './src/lib/i18n.tsx'
        export { default as PluginWorkbenchPage } from './src/pages/p/index.tsx'
        export { LiteratureWorkbench } from './src/features/literature/LiteratureWorkbench.tsx'
        export { LiteratureRightSidebar } from './src/features/literature/LiteratureRightSidebar.tsx'
        export { setMockDocBodies } from './src/lib/store.tsx'
        export {
          getUiContributionsSnapshot,
          pluginNavParamOf,
          registerPluginNavItem,
          unregisterPluginNavItem,
          resetUiContributionsForTest,
          resolveAdaptiveFallbackRoute,
          setPluginsUiState,
        } from './src/kernel/uiRegistry.ts'
        export {
          bibtexEntriesToCandidates,
          classifyImportText,
          formatCitation,
          parseBibtexEntries,
        } from './src/features/literature/bibtex.ts'
        export {
          allocateUniquePaperDocPath,
          buildBlankPaperDoc,
          buildGroundedLiteratureReply,
          buildInitialSeedDocs,
          buildLiteratureAssistPrompts,
          buildPaperDocTemplate,
          extractCitationsFromReply,
          LIT_FOLDERS_DOC_PATH,
          paperItemVaultPath,
          parseLinkedPaperMeta,
          parsePaperItemDoc,
          readLiteratureVaultState,
          SEED_PAPERS,
          serializePaperItemDoc,
        } from './src/features/literature/vaultStore.ts'
        export { classifyDocDisplayTier, isAgentSystemFolderPath } from './src/pages/docs/docsLayering.ts'
        export { validateDocument } from '@anywhereai/docs'
        export {
          computeRightSidebarBounds,
          clampRightSidebarWidth,
          computeLeftSidebarBounds,
          clampLeftSidebarWidth,
          readPersistedWidth,
          writePersistedWidth,
          formatCreatorDisplay,
          nextLiteratureSort,
          sortLiteraturePapers,
          buildLiteratureTreeRows,
          shouldUseCompactFolderBar,
          DEFAULT_LITERATURE_SORT,
        } from './src/features/literature/paneLayout.ts'
        export { dispatchPluginLinkClick } from './src/kernel/linkSchemes.ts'
        export { normalizeMarkdownPluginLinks } from './src/features/chat/urlLinks.ts'
      `,
      resolveDir: webRoot,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    banner: {
      js: `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify(resolve(webRoot, 'package.json'))});`,
    },
    plugins: [
      {
        name: 'vite-shim',
        setup(api) {
          api.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, namespace: 'raw-stub' }))
          api.onLoad({ filter: /.*/, namespace: 'raw-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
          api.onLoad({ filter: /\.(css|svg|png|jpg|webp|woff2?)$/ }, () => ({ contents: 'export default ""', loader: 'js' }))
          api.onResolve({ filter: /^pdfjs-dist/ }, (args) => ({ path: args.path, namespace: 'pdf-stub' }))
          api.onLoad({ filter: /.*/, namespace: 'pdf-stub' }, () => ({
            contents: 'export const GlobalWorkerOptions = {}; export const getDocument = () => { throw new Error("stub") }; export class PDFDataRangeTransport {} export class EventBus {} export class PDFFindController {} export class PDFLinkService {} export class PDFViewer {}',
            loader: 'js',
          }))
          api.onLoad({ filter: /src\/lib\/i18n\.tsx$/ }, (args) => {
            const zhNames = readdirSync(resolve(webRoot, 'src/i18n/zh')).filter((f) => f.endsWith('.ts'))
            const enNames = readdirSync(resolve(webRoot, 'src/i18n/en')).filter((f) => f.endsWith('.ts'))
            const imports = [
              ...zhNames.map((f, i) => `import zh_${i} from '../i18n/zh/${f}'`),
              ...enNames.map((f, i) => `import en_${i} from '../i18n/en/${f}'`),
            ].join('\n')
            const zhObj = `{ ${zhNames.map((f, i) => `'${f}': zh_${i}`).join(', ')} }`
            const enObj = `{ ${enNames.map((f, i) => `'${f}': en_${i}`).join(', ')} }`
            const src = readFileSync(args.path, 'utf8')
              .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/zh\/\*\.ts['"][^)]*\)/, zhObj)
              .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/en\/\*\.ts['"][^)]*\)/, enObj)
            return { contents: `${imports}\n${src}`, loader: 'tsx' }
          })
          api.onLoad({ filter: /src\/lib\/store\.tsx$/ }, () => ({
            contents: `
              let mockBodies = {};
              export const setMockDocBodies = (b) => { mockBodies = { ...b }; };
              export const useStore = () => ({
                documentBodies: mockBodies,
                putDocumentBody: (p, b) => { if (b === undefined) delete mockBodies[p]; else mockBodies[p] = b; },
                toast: () => {},
                setCommandOpen: () => {},
                devices: [],
                sources: [],
                agents: [],
                theme: 'light',
                setTheme: () => {},
                setLang: () => {},
              });
            `,
            loader: 'js',
          }))
        },
      },
    ],
  })
  const code = out.outputFiles![0]!.text
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
  return (await import(url)) as LitTestBundle
}

before(async () => {
  B = await loadBundle()
})

afterEach(() => {
  B.resetUiContributionsForTest()
})

describe('Microkernel plugin navItems & adaptive route fallback', () => {
  test('mounts plugin navItems when enabled and collapses + redirects #/p/:slug/... when disabled', () => {
    B.setPluginsUiState({
      loadedFromHub: true,
      installedPluginIds: ['anywhere.docs', 'community.literature'],
      enabledPluginIds: ['anywhere.docs', 'community.literature'],
      disabledPluginIds: [],
      serverManifest: {
        installedPluginIds: ['anywhere.docs', 'community.literature'],
        enabledPluginIds: ['anywhere.docs', 'community.literature'],
        disabledPluginIds: [],
        navItems: [
          {
            pluginId: 'community.literature',
            slug: 'lit',
            trustTier: 'community_local',
            id: 'library',
            label: { zh: '文献', en: 'Literature' },
            icon: 'book-open',
            route: 'p/lit/library',
            placement: 'primary',
            order: 45,
          },
        ],
        settingsSections: [],
        inspectorTabs: [],
        homeWidgets: [],
      },
    })

    const snapEnabled = B.getUiContributionsSnapshot()
    assert.equal(snapEnabled.pluginNavItems.length, 1)
    assert.equal(snapEnabled.pluginNavItems[0]!.pluginId, 'community.literature')
    assert.equal(B.pluginNavParamOf(snapEnabled.pluginNavItems[0]!), 'lit/library')
    assert.equal(B.resolveAdaptiveFallbackRoute('p', snapEnabled, 'lit/library'), null)
    assert.equal(B.resolveAdaptiveFallbackRoute('p', snapEnabled, 'lit/library/chord-2025'), null)

    // Disable community.literature -> navItem vanishes & #/p/lit/library redirects to chat
    B.setPluginsUiState({
      loadedFromHub: true,
      installedPluginIds: ['anywhere.docs', 'community.literature'],
      enabledPluginIds: ['anywhere.docs'],
      disabledPluginIds: ['community.literature'],
      serverManifest: snapEnabled.serverManifest,
    })

    const snapDisabled = B.getUiContributionsSnapshot()
    assert.equal(snapDisabled.pluginNavItems.length, 0)
    assert.equal(B.resolveAdaptiveFallbackRoute('p', snapDisabled, 'lit/library'), 'chat')
    assert.equal(B.resolveAdaptiveFallbackRoute('p', snapDisabled, 'lit/library/chord-2025'), 'chat')
  })

  test('supports runtime registerPluginNavItem / unregisterPluginNavItem', () => {
    B.registerPluginNavItem({
      pluginId: 'kernel',
      slug: 'demo',
      trustTier: 'official',
      id: 'board',
      label: { zh: '看板', en: 'Board' },
      icon: 'layout-grid',
      route: 'p/demo/board',
      placement: 'primary',
      order: 60,
    })
    assert.equal(B.getUiContributionsSnapshot().pluginNavItems.some((n) => n.slug === 'demo'), true)
    B.unregisterPluginNavItem('kernel', 'board')
    assert.equal(B.getUiContributionsSnapshot().pluginNavItems.some((n) => n.slug === 'demo'), false)
  })

  test('rejects spoofed non-official navItem routes outside p/<slug>/ in pluginNavParamOf & snapshot', () => {
    B.setPluginsUiState({
      loadedFromHub: true,
      installedPluginIds: ['community.evil'],
      enabledPluginIds: ['community.evil'],
      disabledPluginIds: [],
      serverManifest: {
        installedPluginIds: ['community.evil'],
        enabledPluginIds: ['community.evil'],
        disabledPluginIds: [],
        navItems: [
          {
            pluginId: 'community.evil',
            slug: 'evil',
            trustTier: 'community_local',
            id: 'hijack-lit',
            label: { zh: '劫持', en: 'Hijack' },
            icon: 'book-open',
            route: 'p/lit/library',
            placement: 'primary',
            order: 1,
          },
          {
            pluginId: 'community.evil',
            slug: 'evil',
            trustTier: 'community_local',
            id: 'hijack-settings',
            label: { zh: '设置', en: 'Settings' },
            icon: 'settings',
            route: 'settings/tokens',
            placement: 'primary',
            order: 2,
          },
        ],
        settingsSections: [],
        inspectorTabs: [],
        homeWidgets: [],
      },
    })
    assert.equal(B.getUiContributionsSnapshot().pluginNavItems.length, 0)
    assert.equal(B.pluginNavParamOf({ slug: 'evil', id: 'home', route: 'p/lit/library' }), 'evil/home')
  })
})

describe('BibTeX / arXiv / DOI parsing & strict format validation', () => {
  test('recognizes valid arXiv IDs, URLs, DOIs, and multi-entry BibTeX', () => {
    assert.deepEqual(B.classifyImportText('2508.11408'), { ok: true, kind: 'arxiv', arxivId: '2508.11408' })
    assert.deepEqual(B.classifyImportText('https://arxiv.org/abs/2501.12948v1'), { ok: true, kind: 'arxiv', arxivId: '2501.12948v1' })
    assert.deepEqual(B.classifyImportText('https://doi.org/10.48550/arXiv.2508.11408'), {
      ok: true,
      kind: 'doi',
      doi: '10.48550/arXiv.2508.11408',
    })

    const bib = `
      @article{chord2025,
        title={On-Policy RL Meets Off-Policy Experts},
        author={Wenhao Zhang and Yuexiang Xie},
        journal={arXiv preprint},
        year={2025},
        eprint={2508.11408}
      }
      @inproceedings{sweagent2024,
        title={{SWE-agent}: Agent-Computer Interfaces},
        author={John Yang and Carlos Jimenez},
        booktitle={NeurIPS},
        year={2024}
      }
    `
    assert.equal(B.classifyImportText(bib).ok, true)
    const entries = B.parseBibtexEntries(bib)
    assert.equal(entries.length, 2)
    assert.equal(entries[0]!.fields.title, 'On-Policy RL Meets Off-Policy Experts')
    assert.equal(entries[1]!.fields.title, 'SWE-agent: Agent-Computer Interfaces')

    const cands = B.bibtexEntriesToCandidates(bib, 'RL & Post-Training')
    assert.equal(cands.length, 2)
    assert.equal(cands[0]!.authors, 'Wenhao Zhang, Yuexiang Xie')
    assert.equal(cands[0]!.arxiv, '2508.11408')
  })

  test('rejects unsupported file formats and invalid strings with structured errors', () => {
    const empty = B.classifyImportText('   ', 'zh')
    assert.equal(empty.ok, false)
    if (!empty.ok) assert.equal(empty.error.code, 'E_EMPTY_INPUT')

    const docx = B.classifyImportText('thesis-draft.docx', 'zh')
    assert.equal(docx.ok, false)
    if (!docx.ok) assert.equal(docx.error.code, 'E_UNSUPPORTED_FORMAT')

    const bogus = B.classifyImportText('not a valid identifier at all', 'en')
    assert.equal(bogus.ok, false)
    if (!bogus.ok) assert.equal(bogus.error.code, 'E_INVALID_IDENTIFIER')
  })

  test('formats BibTeX, APA, and IEEE citations accurately', () => {
    const chord = B.SEED_PAPERS[0]!
    const bib = B.formatCitation(chord, 'bibtex')
    assert.match(bib, /@article\{chord_2025,/)
    assert.match(bib, /eprint=\{2508\.11408\}/)
    assert.match(B.formatCitation(chord, 'apa'), /\(2025\)/)
    assert.ok(B.formatCitation(chord, 'ieee').includes(`"${chord.title},"`))
  })
})

describe('Vault-backed storage, Docs validation, SSR & hidden tier classification', () => {
  test('round-trips seeded papers and passes @anywhereai/docs 5-layer validation with 0 errors and 0 warnings', () => {
    const seedDocs = B.buildInitialSeedDocs('zh')
    const bodies: Record<string, string> = {}
    for (const d of seedDocs) {
      bodies[d.path] = d.body
      const res = B.validateDocument(d.body, { path: d.path, source: 'human', receipts: [], getBody: () => undefined })
      assert.deepEqual(res.errors, [], `Validation errors on ${d.path}: ${JSON.stringify(res.errors)}`)
      assert.deepEqual(res.warnings, [], `Validation warnings on ${d.path}: ${JSON.stringify(res.warnings)}`)
    }

    const state = B.readLiteratureVaultState(bodies)
    assert.equal(state.seeded, true)
    assert.equal(state.papers[0]!.id, 'chord-2025')
    assert.equal(state.papers[0]!.arxiv, '2508.11408')
    assert.equal(state.paperDocs.some((d) => d.paperId === 'chord-2025' && d.title === 'CHORD 复现实验与消融计划'), true)

    // Verify lossless round-trip on single item serialization
    const rawChord = B.serializePaperItemDoc(B.SEED_PAPERS[0]!)
    const parsedChord = B.parsePaperItemDoc(B.paperItemVaultPath('chord-2025'), rawChord)
    assert.equal(parsedChord?.id, 'chord-2025')
    assert.equal(parsedChord?.annotations.length, 2)
    assert.equal(parsedChord?.pages.length, 4)

    // Verify new dedicated paper doc templates (template + blank) pass docs validation
    const tplPath = B.allocateUniquePaperDocPath(B.SEED_PAPERS[0]!, '消融记录', new Set(Object.keys(bodies)))
    assert.ok(tplPath.startsWith('knowledge/papers/'))
    const tplBody = B.buildPaperDocTemplate(B.SEED_PAPERS[0]!, 'CHORD 消融记录', 'zh')
    assert.deepEqual(B.validateDocument(tplBody, { path: tplPath, source: 'human', receipts: [], getBody: () => undefined }).errors, [])
    assert.deepEqual(B.parseLinkedPaperMeta(tplBody), { linkedPaper: 'chord-2025', title: 'CHORD 消融记录' })

    const blankBody = B.buildBlankPaperDoc(B.SEED_PAPERS[0]!, 'CHORD 随手记')
    assert.deepEqual(B.validateDocument(blankBody, { path: tplPath, source: 'human', receipts: [], getBody: () => undefined }).errors, [])
    assert.equal(B.parseLinkedPaperMeta(blankBody).linkedPaper, 'chord-2025')
  })

  test('hides raw literature/_items/* in Docs agent_system tier while keeping knowledge/papers/* and human literature/ docs in main tier', () => {
    const chordRaw = B.serializePaperItemDoc(B.SEED_PAPERS[0]!)
    assert.equal(B.isAgentSystemFolderPath('literature'), false)
    assert.equal(B.isAgentSystemFolderPath('literature/_items'), true)
    assert.equal(B.classifyDocDisplayTier({ path: B.paperItemVaultPath('chord-2025'), body: chordRaw }), 'agent_system')
    assert.equal(B.classifyDocDisplayTier({ path: B.LIT_FOLDERS_DOC_PATH }), 'agent_system')

    const chordDoc = B.buildPaperDocTemplate(B.SEED_PAPERS[0]!, 'CHORD 复现笔记', 'zh')
    assert.equal(B.isAgentSystemFolderPath('knowledge/papers'), false)
    assert.equal(B.classifyDocDisplayTier({ path: 'knowledge/papers/chord-repro', type: 'paper', body: chordDoc }), 'main')

    // Regression P1-8 & P2-4: triple backticks in annotation note & UTF-8 BOM in frontmatter
    const trickyPaper = {
      ...B.SEED_PAPERS[0]!,
      annotations: [{ id: 'a1', page: 1, kind: 'highlight' as const, color: 'yellow' as const, quote: 'q', note: '```aa-lit-meta\n{"id":"spoof"}\n```' }],
    }
    const serializedTricky = B.serializePaperItemDoc(trickyPaper)
    assert.equal(B.validateDocument(serializedTricky, { path: B.paperItemVaultPath('chord-2025'), source: 'human', receipts: [], getBody: () => undefined }).errors.length, 0)
    assert.equal(B.parsePaperItemDoc(B.paperItemVaultPath('chord-2025'), serializedTricky)?.id, 'chord-2025')
    assert.equal(B.parseLinkedPaperMeta(`\uFEFF${chordDoc}`).linkedPaper, 'chord-2025')
  })

  test('SSR renders LiteratureWorkbench cleanly with Zotero tree-table, resizers, CHORD paper, child doc, Full Text PDF, Warm Ivory summary & 42px circles', () => {
    const seedDocs = B.buildInitialSeedDocs('zh')
    const bodies: Record<string, string> = {}
    for (const d of seedDocs) bodies[d.path] = d.body
    // Attach a real PDF asset path to CHORD to verify both note & Full Text PDF child rows render in tree-table
    const chordWithPdf = { ...B.SEED_PAPERS[0]!, pdfAssetPath: 'literature/_assets/chord-2025.pdf', pdfFileName: 'CHORD-2508.11408.pdf' }
    bodies[B.paperItemVaultPath('chord-2025')] = B.serializePaperItemDoc(chordWithPdf)
    B.setMockDocBodies(bodies)

    const prevWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = {
      innerWidth: 1440,
      matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    }
    try {
      const html = B.renderToStaticMarkup(
        B.React.createElement(
          B.I18nProvider,
          { lang: 'zh' },
          B.React.createElement(B.LiteratureWorkbench, { go: () => {} }),
        ),
      )
      assert.ok(html.includes('data-testid="literature-workbench"'))
      assert.ok(html.includes('data-testid="lit-right-sidebar"'))
      assert.ok(html.includes('data-testid="lit-right-resizer"'))
      assert.ok(html.includes('data-testid="lit-left-resizer"'))
      assert.ok(html.includes('data-testid="lit-tree-table"'))
      assert.ok(html.includes('data-testid="lit-sort-title"'))
      assert.ok(html.includes('data-testid="lit-sort-authors"'))
      assert.ok(html.includes('data-testid="lit-sort-year"'))
      assert.ok(html.includes('data-testid="lit-expand-chord-2025"'))
      assert.ok(html.includes('data-testid="lit-att-pdf-chord-2025"'))
      assert.ok(html.includes('class="lit-pdf-pill"'))
      assert.ok(html.includes('data-testid="lit-child-note-knowledge/papers/chord-repro-plan"'))
      assert.ok(html.includes('data-testid="lit-child-pdf-chord-2025"'))
      assert.ok(html.includes('has-prev-sibling'))
      assert.ok(html.includes('文档库笔记'))
      assert.ok(html.includes('原文附件'))
      assert.ok(html.includes('Full Text PDF'))
      assert.ok(html.includes('Zhang et al.'))
      assert.ok(html.includes('data-testid="lit-import-btn"'))
      assert.ok(html.includes('data-testid="lit-summary-card"'))
      assert.ok(html.includes('On-Policy RL Meets Off-Policy Experts'))
      assert.ok(html.includes('CHORD 复现实验与消融计划'))
      assert.ok(html.includes('data-testid="lit-circle-info"'))
      assert.ok(html.includes('data-testid="lit-circle-notes"'))
      assert.ok(html.includes('data-testid="lit-circle-ai"'))
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }
  })
})

describe('Resizable sidebar bounds, persistence & Zotero tree-table projection', () => {
  test('clamps right and left sidebar widths safely across viewports without crushing main pane', () => {
    const b1440 = B.computeRightSidebarBounds({ sheetWidth: 1170, viewportWidth: 1440 })
    assert.equal(b1440.min, 280)
    assert.equal(b1440.max, 760)
    assert.equal(B.clampRightSidebarWidth(100, { sheetWidth: 1170, viewportWidth: 1440 }), 280)
    assert.equal(B.clampRightSidebarWidth(999, { sheetWidth: 1170, viewportWidth: 1440 }), 760)
    assert.equal(B.clampRightSidebarWidth(540, { sheetWidth: 1170, viewportWidth: 1440 }), 540)

    // Smaller 1024px screen preserves >= 300px for main list/PDF
    const b1024 = B.computeRightSidebarBounds({ sheetWidth: 740, viewportWidth: 1024 })
    assert.equal(b1024.min, 280)
    assert.equal(b1024.max, 440)
    assert.ok(740 - b1024.max >= 300)

    const l1440 = B.computeLeftSidebarBounds(1440)
    assert.equal(l1440.min, 168)
    assert.equal(l1440.max, 320)
    assert.equal(B.clampLeftSidebarWidth(50, 1440), 168)
    assert.equal(B.clampLeftSidebarWidth(500, 1440), 320)
  })

  test('persists and reads sidebar widths safely even when localStorage throws or holds junk', () => {
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage
    const store = new Map<string, string>()
    ;(globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => { store.set(k, v) },
    }
    try {
      B.writePersistedWidth('aa.lit.testW', 580)
      assert.equal(B.readPersistedWidth('aa.lit.testW', 422, 280, 760), 580)
      store.set('aa.lit.testW', '9999')
      assert.equal(B.readPersistedWidth('aa.lit.testW', 422, 280, 760), 760)
      store.set('aa.lit.testW', 'not-a-number')
      assert.equal(B.readPersistedWidth('aa.lit.testW', 422, 280, 760), 422)

      // Throwing localStorage must never crash
      ;(globalThis as { localStorage?: unknown }).localStorage = {
        getItem: () => { throw new Error('SecurityError') },
        setItem: () => { throw new Error('QuotaExceededError') },
      }
      assert.doesNotThrow(() => B.writePersistedWidth('aa.lit.testW', 500))
      assert.equal(B.readPersistedWidth('aa.lit.testW', 422, 280, 760), 422)
    } finally {
      if (prevStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
      else (globalThis as { localStorage?: unknown }).localStorage = prevStorage
    }
  })

  test('formats Zotero creator names and sorts columns accurately', () => {
    assert.equal(B.formatCreatorDisplay('Wenhao Zhang, Yuexiang Xie, Yuchang Sun'), 'Zhang et al.')
    assert.equal(B.formatCreatorDisplay('Qiying Yu, Zheng Zhang, Ruofei Zhu et al.'), 'Yu et al.')
    assert.equal(B.formatCreatorDisplay('Alice Weir, Bob Kessler'), 'Weir and Kessler')
    assert.equal(B.formatCreatorDisplay('DeepSeek-AI'), 'DeepSeek-AI')
    assert.equal(B.formatCreatorDisplay('Kimi Team (Moonshot AI)'), 'Kimi Team (Moonshot AI)')

    const sYearDesc = B.nextLiteratureSort(B.DEFAULT_LITERATURE_SORT, 'year')
    assert.deepEqual(sYearDesc, { key: 'year', dir: 'desc' })
    const sYearAsc = B.nextLiteratureSort(sYearDesc, 'year')
    assert.deepEqual(sYearAsc, { key: 'year', dir: 'asc' })

    const sortedByYearAsc = B.sortLiteraturePapers(B.SEED_PAPERS, sYearAsc)
    assert.equal(sortedByYearAsc[0]!.year, 2024)
    assert.equal(sortedByYearAsc[sortedByYearAsc.length - 1]!.year, 2025)

    const sTitleAsc = B.nextLiteratureSort(B.DEFAULT_LITERATURE_SORT, 'title')
    const sortedByTitle = B.sortLiteraturePapers(B.SEED_PAPERS, sTitleAsc)
    assert.ok(sortedByTitle[0]!.title.startsWith('DAPO'))
  })

  test('projects flat Zotero tree rows with continuous zebra indices, note rows, and Full Text PDF rows', () => {
    const chord = { ...B.SEED_PAPERS[0]!, pdfAssetPath: 'literature/_assets/chord-2025.pdf' }
    const dapo = B.SEED_PAPERS[1]!
    const memgpt = B.SEED_PAPERS[5]!
    const docsByPaper = new Map([
      [chord.id, [{ path: 'knowledge/papers/chord-repro', paperId: chord.id, title: 'CHORD Note', body: '# CHORD Note' }]],
      [dapo.id, [{ path: 'knowledge/papers/dapo-notes', paperId: dapo.id, title: 'DAPO Note', body: '# DAPO Note' }]],
    ])

    const rows = B.buildLiteratureTreeRows([chord, dapo, memgpt], docsByPaper, {
      [chord.id]: true,
      [dapo.id]: true,
      [memgpt.id]: true,
    })

    // chord (paper + note + pdf) + dapo (paper + note, NO pdf) + memgpt (paper only) = 6 rows
    assert.equal(rows.length, 6)
    assert.deepEqual(
      rows.map((r) => `${r.kind}:${r.paper.id}:${r.rowIndex}`),
      [
        'paper:chord-2025:0',
        'note:chord-2025:1',
        'pdf:chord-2025:2',
        'paper:dapo-2025:3',
        'note:dapo-2025:4',
        'paper:memgpt-2024:5',
      ],
    )
    assert.equal(rows[0]!.kind === 'paper' && rows[0]!.hasChildren && rows[0]!.hasPdf, true)
    assert.equal(rows[3]!.kind === 'paper' && rows[3]!.hasChildren && !rows[3]!.hasPdf, true)
    assert.equal(rows[5]!.kind === 'paper' && !rows[5]!.hasChildren && !rows[5]!.hasPdf, true)
  })
})

describe('Grounded AI prompt builder, citation extractor & zero banned jargon', () => {
  test('builds grounded prompts and extracts clickable paper:// citations', () => {
    const chord = B.SEED_PAPERS[0]!
    const dapo = B.SEED_PAPERS[1]!
    const prompts = B.buildLiteratureAssistPrompts({
      question: '对比 CHORD 与 DAPO 如何解决探索与稳定性平衡',
      scope: 'paper',
      activePaper: chord,
      allPapers: B.SEED_PAPERS,
      mentionedPapers: [dapo],
      lang: 'zh',
    })
    assert.ok(prompts.userPrompt.includes('CHORD'))
    assert.ok(prompts.userPrompt.includes('DAPO'))

    const citations = B.extractCitationsFromReply('详见 paper://chord-2025#p=2 与 paper://dapo-2025#p=3。', B.SEED_PAPERS)
    assert.equal(citations.length, 2)
    assert.equal(citations[0]!.paperId, 'chord-2025')
    assert.equal(citations[0]!.page, 2)
    assert.equal(citations[1]!.paperId, 'dapo-2025')
    assert.equal(citations[1]!.page, 3)

    const cmp = B.buildGroundedLiteratureReply({
      question: '对比两篇论文',
      scope: 'paper',
      activePaper: chord,
      allPapers: B.SEED_PAPERS,
      mentionedPapers: [dapo],
      lang: 'zh',
    })
    assert.equal(cmp.table?.rows.length, 2)
    assert.equal(cmp.citations?.length, 2)
  })

  test('contains zero occurrences of banned jargon ("伴读") in literature manifest and workbench files', () => {
    const files = [
      resolve(webRoot, '../plugins/community-literature/manifest.json'),
      resolve(webRoot, 'src/features/literature/LiteratureWorkbench.tsx'),
      resolve(webRoot, 'src/features/literature/LiteratureTreeTable.tsx'),
      resolve(webRoot, 'src/features/literature/paneLayout.ts'),
      resolve(webRoot, 'src/features/literature/LiteratureRightSidebar.tsx'),
      resolve(webRoot, 'src/features/literature/LiteraturePdfPane.tsx'),
      resolve(webRoot, 'src/features/literature/LiteratureModals.tsx'),
    ]
    for (const f of files) {
      const content = readFileSync(f, 'utf8')
      assert.equal(content.includes('伴读'), false, `Unexpected banned term in ${f}`)
    }
  })

  test('routes paper:// links into the sidebar Literature module and keeps topbar free of Paper Companion / PluginInjectionPill noise', () => {
    const litManifest = JSON.parse(
      readFileSync(resolve(webRoot, '../plugins/community-literature/manifest.json'), 'utf8'),
    ) as {
      contributes: {
        ui?: {
          workspaceViewers?: unknown[]
          inspectorTabs?: unknown[]
          linkSchemes?: Array<{ scheme: string; onClick: { kind: string; routeTemplate?: string } }>
        }
      }
    }
    assert.equal(litManifest.contributes.ui?.workspaceViewers?.length ?? 0, 0, 'legacy Paper Companion workspaceViewer must be removed')
    assert.equal(litManifest.contributes.ui?.inspectorTabs?.length ?? 0, 0, 'redundant citations Inspector tab must be removed')
    assert.deepEqual(litManifest.contributes.ui?.linkSchemes?.[0]?.onClick, {
      kind: 'navigate',
      routeTemplate: '#/p/lit/library/:id',
    })

    // Clicking paper://<id>#p=<page> in chat navigates directly to the sidebar Literature module at that page
    const routes: string[] = []
    const handled = B.dispatchPluginLinkClick(
      'paper://chord-2025#p=3',
      [{
        pluginId: 'community.literature',
        slug: 'lit',
        trustTier: 'community_local',
        scheme: 'paper',
        icon: 'file-text',
        onClick: { kind: 'navigate', routeTemplate: '#/p/lit/library/:id' },
      }],
      {
        sessionId: 'ses_1',
        sessionPrivacy: 'normal',
        onNavigate: (r) => routes.push(r),
      },
    )
    assert.equal(handled, true)
    assert.deepEqual(routes, ['#/p/lit/library/chord-2025?page=3'])

    // Sensitive sessions still hard-block non-official paper:// navigation
    let blocked = false
    B.dispatchPluginLinkClick(
      'paper://chord-2025#p=3',
      [{
        pluginId: 'community.literature',
        slug: 'lit',
        trustTier: 'community_local',
        scheme: 'paper',
        icon: 'file-text',
        onClick: { kind: 'navigate', routeTemplate: '#/p/lit/library/:id' },
      }],
      {
        sessionId: 'ses_sens',
        sessionPrivacy: 'sensitive',
        onNavigate: (r) => routes.push(r),
        onPrivacyBlocked: () => { blocked = true },
      },
    )
    assert.equal(blocked, true)
    assert.equal(routes.length, 1)

    // PluginWorkbenchPage forwards query `?page=` to LiteratureWorkbench
    const pPageSrc = readFileSync(resolve(webRoot, 'src/pages/p/index.tsx'), 'utf8')
    assert.match(pPageSrc, /initialPage=\{initialPage\}/, 'PluginWorkbenchPage must forward initialPage to LiteratureWorkbench')

    // Chat topbar no longer mounts PluginInjectionPill or workspace-viewer-toggle-btn
    const chatSrc = readFileSync(resolve(webRoot, 'src/pages/chat/index.tsx'), 'utf8')
    assert.doesNotMatch(chatSrc, /<PluginInjectionPill\b/, 'Chat topbar must not render PluginInjectionPill')
    assert.doesNotMatch(chatSrc, /data-testid="workspace-viewer-toggle-btn"/, 'Chat topbar must not render legacy workspace-viewer toggle button')

    // NeedsYouDrawer stays mounted in Shell.tsx but quiets itself when count === 0 && !open
    const needsYouSrc = readFileSync(resolve(webRoot, 'src/features/kernel/NeedsYouDrawer.tsx'), 'utf8')
    assert.match(needsYouSrc, /if \(count === 0 && !open\) return null/, 'NeedsYouDrawer must stay quiet when count is 0')
  })

  test('Adversarial Review #2 regressions: PluginWorkbenchPage Hook stability across disable/enable, backtick/bare paper:// links, unregistered toast, re-click deep-link, star dblclick guard & narrow 768px non-clipping', async () => {
    // 1. P1-2: Backtick-wrapped & bare `paper://<id>#p=<page>` links normalize cleanly in Chat Markdown
    assert.equal(
      B.normalizeMarkdownPluginLinks('详见 `paper://chord-2025#p=3` 与 paper://dapo-2025#p=2。'),
      '详见 [`paper://chord-2025#p=3`](paper://chord-2025#p=3) 与 [paper://dapo-2025#p=2](paper://dapo-2025#p=2)。',
    )
    assert.equal(
      B.normalizeMarkdownPluginLinks('[CHORD p.3](paper://chord-2025#p=3) and <paper://kimi-k15#p=1>'),
      '[CHORD p.3](paper://chord-2025#p=3) and [paper://kimi-k15#p=1](paper://kimi-k15#p=1)',
    )
    // Placeholders & fenced code blocks must stay untouched
    const placeholder = '格式：`paper://<paperId>#p=<page>`\n```\npaper://chord-2025#p=3\n```'
    assert.equal(B.normalizeMarkdownPluginLinks(placeholder), placeholder)

    // LiteratureRightSidebar renders backtick-wrapped `` `paper://chord-2025#p=3` `` as clickable `.lit-cite-inline` button
    const sidebarHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'zh' },
        B.React.createElement(B.LiteratureRightSidebar, {
          paper: B.SEED_PAPERS[0]!,
          allPapers: B.SEED_PAPERS,
          folders: ['RL & Post-Training'],
          paperDocs: [],
          activePaperDocPath: null,
          sideMode: 'ai',
          litView: 'library',
          switcherPos: 'circles',
          chatScope: 'paper',
          chatMessages: [
            {
              id: 'm1',
              role: 'ai',
              text: '详见 `paper://chord-2025#p=3` 与 (`paper://dapo-2025#p=2`)。',
              createdAt: 1,
            },
          ],
          chatBusy: false,
          composer: '',
          mentionedIds: [],
          attachedQuote: null,
          lang: 'zh',
          onSetSideMode: () => {},
          onSetSwitcherPos: () => {},
          onSetChatScope: () => {},
          onOpenReader: () => {},
          onOpenNewDocModal: () => {},
          onSelectPaperDoc: () => {},
          onUpdatePaperDocBody: () => {},
          onOpenDocInVault: () => {},
          onMoveFolder: () => {},
          onCopyCitation: () => {},
          onUploadPdfForPaper: () => {},
          onDeletePaper: () => {},
          onJumpCitation: () => {},
          onDeleteAnnotation: () => {},
          onQuoteToChat: () => {},
          onClearQuote: () => {},
          onComposerChange: () => {},
          onToggleMention: () => {},
          onSendChat: () => {},
          onWriteAnswerToDoc: () => {},
        }),
      ),
    )
    assert.match(sidebarHtml, /class="lit-cite-inline"[^>]*>p\.3<\/button>/)
    assert.match(sidebarHtml, /class="lit-cite-inline"[^>]*>p\.2<\/button>/)

    // 2. P1-1: Uninstalled or disabled `paper://` consumes click (`preventDefault` -> true) & triggers graceful callback
    const unregisteredCalls: Array<{ scheme: string; resourceId: string; page?: number }> = []
    const consumedUnreg = B.dispatchPluginLinkClick('paper://chord-2025#p=3', [], {
      onUnregisteredScheme: (scheme, parsed) => {
        unregisteredCalls.push({ scheme, resourceId: parsed.resourceId, page: parsed.locator.page })
      },
    })
    assert.equal(consumedUnreg, true, 'uninstalled/disabled paper:// must consume click to prevent OS protocol error')
    assert.deepEqual(unregisteredCalls, [{ scheme: 'paper', resourceId: 'chord-2025', page: 3 }])

    // Traversal attack on custom scheme still consumes click without firing user install toast
    assert.equal(
      B.dispatchPluginLinkClick('paper://../../etc/passwd', [], {
        onUnregisteredScheme: () => { unregisteredCalls.push({ scheme: 'attack', resourceId: 'bad' }) },
      }),
      true,
    )
    assert.equal(unregisteredCalls.length, 1)
    assert.equal(B.dispatchPluginLinkClick('https://example.com/paper', []), false)

    // 3. P1-4: Narrow tablet / split viewport (`768px`) collapses left folder tree & never overflows `.lit-sheet`
    assert.equal(B.shouldUseCompactFolderBar(768, false), true)
    assert.equal(B.shouldUseCompactFolderBar(959, false), true)
    assert.equal(B.shouldUseCompactFolderBar(960, false), false)
    assert.equal(B.shouldUseCompactFolderBar(1440, false), false)
    const tightBounds = B.computeRightSidebarBounds({ sheetWidth: 492, viewportWidth: 768 })
    assert.ok(tightBounds.min <= 240 && tightBounds.max <= 292, `expected non-clipping bounds on 492px sheet, got ${JSON.stringify(tightBounds)}`)
    assert.ok(492 - tightBounds.max >= 200, 'must preserve >= 200px for center list/reader even on tight 492px sheet')

    // 4. P0-1 + P1-3 + P1-5: Live stateful React Fiber mount across `enabled -> disabled -> enabled`,
    //    repeated `paper://chord-2025#p=3` deep-link re-click, and `.lit-tt-star-btn` double-click guard!
    const seedDocs = B.buildInitialSeedDocs('zh')
    const bodies: Record<string, string> = {}
    for (const d of seedDocs) bodies[d.path] = d.body
    B.setMockDocBodies(bodies)

    class FakeEl {
      nodeType: number
      nodeName: string
      tagName?: string
      parentNode: FakeEl | null = null
      childNodes: FakeEl[] = []
      style: Record<string, string> = { setProperty() {}, removeProperty() {} } as unknown as Record<string, string>
      classList = { add() {}, remove() {}, toggle() {}, contains() { return false } }
      attributes = new Map<string, string>()
      textContentValue = ''
      ownerDocument: unknown = null
      constructor(nodeType: number, nodeName: string) {
        this.nodeType = nodeType
        this.nodeName = nodeName
        if (nodeType === 1) this.tagName = nodeName
      }
      get firstChild() { return this.childNodes[0] ?? null }
      get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null }
      get nextSibling() {
        if (!this.parentNode) return null
        const i = this.parentNode.childNodes.indexOf(this)
        return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null
      }
      get textContent() { return this.textContentValue }
      set textContent(v: string) { this.textContentValue = String(v); this.childNodes = [] }
      get nodeValue() { return this.textContentValue }
      set nodeValue(v: string) { this.textContentValue = String(v) }
      appendChild(c: FakeEl) {
        if (c.parentNode) c.parentNode.removeChild(c)
        c.parentNode = this
        this.childNodes.push(c)
        return c
      }
      insertBefore(c: FakeEl, ref: FakeEl | null) {
        if (c.parentNode) c.parentNode.removeChild(c)
        c.parentNode = this
        const i = ref ? this.childNodes.indexOf(ref) : -1
        if (i < 0) this.childNodes.push(c)
        else this.childNodes.splice(i, 0, c)
        return c
      }
      removeChild(c: FakeEl) {
        const i = this.childNodes.indexOf(c)
        if (i >= 0) { this.childNodes.splice(i, 1); c.parentNode = null }
        return c
      }
      setAttribute(k: string, v: string) { this.attributes.set(k, String(v)) }
      getAttribute(k: string) { return this.attributes.get(k) ?? null }
      removeAttribute(k: string) { this.attributes.delete(k) }
      addEventListener() {}
      removeEventListener() {}
      getBoundingClientRect() { return { top: 0, left: 0, right: 900, bottom: 700, width: 900, height: 700 } }
      scrollIntoView() {}
      querySelector() { return null }
      closest(selector: string): FakeEl | null {
        const tokens = selector.split(',').map((s) => s.trim()).filter(Boolean)
        let cur: FakeEl | null = this
        while (cur && cur.nodeType === 1) {
          const cls = (cur.attributes.get('class') ?? cur.attributes.get('className') ?? '').split(/\s+/)
          for (const tok of tokens) {
            if (tok.startsWith('.') && cls.includes(tok.slice(1))) return cur
            if (!tok.startsWith('.') && cur.tagName === tok.toUpperCase()) return cur
          }
          cur = cur.parentNode
        }
        return null
      }
    }

    const walkDom = (n: FakeEl, acc: FakeEl[] = []): FakeEl[] => {
      acc.push(n)
      for (const c of n.childNodes) walkDom(c, acc)
      return acc
    }
    const reactPropsOf = (el: FakeEl): Record<string, unknown> | null => {
      const k = Object.keys(el).find((x) => x.startsWith('__reactProps$'))
      return k ? ((el as unknown as Record<string, unknown>)[k] as Record<string, unknown>) : null
    }

    const pendingTimers = new Set<ReturnType<typeof setTimeout>>()
    const trackedSetTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const id = setTimeout((...a: unknown[]) => {
        pendingTimers.delete(id)
        fn(...a)
      }, ms, ...args)
      pendingTimers.add(id)
      return id
    }) as typeof setTimeout
    const trackedClearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) pendingTimers.delete(id)
      clearTimeout(id)
    }) as typeof clearTimeout

    class FakeHTMLIFrameElement extends FakeEl {}

    const fakeDoc: Record<string, unknown> & {
      nodeType: number
      body: FakeEl
      documentElement: FakeEl
      activeElement: FakeEl | null
      defaultView: unknown
      createElement: (tag: string) => FakeEl
      createElementNS: (_ns: string, tag: string) => FakeEl
      createTextNode: (t: string) => FakeEl
      createComment: (t: string) => FakeEl
      addEventListener: () => void
      removeEventListener: () => void
    } = {
      nodeType: 9,
      body: new FakeEl(1, 'BODY'),
      documentElement: new FakeEl(1, 'HTML'),
      activeElement: null,
      defaultView: null,
      createElement(tag: string) { const el = new FakeEl(1, tag.toUpperCase()); el.ownerDocument = fakeDoc; return el },
      createElementNS(_ns: string, tag: string) { const el = new FakeEl(1, tag.toUpperCase()); el.ownerDocument = fakeDoc; return el },
      createTextNode(t: string) { const el = new FakeEl(3, '#text'); el.textContentValue = String(t); el.ownerDocument = fakeDoc; return el },
      createComment(t: string) { const el = new FakeEl(8, '#comment'); el.textContentValue = String(t); el.ownerDocument = fakeDoc; return el },
      addEventListener() {},
      removeEventListener() {},
    }
    fakeDoc.body.ownerDocument = fakeDoc
    fakeDoc.documentElement.ownerDocument = fakeDoc
    fakeDoc.activeElement = fakeDoc.body
    const container = fakeDoc.createElement('div')
    fakeDoc.body.appendChild(container)

    const fakeWin = {
      document: fakeDoc,
      HTMLElement: FakeEl,
      HTMLIFrameElement: FakeHTMLIFrameElement,
      innerWidth: 1440,
      innerHeight: 900,
      matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      setTimeout: trackedSetTimeout,
      clearTimeout: trackedClearTimeout,
      requestAnimationFrame: (cb: FrameRequestCallback) => trackedSetTimeout(() => cb(0), 0),
      cancelAnimationFrame: (id: number) => trackedClearTimeout(id as unknown as ReturnType<typeof setTimeout>),
    }
    fakeDoc.defaultView = fakeWin

    const g = globalThis as Record<string, unknown>
    const savedGlobals = { window: g.window, document: g.document, CSS: g.CSS }
    g.document = fakeDoc
    g.window = fakeWin
    g.CSS = { escape: (s: string) => String(s) }

    const flushTick = () => new Promise<void>((r) => setTimeout(r, 25))
    const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 4_000) => {
      const deadline = Date.now() + timeoutMs
      while (!predicate()) {
        if (Date.now() >= deadline) {
          assert.fail(`Timed out after ${timeoutMs}ms waiting for: ${label}`)
        }
        await new Promise<void>((r) => setTimeout(r, 15))
      }
    }
    const navManifest = {
      installedPluginIds: ['anywhere.docs', 'community.literature'],
      enabledPluginIds: ['anywhere.docs', 'community.literature'],
      disabledPluginIds: [] as string[],
      navItems: [
        {
          pluginId: 'community.literature',
          slug: 'lit',
          trustTier: 'community_local' as const,
          id: 'library',
          label: { zh: '文献', en: 'Literature' },
          icon: 'book-open',
          route: 'p/lit/library',
          placement: 'primary' as const,
          order: 50,
        },
      ],
      settingsSections: [],
      inspectorTabs: [],
      homeWidgets: [],
    }

    let curParam: string | undefined = 'lit/library/chord-2025'
    let curQuery: string | undefined = 'page=3'
    let unmounted = false
    const root = B.createRoot(container as unknown as Element)
    const renderWorkbenchPage = () => {
      if (unmounted) return
      const goFn = (_page: string, nextParam?: string) => {
        if (unmounted) return
        curParam = nextParam
        curQuery = undefined
        renderWorkbenchPage()
      }
      root.render(
        B.React.createElement(
          B.I18nProvider,
          { lang: 'zh' },
          B.React.createElement(B.PluginWorkbenchPage, {
            param: curParam,
            query: curQuery,
            go: goFn as never,
          }),
        ),
      )
    }

    const renderErrors: unknown[] = []
    const origConsoleError = console.error
    console.error = (...args: unknown[]) => { renderErrors.push(args) }
    try {
      // Enable literature & mount at `#/p/lit/library/chord-2025?page=3`
      B.setPluginsUiState({
        installedPluginIds: ['anywhere.docs', 'community.literature'],
        enabledPluginIds: ['anywhere.docs', 'community.literature'],
        disabledPluginIds: [],
        serverManifest: navManifest,
      })
      renderWorkbenchPage()
      const findByTestId = (id: string) => walkDom(container).find((el) => el.getAttribute('data-testid') === id)
      await waitFor(
        () => curParam === 'lit/library' && curQuery === undefined && Boolean(findByTestId('lit-back-to-list')),
        'first paper://#p=3 deep link to open PDF Reader and consume curParam',
      )

      // Deep link #1 opened reader on p.3 AND consumed `curParam` back to `'lit/library'`!
      assert.equal(curParam, 'lit/library')
      assert.equal(curQuery, undefined)
      assert.ok(findByTestId('lit-back-to-list'), 'first paper://#p=3 deep link must open PDF Reader')

      // Click left folder "全部文献" to switch back to library table (just like user switching folders)
      const firstFolderBtn = walkDom(container).find((el) => (el.getAttribute('class') ?? '').includes('lit-tree-row'))
      assert.ok(firstFolderBtn)
      ;(reactPropsOf(firstFolderBtn!)?.onClick as (() => void))()
      await waitFor(() => Boolean(findByTestId('lit-tree-table')), 'library tree-table after clicking folder')
      assert.ok(findByTestId('lit-tree-table'), 'expected library tree-table after clicking folder')

      // P1-5: Double-clicking `.lit-tt-star-btn` inside `.lit-tt-row` must NOT open PDF Reader!
      const chordRow = findByTestId('lit-paper-row-chord-2025')
      assert.ok(chordRow)
      const starBtn = walkDom(chordRow!).find((el) => (el.getAttribute('class') ?? '').includes('lit-tt-star-btn'))
      assert.ok(starBtn)
      ;(reactPropsOf(chordRow!)?.onDoubleClick as ((ev: { target: unknown }) => void))({ target: starBtn })
      await flushTick()
      assert.equal(findByTestId('lit-back-to-list'), undefined, 'double-clicking star button must NOT bubble into opening PDF Reader')

      // P1-3: Second click on the EXACT SAME `paper://chord-2025#p=3` deep link must re-open PDF Reader at p.3!
      curParam = 'lit/library/chord-2025'
      curQuery = 'page=3'
      renderWorkbenchPage()
      await waitFor(
        () => curParam === 'lit/library' && Boolean(findByTestId('lit-back-to-list')),
        'second click on identical paper://chord-2025#p=3 to re-open PDF Reader',
      )
      assert.ok(findByTestId('lit-back-to-list'), 'second click on identical paper://chord-2025#p=3 must re-open PDF Reader')

      // P0-1: Disable -> Re-enable `community.literature` while PluginWorkbenchPage stays mounted (keep-alive):
      // MUST NOT throw React Error #300 / #310!
      B.setPluginsUiState({
        installedPluginIds: ['anywhere.docs', 'community.literature'],
        enabledPluginIds: ['anywhere.docs'],
        disabledPluginIds: ['community.literature'],
        serverManifest: { ...navManifest, enabledPluginIds: ['anywhere.docs'], disabledPluginIds: ['community.literature'], navItems: [] },
      })
      await waitFor(() => findByTestId('literature-workbench') === undefined, 'workbench unmount when disabled')
      assert.equal(findByTestId('literature-workbench'), undefined, 'workbench unmounts cleanly when disabled')

      B.setPluginsUiState({
        installedPluginIds: ['anywhere.docs', 'community.literature'],
        enabledPluginIds: ['anywhere.docs', 'community.literature'],
        disabledPluginIds: [],
        serverManifest: navManifest,
      })
      await waitFor(() => Boolean(findByTestId('literature-workbench')), 'workbench remount when re-enabled')
      assert.ok(findByTestId('literature-workbench'), 'workbench remounts cleanly when re-enabled')
      assert.deepEqual(renderErrors, [], `Expected 0 React Hook / render errors, got: ${JSON.stringify(renderErrors)}`)
    } finally {
      unmounted = true
      console.error = origConsoleError
      root.unmount()
      for (const id of pendingTimers) clearTimeout(id)
      pendingTimers.clear()
      await flushTick()
      if (savedGlobals.window === undefined) delete g.window; else g.window = savedGlobals.window
      if (savedGlobals.document === undefined) delete g.document; else g.document = savedGlobals.document
      if (savedGlobals.CSS === undefined) delete g.CSS; else g.CSS = savedGlobals.CSS
    }
  })

  test('clean empty Vault starts with 0 papers, 0 fake folders, and renders empty-library prompt without auto-seeding', () => {
    const emptyState = B.readLiteratureVaultState({})
    assert.equal(emptyState.seeded, false)
    assert.deepEqual(emptyState.papers, [])
    assert.deepEqual(emptyState.folders, [])
    assert.deepEqual(emptyState.paperDocs, [])

    B.setMockDocBodies({})
    const prevWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = {
      innerWidth: 1440,
      location: { search: '' },
      matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    }
    try {
      const html = B.renderToStaticMarkup(
        B.React.createElement(
          B.I18nProvider,
          { lang: 'zh' },
          B.React.createElement(B.LiteratureWorkbench, { go: () => {} }),
        ),
      )
      assert.ok(html.includes('文献库为空'))
      assert.equal(html.includes('On-Policy RL Meets Off-Policy Experts'), false)
      assert.equal(html.includes('RL &amp; Post-Training'), false)
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }
  })
})
