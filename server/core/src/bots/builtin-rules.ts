/**
 * User-configured custom prompt rules for built-in background bots (`monitor` = 信息源Bot, `reporter` = 简报Bot).
 * Own work. Stored durably in PostgreSQL (`builtin_bot_rules`), validated with Zod, and read fresh on every
 * monitor window handoff / worker extraction and every periodic report dispatch / daily digest fallback.
 */
import { z } from 'zod'
import { ProtocolError, issuesOf, sanitizePgText, type JsonValue } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'

export const BUILTIN_BOT_KEYS = ['monitor', 'reporter'] as const
export type BuiltinBotKey = (typeof BUILTIN_BOT_KEYS)[number]

export const MAX_BUILTIN_BOT_RULE_CHARS = 8_000

export const BuiltinBotKeySchema = z.enum(BUILTIN_BOT_KEYS)

export const BuiltinBotRulePatchSchema = z.object({
  prompt: z.string().max(MAX_BUILTIN_BOT_RULE_CHARS).optional(),
  enabled: z.boolean().optional(),
}).strict()

export interface BuiltinBotRule {
  botKey: BuiltinBotKey
  enabled: boolean
  prompt: string
  updatedAt: number | null
  updatedBy: string | null
}

export type BuiltinBotRulesMap = Record<BuiltinBotKey, BuiltinBotRule>

interface BuiltinBotRuleRow {
  bot_key: BuiltinBotKey
  enabled: boolean
  prompt: string
  updated_at: number
  updated_by: string | null
}

function defaultRule(botKey: BuiltinBotKey): BuiltinBotRule {
  return {
    botKey,
    enabled: true,
    prompt: '',
    updatedAt: null,
    updatedBy: null,
  }
}

function rowToRule(row: BuiltinBotRuleRow): BuiltinBotRule {
  return {
    botKey: row.bot_key,
    enabled: row.enabled !== false,
    prompt: typeof row.prompt === 'string' ? row.prompt : '',
    updatedAt: Number.isFinite(Number(row.updated_at)) ? Number(row.updated_at) : null,
    updatedBy: row.updated_by ?? null,
  }
}

function normalizePromptText(raw: string): string {
  return sanitizePgText(raw).replace(/\r\n?/g, '\n').trim()
}

/**
 * Fail-open reader used directly by prompt builders (extract worker, report runner, daily digest)
 * so custom rules apply immediately without requiring extra service plumbing or restarts.
 */
export async function loadActiveBuiltinBotPrompt(db: Db, botKey: BuiltinBotKey): Promise<string> {
  try {
    const row = (await db.query<{ enabled: boolean; prompt: string }>(
      `SELECT enabled, prompt FROM builtin_bot_rules WHERE bot_key = $1`,
      [botKey],
    )).rows[0]
    if (!row || row.enabled === false) return ''
    return normalizePromptText(row.prompt ?? '')
  } catch (err) {
    // Allow isolated tests running before migration 0070 to degrade cleanly without crashing prompt builders.
    const code = (err as { code?: string } | null)?.code
    if (code === '42P01') return ''
    throw err
  }
}

export class BuiltinBotRulesService {
  private readonly db: Db
  private readonly now: () => number

  constructor(deps: { db: Db; now?: (() => number) | undefined }) {
    this.db = deps.db
    this.now = deps.now ?? Date.now
  }

  async get(botKey: BuiltinBotKey): Promise<BuiltinBotRule> {
    const row = (await this.db.query<BuiltinBotRuleRow>(
      `SELECT bot_key, enabled, prompt, updated_at, updated_by
         FROM builtin_bot_rules
        WHERE bot_key = $1`,
      [botKey],
    )).rows[0]
    return row ? rowToRule(row) : defaultRule(botKey)
  }

  async getAll(): Promise<BuiltinBotRulesMap> {
    const rows = (await this.db.query<BuiltinBotRuleRow>(
      `SELECT bot_key, enabled, prompt, updated_at, updated_by
         FROM builtin_bot_rules`,
    )).rows
    const out: BuiltinBotRulesMap = {
      monitor: defaultRule('monitor'),
      reporter: defaultRule('reporter'),
    }
    for (const row of rows) {
      if (row.bot_key === 'monitor' || row.bot_key === 'reporter') {
        out[row.bot_key] = rowToRule(row)
      }
    }
    return out
  }

  async getActivePrompt(botKey: BuiltinBotKey): Promise<string> {
    return loadActiveBuiltinBotPrompt(this.db, botKey)
  }

  async update(
    botKey: BuiltinBotKey,
    rawPatch: { prompt?: string | undefined; enabled?: boolean | undefined },
    updatedBy?: string | null,
  ): Promise<BuiltinBotRule> {
    const parsed = BuiltinBotRulePatchSchema.safeParse(rawPatch)
    if (!parsed.success) {
      throw new ProtocolError('E_VALIDATION', 'invalid built-in bot rule update', {
        issues: issuesOf(parsed.error) as unknown as JsonValue,
      })
    }
    const cur = await this.get(botKey)
    const nextPrompt = parsed.data.prompt !== undefined ? normalizePromptText(parsed.data.prompt) : cur.prompt
    if (nextPrompt.length > MAX_BUILTIN_BOT_RULE_CHARS) {
      throw new ProtocolError('E_VALIDATION', `rule prompt exceeds ${String(MAX_BUILTIN_BOT_RULE_CHARS)} characters`)
    }
    const nextEnabled = parsed.data.enabled !== undefined ? parsed.data.enabled : cur.enabled
    const at = this.now()
    const actor = updatedBy ? sanitizePgText(updatedBy).slice(0, 200) : null
    const res = await this.db.query<BuiltinBotRuleRow>(
      `INSERT INTO builtin_bot_rules(bot_key, enabled, prompt, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (bot_key) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         prompt = EXCLUDED.prompt,
         updated_at = EXCLUDED.updated_at,
         updated_by = EXCLUDED.updated_by
       RETURNING bot_key, enabled, prompt, updated_at, updated_by`,
      [botKey, nextEnabled, nextPrompt, at, actor],
    )
    const row = res.rows[0]
    if (!row) throw new ProtocolError('E_INTERNAL', 'failed to save built-in bot rules')
    return rowToRule(row)
  }
}
