/**
 * Official Tier 0 Built-in Uninstallable Plugin #5: `anywhere.docs` (Vault Knowledge Base & Document Graph).
 *
 * Implements `design-final.md` §6.1, §4.3, ADR-1 & ADR-3:
 *  - Encapsulates all Vault document storage (`documents`, `changesets`, `document_revisions`, `changeset_docs`,
 *    `guide_receipts`, `document_changes`, `document_folders`, `document_redirects`, `document_assets`),
 *    HTTP `/api/v1/docs*`, `/api/v1/doc-access`, `/api/v1/search`, `/api/v1/docs-search` (auth-first `routeGate`),
 *    Vault full-text/pgvector search branch, Vault-backed Bot memory/docs (`doc_list`, `doc_read`, `doc_write`, `pack`),
 *    and Device-side `VaultReplica` lifecycle synchronization via `node.plugin.sync`.
 *  - When disabled or uninstalled:
 *      - All `/api/v1/docs*` routes return `401` if unauthenticated and `404 E_PLUGIN_DISABLED` if authenticated.
 *      - Bot memory (`memory_read` / `memory_write`) seamlessly falls back to permanent microkernel `bot_kv_memory`.
 *      - Projects with `codeWritePolicy === 'vault_only'` strictly clamp to `read_only` (NEVER widened).
 *      - Connected DeviceNodes receive `node.plugin.sync` `{ 'anywhere.docs': { enabled: false } }` so `VaultReplica`
 *        stops silently without error storms, and automatically resumes on re-enable.
 *      - `purge(tx)` deletes all 9 owned document tables in FK-safe order while preserving `projects`, `sessions`,
 *        `bots`, `bot_kv_memory`, `bot_handoffs`, and `work_links`.
 */
import { createHash } from 'node:crypto'
import { MAX_PLUGIN_MIGRATION_BYTES, ProtocolError } from '@anywhereai/protocol'
import { isHtmlDocPath, stripHtmlToText } from '@anywhereai/docs'
import type { Db, Tx } from '../../db/pool.ts'
import type { Hub } from '../../hub/hub.ts'
import type { Log } from '../../util/logger.ts'
import type { MarkdownVault } from '../../docs/vault.ts'
import type { DocAssetStore } from '../../docs/assets.ts'
import type { MemoryAtlasMaintainer } from '../../docs/memory.ts'
import type { DocEmbedder } from '../../docs/embeddings.ts'
import type { Tokenizer } from '../../docs/tokenize.ts'
import { commit, emitAll, lockPaths, type DocDeps } from '../../docs/commit.ts'
import { listFolders, notifyFolders } from '../../docs/folders.ts'
import { buildBotMemoryContext } from '../../docs/memory.ts'
import { isSealedPath } from '../../docs/paths.ts'
import { getDoc, listDocs, searchDocs } from '../../docs/query.ts'
import { timelineSink } from '../../docs/timeline.ts'
import { DocPath, MAX_BODY_CHARS, type DocEventSink } from '../../docs/types.ts'
import { validateDocBody } from '../../docs/validate.ts'
import { newId } from '../../util/ids.ts'
import {
  type BuiltinPluginRegistration,
  type PluginManifest,
} from '../../kernel/plugins/types.ts'

export const ANYWHERE_DOCS_PLUGIN_ID = 'anywhere.docs'

/** Official tools owned by `anywhere.docs` (removed when disabled; `memory_read`/`memory_write` stay in kernel fallback). */
export const ANYWHERE_DOCS_OFFICIAL_TOOLS = [
  'pack',
  'doc_list',
  'doc_read',
  'doc_write',
] as const

export const ANYWHERE_DOCS_MANIFEST: PluginManifest = {
  id: ANYWHERE_DOCS_PLUGIN_ID,
  slug: 'docs',
  version: '0.2.0',
  pluginApiVersion: '1.0',
  displayName: { zh: '文档库与知识图谱', en: 'Docs Vault & Knowledge Graph' },
  description: {
    zh: '以 Markdown 为事实来源的受控文档库、五层校验提交管线、目录树、Obsidian 导入与设备本地 Vault 镜像同步；停用后 Bot 记忆自动回退内核 KV 存储，vault_only 项目严格锁为只读。',
    en: 'Markdown-first Vault knowledge base, five-stage validated commit pipeline, folders, Obsidian import, and device VaultReplica sync. Disabling seamlessly falls back Bot memory to kernel bot_kv_memory and clamps vault_only projects to strict read_only.',
  },
  author: { name: 'AnywhereAI' },
  license: 'Apache-2.0',
  icon: 'file-text',
  distribution: {
    builtin: true,
    recommended: true,
    category: 'knowledge',
  },
  presentation: {
    tagline: {
      zh: '像 Notion 一样沉淀笔记与项目文档，让 AI 越用越懂你',
      en: 'Capture notes and project docs in clean Markdown so AI learns how you work',
    },
    overview: {
      zh: '你的所有项目文档、日记与个人偏好都以清晰的 Markdown 保存在本地与中枢，支持随时编辑、全局搜索和 AI 自动整理沉淀。停用后不会丢失数据，核心对话仍可正常使用。',
      en: 'All project docs, journals, and working preferences stay in clean Markdown across Hub and devices with instant search, version undo, and AI memory updates. Disabling never deletes data and keeps core chat fully working.',
    },
    accentColor: '#2563eb',
    highlights: [
      {
        title: { zh: '所见即所得文档库', en: 'Clean Markdown Vault' },
        description: { zh: '支持目录树、反向链接、全局秒搜与历史版本一键撤销', en: 'Folder trees, backlinks, instant full-text search, and one-click revision undo' },
      },
      {
        title: { zh: 'AI 长期记忆图谱', en: 'Durable AI Memory' },
        description: { zh: '自动沉淀你的工作偏好与关键决策，跨会话持续生效', en: 'Automatically remembers key decisions and preferences across sessions' },
      },
      {
        title: { zh: '兼容 Obsidian 生态', en: 'Obsidian Compatible' },
        description: { zh: '支持一键导入导出 Markdown 仓库，随时带走全部知识资产', en: 'Import or export standard Markdown vaults anytime with full portability' },
      },
    ],
    preview: {
      title: { zh: 'knowledge / 工作台指南', en: 'knowledge / Workspace Guide' },
      lines: [
        { zh: '## 核心亮点', en: '## Highlights' },
        { zh: '• 以 Markdown 为事实来源，支持设备本地镜像', en: '• Markdown-first source of truth with local device mirror' },
        { zh: '• AI 读写自动受控校验，历史变更随时回退', en: '• Validated AI edits with instant revision history' },
      ],
    },
  },
  dependencies: {
    recommended: ['anywhere.inbox', 'anywhere.reports'],
  },
  engines: {
    anywhereai: '>=0.2.0-0',
    protocolFeatures: ['plugins.v1', 'bot.templates.v1'],
  },
  runtime: {
    core: { kind: 'builtin-inproc' },
    deviceNode: { kind: 'builtin-inproc' },
    web: { tier: 'builtin-chunk' },
  },
  permissions: [
    'storage:blobs',
    'session:read',
    'ai:inject:bots',
    'routes:http',
  ],
  capabilities: {
    provides: [
      {
        id: 'docs.vault',
        version: '1.0.0',
        methods: ['list', 'get', 'commit', 'listFolders'],
        extensionHooks: ['docs.embedBlock'],
      },
      {
        id: 'docs.search',
        version: '1.0.0',
        methods: ['search'],
      },
      {
        id: 'storage.bot_memory',
        version: '1.0.0',
        overridesCoreSlot: 'storage.bot_memory',
        methods: ['readContext'],
      },
      {
        id: 'home.layout_source',
        version: '1.0.0',
        overridesCoreSlot: 'home.layout_source',
        methods: ['getLayout'],
      },
    ],
  },
  migration: {
    schemaVersion: 1,
    export: 'docs.export',
    import: 'docs.import',
    fullResyncMethod: 'docs.fullResync',
  },
  contributes: {
    ui: {
      navItems: [
        {
          id: 'docs',
          label: { zh: '文档', en: 'Docs' },
          icon: 'file-text',
          route: 'docs',
          officialRouteAlias: 'docs',
          placement: 'primary',
          order: 40,
        },
      ],
      settingsSections: [
        {
          id: 'home',
          group: 'app',
          title: { zh: '首页布局文档', en: 'Home Layout' },
          icon: 'layout-grid',
          mode: 'custom-view',
        },
        {
          id: 'data',
          group: 'app',
          title: { zh: '文档库与隐私区', en: 'Vault & Privacy' },
          icon: 'file-text',
          mode: 'custom-view',
        },
      ],
      settingsWorkbench: {
        defaultPageId: 'vault',
        pages: [
          {
            id: 'vault',
            title: { zh: '文档库与保护区', en: 'Vault & Privacy Zones' },
            subtitle: { zh: '管理本地文档副本位置、三区权限与 Obsidian 导入', en: 'Manage Vault mirror location, document zones, and Obsidian import' },
            icon: 'file-text',
            order: 10,
            mode: 'builtin-view',
            builtinViewKey: 'docs-vault',
          },
          {
            id: 'home-layout',
            title: { zh: '首页布局与模板包', en: 'Home Layout & Packs' },
            subtitle: { zh: '定制首页卡片排布、切换启动包与指南恢复', en: 'Customize home cards, starter packs, and guide documents' },
            icon: 'layout-grid',
            order: 20,
            mode: 'builtin-view',
            builtinViewKey: 'docs-home',
          },
        ],
      },
    },
    tools: [
      {
        name: 'pack',
        officialAlias: 'pack',
        description: 'Manage Vault starter packs (list, diff, or atomic reset).',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'diff', 'reset'] },
            pack: { type: 'string' },
            scope: { type: 'string', enum: ['home', 'guides', 'missing', 'all-pack-docs'] },
            confirm: { type: 'boolean' },
            lang: { type: 'string', enum: ['zh', 'en'] },
          },
          required: ['action'],
        },
        tier: 'act',
        taintPolicy: 'strict_confirm',
        executor: { kind: 'core_handler', method: 'pack' },
        recommendedTargets: { scopes: ['steward_bots'] },
      },
      {
        name: 'doc_list',
        officialAlias: 'doc_list',
        description: 'List or search Agent-visible Markdown documents in the Vault.',
        inputSchema: {
          type: 'object',
          properties: {
            prefix: { type: 'string' },
            q: { type: 'string' },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
        tier: 'read',
        stewardControlPlane: true,
        executor: { kind: 'core_handler', method: 'doc_list' },
        recommendedTargets: { scopes: ['steward_bots', 'plugin_bots'] },
      },
      {
        name: 'doc_read',
        officialAlias: 'doc_read',
        description: 'Read one Agent-visible Vault document by path.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
          },
          required: ['path'],
        },
        tier: 'read',
        stewardControlPlane: true,
        executor: { kind: 'core_handler', method: 'doc_read' },
        recommendedTargets: { scopes: ['steward_bots', 'plugin_bots'] },
      },
      {
        name: 'doc_write',
        officialAlias: 'doc_write',
        description: 'Commit validated Markdown document writes to the Vault.',
        inputSchema: {
          type: 'object',
          properties: {
            writes: { type: 'array', minItems: 1, maxItems: 10 },
            lang: { type: 'string', enum: ['zh', 'en'] },
            description: { type: 'string' },
          },
          required: ['writes'],
        },
        tier: 'act',
        taintPolicy: 'strict_confirm',
        executor: { kind: 'core_handler', method: 'doc_write' },
        recommendedTargets: { scopes: ['steward_bots', 'plugin_bots'] },
      },
    ],
    prompts: [
      {
        id: 'docs-memory-rule',
        channel: 'static_system',
        slot: 'memory_rule',
        priority: 40,
        semanticTags: ['docs', 'vault', 'memory'],
        tokenBudget: { maxTokens: 240, overflow: 'truncate' },
        recommendedTargets: {
          scopes: ['steward_bots', 'plugin_bots'],
        },
        template: {
          zh: '文档库插件已启用：维护长期记忆与受控文档请通过 `anywhere-memory` MCP（`memory_read` / `memory_write` / `doc_list` / `doc_read` / `doc_write`）或 Vault 受控路径读写，遵守 `AGENTS.md` 指南与分区隔离规则。',
          en: 'Docs vault plugin active: manage durable memory and controlled documents via `anywhere-memory` MCP (`memory_read`, `memory_write`, `doc_list`, `doc_read`, `doc_write`) or Vault paths, respecting `AGENTS.md` guides and sealed/private zones.',
        },
      },
    ],
  },
}

interface ExportedDocRecord {
  path: string
  body: string
  lang: 'zh' | 'en'
  agentAccess: 'open' | 'read' | 'none'
  revision: number
  updatedAt: number
}

interface ExportedFolderRecord {
  path: string
  createdAt: number
}

interface ExportedRedirectRecord {
  oldPath: string
  newPath: string
  createdAt: number
}

export async function purgeAnywhereDocsTables(tx: Tx): Promise<void> {
  // Strictly FK-safe deletion order; NEVER swallow SQL errors inside Postgres tx (prevents PG 25P02).
  await tx.query(`DELETE FROM document_assets`)
  await tx.query(`DELETE FROM document_redirects`)
  await tx.query(`DELETE FROM document_folders`)
  await tx.query(`DELETE FROM guide_receipts`)
  await tx.query(`DELETE FROM document_changes`)
  await tx.query(`DELETE FROM changeset_docs`)
  await tx.query(`DELETE FROM document_revisions`)
  await tx.query(`UPDATE changesets SET reverts_id = NULL WHERE reverts_id IS NOT NULL`)
  await tx.query(`DELETE FROM changesets`)
  await tx.query(`DELETE FROM documents`)
}

export function createAnywhereDocsPlugin(deps: {
  db: Db
  hub: Hub
  log: Log
  vault?: MarkdownVault | undefined
  docAssets?: DocAssetStore | undefined
  memoryAtlas?: MemoryAtlasMaintainer | undefined
  docEmbedder?: DocEmbedder | undefined
  tokenize?: Tokenizer | undefined
  emit?: DocEventSink | undefined
  isCoreStarted?: () => boolean
  now?: () => number
}): BuiltinPluginRegistration {
  const { db, hub, log, vault, docAssets, memoryAtlas, docEmbedder, tokenize, emit } = deps
  const nowFn = deps.now ?? Date.now

  const docDeps = (): DocDeps => ({
    db,
    log,
    emit: emit ?? timelineSink(hub.store),
    ...(tokenize ? { tokenize } : {}),
    now: nowFn,
  })

  const syncVaultReplicaToDevices = async (enabled: boolean): Promise<number> => {
    const online = [...hub.onlineDevices]
    let synced = 0
    await Promise.all(
      online.map(async (devId) => {
        try {
          await hub.callDevice(devId, 'node.plugin.sync', {
            plugins: {
              [ANYWHERE_DOCS_PLUGIN_ID]: { enabled, version: ANYWHERE_DOCS_MANIFEST.version },
            },
          })
          synced++
        } catch {
          // Older devices without `node.plugin.sync` gracefully rely on 404 E_PLUGIN_DISABLED handling in VaultReplica.
        }
      }),
    )
    return synced
  }

  return {
    trustTier: 'official',
    manifest: ANYWHERE_DOCS_MANIFEST,
    capabilityHandlers: {
      'docs.vault': {
        async list(payload, ctx) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as { prefix?: string; limit?: number }
          const excludeSealed = ctx.callerActor !== 'kernel'
          return listDocs(db, {
            ...(typeof p.prefix === 'string' ? { prefix: p.prefix } : {}),
            limit: typeof p.limit === 'number' ? Math.max(1, Math.min(p.limit, 200)) : 50,
            excludeSealed,
          })
        },
        async get(payload, ctx) {
          const rawPath = (payload as { path?: unknown } | null)?.path
          if (typeof rawPath !== 'string' || !rawPath.trim()) {
            throw new ProtocolError('E_VALIDATION', 'path is required')
          }
          const parsed = DocPath.safeParse(rawPath.trim())
          if (!parsed.success) throw new ProtocolError('E_VALIDATION', 'invalid doc path')
          const excludeSealed = ctx.callerActor !== 'kernel'
          if (excludeSealed && isSealedPath(parsed.data)) return { doc: null }
          const doc = await getDoc(db, parsed.data)
          if (!doc) return { doc: null }
          if (excludeSealed && (doc.agent_access === 'none' || isSealedPath(doc.path))) return { doc: null }
          return { doc }
        },
        async commit(payload, ctx) {
          if (ctx.sessionPrivacy === 'sensitive' && ctx.callerActor !== 'kernel') {
            throw new ProtocolError('E_FORBIDDEN', 'non-kernel docs.vault.commit blocked in sensitive session')
          }
          const p = (payload && typeof payload === 'object' ? payload : {}) as {
            session?: string
            lang?: 'zh' | 'en'
            description?: string
            writes?: Array<{ path: string; body: string; base_revision?: number }>
            deletes?: Array<{ path: string; base_revision?: number }>
          }
          if (!Array.isArray(p.writes) && !Array.isArray(p.deletes)) {
            throw new ProtocolError('E_VALIDATION', 'writes or deletes array is required')
          }
          const isKernel = ctx.callerActor === 'kernel'
          return commit(
            {
              session: typeof p.session === 'string' && p.session.trim() ? p.session.trim() : ctx.callerActor,
              source: isKernel ? 'human' : 'agent',
              lang: p.lang === 'en' ? 'en' : 'zh',
              description: typeof p.description === 'string' ? p.description.slice(0, 500) : `capability:${ctx.callerActor}`,
              writes: Array.isArray(p.writes) ? p.writes : [],
              deletes: Array.isArray(p.deletes) ? p.deletes : [],
              docScope: [],
            },
            docDeps(),
            { writer: isKernel ? { role: 'human' } : { role: 'device_agent' } },
          )
        },
        async listFolders(_payload, ctx) {
          return { folders: await listFolders(db, { excludeSealed: ctx.callerActor !== 'kernel' }) }
        },
      },
      'docs.search': {
        async search(payload, ctx) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as { q?: string; prefix?: string; limit?: number }
          if (typeof p.q !== 'string' || !p.q.trim()) {
            throw new ProtocolError('E_VALIDATION', 'q is required')
          }
          return searchDocs(db, p.q.trim(), {
            ...(typeof p.prefix === 'string' ? { prefix: p.prefix } : {}),
            limit: typeof p.limit === 'number' ? Math.max(1, Math.min(p.limit, 100)) : 20,
            tokenize,
            excludeSealed: ctx.callerActor !== 'kernel',
          })
        },
      },
      'storage.bot_memory': {
        async readContext(payload) {
          const p = (payload && typeof payload === 'object' ? payload : {}) as { botId?: string; includeActiveProjects?: boolean }
          if (typeof p.botId !== 'string' || !p.botId.trim()) {
            throw new ProtocolError('E_VALIDATION', 'botId is required')
          }
          return buildBotMemoryContext(db, {
            botId: p.botId.trim(),
            includeActiveProjects: p.includeActiveProjects !== false,
          })
        },
      },
      'home.layout_source': {
        async getLayout(payload) {
          const mobile = Boolean((payload as { mobile?: unknown } | null)?.mobile)
          const path = mobile ? 'system/home.mobile' : 'system/home'
          const doc = await getDoc(db, path)
          return { path, doc: doc ? { path: doc.path, revision: doc.revision, body: doc.body, updatedAt: doc.updated_at } : null }
        },
      },
    },
    migrationHandlers: {
      async export({ includeSensitive }) {
        const whereSql = includeSensitive
          ? ''
          : `WHERE agent_access <> 'none' AND lower(path) <> 'sealed' AND lower(path) NOT LIKE 'sealed/%'`
        // Pre-export SQL byte-size check to fail fast before materializing a massive Vault into RAM.
        const sizeRow = (await db.query<{ total_bytes: string }>(
          `SELECT COALESCE(SUM(octet_length(body) + octet_length(path) + 128), 0)::text AS total_bytes FROM documents ${whereSql}`,
        )).rows[0]
        const estimatedBytes = Number(sizeRow?.total_bytes ?? 0)
        if (estimatedBytes > MAX_PLUGIN_MIGRATION_BYTES) {
          throw new ProtocolError(
            'E_PAYLOAD_TOO_LARGE',
            `anywhere.docs export exceeds ${MAX_PLUGIN_MIGRATION_BYTES} byte cap (estimated ${estimatedBytes} bytes)`,
            { estimatedBytes, maxBytes: MAX_PLUGIN_MIGRATION_BYTES },
          )
        }
        const docRows = (await db.query<{
          path: string
          body: string
          lang: 'zh' | 'en'
          agent_access: 'open' | 'read' | 'none'
          revision: number
          updated_at: string | number
        }>(
          `SELECT path, body, lang, agent_access, revision, updated_at
             FROM documents
             ${whereSql}
            ORDER BY path COLLATE "C"`,
        )).rows
        const folderWhere = includeSensitive
          ? ''
          : `WHERE lower(path) <> 'sealed' AND lower(path) NOT LIKE 'sealed/%'`
        const folderRows = (await db.query<{ path: string; created_at: string | number }>(
          `SELECT path, created_at FROM document_folders ${folderWhere} ORDER BY path COLLATE "C"`,
        )).rows
        const redirectWhere = includeSensitive
          ? ''
          : `WHERE lower(old_path) <> 'sealed' AND lower(old_path) NOT LIKE 'sealed/%' AND lower(new_path) <> 'sealed' AND lower(new_path) NOT LIKE 'sealed/%'`
        const redirectRows = (await db.query<{ old_path: string; new_path: string; created_at: string | number }>(
          `SELECT old_path, new_path, created_at FROM document_redirects ${redirectWhere} ORDER BY old_path COLLATE "C"`,
        )).rows

        const documents: ExportedDocRecord[] = docRows.map((r) => ({
          path: r.path,
          body: r.body,
          lang: r.lang === 'en' ? 'en' : 'zh',
          agentAccess: r.agent_access === 'none' || r.agent_access === 'read' ? r.agent_access : 'open',
          revision: Number(r.revision),
          updatedAt: Number(r.updated_at),
        }))
        const folders: ExportedFolderRecord[] = folderRows.map((r) => ({
          path: r.path,
          createdAt: Number(r.created_at),
        }))
        const redirects: ExportedRedirectRecord[] = redirectRows.map((r) => ({
          oldPath: r.old_path,
          newPath: r.new_path,
          createdAt: Number(r.created_at),
        }))
        return {
          payload: { documents, folders, redirects },
          counts: {
            documents: documents.length,
            folders: folders.length,
            redirects: redirects.length,
          },
        }
      },
      async import({ mode, allowSensitive, dryRun, payload, tx }) {
        const safeBigInt = (v: unknown, fallback: number): number => {
          const n = Number(v)
          return Number.isFinite(n) && Number.isSafeInteger(Math.trunc(n)) && Math.trunc(n) >= 0 ? Math.trunc(n) : fallback
        }
        const rawDocs = Array.isArray(payload['documents']) ? payload['documents'] : []
        const rawFolders = Array.isArray(payload['folders']) ? payload['folders'] : []
        const rawRedirects = Array.isArray(payload['redirects']) ? payload['redirects'] : []

        // Deduplicate paths (last wins) and validate body against NUL/XSS/HTML-in-system rules.
        const docsByPath = new Map<string, ExportedDocRecord>()
        let skippedSensitiveDocs = 0
        for (const item of rawDocs) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new ProtocolError('E_VALIDATION', 'invalid document entry in migration bundle')
          }
          const rec = item as Record<string, unknown>
          const pathRes = DocPath.safeParse(rec['path'])
          if (!pathRes.success) {
            throw new ProtocolError('E_VALIDATION', `invalid document path in migration bundle: ${String(rec['path'] ?? '')}`)
          }
          const body = typeof rec['body'] === 'string' ? rec['body'] : ''
          if (body.includes('\u0000')) {
            throw new ProtocolError('E_VALIDATION', `document "${pathRes.data}" contains NUL byte`)
          }
          if (body.length > MAX_BODY_CHARS) {
            throw new ProtocolError('E_VALIDATION', `document "${pathRes.data}" exceeds MAX_BODY_CHARS`)
          }
          const lang: 'zh' | 'en' = rec['lang'] === 'en' ? 'en' : 'zh'
          const bodyIssues = validateDocBody(pathRes.data, body, { source: 'human' })
          const blockingIssue = bodyIssues.find((iss) =>
            iss.code === 'E_HTML_INJECTION'
            || iss.code === 'E_CORE_LOCKED'
            || iss.code === 'E_BODY_INVALID'
            || iss.code === 'E_TREE_DEPTH',
          )
          if (blockingIssue) {
            throw new ProtocolError('E_VALIDATION', `document "${pathRes.data}" failed safety check (${blockingIssue.code} at line ${blockingIssue.line}): ${blockingIssue.fix}`)
          }
          const rawAccess = rec['agentAccess']
          const agentAccess: 'open' | 'read' | 'none' =
            rawAccess === 'none' || rawAccess === 'read' ? rawAccess : 'open'
          const sealed = isSealedPath(pathRes.data) || agentAccess === 'none'
          if (sealed && !allowSensitive) {
            skippedSensitiveDocs++
            continue
          }
          const revision = Number.isSafeInteger(Number(rec['revision'])) && Number(rec['revision']) >= 1 && Number(rec['revision']) <= 2_147_483_647
            ? Number(rec['revision'])
            : 1
          const updatedAt = safeBigInt(rec['updatedAt'], nowFn())
          docsByPath.set(pathRes.data, {
            path: pathRes.data,
            body,
            lang,
            agentAccess: isSealedPath(pathRes.data) ? 'none' : agentAccess,
            revision,
            updatedAt,
          })
        }
        const parsedDocs = [...docsByPath.values()]

        const foldersByPath = new Map<string, ExportedFolderRecord>()
        for (const item of rawFolders) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue
          const rec = item as Record<string, unknown>
          const pathRes = DocPath.safeParse(rec['path'])
          if (!pathRes.success) {
            throw new ProtocolError('E_VALIDATION', `invalid folder path in migration bundle: ${String(rec['path'] ?? '')}`)
          }
          if (isSealedPath(pathRes.data) && !allowSensitive) continue
          foldersByPath.set(pathRes.data, {
            path: pathRes.data,
            createdAt: safeBigInt(rec['createdAt'], nowFn()),
          })
        }
        const parsedFolders = [...foldersByPath.values()]

        const redirectsByOld = new Map<string, ExportedRedirectRecord>()
        for (const item of rawRedirects) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue
          const rec = item as Record<string, unknown>
          const oldRes = DocPath.safeParse(rec['oldPath'])
          const newRes = DocPath.safeParse(rec['newPath'])
          if (!oldRes.success || !newRes.success || oldRes.data === newRes.data) continue
          if ((isSealedPath(oldRes.data) || isSealedPath(newRes.data)) && !allowSensitive) continue
          redirectsByOld.set(oldRes.data, {
            oldPath: oldRes.data,
            newPath: newRes.data,
            createdAt: safeBigInt(rec['createdAt'], nowFn()),
          })
        }
        // Reject multi-hop redirect cycles (`a -> b -> a`)
        for (const start of redirectsByOld.keys()) {
          const seen = new Set<string>([start])
          let cur: string | undefined = redirectsByOld.get(start)?.newPath
          while (cur) {
            if (seen.has(cur)) {
              throw new ProtocolError('E_VALIDATION', `redirect cycle detected involving "${start}"`)
            }
            seen.add(cur)
            cur = redirectsByOld.get(cur)?.newPath
          }
        }
        const parsedRedirects = [...redirectsByOld.values()]

        if (dryRun) {
          return {
            imported: {
              documents: parsedDocs.length,
              folders: parsedFolders.length,
              redirects: parsedRedirects.length,
            },
            ...(skippedSensitiveDocs > 0 ? { skipped: { sensitiveDocuments: skippedSensitiveDocs } } : {}),
          }
        }

        // Acquire canonical advisory lock order BEFORE mutating `documents` (prevents deadlock with `commit`/`move`/`revert`).
        const lockTargets = [
          ...parsedDocs.map((d) => d.path),
          ...parsedFolders.map((f) => f.path),
          ...parsedRedirects.flatMap((r) => [r.oldPath, r.newPath]),
        ]
        await lockPaths(tx, lockTargets.length > 0 ? lockTargets : ['__migration_replace__'])

        if (mode === 'replace') {
          await purgeAnywhereDocsTables(tx)
        }

        const now = nowFn()
        const needsChangeset = parsedDocs.length > 0 || parsedFolders.length > 0 || parsedRedirects.length > 0
        const changesetId = needsChangeset ? newId('cs') : null
        if (changesetId) {
          await tx.query(
            `INSERT INTO changesets (id, session, source, description, created_at)
             VALUES ($1, 'plugin-migration', 'human', 'anywhere.docs migration import', $2)`,
            [changesetId, now],
          )
        }

        for (const folder of parsedFolders) {
          await tx.query(
            `INSERT INTO document_folders (path, created_at, updated_at)
             VALUES ($1, $2, $2)
             ON CONFLICT (path) DO NOTHING`,
            [folder.path, folder.createdAt],
          )
        }

        let importedDocs = 0
        let skippedProtectedDocs = 0
        const emittedRevs: Array<{ path: string; revision: number; change: 'create' | 'update' }> = []
        for (const d of parsedDocs) {
          const existing = (await tx.query<{ revision: number; body: string; lang: string; agent_access: string }>(
            `SELECT revision, body, lang, agent_access FROM documents WHERE path = $1 LIMIT 1`,
            [d.path],
          )).rows[0]
          // Prevent privacy downgrade on merge when `!allowSensitive`
          if (existing && existing.agent_access === 'none' && !allowSensitive) {
            skippedProtectedDocs++
            continue
          }
          // Strict idempotency on merge: skip unchanged documents so re-importing never inflates revisions or triggers churn.
          if (existing && existing.body === d.body && existing.lang === d.lang && existing.agent_access === d.agentAccess) {
            importedDocs++
            continue
          }
          const maxRevRow = (await tx.query<{ max_rev: number | null }>(
            `SELECT MAX(revision)::int AS max_rev FROM document_revisions WHERE path = $1`,
            [d.path],
          )).rows[0]
          const prevDocRev = existing ? Number(existing.revision) : null
          const maxKnownRev = Math.max(prevDocRev ?? 0, Number(maxRevRow?.max_rev ?? 0))
          const nextRev = maxKnownRev > 0 ? Math.max(maxKnownRev + 1, d.revision) : d.revision
          const changeType: 'create' | 'update' = existing ? 'update' : 'create'

          const ftsSource = isHtmlDocPath(d.path) ? stripHtmlToText(d.body) : d.body
          const tokenized = tokenize ? tokenize(ftsSource) : ''
          const bodyHash = createHash('sha256').update(d.body, 'utf8').digest('hex')

          await tx.query(
            `INSERT INTO documents (path, session, lang, revision, body, body_hash, fts_tokens, created_at, updated_at, agent_access)
             VALUES ($1, 'plugin-migration', $2, $3, $4, $5, $6, $7, $7, $8)
             ON CONFLICT (path) DO UPDATE
               SET session = EXCLUDED.session,
                   lang = EXCLUDED.lang,
                   revision = EXCLUDED.revision,
                   body = EXCLUDED.body,
                   body_hash = EXCLUDED.body_hash,
                   fts_tokens = EXCLUDED.fts_tokens,
                   updated_at = EXCLUDED.updated_at,
                   agent_access = EXCLUDED.agent_access`,
            [d.path, d.lang, nextRev, d.body, bodyHash, tokenized, d.updatedAt, d.agentAccess],
          )
          if (changesetId) {
            let safePrevRev: number | null = null
            if (prevDocRev !== null) {
              const hasPrevRow = await tx.query(
                `SELECT 1 FROM document_revisions WHERE path = $1 AND revision = $2 LIMIT 1`,
                [d.path, prevDocRev],
              )
              if ((hasPrevRow.rowCount ?? 0) > 0) safePrevRev = prevDocRev
            }
            await tx.query(
              `INSERT INTO document_revisions (path, session, lang, revision, body, body_hash, prev_revision, change_type, changeset_id, created_at, agent_access)
               VALUES ($1, 'plugin-migration', $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
              [d.path, d.lang, nextRev, d.body, bodyHash, safePrevRev, changeType, changesetId, now, d.agentAccess],
            )
            await tx.query(
              `INSERT INTO changeset_docs (changeset_id, path, prev_body, next_body, prev_rev, next_rev, packed, prev_agent_access)
               VALUES ($1, $2, $3, NULL, $4, $5, true, $6)
               ON CONFLICT (changeset_id, path) DO UPDATE
                 SET next_rev = EXCLUDED.next_rev`,
              [changesetId, d.path, existing?.body ?? null, safePrevRev, nextRev, existing?.agent_access ?? null],
            )
          }
          emittedRevs.push({ path: d.path, revision: nextRev, change: changeType })
          importedDocs++
        }

        for (const r of parsedRedirects) {
          await tx.query(
            `INSERT INTO document_redirects (old_path, new_path, changeset_id, created_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (old_path) DO UPDATE SET new_path = EXCLUDED.new_path, changeset_id = EXCLUDED.changeset_id`,
            [r.oldPath, r.newPath, changesetId!, r.createdAt],
          )
        }

        const totalSkipped = skippedSensitiveDocs + skippedProtectedDocs
        return {
          imported: {
            documents: importedDocs,
            folders: parsedFolders.length,
            redirects: parsedRedirects.length,
          },
          ...(totalSkipped > 0 ? { skipped: { sensitiveDocuments: totalSkipped } } : {}),
          postCommit: async () => {
            if (changesetId && emittedRevs.length > 0) {
              await emitAll(docDeps(), 'plugin-migration', 'plugin-migration', changesetId, emittedRevs)
              docEmbedder?.enqueue(emittedRevs.map((r) => r.path))
            }
            if (parsedFolders.length > 0 || mode === 'replace') {
              const allFolders = await listFolders(db)
              await notifyFolders(db, allFolders)
            }
          },
        }
      },
      async fullResync() {
        const syncedDevices = await syncVaultReplicaToDevices(hub.plugins.isEnabled(ANYWHERE_DOCS_PLUGIN_ID))
        return { ok: true, resynced: { devicesNotified: syncedDevices } }
      },
    },
    async onBeforeDisable() {
      docEmbedder?.stop()
      await memoryAtlas?.stop().catch(() => undefined)
      await vault?.stop().catch(() => undefined)
    },
    async onDisable() {
      // Nothing destructive inside DB tx; preserve projects, sessions, bots, bot_kv_memory, bot_handoffs.
    },
    async onAfterDisable() {
      hub.botOrg?.invalidateCache()
      await syncVaultReplicaToDevices(false)
      // Recompute hydrated bot runtimes on next session open so `vault_only -> read_only` and KV memory apply cleanly.
      const bots = await hub.botRegistry?.listBots({ includeDeleted: false }).catch(() => []) ?? []
      for (const b of bots) {
        hub.clearHydratedBotSessionsForBot(b.id)
      }
    },
    async onEnable() {
      // Transactional enable hook
    },
    async onAfterEnable() {
      hub.botOrg?.invalidateCache()
      if (deps.isCoreStarted && !deps.isCoreStarted()) return
      if (vault) await vault.start().catch(() => undefined)
      if (memoryAtlas) await memoryAtlas.start().catch(() => undefined)
      docEmbedder?.start()
      await syncVaultReplicaToDevices(true)
      const bots = await hub.botRegistry?.listBots({ includeDeleted: false }).catch(() => []) ?? []
      for (const b of bots) {
        hub.clearHydratedBotSessionsForBot(b.id)
      }
    },
    async purge(tx: Tx) {
      await purgeAnywhereDocsTables(tx)
    },
    async onAfterPurge() {
      await docAssets?.purgeAllBlobs()
    },
  }
}
