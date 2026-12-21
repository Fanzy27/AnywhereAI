/**
 * Flagship Community Plugin #2: `community.literature` v1.0.0 (PDF Companion Reader & Citation Manager).
 *
 * Built strictly with `@anywhereai/plugin-sdk` (`definePlugin` + `defineTool` + `defineBotTemplate` + `sdui`).
 * Distinct from Tier 0 official built-in plugins (`trustTier: 'community_local'`, `builtin: false`):
 *  - Declares `engines: { anywhereai: '>=0.2.0-0', protocolFeatures: ['plugins.v1', 'bot.templates.v1'] }`
 *  - Contributes `ui.workspaceViewers` (`paper-reader`: 1:1 split PDF companion using `PDFDataRangeTransport`
 *    + `Selection <-> Reveal`, with 16-primitive `sdui/1` `mobileFallback`)
 *  - Contributes `ui.linkSchemes` (`paper://` -> opens 1:1 companion viewer and reveals page/rect)
 *  - Contributes `ui.inspectorTabs` (`citations` SDUI panel)
 *  - Contributes structured multimodal `PluginContentPart` MCP tools (`search_papers`, `read_section`,
 *    `add_annotation`, `extract_citation`) strictly gated by `session.privacy === 'sensitive'`
 */
import {
  PLUGIN_API_VERSION,
  defineBotTemplate,
  defineMigration,
  definePlugin,
  definePrompt,
  defineTool,
  sdui,
  type SduiViewSpec,
} from '@anywhereai/plugin-sdk'

export const LITERATURE_PLUGIN_ID = 'community.literature' as const
export const LITERATURE_PLUGIN_SLUG = 'lit' as const
export const LITERATURE_VERSION = '1.0.0' as const
export const LITERATURE_ANALYST_TEMPLATE_ID = `${LITERATURE_PLUGIN_ID}:analyst` as const

/** Closed 16-primitive `sdui/1` mobile/fallback view for the 1:1 paper companion. */
export const LITERATURE_PAPER_SDUI_VIEW: SduiViewSpec = sdui.view(
  sdui.stack('col', [
    sdui.keyValueList([
      { label: { zh: '标题', en: 'Title' }, value: '$.paper.title' },
      { label: { zh: '作者', en: 'Authors' }, value: '$.paper.authors' },
      { label: { zh: '年份 / 会议', en: 'Venue' }, value: '$.paper.venue' },
      { label: { zh: '页数', en: 'Pages' }, value: '$.paper.pageCount', mono: true },
    ]),
    sdui.markdown('$.paper.abstract', { maxHeightPx: 220 }),
    sdui.dataList(
      '$.annotations',
      sdui.stack('row', [
        sdui.stack('col', [
          sdui.text('$.quote', { variant: 'body', maxLines: 2 }),
          sdui.text('$.note', { variant: 'muted', maxLines: 2 }),
        ], 'xs'),
        sdui.badge('$.pageLabel', 'info'),
        sdui.actionButton(
          { zh: '引用到对话', en: 'Quote in Chat' },
          {
            kind: 'chat_insert_ref',
            ref: {
              kind: 'paper',
              id: '$.paperId',
              label: '$.citationLabel',
              quote: '$.quote',
              locator: { page: '$.page' },
            },
          },
          { variant: 'secondary' },
        ),
      ], 'sm'),
      {
        searchable: true,
        emptyText: { zh: '该论文暂无批注', en: 'No annotations yet for this paper' },
      },
    ),
  ], 'md'),
  { dataEndpoint: 'papers/:id' },
)

/** Closed 16-primitive `sdui/1` view for the Citations Inspector tab. */
export const LITERATURE_CITATIONS_SDUI_VIEW: SduiViewSpec = sdui.view(
  sdui.stack('col', [
    sdui.grid(2, [
      sdui.statMetric({ zh: '文献库总数', en: 'Papers' }, '$.paperCount', { tone: 'ok' }),
      sdui.statMetric({ zh: '批注数', en: 'Annotations' }, '$.annotationCount', { tone: 'neutral' }),
    ]),
    sdui.dataList(
      '$.papers',
      sdui.stack('row', [
        sdui.stack('col', [
          sdui.text('$.title', { variant: 'title', maxLines: 1 }),
          sdui.text('$.authors', { variant: 'muted', maxLines: 1 }),
        ], 'xs'),
        sdui.badge('$.year', 'neutral'),
        sdui.actionButton(
          { zh: '伴读', en: 'Read' },
          {
            kind: 'open_viewer',
            viewerId: 'paper-reader',
            resourceId: '$.id',
            locator: { page: 1 },
          },
          { variant: 'primary' },
        ),
      ], 'sm'),
      {
        searchable: true,
        emptyText: { zh: '文献库为空，可先导入 PDF 论文', en: 'No papers imported yet' },
      },
    ),
  ], 'md'),
  { dataEndpoint: 'library' },
)

export const literaturePlugin = definePlugin({
  trustTier: 'community_local',
  manifest: {
    id: LITERATURE_PLUGIN_ID,
    slug: LITERATURE_PLUGIN_SLUG,
    version: LITERATURE_VERSION,
    pluginApiVersion: PLUGIN_API_VERSION,
    displayName: { zh: '文献伴读与引文库', en: 'Literature Reader & Citations' },
    description: {
      zh: '支持 HTTP 206 Range 流式 PDF 1:1 伴读分屏、paper:// 深链跳转、Selection↔Reveal 高亮联动与结构化引文提取。',
      en: '1:1 split-screen PDF companion with HTTP 206 Range streaming, paper:// deep links, Selection↔Reveal highlighting, and structured citations.',
    },
    author: { name: 'AnywhereAI Community', url: 'https://github.com/Fanzy27/anywhereai-plugins' },
    license: 'Apache-2.0',
    icon: 'book-open',
    distribution: {
      builtin: false,
      recommended: false,
      category: 'research',
    },
    engines: {
      anywhereai: '>=0.2.0-0',
      protocolFeatures: ['plugins.v1', 'bot.templates.v1'],
    },
    runtime: {
      core: {
        kind: 'out-of-proc-sidecar',
        stateScope: 'hub_singleton',
        defaultPlacement: 'server-unit',
        transport: 'stdio',
        command: 'node',
        args: ['./sidecar.mjs'],
        idleSuspendSec: 600,
        memoryLimitMb: 192,
      },
      web: {
        tier: 'sandboxed-webview',
        assetsDir: './web-dist',
        sduiFile: './manifest.json',
      },
    },
    permissions: [
      'storage:kv',
      'storage:blobs',
      'routes:http',
      'session:read',
      'bot:register',
      'ai:inject:bots',
      'ai:inject:user-sessions',
    ],
    capabilities: {
      provides: [
        {
          id: 'literature.library',
          version: '1.0.0',
          methods: ['searchPapers', 'readSection', 'extractCitation'],
        },
      ],
    },
    migration: defineMigration({
      schemaVersion: 1,
      exportMethod: 'migration.export',
      importMethod: 'migration.import',
      fullResyncMethod: 'migration.fullResync',
    }),
    contributes: {
      ui: {
        workspaceViewers: [
          {
            id: 'paper-reader',
            title: { zh: '论文伴读', en: 'Paper Reader' },
            icon: 'book-open',
            resourceSchemes: ['paper'],
            defaultSplitRatio: 0.5,
            keepMounted: true,
            view: {
              tier: 'sandboxed-webview',
              entry: 'paper-reader.html',
              hostNativeViewer: 'pdf',
              mobileFallback: LITERATURE_PAPER_SDUI_VIEW,
            },
          },
        ],
        linkSchemes: [
          {
            scheme: 'paper',
            icon: 'file-text',
            hoverCardEndpoint: 'papers/:id/preview',
            onClick: { kind: 'open_viewer', viewerId: 'paper-reader' },
          },
        ],
        inspectorTabs: [
          {
            id: 'citations',
            title: { zh: '论文引文', en: 'Citations' },
            icon: 'book-open',
            order: 30,
            when: { surfaces: ['chat'] },
            keepMounted: false,
            sdui: LITERATURE_CITATIONS_SDUI_VIEW,
          },
        ],
      },
      botTemplates: [
        defineBotTemplate({
          key: 'analyst',
          defaultName: { zh: '文献分析助手', en: 'Literature Analyst' },
          defaultRole: {
            zh: '精读论文、对比方法并输出带 paper:// 页码坐标的精准引文',
            en: 'Analyze research papers and produce verifiable paper:// page-anchored citations',
          },
          cardinality: 'per_project',
          autoProvision: false,
          nativeToolPolicy: 'readonly_sandbox',
          headless: true,
          executionStance: 'scoped_mcp_only',
          allowExternalMcpRelay: false,
          sessionMode: 'ephemeral_worker',
          baseSystemPrompt: {
            zh: '你是严谨的文献分析助手。使用 {{tool:search_papers}}、{{tool:read_section}} 和 {{tool:extract_citation}} 检索与引用论文，所有结论必须附带 `paper://<paperId>#p=<page>` 链接以便在伴读分屏中定位。',
            en: 'You are a rigorous literature analyst. Use {{tool:search_papers}}, {{tool:read_section}}, and {{tool:extract_citation}} and anchor claims with `paper://<paperId>#p=<page>` links.',
          },
          defaultToolGrants: {
            pluginTools: ['search_papers', 'read_section', 'add_annotation', 'extract_citation'],
          },
          triggers: [{ kind: 'manual' }],
        }),
      ],
      tools: [
        defineTool({
          name: 'search_papers',
          description: 'Search indexed research papers by title, author, venue, or keyword and return structured citation parts.',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', minLength: 1 },
              limit: { type: 'integer', minimum: 1, maximum: 50 },
            },
            required: ['query'],
            additionalProperties: false,
          },
          tier: 'read',
          executor: { kind: 'sidecar_mcp', toolName: 'search_papers' },
          recommendedTargets: {
            scopes: ['workspace_sessions', 'plugin_bots'],
            botTemplates: [LITERATURE_ANALYST_TEMPLATE_ID],
          },
        }),
        defineTool({
          name: 'read_section',
          description: 'Read a specific page or section of a paper and return structured text + citation parts.',
          inputSchema: {
            type: 'object',
            properties: {
              paperId: { type: 'string', minLength: 1 },
              page: { type: 'integer', minimum: 1 },
              section: { type: 'string' },
            },
            required: ['paperId'],
            additionalProperties: false,
          },
          tier: 'read',
          executor: { kind: 'sidecar_mcp', toolName: 'read_section' },
          recommendedTargets: {
            scopes: ['workspace_sessions', 'plugin_bots'],
            botTemplates: [LITERATURE_ANALYST_TEMPLATE_ID],
          },
        }),
        defineTool({
          name: 'add_annotation',
          description: 'Save a highlight/annotation anchored to a paper page and optional bounding-box rect.',
          inputSchema: {
            type: 'object',
            properties: {
              paperId: { type: 'string', minLength: 1 },
              page: { type: 'integer', minimum: 1 },
              quote: { type: 'string', minLength: 1 },
              note: { type: 'string' },
              rect: { type: 'object' },
            },
            required: ['paperId', 'page', 'quote'],
            additionalProperties: false,
          },
          tier: 'act',
          executor: { kind: 'sidecar_mcp', toolName: 'add_annotation' },
          recommendedTargets: {
            scopes: ['workspace_sessions', 'plugin_bots'],
            botTemplates: [LITERATURE_ANALYST_TEMPLATE_ID],
          },
        }),
        defineTool({
          name: 'extract_citation',
          description: 'Generate a BibTeX/APA/IEEE formatted citation and structured paper:// citation part.',
          inputSchema: {
            type: 'object',
            properties: {
              paperId: { type: 'string', minLength: 1 },
              format: { type: 'string', enum: ['bibtex', 'apa', 'ieee'] },
              page: { type: 'integer', minimum: 1 },
            },
            required: ['paperId'],
            additionalProperties: false,
          },
          tier: 'read',
          executor: { kind: 'sidecar_mcp', toolName: 'extract_citation' },
          recommendedTargets: {
            scopes: ['workspace_sessions', 'plugin_bots'],
            botTemplates: [LITERATURE_ANALYST_TEMPLATE_ID],
          },
        }),
      ],
      prompts: [
        definePrompt({
          id: 'citation-guideline',
          channel: 'static_system',
          priority: 130,
          semanticTags: ['literature', 'citations'],
          tokenBudget: { maxTokens: 160, overflow: 'truncate' },
          recommendedTargets: {
            scopes: ['workspace_sessions', 'plugin_bots'],
          },
          template: {
            zh: '文献伴读插件已启用：引用论文内容时，请使用 `paper://<paperId>#p=<page>` 链接格式，用户点击即可在 1:1 伴读分屏中精准定位原文。',
            en: 'Literature plugin active: format paper citations as `paper://<paperId>#p=<page>` so clicking opens and highlights the exact page in the 1:1 companion viewer.',
          },
        }),
      ],
    },
  },
})

export const LITERATURE_MANIFEST = literaturePlugin.manifest
