/**
 * AnywhereAI Official Starter Template Plugin (`community.starter-bookmarks`).
 * Demonstrates frozen `@anywhereai/plugin-sdk@^1.0.0`:
 *  - `definePlugin`, `defineTool`, `definePrompt`, `defineMigration`, `defineStarterPrompt`
 *  - Closed 16-primitive `sdui/1` Inspector panel
 *  - Isolated KV storage, HTTP/SDUI route handler, and symmetric data migration
 */
import {
  defineMigration,
  definePlugin,
  definePrompt,
  defineStarterPrompt,
  defineTool,
  isDirectMainModule,
  runStdioSidecar,
  sdui,
  type PluginRuntimeContext,
} from '@anywhereai/plugin-sdk'

export interface BookmarkRecord {
  id: string
  title: string
  note: string
  tag: string
  createdAt: number
}

const BOOKMARKS_KEY = 'bookmarks:list'

async function loadBookmarks(ctx: PluginRuntimeContext): Promise<BookmarkRecord[]> {
  const saved = await ctx.storage.kv.get<BookmarkRecord[]>(BOOKMARKS_KEY)
  return Array.isArray(saved) ? saved : []
}

async function saveBookmarks(ctx: PluginRuntimeContext, list: BookmarkRecord[]): Promise<void> {
  await ctx.storage.kv.set(BOOKMARKS_KEY, list, { sensitivity: 'public' })
}

export const starterBookmarksPlugin = definePlugin({
  manifest: {
    id: 'community.starter-bookmarks',
    slug: 'starter',
    version: '1.0.0',
    pluginApiVersion: '1.0',
    displayName: {
      zh: '快速书签示例插件',
      en: 'Quick Bookmarks Starter',
    },
    description: {
      zh: '演示 @anywhereai/plugin-sdk v1.0.0 工具注入、SDUI 16 原语面板与对称迁移。',
      en: 'Reference plugin showcasing @anywhereai/plugin-sdk v1.0.0 tools, SDUI/v1 panel, and symmetric migration.',
    },
    author: {
      name: 'AnywhereAI Community',
      url: 'https://github.com/Fanzy27/anywhereai-plugins',
    },
    license: 'Apache-2.0',
    icon: 'bookmark',
    distribution: {
      builtin: false,
      recommended: false,
      category: 'productivity',
    },
    engines: {
      anywhereai: '>=0.2.0-0',
      protocolFeatures: ['plugins.v1'],
    },
    runtime: {
      core: {
        kind: 'out-of-proc-sidecar',
        stateScope: 'hub_singleton',
        defaultPlacement: 'server-unit',
        transport: 'stdio',
        command: 'node',
        args: ['./dist/index.js'],
        idleSuspendSec: 600,
        memoryLimitMb: 128,
      },
      web: {
        tier: 'sdui',
        sduiFile: './manifest.json',
      },
    },
    permissions: [
      'storage:kv',
      'routes:http',
      'ai:inject:bots',
      'ai:inject:user-sessions',
    ],
    capabilities: {
      provides: [
        {
          id: 'starter.bookmarks',
          version: '1.0.0',
          methods: ['listBookmarks'],
        },
      ],
    },
    migration: defineMigration({
      schemaVersion: 1,
      export: 'migration.export',
      import: 'migration.import',
      fullResyncMethod: 'migration.fullResync',
    }),
    contributes: {
      ui: {
        inspectorTabs: [
          {
            id: 'bookmarks',
            title: { zh: '书签', en: 'Bookmarks' },
            icon: 'bookmark',
            order: 45,
            when: { surfaces: ['chat'] },
            keepMounted: false,
            sdui: sdui.view(
              sdui.stack(
                'col',
                [
                  sdui.grid(2, [
                    sdui.statMetric({ zh: '书签总数', en: 'Bookmarks' }, '$.count', { tone: 'ok' }),
                    sdui.statMetric({ zh: '标签数', en: 'Tags' }, '$.tagCount', { tone: 'neutral' }),
                  ]),
                  sdui.dataList(
                    '$.items',
                    sdui.stack(
                      'row',
                      [
                        sdui.stack(
                          'col',
                          [
                            sdui.text('$.title', { variant: 'title', maxLines: 1 }),
                            sdui.text('$.note', { variant: 'muted', maxLines: 2 }),
                          ],
                          'xs',
                        ),
                        sdui.badge('$.tag', 'info'),
                      ],
                      'sm',
                    ),
                    {
                      searchable: true,
                      emptyText: { zh: '暂无书签，点击下方表单添加', en: 'No bookmarks yet; add one below' },
                    },
                  ),
                  sdui.form(
                    {
                      title: { type: 'string', title: { zh: '标题', en: 'Title' }, uiWidget: 'text' },
                      note: { type: 'string', title: { zh: '备注', en: 'Note' }, uiWidget: 'textarea' },
                      tag: { type: 'string', title: { zh: '标签', en: 'Tag' }, default: 'general', uiWidget: 'text' },
                    },
                    { zh: '保存书签', en: 'Save Bookmark' },
                    {
                      kind: 'api',
                      method: 'POST',
                      path: 'bookmarks',
                      bodyTemplate: { title: '$.title', note: '$.note', tag: '$.tag' },
                    },
                  ),
                ],
                'md',
              ),
              { dataEndpoint: 'bookmarks' },
            ),
          },
        ],
        starterPrompts: [
          defineStarterPrompt({
            id: 'review-bookmarks',
            title: { zh: '整理我的书签', en: 'Review my bookmarks' },
            subtitle: { zh: '按标签归纳并提炼行动建议', en: 'Group saved bookmarks by tag and suggest next steps' },
            promptText: {
              zh: '请调用 list_bookmarks 列出我的书签，按标签分类总结。',
              en: 'Call list_bookmarks to list my saved bookmarks and summarize them by tag.',
            },
            order: 60,
          }),
        ],
      },
      tools: [
        defineTool({
          name: 'list_bookmarks',
          description: 'List saved bookmarks, optionally filtered by tag.',
          inputSchema: {
            type: 'object',
            properties: {
              tag: { type: 'string' },
            },
            additionalProperties: false,
          },
          tier: 'read',
          recommendedTargets: {
            scopes: ['workspace_sessions', 'plugin_bots'],
          },
        }),
        defineTool({
          name: 'add_bookmark',
          description: 'Save a new structured bookmark into isolated plugin storage.',
          inputSchema: {
            type: 'object',
            properties: {
              title: { type: 'string', minLength: 1, maxLength: 160 },
              note: { type: 'string', maxLength: 1000 },
              tag: { type: 'string', maxLength: 40 },
            },
            required: ['title'],
            additionalProperties: false,
          },
          tier: 'act',
          taintPolicy: 'strict_confirm',
          idempotent: true,
          recommendedTargets: {
            scopes: ['workspace_sessions', 'plugin_bots'],
          },
        }),
      ],
      prompts: [
        definePrompt({
          id: 'bookmarks-hint',
          channel: 'static_system',
          priority: 120,
          semanticTags: ['bookmarks'],
          tokenBudget: { maxTokens: 120, overflow: 'truncate' },
          recommendedTargets: {
            scopes: ['workspace_sessions', 'plugin_bots'],
          },
          template: {
            zh: '书签插件已启用：需要查阅或保存参考条目时，可调用 {{tool:list_bookmarks}} 与 {{tool:add_bookmark}}。',
            en: 'Bookmarks plugin active: use {{tool:list_bookmarks}} and {{tool:add_bookmark}} to inspect or record references.',
          },
        }),
      ],
    },
  },
  tools: {
    async list_bookmarks(args, ctx) {
      const items = await loadBookmarks(ctx)
      const tag = typeof args['tag'] === 'string' ? args['tag'].trim().toLowerCase() : ''
      const filtered = tag ? items.filter((b) => b.tag.toLowerCase() === tag) : items
      return { ok: true, count: filtered.length, items: filtered }
    },
    async add_bookmark(args, ctx) {
      const title = String(args['title'] ?? '').trim()
      if (!title) throw new Error('title is required')
      const note = String(args['note'] ?? '').trim()
      const tag = String(args['tag'] ?? 'general').trim() || 'general'
      const items = await loadBookmarks(ctx)
      const created: BookmarkRecord = {
        id: `bm_${items.length + 1}`,
        title,
        note,
        tag,
        createdAt: Date.now(),
      }
      const next = [...items, created]
      await saveBookmarks(ctx, next)
      return { ok: true, bookmark: created, count: next.length }
    },
  },
  routes: {
    'GET:bookmarks': async (_req, ctx) => {
      const items = await loadBookmarks(ctx)
      const tags = new Set(items.map((b) => b.tag))
      return { count: items.length, tagCount: tags.size, items }
    },
    'POST:bookmarks': async (req, ctx) => {
      const body = req.body ?? {}
      const title = String(body['title'] ?? '').trim()
      if (!title) throw new Error('title is required')
      const items = await loadBookmarks(ctx)
      const created: BookmarkRecord = {
        id: `bm_${items.length + 1}`,
        title,
        note: String(body['note'] ?? '').trim(),
        tag: String(body['tag'] ?? 'general').trim() || 'general',
        createdAt: Date.now(),
      }
      await saveBookmarks(ctx, [...items, created])
      return { ok: true, bookmark: created }
    },
  },
  capabilities: {
    'starter.bookmarks': {
      async listBookmarks(_payload, ctx) {
        return { items: await loadBookmarks(ctx) }
      },
    },
  },
  migration: {
    async export(_opts, ctx) {
      const items = await loadBookmarks(ctx)
      return {
        payload: { bookmarks: items },
        counts: { bookmarks: items.length },
      }
    },
    async import(input, ctx) {
      const incoming = Array.isArray(input.payload['bookmarks'])
        ? (input.payload['bookmarks'] as BookmarkRecord[])
        : []
      const existing = input.mode === 'replace' ? [] : await loadBookmarks(ctx)
      const existingIds = new Set(existing.map((b) => b.id))
      const merged = [...existing]
      let imported = 0
      let skipped = 0
      for (const item of incoming) {
        if (!item || typeof item.id !== 'string' || typeof item.title !== 'string') {
          skipped++
          continue
        }
        if (existingIds.has(item.id)) {
          skipped++
          continue
        }
        existingIds.add(item.id)
        merged.push(item)
        imported++
      }
      if (!input.dryRun) {
        await saveBookmarks(ctx, merged)
      }
      return {
        imported: { bookmarks: imported },
        skipped: { bookmarks: skipped },
      }
    },
    async fullResync(_opts, ctx) {
      const items = await loadBookmarks(ctx)
      return { ok: true, resynced: { bookmarks: items.length } }
    },
  },
})

export default starterBookmarksPlugin

if (isDirectMainModule(import.meta.url)) {
  runStdioSidecar(starterBookmarksPlugin)
}
