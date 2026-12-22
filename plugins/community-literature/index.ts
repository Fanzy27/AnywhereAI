/**
 * Flagship Community Plugin #2: `community.literature` v2.0.0 (Lightweight Zotero Workbench & Paper Reader).
 *
 * Built strictly with `@anywhereai/plugin-sdk` (`definePlugin` + `defineTool` + `defineBotTemplate` + `sdui`).
 * Distinct from Tier 0 official built-in plugins (`trustTier: 'community_local'`, `builtin: false`):
 *  - Declares `dependencies.required: ['anywhere.docs']` so papers, PDF assets, and dedicated paper notes
 *    live durably in AnywhereAI's Docs Vault with multi-device `VaultReplica` sync.
 *  - Contributes `ui.navItems` (`p/lit/library`) for a first-class left sidebar module and `ui.linkSchemes` (`paper://`) routing directly into it.
 *  - Exposes structured multimodal `PluginContentPart` MCP tools (`search_papers`, `read_section`,
 *    `add_annotation`, `extract_citation`, `compare_papers`) strictly gated by `session.privacy === 'sensitive'`.
 */
import {
  PLUGIN_API_VERSION,
  defineBotTemplate,
  defineMigration,
  definePlugin,
  definePrompt,
  defineTool,
} from '@anywhereai/plugin-sdk'

export const LITERATURE_PLUGIN_ID = 'community.literature' as const
export const LITERATURE_PLUGIN_SLUG = 'lit' as const
export const LITERATURE_VERSION = '2.0.0' as const
export const LITERATURE_ANALYST_TEMPLATE_ID = `${LITERATURE_PLUGIN_ID}:analyst` as const

export const literaturePlugin = definePlugin({
  trustTier: 'community_local',
  manifest: {
    id: LITERATURE_PLUGIN_ID,
    slug: LITERATURE_PLUGIN_SLUG,
    version: LITERATURE_VERSION,
    pluginApiVersion: PLUGIN_API_VERSION,
    displayName: { zh: '文献管理', en: 'Literature Manager' },
    description: {
      zh: '左侧栏轻量 Zotero 文献工作台：依托文档库多端同步，支持 PDF 高亮/划线/批注、论文专属文档、跨库 AI 会话与 BibTeX/arXiv/DOI 导入。',
      en: 'Lightweight Zotero-style sidebar workbench backed by Docs Vault sync: PDF highlights/underlines/notes, dedicated paper docs, library-wide AI chat, and BibTeX/arXiv/DOI import.',
    },
    author: { name: 'AnywhereAI Community', url: 'https://github.com/Fanzy27/anywhereai-plugins' },
    license: 'Apache-2.0',
    icon: 'book-open',
    distribution: {
      builtin: false,
      recommended: false,
      category: 'research',
    },
    presentation: {
      tagline: {
        zh: '轻量 Zotero 文献库：单击预览提问、双击阅读 PDF，依托文档库多端同步',
        en: 'Lightweight Zotero library: click to inspect & ask AI, double-click to read PDF, synced via Docs Vault',
      },
      overview: {
        zh: '在左侧边栏直接长出独立的文献管理工作台：单击论文即可在右侧边栏查看要点、专属文档或跨文献库提问；双击进入 PDF 原文做三色高亮、下划线与段落批注，所有数据与专属论文文档自动存入文档库并多端同步。',
        en: 'Adds a dedicated Literature workspace right in your sidebar: click any paper to inspect notes or ask questions across your library, double-click to read & annotate PDFs, and create dedicated paper docs synced in Docs Vault.',
      },
      accentColor: '#994124',
      highlights: [
        {
          title: { zh: 'Zotero 三栏工作台与 PDF 标注', en: 'Zotero 3-Pane Library & PDF Annotations' },
          description: { zh: '单击论文看要点与提问，双击进入 PDF 支持高亮、下划线与段落批注', en: 'Click to inspect or chat, double-click to read PDFs with highlights, underlines, and notes' },
        },
        {
          title: { zh: '论文专属文档 · 依托文档库同步', en: 'Dedicated Paper Docs in Docs Vault' },
          description: { zh: '可为每篇论文创建多篇 Markdown 专属文档，与原文页码双向回链并多端同步', en: 'Create dedicated Markdown docs per paper with two-way page links and multi-device sync' },
        },
        {
          title: { zh: '单篇与全库 AI 问答对比', en: 'Paper & Library-Wide AI Chat' },
          description: { zh: '不打开论文也能直接向当前论文或整个文献库提问，点引文直跳原文页码', en: 'Ask questions on a paper or across your whole library with clickable page citations' },
        },
      ],
      preview: {
        title: { zh: 'On-Policy RL Meets Off-Policy Experts · arXiv:2508.11408', en: 'On-Policy RL Meets Off-Policy Experts · arXiv:2508.11408' },
        lines: [
          { zh: 'CHORD-μ 动态调度与 CHORD-φ token 级不确定性加权…', en: 'Dynamic weighting via CHORD-μ and token-level CHORD-φ…' },
          { zh: '[黄色高亮 · p.2] → [专属文档：CHORD 复现实验与消融计划]', en: '[Highlight · p.2] → [Paper Doc: CHORD Reproduction Plan]' },
        ],
      },
    },
    dependencies: {
      required: ['anywhere.docs'],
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
      { kind: 'network:outbound', domains: ['export.arxiv.org', 'api.crossref.org'] },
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
        navItems: [
          {
            id: 'library',
            label: { zh: '文献', en: 'Literature' },
            icon: 'book-open',
            route: 'p/lit/library',
            placement: 'primary',
            order: 50,
          },
        ],
        settingsWorkbench: {
          defaultPageId: 'reading',
          pages: [
            {
              id: 'reading',
              title: { zh: '阅读器与侧栏布局', en: 'Reader & Sidebar Layout' },
              subtitle: { zh: '配置 PDF 高亮定位与右侧边栏切换器样式', en: 'Configure citation pulse highlights and right sidebar switcher' },
              icon: 'book-open',
              order: 10,
              mode: 'schema-subset',
              schemaKeys: ['switcherPosition', 'autoHighlight'],
            },
            {
              id: 'citation',
              title: { zh: '引文格式与导出', en: 'Citations & Export' },
              subtitle: { zh: '设置默认复制与导出的学术引文格式', en: 'Choose the default academic citation format for copy & export' },
              icon: 'file-text',
              order: 20,
              mode: 'schema-subset',
              schemaKeys: ['citationStyle'],
            },
          ],
        },
        linkSchemes: [
          {
            scheme: 'paper',
            icon: 'file-text',
            hoverCardEndpoint: 'papers/:id/preview',
            onClick: { kind: 'navigate', routeTemplate: '#/p/lit/library/:id' },
          },
        ],
        quickSettings: [
          {
            id: 'literature',
            title: { zh: '文献管理', en: 'Literature' },
            subtitle: { zh: '侧栏与引文格式', en: 'Sidebar & citations' },
            icon: 'book-open',
            accentColor: '#994124',
            kind: 'row',
            order: 50,
            targetSection: 'plugin:community.literature',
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
            zh: '你是严谨的文献分析助手。使用 {{tool:search_papers}}、{{tool:read_section}} 和 {{tool:extract_citation}} 检索与引用论文，所有结论必须附带 `paper://<paperId>#p=<page>` 链接以便在论文视图中精准定位原文。',
            en: 'You are a rigorous literature analyst. Use {{tool:search_papers}}, {{tool:read_section}}, and {{tool:extract_citation}} and anchor claims with `paper://<paperId>#p=<page>` links.',
          },
          defaultToolGrants: {
            pluginTools: ['search_papers', 'read_section', 'add_annotation', 'extract_citation', 'compare_papers'],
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
          description: 'Save a highlight/underline/note annotation anchored to a paper page and optional bounding-box rect.',
          inputSchema: {
            type: 'object',
            properties: {
              paperId: { type: 'string', minLength: 1 },
              page: { type: 'integer', minimum: 1 },
              quote: { type: 'string', minLength: 1 },
              note: { type: 'string' },
              kind: { type: 'string', enum: ['highlight', 'underline'] },
              color: { type: 'string', enum: ['yellow', 'green', 'blue', 'ul'] },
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
        defineTool({
          name: 'compare_papers',
          description: 'Compare multiple papers in the literature library side-by-side and return structured citations.',
          inputSchema: {
            type: 'object',
            properties: {
              paperIds: {
                type: 'array',
                items: { type: 'string', minLength: 1 },
                minItems: 2,
                maxItems: 8,
              },
              focus: { type: 'string' },
            },
            required: ['paperIds'],
            additionalProperties: false,
          },
          tier: 'read',
          executor: { kind: 'sidecar_mcp', toolName: 'compare_papers' },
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
            zh: '文献管理插件已启用：引用论文内容时，请使用 `paper://<paperId>#p=<page>` 链接格式，用户点击即可在论文视图中精准定位原文。',
            en: 'Literature plugin active: format paper citations as `paper://<paperId>#p=<page>` so clicking opens and highlights the exact page in the paper viewer.',
          },
        }),
      ],
    },
    settingsSchema: {
      type: 'object',
      properties: {
        switcherPosition: {
          type: 'string',
          title: { zh: '右侧边栏切换器位置', en: 'Sidebar switcher placement' },
          description: { zh: '选择「概览 / 文档与标注 / 会话」切换按钮的摆放位置', en: 'Choose placement of Overview / Notes / Chat switcher in the right sidebar' },
          default: 'circles',
          enum: ['circles', 'top'],
          uiWidget: 'select',
        },
        citationStyle: {
          type: 'string',
          title: { zh: '默认引文导出格式', en: 'Default citation format' },
          description: { zh: '导出或复制论文引文时默认使用的学术格式', en: 'Academic format used when copying or exporting citations' },
          default: 'bibtex',
          enum: ['bibtex', 'apa', 'ieee'],
          uiWidget: 'select',
        },
        autoHighlight: {
          type: 'boolean',
          title: { zh: '点击引文链接时自动闪烁高亮', en: 'Pulse highlight when revealing citations' },
          description: { zh: '从 AI 回复跳回论文页码时高亮目标区域便于快速定位', en: 'Briefly highlights the target passage when jumping from a chat citation' },
          default: true,
          uiWidget: 'toggle',
        },
      },
    },
  },
})

export const LITERATURE_MANIFEST = literaturePlugin.manifest
