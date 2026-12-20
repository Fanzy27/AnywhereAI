/**
 * Bot Template Upgrade Governance & `merge3` Three-Way Merge (`0.2.0` Phase 2A, `design-final.md` §3.3).
 *
 * Guarantees:
 *  - `append_rules` mode: new template base prompt automatically takes effect while preserving user's
 *    `user_rules_text` intact (zero conflict).
 *  - `fork_override` mode: runs `merge3(template_base_snapshot, user_forked_prompt, newBase)` from
 *    `@anywhereai/docs/merge3`. Clean merges advance `template_base_snapshot` automatically; conflicts
 *    produce explicit three-way conflict markers and expose `hasPromptConflict: true` for user inspection.
 *  - Elevated capability approval gate: ANY newly added `tier === 'act'` tool or newly added
 *    `network:outbound` domain on template upgrade is NEVER auto-allowed; it is written into
 *    `pending_tool_approvals_json` with status `'pending_user_approval'` until the user explicitly
 *    approves or rejects it.
 */
import { merge3 } from '@anywhereai/docs/merge3'
import {
  ProtocolError,
  type BotUserPromptMode,
  type PendingBotTemplateApproval,
} from '@anywhereai/protocol'
import type { Db, SqlRunner } from '../db/pool.ts'
import type { InstalledPluginRecord, PluginPermission } from '../kernel/plugins/types.ts'
import { resolveLocalizedText } from '../kernel/plugins/types.ts'
import { newId } from '../util/ids.ts'

export const CONFLICT_MARKER_START = '<<<<<<< YOUR FORK'
export const CONFLICT_MARKER_BASE = '||||||| BASE SNAPSHOT'
export const CONFLICT_MARKER_SEP = '======='
export const CONFLICT_MARKER_END_PREFIX = '>>>>>>> TEMPLATE '

export interface BotTemplatePromptState {
  botId: string
  templateId: string | null
  templateBasePrompt: string | null
  templateBaseSnapshot: string | null
  userPromptMode: BotUserPromptMode
  userRulesText: string | null
  userForkedPrompt: string | null
  userToolOverrides: Record<string, 'allow' | 'deny'>
  approvedTemplateVersion: string | null
  pendingToolApprovals: PendingBotTemplateApproval[]
  hasPromptConflict: boolean
  effectivePrompt: string
}

export interface PromptUpgradeMergeResult {
  status: 'auto_updated' | 'merged_clean' | 'conflict'
  hasConflict: boolean
  nextBasePrompt: string
  nextBaseSnapshot: string | null
  nextUserRulesText: string | null
  nextUserForkedPrompt: string | null
}

export interface TemplateUpgradeInput {
  pluginId: string
  templateId: string
  fromVersion?: string | null
  toVersion: string
  newBasePrompt: string
  prevActTools?: readonly string[]
  nextActTools?: readonly string[]
  prevReadTools?: readonly string[]
  nextReadTools?: readonly string[]
  prevOutboundDomains?: readonly string[]
  nextOutboundDomains?: readonly string[]
}

export interface TemplateUpgradeOutcome {
  botId: string
  templateId: string
  fromVersion: string | null
  toVersion: string
  promptMergeStatus: PromptUpgradeMergeResult['status']
  hasPromptConflict: boolean
  autoAdoptedReadTools: string[]
  addedPendingApprovals: PendingBotTemplateApproval[]
  approvedTemplateVersion: string | null
  state: BotTemplatePromptState
}

export function hasConflictMarkers(text: string | null | undefined): boolean {
  if (!text) return false
  return text.includes(CONFLICT_MARKER_START) && text.includes(CONFLICT_MARKER_SEP) && text.includes(CONFLICT_MARKER_END_PREFIX)
}

/** Extract the user's original fork text from an existing conflict-marked prompt so repeated upgrades never double-nest markers. */
function extractUserForkFromConflict(text: string): string {
  const startIdx = text.indexOf(CONFLICT_MARKER_START)
  const baseIdx = text.indexOf(CONFLICT_MARKER_BASE)
  if (startIdx !== -1 && baseIdx !== -1 && baseIdx > startIdx) {
    const afterStart = text.indexOf('\n', startIdx)
    if (afterStart !== -1 && afterStart < baseIdx) {
      return text.slice(afterStart + 1, baseIdx).replace(/\n$/, '')
    }
  }
  return text
}

export function composeBotTemplatePrompt(input: {
  templateBasePrompt?: string | null
  userPromptMode?: BotUserPromptMode
  userRulesText?: string | null
  userForkedPrompt?: string | null
}): string {
  const mode = input.userPromptMode ?? 'append_rules'
  if (mode === 'fork_override') {
    return (input.userForkedPrompt ?? input.templateBasePrompt ?? '').trim()
  }
  const base = (input.templateBasePrompt ?? '').trim()
  const rules = (input.userRulesText ?? '').trim()
  if (base && rules) return `${base}\n\n[User Custom Rules]\n${rules}`
  return base || rules
}

/**
 * Pure three-way template prompt upgrade logic (`append_rules` vs `fork_override` `merge3`).
 */
export function applyTemplatePromptUpgrade(input: {
  userPromptMode: BotUserPromptMode
  oldBasePrompt: string | null
  templateBaseSnapshot: string | null
  userRulesText: string | null
  userForkedPrompt: string | null
  newBasePrompt: string
  toVersion: string
}): PromptUpgradeMergeResult {
  if (input.userPromptMode === 'append_rules') {
    return {
      status: 'auto_updated',
      hasConflict: false,
      nextBasePrompt: input.newBasePrompt,
      nextBaseSnapshot: input.templateBaseSnapshot,
      nextUserRulesText: input.userRulesText,
      nextUserForkedPrompt: input.userForkedPrompt,
    }
  }

  const baseForMerge = input.templateBaseSnapshot ?? input.oldBasePrompt ?? ''
  const rawFork = input.userForkedPrompt ?? baseForMerge
  const hadExistingConflict = hasConflictMarkers(rawFork)
  const userFork = hadExistingConflict ? extractUserForkFromConflict(rawFork) : rawFork
  const merged = hadExistingConflict
    ? null
    : merge3(baseForMerge, userFork, input.newBasePrompt, { mergePureInsertions: true })

  if (merged !== null) {
    return {
      status: 'merged_clean',
      hasConflict: false,
      nextBasePrompt: input.newBasePrompt,
      nextBaseSnapshot: input.newBasePrompt,
      nextUserRulesText: input.userRulesText,
      nextUserForkedPrompt: merged,
    }
  }

  const conflictMarked = [
    CONFLICT_MARKER_START,
    userFork,
    CONFLICT_MARKER_BASE,
    baseForMerge,
    CONFLICT_MARKER_SEP,
    input.newBasePrompt,
    `${CONFLICT_MARKER_END_PREFIX}${input.toVersion}`,
  ].join('\n')

  return {
    status: 'conflict',
    hasConflict: true,
    nextBasePrompt: input.newBasePrompt,
    nextBaseSnapshot: baseForMerge,
    nextUserRulesText: input.userRulesText,
    nextUserForkedPrompt: conflictMarked,
  }
}

export function extractOutboundDomains(permissions: readonly PluginPermission[]): string[] {
  const out = new Set<string>()
  for (const p of permissions) {
    if (typeof p === 'object' && p !== null && p.kind === 'network:outbound' && Array.isArray(p.domains)) {
      for (const d of p.domains) {
        const clean = String(d).trim().toLowerCase()
        if (clean) out.add(clean)
      }
    }
  }
  return [...out].sort()
}

/**
 * Pure diff of newly elevated `tier: 'act'` tools and `network:outbound` domains on template upgrade.
 * Newly added `act` tools and domains ALWAYS enter `pending_user_approval` — never silently granted.
 */
export function diffTemplateElevatedCapabilities(input: {
  pluginId: string
  templateId: string
  fromVersion: string | null
  toVersion: string
  prevActTools: readonly string[]
  nextActTools: readonly string[]
  prevReadTools: readonly string[]
  nextReadTools: readonly string[]
  prevOutboundDomains: readonly string[]
  nextOutboundDomains: readonly string[]
  existingOverrides: Record<string, 'allow' | 'deny'>
  existingApprovals: readonly PendingBotTemplateApproval[]
  now: number
}): {
  autoAdoptedReadTools: string[]
  addedPendingApprovals: PendingBotTemplateApproval[]
  mergedApprovals: PendingBotTemplateApproval[]
} {
  const prevActSet = new Set(input.prevActTools)
  const prevReadSet = new Set(input.prevReadTools)
  const prevDomainSet = new Set(input.prevOutboundDomains.map((d) => d.toLowerCase()))

  const autoAdoptedReadTools: string[] = []
  for (const rt of input.nextReadTools) {
    if (!prevReadSet.has(rt) && input.existingOverrides[rt] !== 'deny') {
      autoAdoptedReadTools.push(rt)
    }
  }

  const existingByKey = new Set(
    input.existingApprovals
      .filter((a) => a.toVersion === input.toVersion || a.status === 'pending_user_approval')
      .map((a) => `${a.kind}:${a.target}`),
  )

  const addedPendingApprovals: PendingBotTemplateApproval[] = []

  for (const toolName of input.nextActTools) {
    if (prevActSet.has(toolName)) continue
    if (input.existingOverrides[toolName] === 'allow' || input.existingOverrides[toolName] === 'deny') continue
    const key = `act_tool:${toolName}`
    if (existingByKey.has(key)) continue
    existingByKey.add(key)
    addedPendingApprovals.push({
      id: newId('btap'),
      kind: 'act_tool',
      target: toolName,
      pluginId: input.pluginId,
      templateId: input.templateId,
      fromVersion: input.fromVersion,
      toVersion: input.toVersion,
      status: 'pending_user_approval',
      reason: `Template upgraded to ${input.toVersion} and introduced new act tool "${toolName}"`,
      createdAt: input.now,
    })
  }

  for (const rawDomain of input.nextOutboundDomains) {
    const domain = rawDomain.trim().toLowerCase()
    if (!domain || prevDomainSet.has(domain)) continue
    if (input.existingOverrides[`domain:${domain}`] === 'allow' || input.existingOverrides[`domain:${domain}`] === 'deny') continue
    const key = `outbound_domain:${domain}`
    if (existingByKey.has(key)) continue
    existingByKey.add(key)
    addedPendingApprovals.push({
      id: newId('btap'),
      kind: 'outbound_domain',
      target: domain,
      pluginId: input.pluginId,
      templateId: input.templateId,
      fromVersion: input.fromVersion,
      toVersion: input.toVersion,
      status: 'pending_user_approval',
      reason: `Template upgraded to ${input.toVersion} and requested new outbound domain "${domain}"`,
      createdAt: input.now,
    })
  }

  const mergedApprovals = [...input.existingApprovals, ...addedPendingApprovals].slice(-100)
  return { autoAdoptedReadTools, addedPendingApprovals, mergedApprovals }
}

interface BotTemplateRow {
  id: string
  template_id: string | null
  template_base_prompt: string | null
  template_base_snapshot: string | null
  user_prompt_mode: BotUserPromptMode | null
  user_rules_text: string | null
  user_forked_prompt: string | null
  user_tool_overrides: Record<string, 'allow' | 'deny'> | null
  approved_template_version: string | null
  pending_tool_approvals_json: PendingBotTemplateApproval[] | null
}

function rowToTemplateState(r: BotTemplateRow): BotTemplatePromptState {
  const mode: BotUserPromptMode = r.user_prompt_mode === 'fork_override' ? 'fork_override' : 'append_rules'
  const pending = Array.isArray(r.pending_tool_approvals_json) ? r.pending_tool_approvals_json : []
  const overrides = r.user_tool_overrides && typeof r.user_tool_overrides === 'object' ? r.user_tool_overrides : {}
  const effectivePrompt = composeBotTemplatePrompt({
    templateBasePrompt: r.template_base_prompt,
    userPromptMode: mode,
    userRulesText: r.user_rules_text,
    userForkedPrompt: r.user_forked_prompt,
  })
  return {
    botId: r.id,
    templateId: r.template_id,
    templateBasePrompt: r.template_base_prompt,
    templateBaseSnapshot: r.template_base_snapshot,
    userPromptMode: mode,
    userRulesText: r.user_rules_text,
    userForkedPrompt: r.user_forked_prompt,
    userToolOverrides: overrides,
    approvedTemplateVersion: r.approved_template_version,
    pendingToolApprovals: pending,
    hasPromptConflict: mode === 'fork_override' && hasConflictMarkers(r.user_forked_prompt),
    effectivePrompt,
  }
}

export async function getBotTemplateState(db: SqlRunner, botId: string): Promise<BotTemplatePromptState> {
  const row = (await db.query<BotTemplateRow>(
    `SELECT id, template_id, template_base_prompt, template_base_snapshot, user_prompt_mode,
            user_rules_text, user_forked_prompt, user_tool_overrides, approved_template_version,
            pending_tool_approvals_json
       FROM bots
      WHERE id = $1 AND status <> 'deleted'
      LIMIT 1`,
    [botId],
  )).rows[0]
  if (!row) throw new ProtocolError('E_NOT_FOUND', `bot "${botId}" not found`, { botId })
  return rowToTemplateState(row)
}

export interface BotTemplateToolAccessDecision {
  allowed: boolean
  code?: 'E_APPROVAL_REQUIRED' | 'E_FORBIDDEN'
  reason?: string
  approvalId?: string
  kind?: 'act_tool' | 'outbound_domain'
  target?: string
}

/**
 * Runtime enforcement of Bot template upgrade governance (`pending_user_approval` & `user_tool_overrides`).
 * Called on BOTH `/api/v1/mcp/gateway` (`aa`) and official `/api/v1/mcp` (`anywhere`) tool invocation paths
 * so newly introduced `tier: 'act'` tools or `network:outbound` domains are strictly blocked until approved!
 */
export async function checkBotTemplateToolAccess(
  db: SqlRunner,
  botId: string,
  opts: {
    pluginId?: string | undefined
    toolName: string
    gatewayToolName?: string | undefined
    declaredOutboundDomains?: readonly string[] | undefined
  },
): Promise<BotTemplateToolAccessDecision> {
  const row = (await db.query<{
    user_tool_overrides: Record<string, 'allow' | 'deny'> | null
    pending_tool_approvals_json: PendingBotTemplateApproval[] | null
  }>(
    `SELECT user_tool_overrides, pending_tool_approvals_json
       FROM bots
      WHERE id = $1 AND status <> 'deleted'
      LIMIT 1`,
    [botId],
  )).rows[0]
  if (!row) return { allowed: true }

  const overrides = row.user_tool_overrides && typeof row.user_tool_overrides === 'object' ? row.user_tool_overrides : {}
  const approvals = Array.isArray(row.pending_tool_approvals_json) ? row.pending_tool_approvals_json : []

  const toolKeys = opts.gatewayToolName && opts.gatewayToolName !== opts.toolName
    ? [opts.toolName, opts.gatewayToolName]
    : [opts.toolName]

  // 1. Explicit user deny override on the tool takes immediate effect
  for (const tk of toolKeys) {
    if (overrides[tk] === 'deny') {
      return {
        allowed: false,
        code: 'E_FORBIDDEN',
        kind: 'act_tool',
        target: tk,
        reason: `Tool "${tk}" is denied by Bot template override on "${botId}".`,
      }
    }
  }

  // 2. Unapproved (pending_user_approval) or rejected `act_tool` from template upgrade blocks invocation
  for (const ap of approvals) {
    if (ap.kind !== 'act_tool') continue
    if (!toolKeys.includes(ap.target)) continue
    if (opts.pluginId && ap.pluginId !== opts.pluginId) continue
    if (ap.status === 'pending_user_approval') {
      return {
        allowed: false,
        code: 'E_APPROVAL_REQUIRED',
        approvalId: ap.id,
        kind: 'act_tool',
        target: ap.target,
        reason: `Elevated act tool "${ap.target}" introduced by template upgrade requires explicit user approval before execution.`,
      }
    }
    if (ap.status === 'rejected' && overrides[ap.target] !== 'allow') {
      return {
        allowed: false,
        code: 'E_FORBIDDEN',
        approvalId: ap.id,
        kind: 'act_tool',
        target: ap.target,
        reason: `Elevated act tool "${ap.target}" was rejected by user during template upgrade.`,
      }
    }
  }

  // 3. Unapproved / rejected `network:outbound` domains declared by this plugin block execution for this Bot
  if (opts.pluginId) {
    const declaredSet = new Set((opts.declaredOutboundDomains ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean))
    for (const ap of approvals) {
      if (ap.kind !== 'outbound_domain') continue
      if (ap.pluginId !== opts.pluginId) continue
      const dom = ap.target.trim().toLowerCase()
      if (declaredSet.size > 0 && !declaredSet.has(dom)) continue
      if (ap.status === 'pending_user_approval') {
        return {
          allowed: false,
          code: 'E_APPROVAL_REQUIRED',
          approvalId: ap.id,
          kind: 'outbound_domain',
          target: dom,
          reason: `Plugin "${opts.pluginId}" introduced outbound domain "${dom}" on template upgrade and requires explicit user approval before execution.`,
        }
      }
      if (ap.status === 'rejected' && overrides[`domain:${dom}`] !== 'allow') {
        return {
          allowed: false,
          code: 'E_FORBIDDEN',
          approvalId: ap.id,
          kind: 'outbound_domain',
          target: dom,
          reason: `Plugin "${opts.pluginId}" outbound domain "${dom}" was rejected by user during template upgrade.`,
        }
      }
    }
    for (const dom of declaredSet) {
      if (overrides[`domain:${dom}`] === 'deny') {
        return {
          allowed: false,
          code: 'E_FORBIDDEN',
          kind: 'outbound_domain',
          target: dom,
          reason: `Plugin "${opts.pluginId}" outbound domain "${dom}" is denied by Bot override.`,
        }
      }
    }
  }

  return { allowed: true }
}

export async function updateBotTemplatePrompt(
  db: Db,
  botId: string,
  patch: {
    userPromptMode?: BotUserPromptMode | undefined
    userRulesText?: string | null | undefined
    userForkedPrompt?: string | null | undefined
    templateBasePrompt?: string | null | undefined
    resolveConflict?: boolean | undefined
  },
  now = Date.now(),
): Promise<BotTemplatePromptState> {
  const row = await db.tx(async (tx) => {
    const locked = (await tx.query<BotTemplateRow>(
      `SELECT id, template_id, template_base_prompt, template_base_snapshot, user_prompt_mode,
              user_rules_text, user_forked_prompt, user_tool_overrides, approved_template_version,
              pending_tool_approvals_json
         FROM bots
        WHERE id = $1 AND status <> 'deleted'
        FOR UPDATE`,
      [botId],
    )).rows[0]
    if (!locked) throw new ProtocolError('E_NOT_FOUND', `bot "${botId}" not found`, { botId })
    const cur = rowToTemplateState(locked)

    const nextMode: BotUserPromptMode = patch.userPromptMode ?? cur.userPromptMode
    const nextBase = patch.templateBasePrompt !== undefined ? patch.templateBasePrompt : cur.templateBasePrompt
    let nextSnapshot = cur.templateBaseSnapshot
    let nextRules = patch.userRulesText !== undefined ? patch.userRulesText : cur.userRulesText
    let nextForked = patch.userForkedPrompt !== undefined ? patch.userForkedPrompt : cur.userForkedPrompt

    if (nextMode === 'fork_override') {
      // Capture base snapshot when first entering fork_override or when explicitly resolving a conflict.
      if (cur.userPromptMode !== 'fork_override' && nextSnapshot === null) {
        nextSnapshot = nextBase ?? ''
      }
      if (patch.resolveConflict === true) {
        if (hasConflictMarkers(nextForked)) {
          throw new ProtocolError('E_VALIDATION', 'remove all three-way conflict markers before resolving prompt conflict')
        }
        nextSnapshot = nextBase ?? nextSnapshot
      }
      if (nextForked === null || nextForked === undefined) {
        nextForked = nextBase ?? ''
      }
    } else {
      if (nextRules === undefined) nextRules = cur.userRulesText
    }

    return (await tx.query<BotTemplateRow>(
      `UPDATE bots
          SET template_base_prompt = $2,
              template_base_snapshot = $3,
              user_prompt_mode = $4,
              user_rules_text = $5,
              user_forked_prompt = $6,
              updated_at = $7,
              version = version + 1
        WHERE id = $1 AND status <> 'deleted'
        RETURNING id, template_id, template_base_prompt, template_base_snapshot, user_prompt_mode,
                  user_rules_text, user_forked_prompt, user_tool_overrides, approved_template_version,
                  pending_tool_approvals_json`,
      [botId, nextBase, nextSnapshot, nextMode, nextRules, nextForked, now],
    )).rows[0]
  })
  if (!row) throw new ProtocolError('E_NOT_FOUND', `bot "${botId}" not found`, { botId })
  return rowToTemplateState(row)
}

export async function applyBotTemplateUpgrade(
  db: Db,
  botId: string,
  input: TemplateUpgradeInput,
  now = Date.now(),
): Promise<TemplateUpgradeOutcome> {
  return db.tx(async (tx) => {
    const locked = (await tx.query<BotTemplateRow>(
      `SELECT id, template_id, template_base_prompt, template_base_snapshot, user_prompt_mode,
              user_rules_text, user_forked_prompt, user_tool_overrides, approved_template_version,
              pending_tool_approvals_json
         FROM bots
        WHERE id = $1 AND status <> 'deleted'
        FOR UPDATE`,
      [botId],
    )).rows[0]
    if (!locked) throw new ProtocolError('E_NOT_FOUND', `bot "${botId}" not found`, { botId })
    const cur = rowToTemplateState(locked)
    const fromVersion = input.fromVersion !== undefined ? input.fromVersion : cur.approvedTemplateVersion

    const mergedPrompt = applyTemplatePromptUpgrade({
      userPromptMode: cur.userPromptMode,
      oldBasePrompt: cur.templateBasePrompt,
      templateBaseSnapshot: cur.templateBaseSnapshot,
      userRulesText: cur.userRulesText,
      userForkedPrompt: cur.userForkedPrompt,
      newBasePrompt: input.newBasePrompt,
      toVersion: input.toVersion,
    })

    const diff = diffTemplateElevatedCapabilities({
      pluginId: input.pluginId,
      templateId: input.templateId,
      fromVersion,
      toVersion: input.toVersion,
      prevActTools: input.prevActTools ?? [],
      nextActTools: input.nextActTools ?? [],
      prevReadTools: input.prevReadTools ?? [],
      nextReadTools: input.nextReadTools ?? [],
      prevOutboundDomains: input.prevOutboundDomains ?? [],
      nextOutboundDomains: input.nextOutboundDomains ?? [],
      existingOverrides: cur.userToolOverrides,
      existingApprovals: cur.pendingToolApprovals,
      now,
    })

    const hasPendingForVersion = diff.mergedApprovals.some((a) => a.status === 'pending_user_approval')
    const nextApprovedVersion = hasPendingForVersion ? cur.approvedTemplateVersion : input.toVersion

    // Auto-adopt new read-only tools unless user explicitly denied them.
    for (const rt of diff.autoAdoptedReadTools) {
      await tx.query(
        `INSERT INTO agent_tool_policies (agent_id, tool, allowed, updated_at)
         VALUES ($1, $2, TRUE, $3)
         ON CONFLICT (agent_id, tool) DO NOTHING`,
        [botId, rt, now],
      )
    }
    const upd = await tx.query<BotTemplateRow>(
      `UPDATE bots
          SET template_id = COALESCE(template_id, $2),
              template_base_prompt = $3,
              template_base_snapshot = $4,
              user_rules_text = $5,
              user_forked_prompt = $6,
              approved_template_version = $7,
              pending_tool_approvals_json = $8::jsonb,
              updated_at = $9,
              version = version + 1
        WHERE id = $1 AND status <> 'deleted'
        RETURNING id, template_id, template_base_prompt, template_base_snapshot, user_prompt_mode,
                  user_rules_text, user_forked_prompt, user_tool_overrides, approved_template_version,
                  pending_tool_approvals_json`,
      [
        botId,
        input.templateId,
        mergedPrompt.nextBasePrompt,
        mergedPrompt.nextBaseSnapshot,
        mergedPrompt.nextUserRulesText,
        mergedPrompt.nextUserForkedPrompt,
        nextApprovedVersion,
        JSON.stringify(diff.mergedApprovals),
        now,
      ],
    )
    const row = upd.rows[0]
    if (!row) throw new ProtocolError('E_NOT_FOUND', `bot "${botId}" not found`, { botId })
    return {
      botId,
      templateId: input.templateId,
      fromVersion,
      toVersion: input.toVersion,
      promptMergeStatus: mergedPrompt.status,
      hasPromptConflict: mergedPrompt.hasConflict,
      autoAdoptedReadTools: diff.autoAdoptedReadTools,
      addedPendingApprovals: diff.addedPendingApprovals,
      approvedTemplateVersion: nextApprovedVersion,
      state: rowToTemplateState(row),
    }
  })
}

export async function decideBotTemplateApproval(
  db: Db,
  botId: string,
  approvalId: string,
  decision: 'approve' | 'reject',
  now = Date.now(),
): Promise<{ ok: true; approval: PendingBotTemplateApproval; state: BotTemplatePromptState }> {
  return db.tx(async (tx) => {
    const locked = (await tx.query<BotTemplateRow>(
      `SELECT id, template_id, template_base_prompt, template_base_snapshot, user_prompt_mode,
              user_rules_text, user_forked_prompt, user_tool_overrides, approved_template_version,
              pending_tool_approvals_json
         FROM bots
        WHERE id = $1 AND status <> 'deleted'
        FOR UPDATE`,
      [botId],
    )).rows[0]
    if (!locked) throw new ProtocolError('E_NOT_FOUND', `bot "${botId}" not found`, { botId })
    const cur = rowToTemplateState(locked)
    const idx = cur.pendingToolApprovals.findIndex((a) => a.id === approvalId)
    if (idx === -1) {
      throw new ProtocolError('E_NOT_FOUND', `template approval "${approvalId}" not found on bot "${botId}"`, {
        botId,
        approvalId,
      })
    }
    const target = cur.pendingToolApprovals[idx]!
    const updatedItem: PendingBotTemplateApproval = {
      ...target,
      status: decision === 'approve' ? 'approved' : 'rejected',
      decidedAt: now,
    }
    const nextApprovals = cur.pendingToolApprovals.map((a, i) => (i === idx ? updatedItem : a))
    const nextOverrides: Record<string, 'allow' | 'deny'> = { ...cur.userToolOverrides }
    const overrideKey = target.kind === 'outbound_domain' ? `domain:${target.target}` : target.target
    nextOverrides[overrideKey] = decision === 'approve' ? 'allow' : 'deny'

    const stillPendingForVersion = nextApprovals.some(
      (a) => a.toVersion === target.toVersion && a.status === 'pending_user_approval',
    )
    const nextApprovedVersion = !stillPendingForVersion ? target.toVersion : cur.approvedTemplateVersion

    if (target.kind === 'act_tool') {
      await tx.query(
        `INSERT INTO agent_tool_policies (agent_id, tool, allowed, updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (agent_id, tool) DO UPDATE SET
           allowed = EXCLUDED.allowed,
           updated_at = EXCLUDED.updated_at`,
        [botId, target.target, decision === 'approve', now],
      )
    }
    const upd = await tx.query<BotTemplateRow>(
      `UPDATE bots
          SET user_tool_overrides = $2::jsonb,
              pending_tool_approvals_json = $3::jsonb,
              approved_template_version = $4,
              updated_at = $5,
              version = version + 1
        WHERE id = $1 AND status <> 'deleted'
        RETURNING id, template_id, template_base_prompt, template_base_snapshot, user_prompt_mode,
                  user_rules_text, user_forked_prompt, user_tool_overrides, approved_template_version,
                  pending_tool_approvals_json`,
      [botId, JSON.stringify(nextOverrides), JSON.stringify(nextApprovals), nextApprovedVersion, now],
    )
    const row = upd.rows[0]
    if (!row) throw new ProtocolError('E_NOT_FOUND', `bot "${botId}" not found`, { botId })
    return { ok: true, approval: updatedItem, state: rowToTemplateState(row) }
  })
}

/**
 * Automatically run template upgrade governance across all Bots bound to templates of an upgraded plugin.
 */
export async function upgradeBotsForPluginManifest(
  db: Db,
  prev: InstalledPluginRecord,
  next: InstalledPluginRecord,
  now = Date.now(),
): Promise<TemplateUpgradeOutcome[]> {
  const prevTemplates = new Map((prev.manifest.contributes?.botTemplates ?? []).map((t) => [`${prev.pluginId}:${t.key}`, t]))
  const nextTemplates = new Map((next.manifest.contributes?.botTemplates ?? []).map((t) => [`${next.pluginId}:${t.key}`, t]))
  if (nextTemplates.size === 0) return []

  const prevToolTier = new Map((prev.manifest.contributes?.tools ?? []).map((t) => [t.name, t.tier]))
  const nextToolTier = new Map((next.manifest.contributes?.tools ?? []).map((t) => [t.name, t.tier]))
  const prevDomains = extractOutboundDomains(prev.manifest.permissions ?? [])
  const nextDomains = extractOutboundDomains(next.manifest.permissions ?? [])

  const rows = (await db.query<{ id: string; template_id: string }>(
    `SELECT id, template_id FROM bots WHERE template_id = ANY($1::text[]) AND status <> 'deleted'`,
    [[...nextTemplates.keys()]],
  )).rows

  const outcomes: TemplateUpgradeOutcome[] = []
  for (const r of rows) {
    const nextTpl = nextTemplates.get(r.template_id)
    if (!nextTpl) continue
    const prevTpl = prevTemplates.get(r.template_id)
    const prevPluginTools = new Set<string>(prevTpl?.defaultToolGrants.pluginTools ?? [])
    const nextPluginTools = new Set<string>(nextTpl.defaultToolGrants.pluginTools ?? [])
    for (const t of prev.manifest.contributes?.tools ?? []) {
      if (t.recommendedTargets?.botTemplates?.includes(r.template_id)) prevPluginTools.add(t.name)
    }
    for (const t of next.manifest.contributes?.tools ?? []) {
      if (t.recommendedTargets?.botTemplates?.includes(r.template_id)) nextPluginTools.add(t.name)
    }

    const prevActTools = [...prevPluginTools].filter((t) => prevToolTier.get(t) === 'act')
    const nextActTools = [...nextPluginTools].filter((t) => nextToolTier.get(t) === 'act')
    const prevReadTools = [...prevPluginTools].filter((t) => prevToolTier.get(t) !== 'act')
    const nextReadTools = [...nextPluginTools].filter((t) => nextToolTier.get(t) !== 'act')

    const outcome = await applyBotTemplateUpgrade(
      db,
      r.id,
      {
        pluginId: next.pluginId,
        templateId: r.template_id,
        fromVersion: prev.version,
        toVersion: next.version,
        newBasePrompt: resolveLocalizedText(nextTpl.baseSystemPrompt, 'zh'),
        prevActTools,
        nextActTools,
        prevReadTools,
        nextReadTools,
        prevOutboundDomains: prevDomains,
        nextOutboundDomains: nextDomains,
      },
      now,
    )
    outcomes.push(outcome)
  }
  return outcomes
}
