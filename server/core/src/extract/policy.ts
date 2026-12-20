/**
 * Graded approval policy for extracted candidates (design §12.2). Own work.
 * Levels: off · approve (default) · auto_append · auto_all. Rules are evaluated per source, then per
 * candidate kind / document zone. Hard exceptions are enforced here and again at apply time:
 * system documents, AGENTS.md guides, deletions, external effects and anything without evidence never auto-apply.
 */
import type { Db } from '../db/pool.ts'
import { PolicyLevel, type CandidateKind, type ExtractionPolicy, type PolicyRule } from '@anywhereai/protocol'
import { zoneOf } from '../docs/structure.ts'

export interface ResolvedPolicy {
  level: 'off' | 'approve' | 'auto_append' | 'auto_all'
  /** Matched rule/default level before guardrails downgraded it to `approve`. */
  ruleLevel?: 'off' | 'approve' | 'auto_append' | 'auto_all' | undefined
  /** Why an auto rule downgraded to `approve` (undefined when applied or rule itself is off/approve). */
  blockedReason?: string | undefined
  threshold: number
  dailyCap: number
  rule?: PolicyRule | undefined
}

const DEFAULT: ResolvedPolicy = { level: 'approve', threshold: 0.8, dailyCap: 20 }

export async function loadPolicy(db: Db, sourceId: string): Promise<ExtractionPolicy & { dailyCap: number }> {
  const row = (await db.query<{ default_level: string; rules: PolicyRule[]; daily_cap: number; updated_at: number }>(
    `SELECT default_level, rules, daily_cap, updated_at FROM extraction_policies WHERE source_id=$1`, [sourceId])).rows[0]
  if (!row) return { sourceId, defaultLevel: 'approve', rules: [], dailyCap: 20, updatedAt: undefined }
  return {
    sourceId,
    defaultLevel: parseLevel(row.default_level),
    rules: Array.isArray(row.rules) ? row.rules : [],
    dailyCap: typeof row.daily_cap === 'number' ? row.daily_cap : 20,
    updatedAt: row.updated_at,
  }
}

const parseLevel = (v: string): 'off' | 'approve' | 'auto_append' | 'auto_all' => (PolicyLevel.safeParse(v).success ? (v as ResolvedPolicy['level']) : 'approve')

function matchingRule(policy: ExtractionPolicy, kind: CandidateKind, zone: string): PolicyRule | undefined {
  const rules = (policy.rules ?? []).filter((r): r is PolicyRule => typeof r === 'object' && r !== null)
  // most specific first: kind + zone, then kind + any, then zone, then wildcard any
  return rules.find((r) => r.candidateKind === kind && r.zone === zone)
    ?? rules.find((r) => r.candidateKind === kind && r.zone === 'any')
    ?? rules.find((r) => r.candidateKind === undefined && r.zone === zone)
    ?? rules.find((r) => r.candidateKind === undefined && r.zone === 'any')
}

export interface CandidateFacts {
  kind: CandidateKind
  zone: string
  path?: string | undefined
  confidence: number
  op?: string | undefined
  create?: boolean | undefined
  hasEvidence: boolean
  /** True when similarity lookup flagged an existing conflicting/near-duplicate item (e.g. `dedupe.action === 'update'`). */
  hasConflict?: boolean | undefined
}

/** Resolve the effective level for one candidate. Auto levels fall back to `approve` when a guard fails. */
export function resolveLevel(policy: ExtractionPolicy, facts: CandidateFacts, autoCountToday: number): ResolvedPolicy {
  const policyCap = typeof policy.dailyCap === 'number' ? policy.dailyCap : 20
  if (policy.defaultLevel === 'off') return { ...DEFAULT, dailyCap: policyCap, level: 'off', ruleLevel: 'off' }
  const rule = matchingRule(policy, facts.kind, facts.zone)
  const ruleLevel = rule?.level ?? policy.defaultLevel
  const threshold = rule?.threshold ?? 0.8
  const dailyCap = Math.min(policyCap, rule?.dailyCap ?? policyCap)
  if (ruleLevel === 'off') return { level: 'off', ruleLevel, threshold, dailyCap, ...(rule ? { rule } : {}) }
  if (ruleLevel === 'approve') return { level: 'approve', ruleLevel, blockedReason: 'policy_approve', threshold, dailyCap, ...(rule ? { rule } : {}) }
  // hard exceptions that can never auto-apply
  const pathForbidden = facts.path !== undefined && facts.path !== '' && forbiddenTarget(facts.path) !== undefined
  const hardNo = facts.zone === 'system' || pathForbidden || !facts.hasEvidence || facts.kind === 'task'
  const op = facts.op
  const normPath = normalizeTargetPath(facts.path ?? '') ?? ''
  const additiveLeafCreate = facts.create === true && (
    facts.zone === 'journal' ||
    (facts.zone === 'knowledge' && normPath.toLowerCase().startsWith('knowledge/papers/'))
  )
  const isTodoAppend = facts.kind === 'todo' && (op === undefined || op === 'append')
  const todoBlockedByConflict = isTodoAppend && facts.hasConflict === true && ruleLevel === 'auto_append'
  const appendOnly = (isTodoAppend && facts.hasConflict !== true) || (op === 'append' && facts.create !== true) || additiveLeafCreate
  const autoOk = ruleLevel === 'auto_all'
    ? (isTodoAppend || op === 'append' || facts.create === true || op === 'set_field')
    : appendOnly
  if (hardNo || !autoOk || facts.confidence < threshold || autoCountToday >= dailyCap) {
    const blockedReason = hardNo
      ? (facts.kind === 'task' ? 'task_requires_chief' : !facts.hasEvidence ? 'missing_evidence' : pathForbidden ? 'forbidden_target' : 'forbidden_zone')
      : !autoOk
        ? (todoBlockedByConflict
            ? 'similar_todo_conflict'
            : (op === 'replace_text' || op === 'set_field' ? 'replace_text_requires_task_or_approval' : facts.create === true ? 'create_requires_approval' : 'op_requires_approval'))
        : facts.confidence < threshold
          ? 'below_confidence_threshold'
          : 'daily_cap_reached'
    return { level: 'approve', ruleLevel, blockedReason, threshold, dailyCap, ...(rule ? { rule } : {}) }
  }
  return { level: ruleLevel, ruleLevel, threshold, dailyCap, ...(rule ? { rule } : {}) }
}

/** Count candidates this source auto-applied today (daily cap accounting). */
export async function autoAppliedToday(db: Db, sourceId: string, now = Date.now()): Promise<number> {
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0)
  const r = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM candidates WHERE source_id=$1 AND status='applied' AND decided_by='system' AND COALESCE(decided_at,0) >= $2`,
    [sourceId, dayStart.getTime()])
  return Number(r.rows[0]?.n ?? 0)
}

/** Normalize a vault path by collapsing empty/`.` segments; returns null on traversal (`..`), backslash, or control chars. */
function normalizeTargetPath(path: string): string | null {
  const trimmed = path.trim()
  if (!trimmed || /[\0\r\n\\]/.test(trimmed) || trimmed.includes('..')) return null
  const parts: string[] = []
  for (const seg of trimmed.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') return null
    parts.push(seg)
  }
  return parts.length === 0 ? null : parts.join('/')
}

/** True when a target path may never be written by the monitor, regardless of policy. */
export function forbiddenTarget(path: string): string | undefined {
  const clean = normalizeTargetPath(path)
  if (clean === null) return '目标路径不合法'
  const norm = clean.toLowerCase()
  if (norm === 'agents.md' || norm.endsWith('/agents.md') || norm === 'agents' || norm.endsWith('/agents')) {
    return 'AGENTS.md 指南不能由信息源Bot 修改'
  }
  if (norm === '_module.md' || norm.endsWith('/_module.md') || norm === '_module' || norm.endsWith('/_module')) {
    return '_module.md 模块定义不能由信息源Bot 修改'
  }
  if (norm === 'sealed' || norm.startsWith('sealed/')) return 'sealed 私密分区不能由信息源Bot 修改'
  if (norm === 'system' || norm.startsWith('system/') || zoneOf(clean) === 'system') return 'system 分区不能由信息源Bot 修改'
  if (norm === 'bots/org' || norm === 'bots/org.md') return 'bots/org 组织关系文件仅限总管或用户修改'
  if (norm.startsWith('projects/') && (norm.endsWith('/config') || norm.endsWith('/config.md'))) return '项目配置文件不能通过提取或待办工具直接修改'
  return undefined
}

/** Shipped presets (design §12.2). */
export function presetRules(preset: 'conservative' | 'daily' | 'hands_off', dailyCap = 20): { defaultLevel: 'off' | 'approve' | 'auto_append' | 'auto_all'; rules: PolicyRule[]; dailyCap: number } {
  const cap = Math.max(0, Math.min(1000, Math.round(dailyCap)))
  if (preset === 'daily') {
    return {
      defaultLevel: 'approve',
      dailyCap: cap,
      rules: (['journal', 'knowledge', 'inbox', 'calendar', 'areas'] as const).map((zone) => ({ zone, level: 'auto_append', threshold: 0.85, dailyCap: cap })),
    }
  }
  if (preset === 'hands_off') {
    return { defaultLevel: 'auto_all', dailyCap: cap, rules: [{ zone: 'any', level: 'auto_all', threshold: 0.9, dailyCap: cap }] }
  }
  return { defaultLevel: 'approve', dailyCap: cap, rules: [] }
}

export async function savePolicy(db: Db, sourceId: string, input: { defaultLevel?: string | undefined; rules?: unknown[] | undefined; dailyCap?: number | undefined; preset?: 'conservative' | 'daily' | 'hands_off' | undefined }, now = Date.now()): Promise<ExtractionPolicy & { dailyCap: number }> {
  const dailyCap = Math.max(0, Math.min(1000, input.dailyCap ?? 20))
  const base = input.preset !== undefined ? presetRules(input.preset, dailyCap) : undefined
  const defaultLevel = parseLevel(String(input.defaultLevel ?? base?.defaultLevel ?? 'approve'))
  const rules = (input.rules ?? base?.rules ?? []) as PolicyRule[]
  await db.query(
    `INSERT INTO extraction_policies(source_id, default_level, rules, daily_cap, updated_at) VALUES ($1,$2,$3::jsonb,$4,$5)
     ON CONFLICT (source_id) DO UPDATE SET default_level=EXCLUDED.default_level, rules=EXCLUDED.rules, daily_cap=EXCLUDED.daily_cap, updated_at=EXCLUDED.updated_at`,
    [sourceId, defaultLevel, JSON.stringify(rules), dailyCap, now])
  return loadPolicy(db, sourceId)
}
