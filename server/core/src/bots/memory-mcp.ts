/**
 * Per-Bot Memory & Vault Document MCP Server (`POST /api/v1/bots/:agentId/mcp`, `anywhere-memory`). Own work.
 *
 * Gives non-DSH isolated Bot executors (`claude`, `codex`) native MCP access to Bot long-term memory
 * (`bots/<id>/memory` + shared `memory`) and controlled Vault documents WITHOUT local disk exposure,
 * WITHOUT host shell access, and WITHOUT weakening any Batch 1 security gate:
 *   - Gate 1: Authenticated strictly via the Bot's own revocable bearer token (`botScopedAuth`), never Chief's token.
 *   - Gate 2: `isSealedPath` + `AGENT_VISIBLE_DOC_SQL` (`agent_access !== 'none'`) enforced on every read/list/search;
 *             `sealed/` and `agent_access='none'` docs return uniform `E_DOC_NOT_FOUND` with zero leakage.
 *   - Gate 3: Zero host filesystem or credential exposure.
 *   - Gate 4: Every write runs through Core's single `commit()` pipeline with exact `DocWriter` scope
 *             (`bots/org` locked to Chief & Human, `monitor` strictly read-only, `project_scoped` / `self_only` /
 *             `journal_and_self` enforced, `E_AGENT_TODO_DONE` & `E_GUIDE_UNREAD` & `E_HTML_INJECTION` enforced).
 */
import { z } from 'zod'
import { CHIEF_BOT_ID } from '@anywhereai/protocol'
import { isGuidePath } from '@anywhereai/docs'
import {
  BOT_MEMORY_ALL_TOOLS,
  BOT_MEMORY_KV_ALL_TOOLS,
  BOT_MEMORY_KV_READ_TOOLS,
  BOT_MEMORY_READ_TOOLS,
  ProtocolError,
  resolveBotTier,
  type BotKind,
  type BotRegistryRecord,
} from '@anywhereai/protocol'
import { evaluateBotWritePrivacyAndTaint, isBotVaultPathReadable, resolveEffectiveBotPolicy } from './policy.ts'
import { evaluateCoreToolUnderTaint } from '../kernel/taint.ts'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { Hub } from '../hub/hub.ts'
import { SHARED_KV_MEMORY_BOT_ID, type BotKvPrivacy } from '../kernel/bot-kv-memory.ts'
import { commit, type DocDeps } from '../docs/commit.ts'
import { markGuideRead } from '../docs/guides.ts'
import { buildBotMemoryContext } from '../docs/memory.ts'
import { getDoc, listDocs, searchDocs } from '../docs/query.ts'
import { isSealedPath } from '../docs/paths.ts'
import { DocPath, Lang, MAX_BODY_CHARS } from '../docs/types.ts'
import { timelineSink } from '../docs/timeline.ts'
import { MCP_VERSIONS } from '../chief/mcp.ts'
import type { BotRegistryService } from './registry.ts'

const Req = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().min(1).max(100),
  params: z.unknown().optional(),
})

type Resp = {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

const err = (id: string | number | null, code: number, message: string, data?: unknown): Resp => ({
  jsonrpc: '2.0',
  id,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
})

const toToolResult = (payload: Record<string, unknown>, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(payload) }],
  structuredContent: payload,
  isError,
})

/** Exact expected memory/doc MCP tool names for a given Bot kind (adapts cleanly when `anywhere.docs` is disabled). */
export function expectedMemoryToolsForKind(kind: BotKind, opts: { docsEnabled?: boolean } = {}): readonly string[] {
  if (opts.docsEnabled === false) {
    return kind === 'monitor' ? BOT_MEMORY_KV_READ_TOOLS : BOT_MEMORY_KV_ALL_TOOLS
  }
  return kind === 'monitor' ? BOT_MEMORY_READ_TOOLS : BOT_MEMORY_ALL_TOOLS
}

const KV_TOOL_DEFINITIONS: Record<string, { name: string; description: string; inputSchema: Record<string, unknown> }> = {
  memory_read: {
    name: 'memory_read',
    description: 'Read this Bot\'s durable KV long-term memory entries (scoped by bot_id, project_id, and privacy) plus shared non-sensitive memory.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', maxLength: 160 },
        prefix: { type: 'string', maxLength: 160 },
        q: { type: 'string', maxLength: 200 },
      },
      additionalProperties: false,
    },
  },
  memory_write: {
    name: 'memory_write',
    description: 'Write, append, or delete an entry in this Bot\'s durable KV long-term memory (scoped by bot_id and project_id). Only Chief may pass target="shared".',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', maxLength: 160, description: 'Memory entry key (defaults to "default")' },
        mode: { type: 'string', enum: ['replace', 'append', 'delete'], description: 'replace (default when body given), append (appends entry), or delete' },
        body: { type: 'string', description: 'Full text value when mode="replace"' },
        entry: { type: 'string', description: 'Bullet/paragraph to append when mode="append"' },
        target: { type: 'string', enum: ['self', 'shared'], description: 'self (default) or shared (Chief only)' },
        privacy: { type: 'string', enum: ['normal', 'private'], description: 'Entry privacy boundary (default "normal")' },
        description: { type: 'string', description: 'Optional audit note' },
      },
      additionalProperties: false,
    },
  },
}

const TOOL_DEFINITIONS: Record<string, { name: string; description: string; inputSchema: Record<string, unknown> }> = {
  memory_read: {
    name: 'memory_read',
    description: 'Read this Bot\'s own long-term memory (bots/<self>/memory), shared root memory, and combined memory context. Sealed/hidden documents are strictly excluded.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  memory_write: {
    name: 'memory_write',
    description: 'Write or append to this Bot\'s own long-term memory (bots/<self>/memory) through AnywhereAI\'s validated commit pipeline. Use mode="append" with entry to append safely, or mode="replace" with full Markdown body (including YAML frontmatter). Only Chief may pass target="shared".',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['replace', 'append'], description: 'replace (default when body is given) or append (appends entry to existing memory preserving frontmatter)' },
        body: { type: 'string', description: 'Full Markdown document body (with YAML frontmatter) when mode="replace"' },
        entry: { type: 'string', description: 'Markdown bullet/paragraph to append when mode="append"' },
        base_revision: { type: 'integer', minimum: 0, description: 'Optional optimistic concurrency base revision from memory_read' },
        target: { type: 'string', enum: ['self', 'shared'], description: 'self (default, own memory) or shared (root memory, Chief only)' },
        lang: { type: 'string', enum: ['zh', 'en'] },
        description: { type: 'string', description: 'Short audit description of this memory update' },
      },
      additionalProperties: false,
    },
  },
  doc_list: {
    name: 'doc_list',
    description: 'List or search Agent-visible Markdown documents in the Vault. Sealed and agent_access="none" documents are strictly hidden.',
    inputSchema: {
      type: 'object',
      properties: {
        prefix: { type: 'string', description: 'Optional path prefix filter (e.g. "bots/", "projects/", "knowledge/")' },
        q: { type: 'string', description: 'Optional search query string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  doc_read: {
    name: 'doc_read',
    description: 'Read one Agent-visible Vault document by path (without .md). Automatically records AGENTS.md guide read receipts for subsequent validated writes.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Vault relative path (e.g. "AGENTS.md", "bots/AGENTS.md", "bots/<id>/memory")' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  doc_write: {
    name: 'doc_write',
    description: 'Commit one or more Markdown document writes within this Bot\'s authorized Vault write scope. Strictly enforces AGENTS.md guides, bots/org Chief-only lock, per-Bot path boundaries, and todo review_request rules.',
    inputSchema: {
      type: 'object',
      properties: {
        writes: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              body: { type: 'string' },
              base_revision: { type: 'integer', minimum: 0 },
            },
            required: ['path', 'body'],
            additionalProperties: false,
          },
        },
        lang: { type: 'string', enum: ['zh', 'en'] },
        description: { type: 'string' },
      },
      required: ['writes'],
      additionalProperties: false,
    },
  },
}

const MemoryReadArgs = z.object({
  key: z.string().min(1).max(160).optional(),
  prefix: z.string().min(1).max(160).optional(),
  q: z.string().min(1).max(200).optional(),
}).strict()

const MemoryWriteArgs = z.object({
  key: z.string().min(1).max(160).optional(),
  mode: z.enum(['replace', 'append', 'delete']).optional(),
  body: z.string().max(MAX_BODY_CHARS).optional(),
  entry: z.string().min(1).max(32_000).optional(),
  base_revision: z.number().int().min(0).optional(),
  target: z.enum(['self', 'shared']).default('self'),
  privacy: z.enum(['normal', 'private']).optional(),
  lang: Lang.default('zh'),
  description: z.string().max(500).optional(),
}).strict()

const DocListArgs = z.object({
  prefix: z.string().max(200).optional(),
  q: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
}).strict()

const DocReadArgs = z.object({
  path: DocPath,
}).strict()

const DocWriteArgs = z.object({
  writes: z.array(z.object({
    path: DocPath,
    body: z.string().max(MAX_BODY_CHARS),
    base_revision: z.number().int().min(0).optional(),
  }).strict()).min(1).max(10),
  lang: Lang.default('zh'),
  description: z.string().max(500).default('bot memory-mcp document commit'),
}).strict()

export interface BotMemoryMcpDeps {
  db: Db
  hub: Hub
  log: Log
  registry: BotRegistryService
  tokenize?: ((text: string) => string) | undefined
  docNow?: (() => number) | undefined
}

export class BotMemoryMcpServer {
  private readonly d: BotMemoryMcpDeps

  constructor(deps: BotMemoryMcpDeps) {
    this.d = deps
  }

  private docDeps(): DocDeps {
    return {
      db: this.d.db,
      log: this.d.log,
      emit: timelineSink(this.d.hub.store),
      ...(this.d.tokenize ? { tokenize: this.d.tokenize } : {}),
      ...(this.d.docNow ? { now: this.d.docNow } : {}),
    }
  }

  private async getVisibleDoc(path: string) {
    if (isSealedPath(path)) return null
    const doc = await getDoc(this.d.db, path)
    if (!doc || isSealedPath(doc.path) || doc.agent_access === 'none') return null
    return doc
  }

  private sessionIdOf(bot: BotRegistryRecord): string {
    return bot.primarySessionId ?? `bot:${bot.id}`
  }

  private docsEnabled(): boolean {
    return this.d.hub.plugins.isActiveOrUnbootstrapped('anywhere.docs')
  }

  private async resolvePolicyForBot(bot: BotRegistryRecord, docsOn: boolean) {
    let project: { id: string; codeWritePolicy?: string | null } | null = null
    if (bot.projectId) {
      const pRow = (await this.d.db.query<{ id: string; code_write_policy: string | null }>(
        `SELECT id, code_write_policy FROM projects WHERE id = $1 LIMIT 1`,
        [bot.projectId],
      ).catch(() => ({ rows: [] as Array<{ id: string; code_write_policy: string | null }> }))).rows[0]
      if (pRow) project = { id: pRow.id, codeWritePolicy: pRow.code_write_policy }
    }
    return resolveEffectiveBotPolicy({
      bot,
      project,
      docsEnabled: docsOn,
      plugins: this.d.hub.plugins,
      capabilities: this.d.hub.plugins?.capabilities,
    })
  }

  private async callTool(bot: BotRegistryRecord, name: string, rawArgs: Record<string, unknown>) {
    const docsOn = this.docsEnabled()
    if (!docsOn && (name === 'doc_list' || name === 'doc_read' || name === 'doc_write')) {
      return toToolResult({
        ok: false,
        code: 'E_PLUGIN_DISABLED',
        message: 'Plugin "anywhere.docs" is disabled or uninstalled',
        feature_disabled: true,
        pluginId: 'anywhere.docs',
        retryable: false,
      }, true)
    }
    const policy = await this.resolvePolicyForBot(bot, docsOn)
    if (!policy.allowedMemoryTools.includes(name as never)) {
      return toToolResult({
        ok: false,
        code: 'E_FORBIDDEN',
        message: `tool "${name}" is blocked for bot "${bot.id}" (${policy.lockedReasons.join(', ') || policy.nativeToolPolicy})`,
        retryable: false,
      }, true)
    }

    switch (name) {
      case 'memory_read': {
        if (!docsOn) {
          const parsedRead = MemoryReadArgs.safeParse(rawArgs ?? {})
          if (!parsedRead.success) {
            return toToolResult({
              ok: false,
              code: 'E_VALIDATION',
              message: 'invalid memory_read arguments',
              issues: parsedRead.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
              retryable: false,
            }, true)
          }
          const rq = parsedRead.data
          const projectScope = bot.kind === 'project' ? (bot.projectId ?? null) : undefined
          if (rq.key) {
            const entry = await this.d.hub.botKvMemory.get(bot.id, rq.key, {
              ...(projectScope !== undefined ? { projectId: projectScope } : {}),
              includePrivate: true,
              includeSensitive: false,
            })
            return toToolResult({
              ok: true,
              backend: 'bot_kv_memory',
              botId: bot.id,
              ...(bot.projectId ? { projectId: bot.projectId } : {}),
              entry,
            })
          }
          if (rq.q) {
            const hits = await this.d.hub.botKvMemory.search(bot.id, rq.q, {
              ...(projectScope !== undefined ? { projectId: projectScope } : {}),
              includePrivate: true,
              includeSensitive: false,
              limit: 25,
            })
            return toToolResult({
              ok: true,
              backend: 'bot_kv_memory',
              botId: bot.id,
              ...(bot.projectId ? { projectId: bot.projectId } : {}),
              entries: hits,
            })
          }
          if (rq.prefix) {
            const prefixEntries = await this.d.hub.botKvMemory.list(bot.id, {
              prefix: rq.prefix,
              ...(projectScope !== undefined ? { projectId: projectScope } : {}),
              includePrivate: true,
              includeSensitive: false,
              limit: 100,
            })
            return toToolResult({
              ok: true,
              backend: 'bot_kv_memory',
              botId: bot.id,
              ...(bot.projectId ? { projectId: bot.projectId } : {}),
              entries: prefixEntries,
              ownEntries: prefixEntries,
            })
          }
          const kvCtx = await this.d.hub.botKvMemory.buildFallbackMemoryContext({
            botId: bot.id,
            ...(projectScope !== undefined ? { projectId: projectScope } : {}),
            includeShared: true,
            includePrivate: true,
          })
          const primaryOwn = kvCtx.ownEntries.find((e) => e.key === 'default') ?? kvCtx.ownEntries[0] ?? null
          const primaryShared = kvCtx.sharedEntries.find((e) => e.key === 'default') ?? kvCtx.sharedEntries[0] ?? null
          return toToolResult({
            ok: true,
            backend: 'bot_kv_memory',
            botId: bot.id,
            ...(bot.projectId ? { projectId: bot.projectId } : {}),
            memoryScope: bot.memoryScope,
            hash: kvCtx.hash,
            combinedText: kvCtx.text,
            ownEntries: kvCtx.ownEntries,
            sharedEntries: kvCtx.sharedEntries,
            ownMemory: primaryOwn ? { key: primaryOwn.key, revision: primaryOwn.revision, body: primaryOwn.content, updatedAt: primaryOwn.updatedAt } : null,
            sharedMemory: primaryShared ? { key: primaryShared.key, revision: primaryShared.revision, body: primaryShared.content, updatedAt: primaryShared.updatedAt } : null,
          })
        }
        const [ctx, ownDoc, sharedDoc] = await Promise.all([
          buildBotMemoryContext(this.d.db, { botId: bot.id, includeActiveProjects: bot.id !== CHIEF_BOT_ID }),
          this.getVisibleDoc(bot.memoryPath),
          this.getVisibleDoc('memory'),
        ])
        return toToolResult({
          ok: true,
          backend: 'docs_vault',
          botId: bot.id,
          memoryPath: bot.memoryPath,
          memoryScope: bot.memoryScope,
          hash: ctx.hash,
          combinedText: ctx.text,
          ownMemory: ownDoc ? { path: ownDoc.path, revision: ownDoc.revision, body: ownDoc.body, updatedAt: ownDoc.updated_at } : null,
          sharedMemory: sharedDoc ? { path: sharedDoc.path, revision: sharedDoc.revision, body: sharedDoc.body, updatedAt: sharedDoc.updated_at } : null,
        })
      }

      case 'memory_write': {
        const parsed = MemoryWriteArgs.safeParse(rawArgs)
        if (!parsed.success) {
          return toToolResult({
            ok: false,
            code: 'E_VALIDATION',
            message: 'invalid memory_write arguments',
            issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
            retryable: false,
          }, true)
        }
        const a = parsed.data
        const mode = a.mode ?? (a.entry !== undefined && a.body === undefined ? 'append' : 'replace')
        // Security (S3/S4/S5): check ALL active/primary sessions for sensitive privacy + durable & snapshot taint.
        const writeGate = await evaluateBotWritePrivacyAndTaint({
          db: this.d.db,
          sessionTaint: this.d.hub.sessionTaint,
          plugins: this.d.hub.plugins,
          bot,
          toolName: 'memory_write',
          writes: [{ scope: a.target, path: a.target === 'shared' ? 'memory' : bot.memoryPath }],
        })
        if (!writeGate.ok) {
          return toToolResult({
            ok: false,
            code: writeGate.code,
            message: writeGate.message,
            retryable: false,
          }, true)
        }
        if (!docsOn) {
          if (a.target === 'shared' && bot.id !== CHIEF_BOT_ID) {
            return toToolResult({
              ok: false,
              code: 'E_FORBIDDEN',
              message: 'only Chief may write to shared memory',
              retryable: false,
            }, true)
          }
          const targetBotId = a.target === 'shared' ? SHARED_KV_MEMORY_BOT_ID : bot.id
          if (targetBotId === SHARED_KV_MEMORY_BOT_ID && (bot.id !== CHIEF_BOT_ID || a.target !== 'shared')) {
            return toToolResult({
              ok: false,
              code: 'E_FORBIDDEN',
              message: 'shared bot_kv_memory namespace is restricted to Chief',
              retryable: false,
            }, true)
          }
          const targetProjectId = a.target === 'shared' ? null : (bot.projectId ?? null)
          const key = (a.key ?? 'default').trim() || 'default'
          if (mode === 'delete') {
            const deleted = await this.d.hub.botKvMemory.delete(targetBotId, key, {
              ...(targetProjectId !== null ? { projectId: targetProjectId } : { projectId: null }),
              includePrivate: true,
              includeSensitive: false,
            })
            return toToolResult({ ok: true, backend: 'bot_kv_memory', botId: targetBotId, key, deleted })
          }
          let nextContent: string
          if (mode === 'append') {
            const entryText = (a.entry ?? a.body ?? '').trim()
            if (!entryText) {
              return toToolResult({ ok: false, code: 'E_VALIDATION', message: 'entry (or body) is required for memory_write append mode', retryable: false }, true)
            }
            const existing = await this.d.hub.botKvMemory.get(targetBotId, key, {
              ...(targetProjectId !== null ? { projectId: targetProjectId } : {}),
              includePrivate: true,
              includeSensitive: false,
            })
            const bullet = entryText.startsWith('-') || entryText.startsWith('#') ? entryText : `- ${entryText}`
            nextContent = existing ? `${existing.content.replace(/\s+$/, '')}\n${bullet}` : bullet
          } else {
            if (typeof a.body !== 'string') {
              return toToolResult({ ok: false, code: 'E_VALIDATION', message: 'body is required for memory_write replace mode', retryable: false }, true)
            }
            nextContent = a.body
          }
          const privacy: BotKvPrivacy = a.target === 'shared' ? 'normal' : (a.privacy ?? 'normal')
          const saved = await this.d.hub.botKvMemory.set(targetBotId, key, nextContent, {
            projectId: targetProjectId,
            privacy,
            updatedBy: bot.id,
            metadata: a.description ? { description: a.description } : {},
          })
          return toToolResult({
            ok: true,
            backend: 'bot_kv_memory',
            entry: saved,
          })
        }
        if (mode === 'delete') {
          return toToolResult({ ok: false, code: 'E_VALIDATION', message: 'mode="delete" is only supported in bot_kv_memory fallback mode', retryable: false }, true)
        }
        const targetPath = a.target === 'shared' ? 'memory' : bot.memoryPath
        const writer = await this.d.registry.resolveDocWriter(bot.id, { operation: 'memory_write' })
        if (!writer) {
          return toToolResult({ ok: false, code: 'E_FORBIDDEN', message: 'cannot resolve bot document writer scope', retryable: false }, true)
        }
        let nextBody: string
        let baseRevision = a.base_revision
        if (mode === 'append') {
          const entryText = (a.entry ?? a.body ?? '').trim()
          if (!entryText) {
            return toToolResult({ ok: false, code: 'E_VALIDATION', message: 'entry (or body) is required for memory_write append mode', retryable: false }, true)
          }
          const existing = await this.getVisibleDoc(targetPath)
          if (existing) {
            const trimmedExisting = existing.body.replace(/\s+$/, '')
            const bullet = entryText.startsWith('-') || entryText.startsWith('#') ? entryText : `- ${entryText}`
            nextBody = `${trimmedExisting}\n${bullet}\n`
            if (baseRevision === undefined) baseRevision = existing.revision
          } else {
            const today = new Date(this.d.docNow ? this.d.docNow() : Date.now()).toISOString().slice(0, 10)
            const bullet = entryText.startsWith('-') || entryText.startsWith('#') ? entryText : `- ${entryText}`
            nextBody = `---\ntype: note\ncreated: ${today}\n---\n# ${bot.name} 记忆\n\n${bullet}\n`
          }
        } else {
          if (typeof a.body !== 'string') {
            return toToolResult({ ok: false, code: 'E_VALIDATION', message: 'body is required for memory_write replace mode', retryable: false }, true)
          }
          nextBody = a.body
        }
        const sid = this.sessionIdOf(bot)
        // `memory_write` is a dedicated server-validated Bot memory API (the pre-turn contract already injected
        // memory conventions); satisfy guide chain receipts for `targetPath` so isolated executors without native
        // file tools never fail `memory_write` with "use native read first", while still enforcing all commit()
        // schema, scope, and Stage C security gates (incl. E_AGENT_ACCESS and E_AGENT_TODO_DONE).
        const guideCandidates = new Set<string>(['AGENTS.md'])
        const parts = targetPath.split('/').slice(0, -1)
        let prefix = ''
        for (const seg of parts) {
          prefix = prefix ? `${prefix}/${seg}` : seg
          guideCandidates.add(`${prefix}/AGENTS.md`)
        }
        for (const gp of guideCandidates) {
          const gdoc = await this.getVisibleDoc(gp)
          if (gdoc) {
            await markGuideRead(sid, sid, gp, this.d.db, undefined, { excludeSealed: true }).catch(() => undefined)
          }
        }
        const result = await commit(
          {
            session: sid,
            sessionId: sid,
            source: 'agent',
            lang: a.lang,
            description: a.description ?? `bot ${bot.id} memory_write (${mode})`,
            writes: [{ path: targetPath, body: nextBody, ...(baseRevision !== undefined ? { base_revision: baseRevision } : {}) }],
            deletes: [],
            docScope: [],
          },
          this.docDeps(),
          { writer },
        )
        return toToolResult(result as unknown as Record<string, unknown>, !result.ok)
      }

      case 'doc_list': {
        const parsed = DocListArgs.safeParse(rawArgs)
        if (!parsed.success) {
          return toToolResult({ ok: false, code: 'E_VALIDATION', message: 'invalid doc_list arguments', retryable: false }, true)
        }
        const q = parsed.data
        const aclCtx = { botId: bot.id, botTier: resolveBotTier(bot), ownMemoryPath: bot.memoryPath }
        const data = q.q
          ? await searchDocs(this.d.db, q.q, { ...(q.prefix ? { prefix: q.prefix } : {}), limit: q.limit, tokenize: this.d.tokenize, excludeSealed: true })
          : await listDocs(this.d.db, { ...(q.prefix ? { prefix: q.prefix } : {}), limit: q.limit, excludeSealed: true })
        const rawObj = data as unknown as Record<string, unknown>
        const filtered: Record<string, unknown> = { ...rawObj }
        for (const listKey of ['docs', 'hits', 'items'] as const) {
          if (Array.isArray(filtered[listKey])) {
            filtered[listKey] = (filtered[listKey] as Array<{ path?: string }>).filter(
              (item) => typeof item?.path !== 'string' || isBotVaultPathReadable(aclCtx, item.path),
            )
          }
        }
        return toToolResult({ ok: true, ...filtered })
      }

      case 'doc_read': {
        const parsed = DocReadArgs.safeParse(rawArgs)
        if (!parsed.success) {
          return toToolResult({ ok: false, code: 'E_VALIDATION', message: 'invalid doc_read path', retryable: false }, true)
        }
        const aclCtx = { botId: bot.id, botTier: resolveBotTier(bot), ownMemoryPath: bot.memoryPath }
        if (!isBotVaultPathReadable(aclCtx, parsed.data.path)) {
          return toToolResult({ ok: false, code: 'E_DOC_NOT_FOUND', message: 'document not found', retryable: false }, true)
        }
        const doc = await this.getVisibleDoc(parsed.data.path)
        if (!doc) {
          return toToolResult({ ok: false, code: 'E_DOC_NOT_FOUND', message: 'document not found', retryable: false }, true)
        }
        let guideReceipt: { hash: string } | undefined
        if (isGuidePath(parsed.data.path)) {
          const sid = this.sessionIdOf(bot)
          guideReceipt = await markGuideRead(sid, sid, parsed.data.path, this.d.db, undefined, { excludeSealed: true })
        }
        return toToolResult({
          ok: true,
          doc: {
            path: doc.path,
            revision: doc.revision,
            body: doc.body,
            updatedAt: doc.updated_at,
          },
          ...(guideReceipt ? { guideReceipt } : {}),
        })
      }

      case 'doc_write': {
        const parsed = DocWriteArgs.safeParse(rawArgs)
        if (!parsed.success) {
          return toToolResult({
            ok: false,
            code: 'E_VALIDATION',
            message: 'invalid doc_write arguments',
            issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
            retryable: false,
          }, true)
        }
        const docWriteGate = await evaluateBotWritePrivacyAndTaint({
          db: this.d.db,
          sessionTaint: this.d.hub.sessionTaint,
          plugins: this.d.hub.plugins,
          bot,
          toolName: 'doc_write',
          writes: parsed.data.writes.map((w) => ({ path: w.path })),
        })
        if (!docWriteGate.ok) {
          return toToolResult({
            ok: false,
            code: docWriteGate.code,
            message: docWriteGate.message,
            retryable: false,
          }, true)
        }
        const writer = await this.d.registry.resolveDocWriter(bot.id)
        if (!writer) {
          return toToolResult({ ok: false, code: 'E_FORBIDDEN', message: 'cannot resolve bot document writer scope', retryable: false }, true)
        }
        const sid = this.sessionIdOf(bot)
        const result = await commit(
          {
            session: sid,
            sessionId: sid,
            source: 'agent',
            lang: parsed.data.lang,
            description: parsed.data.description,
            writes: parsed.data.writes,
            deletes: [],
            docScope: [],
          },
          this.docDeps(),
          { writer },
        )
        return toToolResult(result as unknown as Record<string, unknown>, !result.ok)
      }

      default:
        return toToolResult({ ok: false, code: 'E_NOT_FOUND', message: `unknown memory MCP tool: ${name}`, retryable: false }, true)
    }
  }

  private async one(msg: unknown, bot: BotRegistryRecord): Promise<Resp | undefined> {
    const p = Req.safeParse(msg)
    if (!p.success) return err(null, -32600, 'Invalid Request')
    const { id, method, params } = p.data
    const isNotification = id === undefined
    try {
      switch (method) {
        case 'initialize': {
          const want = (params as { protocolVersion?: string } | undefined)?.protocolVersion
          const v = (MCP_VERSIONS as readonly string[]).includes(want ?? '') ? (want as string) : MCP_VERSIONS[0]
          const docsOn = this.docsEnabled()
          return {
            jsonrpc: '2.0',
            id: id ?? null,
            result: {
              protocolVersion: v,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'anywhere-memory', version: '0.2.0' },
              instructions: docsOn
                ? `AnywhereAI per-Bot Memory & Vault MCP server for bot "${bot.id}" (${bot.kind}). Own memory path: "${bot.memoryPath}". Read/write long-term memory via memory_read/memory_write; read/search/write authorized Vault docs via doc_list/doc_read/doc_write. Sealed and agent_access="none" docs are inaccessible; bots/org is Chief-only.`
                : `AnywhereAI per-Bot Kernel KV Memory MCP server for bot "${bot.id}" (${bot.kind}). Read/write durable key-value memory via memory_read/memory_write (scoped by bot_id, project_id, and privacy boundary).`,
            },
          }
        }
        case 'ping':
          return isNotification ? undefined : { jsonrpc: '2.0', id, result: {} }
        case 'resources/list':
          return isNotification ? undefined : { jsonrpc: '2.0', id, result: { resources: [] } }
        case 'resources/templates/list':
          return isNotification ? undefined : { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }
        case 'tools/list': {
          if (isNotification) return undefined
          const docsOn = this.docsEnabled()
          const defs = docsOn ? TOOL_DEFINITIONS : KV_TOOL_DEFINITIONS
          const policy = await this.resolvePolicyForBot(bot, docsOn)
          const tools = policy.allowedMemoryTools.map((name) => defs[name]).filter(Boolean)
          return { jsonrpc: '2.0', id, result: { tools } }
        }
        case 'tools/call': {
          const q = z.object({ name: z.string().min(1).max(64), arguments: z.record(z.string(), z.unknown()).optional() }).safeParse(params)
          if (!q.success) {
            return isNotification ? undefined : err(id, -32602, 'Invalid params', { issues: q.error.issues.map((i) => i.message) })
          }
          try {
            const out = await this.callTool(bot, q.data.name, q.data.arguments ?? {})
            return isNotification ? undefined : { jsonrpc: '2.0', id, result: out }
          } catch (e) {
            if (e instanceof ProtocolError) {
              return isNotification
                ? undefined
                : {
                    jsonrpc: '2.0',
                    id,
                    result: toToolResult({ ok: false, code: e.code, message: e.message, retryable: false }, true),
                  }
            }
            throw e
          }
        }
        default:
          if (isNotification || method.startsWith('notifications/')) return undefined
          return err(id, -32601, `Method not found: ${method}`)
      }
    } catch (e) {
      this.d.log.warn({ botId: bot.id, method, err: e instanceof Error ? e.message : String(e) }, 'bot memory MCP call failed')
      return isNotification ? undefined : err(id, -32603, 'Internal error')
    }
  }

  async handle(body: unknown, bot: BotRegistryRecord): Promise<{ status: number; body?: unknown }> {
    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > 50) return { status: 400, body: err(null, -32600, 'Invalid Request') }
      const out = (await Promise.all(body.map((m) => this.one(m, bot)))).filter((r): r is Resp => r !== undefined)
      return out.length === 0 ? { status: 202 } : { status: 200, body: out }
    }
    if (body === null || typeof body !== 'object') return { status: 400, body: err(null, -32700, 'Parse error') }
    if ('result' in (body as object) || 'error' in (body as object)) return { status: 202 }
    const r = await this.one(body, bot)
    return r === undefined ? { status: 202 } : { status: 200, body: r }
  }
}
