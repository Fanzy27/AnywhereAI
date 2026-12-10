/**
 * Information-source extraction pipeline: windows, candidates, proposals, delivery acceptances, policies.
 * Own work. Source docs: docs/backend/source-extraction-pipeline.md (design) + information-sources.md (ingest).
 * These types are shared by core, the monitor bot (MCP tools) and the web client; kind-specific payloads are
 * discriminated unions so that a stored candidate can always be validated again on read.
 */
import { z } from 'zod'
import { looseObject, Id, EpochMs, IsoInstant, ShortText } from './common.ts'

// ── windows ───────────────────────────────────────────────────────────────────────────────────────────────
export const WindowState = z.enum(['closed', 'processing', 'done', 'skipped', 'failed'])
export type WindowState = z.infer<typeof WindowState>
export const WindowClosedReason = z.enum(['idle', 'size', 'meeting_end', 'manual', 'import_end'])
export const SourceWindowSchema = looseObject({
  id: Id,
  sourceId: Id,
  subjectId: z.string().max(300).optional(),
  subjectKind: z.string().max(40).optional(),
  fromEventId: z.number().int().min(1),
  toEventId: z.number().int().min(1),
  eventCount: z.number().int().min(0),
  firstOccurredAt: EpochMs.optional(),
  lastOccurredAt: EpochMs.optional(),
  closedReason: WindowClosedReason,
  state: WindowState,
  attempts: z.number().int().min(0),
  lastError: z.string().max(2000).optional(),
  closedAt: EpochMs,
  processedAt: EpochMs.optional(),
})
export type SourceWindow = z.infer<typeof SourceWindowSchema>

// ── evidence / dedupe ─────────────────────────────────────────────────────────────────────────────────────
export const EvidenceRef = z
  .object({
    sourceId: Id,
    externalId: z.string().min(1).max(400),
    occurredAt: IsoInstant.optional(),
    /** verbatim substring of the source event text (core verifies it) */
    quote: z.string().min(1).max(2000).optional(),
    subjectId: z.string().max(300).optional(),
  })
  .strict()
export type EvidenceRef = z.infer<typeof EvidenceRef>

export const DedupeHit = z
  .object({ path: z.string().min(1).max(400), section: z.string().max(200).optional(), score: z.number().min(0).max(1), excerpt: z.string().max(600).optional() })
  .strict()
export type DedupeHit = z.infer<typeof DedupeHit>
export const DedupeAction = z.enum(['new', 'append', 'update', 'suppress'])
export const DedupeInfo = z.object({ hits: z.array(DedupeHit).max(20).default([]), action: DedupeAction.default('new') }).strict()
export type DedupeInfo = z.infer<typeof DedupeInfo>

// ── candidate kinds ──────────────────────────────────────────────────────────────────────────────────────
export const CandidateKind = z.enum(['doc_patch', 'todo', 'task'])
export type CandidateKind = z.infer<typeof CandidateKind>
export const CandidateStatus = z.enum(['pending', 'needs_review', 'approved', 'rejected', 'applied', 'superseded', 'expired'])
export type CandidateStatus = z.infer<typeof CandidateStatus>

export const DocTargetSchema = z
  .object({
    path: z.string().min(1).max(400),
    section: z.string().max(200).optional(),
    /** revision the model read; 0 means "must not exist" (create) */
    base_revision: z.number().int().min(0),
    create: z.boolean().default(false),
    /** template id for `create` (e.g. 'note' | 'project') */
    template: z.string().max(60).optional(),
  })
  .strict()
export const PatchOpSchema = z
  .object({
    op: z.enum(['append', 'replace_text', 'set_field']),
    text: z.string().min(1).max(20000),
    /** required by replace_text: the exact substring to replace (must occur exactly once) */
    find: z.string().min(1).max(4000).optional(),
  })
  .strict()

const CandidateBase = { title: z.string().trim().min(1).max(500), confidence: z.number().min(0).max(1), evidence: z.array(EvidenceRef).min(1).max(20) }

export const DocPatchDraft = z
  .object({ kind: z.literal('doc_patch'), ...CandidateBase, target: DocTargetSchema, patch: PatchOpSchema, why: z.string().max(2000).default('') })
  .strict()
export const TodoDraft = z
  .object({
    kind: z.literal('todo'),
    ...CandidateBase,
    target: z.object({ path: z.string().min(1).max(400), section: z.string().max(200).default('## 待办'), base_revision: z.number().int().min(0) }).strict(),
    line: z
      .object({
        text: z.string().trim().min(1).max(500),
        due: z.string().max(40).optional(),
        prio: z.enum(['high', 'medium', 'low']).optional(),
        project: z.string().max(200).optional(),
        source: z.string().max(300).optional(),
        detailDoc: z.string().max(400).optional(),
        notes: z.string().max(10000).optional(),
        acceptance: z.array(z.string().trim().min(1).max(1000)).max(30).optional(),
        links: z.array(z.string().trim().min(1).max(400)).max(20).optional(),
      })
      .strict(),
    why: z.string().max(2000).default(''),
  })
  .strict()
export const SideEffectKind = z.enum(['doc_write', 'external_send', 'device_tool', 'spend', 'delete'])
export const SideEffect = z.object({ kind: SideEffectKind, detail: z.string().max(1000).default('') }).strict()
export type SideEffect = z.infer<typeof SideEffect>
export const TaskUrgency = z.enum(['normal', 'urgent', 'critical'])
export type TaskUrgency = z.infer<typeof TaskUrgency>
export const TaskDraft = z
  .object({
    kind: z.literal('task'),
    ...CandidateBase,
    goal: z.string().trim().min(1).max(20000),
    doneWhen: z.array(z.string().trim().min(1).max(2000)).min(1).max(50),
    sideEffectsHint: z.array(SideEffect).max(10).default([]),
    urgency: TaskUrgency.default('normal'),
    project: z.string().max(200).optional(),
    why: z.string().max(2000).default(''),
  })
  .strict()

/** What the monitor agent hands to core (`candidate_write`). */
export const CandidateDraft = z.discriminatedUnion('kind', [DocPatchDraft, TodoDraft, TaskDraft])
export type CandidateDraft = z.infer<typeof CandidateDraft>

export const CandidateSchema = looseObject({
  id: Id,
  sourceId: Id,
  windowId: Id.optional(),
  kind: CandidateKind,
  title: z.string().max(500),
  confidence: z.number().min(0).max(1),
  evidence: z.array(EvidenceRef).max(20),
  payload: z.json(),
  dedupe: DedupeInfo.optional(),
  status: CandidateStatus,
  decisionBy: z.enum(['user', 'system']).optional(),
  decisionAt: EpochMs.optional(),
  decisionReason: z.string().max(2000).optional(),
  appliedChangesetId: Id.optional(),
  proposalId: Id.optional(),
  createdAt: EpochMs,
  expiresAt: EpochMs.optional(),
})
export type Candidate = z.infer<typeof CandidateSchema>

// ── proposals (Anywhere's assessment) ────────────────────────────────────────────────────────────────────
export const ProposalRisk = z.enum(['low', 'medium', 'high'])
export const ProposalTarget = z
  .object({
    mode: z.enum(['reuse', 'new', 'project_bot']),
    /** reuse */
    sessionId: Id.optional(),
    context: z
      .object({ turns: z.number().int().min(0).optional(), cwd: z.string().max(4096).optional(), taskId: Id.optional(), summary: z.string().max(1000).optional() })
      .strict()
      .optional(),
    /** project_bot */
    projectId: Id.optional(),
    botAgentId: Id.optional(),
    fallbackMode: z.enum(['reuse', 'new']).optional(),
    /** new */
    agentId: Id.optional(),
    deviceId: Id.optional(),
    cwd: z.string().max(4096).optional(),
    permission: z.enum(['read', 'write', 'full']).optional(),
    modeId: z.string().max(120).optional(),
    title: z.string().max(500).optional(),
    /** new: model / reasoning effort from the device catalogue (`node.agent.catalog`); absent = the agent's default */
    model: z.string().max(200).optional(),
    effort: z.string().max(100).optional(),
  })
  .strict()
export type ProposalTarget = z.infer<typeof ProposalTarget>
export const ProposalStatus = z.enum(['draft', 'pending', 'approved', 'dispatched', 'running', 'awaiting_acceptance', 'done', 'failed', 'rejected', 'deferred'])
export type ProposalStatus = z.infer<typeof ProposalStatus>
export const AcceptanceMode = z.enum(['user', 'auto'])
export const ProposalSchema = looseObject({
  id: Id,
  candidateId: Id.optional(),
  title: z.string().max(500),
  goal: z.string().max(20000),
  doneWhen: z.array(z.string().max(2000)).max(50),
  target: ProposalTarget,
  message: z.string().max(8000),
  sideEffects: z.array(SideEffect).max(20),
  budget: z.object({ tokens: z.number().int().min(0).optional(), minutes: z.number().int().min(0).optional() }).strict().optional(),
  risk: ProposalRisk,
  contentHash: z.string().max(200),
  status: ProposalStatus,
  taskId: Id.optional(),
  resultSummary: z.string().max(20000).optional(),
  rejectionReason: z.string().max(2000).optional(),
  evidence: z.array(EvidenceRef).max(20).optional(),
  createdAt: EpochMs,
  updatedAt: EpochMs,
})
export type Proposal = z.infer<typeof ProposalSchema>

/** Anywhere's assessment result for one task candidate or standalone proposal (`proposal_create`). */
export const AssessmentDraft = z
  .object({
    candidateId: Id.optional(),
    feasible: z.boolean(),
    target: ProposalTarget.optional(),
    reason: z.string().max(2000).default(''),
    message: z.string().max(8000).optional(),
    goal: z.string().max(20000).optional(),
    doneWhen: z.array(z.string().max(2000)).max(50).optional(),
    sideEffects: z.array(SideEffect).max(20).optional(),
    budget: z.object({ tokens: z.number().int().min(0).optional(), minutes: z.number().int().min(0).optional() }).strict().optional(),
    risk: ProposalRisk.optional(),
  })
  .strict()
export type AssessmentDraft = z.infer<typeof AssessmentDraft>

export const AcceptanceDocLinkSchema = z
  .object({
    path: z.string().min(1).max(400),
    title: z.string().max(200).optional(),
  })
  .strict()
export type AcceptanceDocLink = z.infer<typeof AcceptanceDocLinkSchema>

/** Device-hosted read-only deliverable file attached to an acceptance card (path not limited to the Vault). */
export const AcceptanceFileLinkSchema = z
  .object({
    deviceId: Id.optional(),
    deviceName: z.string().max(200).optional(),
    path: z.string().min(1).max(4000).optional(),
    /** Optional Hub-hosted attachment id (`att_*`) so downloads work even when the source device goes offline. */
    attachmentId: Id.optional(),
    name: z.string().max(500).optional(),
    size: z.number().int().nonnegative().optional(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
    title: z.string().max(200).optional(),
    description: z.string().max(500).optional(),
    mimeType: z.string().max(120).optional(),
  })
  .strict()
  .refine((v) => Boolean((v.deviceId && v.path) || v.attachmentId), {
    message: 'file requires (deviceId + path) or attachmentId',
  })
export type AcceptanceFileLink = z.infer<typeof AcceptanceFileLinkSchema>

/** Clickable http(s) URL attached to an acceptance card (including local deployed sites such as http://localhost:3000). */
export const AcceptanceUrlLinkSchema = z
  .object({
    url: z.string().min(1).max(4000),
    title: z.string().max(200).optional(),
    description: z.string().max(500).optional(),
  })
  .strict()
export type AcceptanceUrlLink = z.infer<typeof AcceptanceUrlLinkSchema>

/** Inline previewable image/screenshot attached to an acceptance card (device file, Hub attachment, or http(s) URL). */
export const AcceptanceImageSchema = z
  .object({
    deviceId: Id.optional(),
    deviceName: z.string().max(200).optional(),
    path: z.string().min(1).max(4000).optional(),
    attachmentId: Id.optional(),
    url: z.string().min(1).max(4000).optional(),
    title: z.string().max(200).optional(),
    caption: z.string().max(500).optional(),
    mimeType: z.string().max(120).optional(),
  })
  .strict()
  .refine((v) => Boolean((v.deviceId && v.path) || v.attachmentId || v.url), {
    message: 'image requires (deviceId + path), attachmentId, or url',
  })
export type AcceptanceImage = z.infer<typeof AcceptanceImageSchema>

const SOURCE_CODE_EXTS: ReadonlySet<string> = new Set([
  '.ts', '.tsx', '.mts', '.cts',
  '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.pyw', '.pyi',
  '.go', '.rs', '.java', '.kt', '.kts', '.swift',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.cs', '.m', '.mm',
  '.rb', '.php', '.scala', '.dart', '.lua', '.r',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
  '.sql', '.css', '.scss', '.sass', '.less',
  '.vue', '.svelte', '.astro',
  '.sol', '.zig', '.nim', '.ex', '.exs', '.erl', '.clj', '.cljs', '.hs', '.ml', '.fs',
  '.proto', '.graphql', '.gql', '.tf', '.hcl',
])

const SOURCE_CODE_NAMES: ReadonlySet<string> = new Set([
  'dockerfile', 'makefile', 'cmakelists.txt', 'justfile', 'rakefile', 'gemfile',
])

/** True when a path looks like source code (not recommended as an end-user acceptance deliverable). */
export function isSourceCodeFilePath(rawPath: string): boolean {
  const clean = rawPath.split(/[?#]/)[0] ?? rawPath
  const name = clean.slice(Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\')) + 1)
  if (!name) return false
  const lower = name.toLowerCase()
  if (SOURCE_CODE_NAMES.has(lower)) return true
  const dot = lower.lastIndexOf('.')
  if (dot <= 0) return false
  return SOURCE_CODE_EXTS.has(lower.slice(dot))
}

export const AcceptanceTodoLinkSchema = z
  .object({
    todoId: z.string().min(1).max(120),
    docPath: z.string().min(1).max(400),
    text: z.string().max(500).optional(),
  })
  .strict()
export type AcceptanceTodoLink = z.infer<typeof AcceptanceTodoLinkSchema>

export const AcceptanceCompletedTodoSchema = z
  .object({
    todoId: z.string().min(1).max(120),
    docPath: z.string().min(1).max(400),
    changesetId: z.string().min(1).max(120).optional(),
    completedAt: EpochMs,
  })
  .strict()
export type AcceptanceCompletedTodo = z.infer<typeof AcceptanceCompletedTodoSchema>

export const InboxCardKindSchema = z.enum(['acceptance', 'blocker'])
export type InboxCardKind = z.infer<typeof InboxCardKindSchema>

export const BlockerKindSchema = z.enum(['credential', 'permission', 'decision', 'input'])
export type BlockerKind = z.infer<typeof BlockerKindSchema>

export const InboxInputOptionSchema = z
  .object({
    id: z.string().min(1).max(120),
    label: z.string().min(1).max(500),
    hint: z.string().max(1000).optional(),
  })
  .strict()
export type InboxInputOption = z.infer<typeof InboxInputOptionSchema>

export const AcceptanceReplySchema = z
  .object({
    id: z.string().min(1).max(120),
    by: z.enum(['user', 'agent']),
    action: z.enum(['reply', 'accept', 'reject', 'update']).optional(),
    text: z.string().min(1).max(4000),
    createdAt: EpochMs,
  })
  .strict()
export type AcceptanceReply = z.infer<typeof AcceptanceReplySchema>

export const AcceptanceDiffFileStatSchema = looseObject({
  path: z.string().min(1).max(1000),
  added: z.number().int().min(0).optional(),
  removed: z.number().int().min(0).optional(),
})
export type AcceptanceDiffFileStat = z.infer<typeof AcceptanceDiffFileStatSchema>

export const AcceptanceDiffSnapshotSchema = looseObject({
  filesChanged: z.number().int().min(0),
  insertions: z.number().int().min(0).optional(),
  deletions: z.number().int().min(0).optional(),
  files: z.array(AcceptanceDiffFileStatSchema).max(100).optional(),
  diffSummary: z.string().max(200_000).optional(),
  testOutput: z.string().max(200_000).optional(),
  attachmentId: Id.optional(),
  capturedAt: EpochMs.optional(),
})
export type AcceptanceDiffSnapshot = z.infer<typeof AcceptanceDiffSnapshotSchema>

export const AcceptanceLivenessStateSchema = z.enum(['ok', 'dispatch_error', 'stalled_silent'])
export type AcceptanceLivenessState = z.infer<typeof AcceptanceLivenessStateSchema>

export const AcceptanceStatus = z.enum(['pending', 'accepted', 'rejected'])
export const AcceptanceTurnStateSchema = z.enum(['drafting', 'needs_user', 'waiting_agent', 'reworking', 'stale_no_reply'])
export type AcceptanceTurnState = z.infer<typeof AcceptanceTurnStateSchema>
export const AcceptanceSchema = looseObject({
  id: Id,
  cardKind: InboxCardKindSchema.optional(),
  blockerKind: BlockerKindSchema.optional(),
  proposalId: Id.optional(),
  taskId: Id.optional(),
  parentTaskId: Id.optional(),
  parentTaskTitle: z.string().max(500).optional(),
  originSessionId: Id.optional(),
  ticketIds: z.array(Id).max(50).optional(),
  status: AcceptanceStatus,
  turnState: AcceptanceTurnStateSchema.optional(),
  userRepliedAt: EpochMs.optional(),
  staleNotifiedAt: EpochMs.optional(),
  readAt: EpochMs.optional(),
  draftFallbackAt: EpochMs.optional(),
  userLockedAt: EpochMs.optional(),
  reworkStartedAt: EpochMs.optional(),
  reworkLastEventAt: EpochMs.optional(),
  livenessState: AcceptanceLivenessStateSchema.optional(),
  livenessDetail: z.string().max(1000).optional(),
  livenessCheckedAt: EpochMs.optional(),
  title: z.string().max(500).optional(),
  context: z.string().max(8000).optional(),
  actionNeeded: z.string().max(4000).optional(),
  usageHint: z.string().max(4000).optional(),
  options: z.array(InboxInputOptionSchema).max(20).optional(),
  allowCustomInput: z.boolean().optional(),
  sensitiveInput: z.boolean().optional(),
  criteria: z.array(z.string().max(2000)).max(50).optional(),
  summary: z.string().max(20000).optional(),
  noDeliverablesReason: z.string().max(1000).optional(),
  diff: z.json().optional(),
  diffSnapshot: AcceptanceDiffSnapshotSchema.optional(),
  evidence: z.json().optional(),
  projectId: Id.optional(),
  projectName: z.string().max(200).optional(),
  projectSlug: z.string().max(160).optional(),
  projectDocPath: z.string().max(400).optional(),
  sessionId: Id.optional(),
  sessionTitle: z.string().max(500).optional(),
  docs: z.array(AcceptanceDocLinkSchema).max(20).optional(),
  files: z.array(AcceptanceFileLinkSchema).max(30).optional(),
  links: z.array(AcceptanceUrlLinkSchema).max(20).optional(),
  images: z.array(AcceptanceImageSchema).max(20).optional(),
  todos: z.array(AcceptanceTodoLinkSchema).max(20).optional(),
  completedTodos: z.array(AcceptanceCompletedTodoSchema).max(20).optional(),
  ownerAgentId: Id.optional(),
  ownerSessionId: Id.optional(),
  ownerName: z.string().max(200).optional(),
  replies: z.array(AcceptanceReplySchema).max(100).optional(),
  decidedBy: z.enum(['user', 'system']).optional(),
  decidedAt: EpochMs.optional(),
  reason: z.string().max(2000).optional(),
  decisionNote: z.string().max(2000).optional(),
  createdAt: EpochMs,
  updatedAt: EpochMs.optional(),
})
export type Acceptance = z.infer<typeof AcceptanceSchema>

// ── policy (graded approval, design §12.2) ──────────────────────────────────────────────────────────────
/** L0 off · L1 every candidate needs approval (default) · L2 auto-apply appends · L3 auto-apply (template creates allowed). */
export const PolicyLevel = z.enum(['off', 'approve', 'auto_append', 'auto_all'])
export type PolicyLevel = z.infer<typeof PolicyLevel>
export const PolicyZone = z.enum(['journal', 'knowledge', 'inbox', 'project', 'people', 'calendar', 'areas', 'other', 'any'])
export type PolicyZone = z.infer<typeof PolicyZone>
export const PolicyRule = z
  .object({
    candidateKind: CandidateKind.optional(),
    zone: PolicyZone.default('any'),
    level: PolicyLevel,
    /** minimum confidence for auto-apply (L2/L3) */
    threshold: z.number().min(0).max(1).default(0.8),
    /** automatic writes per source per day at this rule */
    dailyCap: z.number().int().min(0).max(1000).default(20),
  })
  .strict()
export type PolicyRule = z.infer<typeof PolicyRule>
export const ExtractionPolicySchema = looseObject({
  sourceId: Id,
  /** applies when no rule matches; 'approve' keeps the shipped default */
  defaultLevel: PolicyLevel,
  rules: z.array(PolicyRule).max(50),
  dailyCap: z.number().int().min(0).max(1000).optional(),
  updatedAt: EpochMs.optional(),
})
export type ExtractionPolicy = z.infer<typeof ExtractionPolicySchema>
export const POLICY_PRESETS = ['conservative', 'daily', 'hands_off'] as const
export type PolicyPreset = (typeof POLICY_PRESETS)[number]

// ── analysis status (source page) ────────────────────────────────────────────────────────────────────────
export const AnalysisStatusSchema = looseObject({
  sourceId: Id,
  configured: z.boolean(),
  model: z.string().max(200).optional(),
  paused: z.boolean(),
  cloudAnalysis: z.boolean(),
  pendingWindows: z.number().int().min(0),
  processingWindows: z.number().int().min(0),
  lastProcessedAt: EpochMs.optional(),
  lastError: z.string().max(2000).optional(),
  candidates24h: z.record(z.string(), z.number().int().min(0)),
  tokens24h: z.number().int().min(0),
  nextRunHintMs: z.number().int().min(0).optional(),
})
export type AnalysisStatus = z.infer<typeof AnalysisStatusSchema>

export const CandidateListQuery = z.object({
  status: CandidateStatus.optional(),
  kind: CandidateKind.optional(),
  source: Id.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.coerce.number().int().min(0).optional(),
})
export const CandidateDecision = z.object({
  action: z.enum(['approve', 'reject']),
  /** approve only: apply the exact body the user saw; a changed payload is a conflict */
  expectedTitle: z.string().max(500).optional(),
  reason: z.string().max(2000).optional(),
  /** approve todo/doc: optional inline edits made by the user in the card (full replacement payload) */
  payload: z.unknown().optional(),
})
export const CandidateBatchDecision = z
  .object({
    ids: z.array(Id).min(1).max(25),
    action: z.enum(['approve', 'reject']),
    reason: z.string().max(2000).optional(),
    /** Safety guard: default only 'todo' is batch-approvable; 'doc_patch' is allowed only if op==='append' && !create. */
    allowDocPatchAppend: z.boolean().default(false),
    /** Optional: allow rebasing todo append when doc changed externally before batch (default false -> strict E_CONFLICT). */
    rebaseStaleTodos: z.boolean().default(false),
  })
  .strict()
export type CandidateBatchDecision = z.infer<typeof CandidateBatchDecision>

export const CandidateBatchItemResult = z.object({
  id: Id,
  ok: z.boolean(),
  status: z.enum(['applied', 'rejected', 'skipped', 'failed']),
  kind: CandidateKind.optional(),
  changesetId: Id.optional(),
  targetPath: z.string().max(512).optional(),
  error: z.object({ code: z.string().min(1).max(64), message: z.string().max(2000) }).optional(),
})
export type CandidateBatchItemResult = z.infer<typeof CandidateBatchItemResult>

export const CandidateBatchDecideResponse = z.object({
  ok: z.boolean(),
  action: z.enum(['approve', 'reject']),
  total: z.number().int().min(0),
  succeededCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  results: z.array(CandidateBatchItemResult),
})
export type CandidateBatchDecideResponse = z.infer<typeof CandidateBatchDecideResponse>
export const ProposalDecision = z.object({
  action: z.enum(['approve', 'reject', 'defer']),
  reason: z.string().max(2000).optional(),
  /** approve: user-selected delivery acceptance mode */
  acceptance: AcceptanceMode.default('user'),
  /** approve: edits made in the card (message / doneWhen / target) — changes the content hash and re-binds approval */
  message: z.string().max(8000).optional(),
  /** Free-text reply to the agent / Super Agent. approve: appended to the dispatched message; reject/defer: kept as the reason. */
  note: z.string().max(2000).optional(),
  /** approve (new-session proposals): the user's model / effort choice, validated against the device catalogue */
  model: z.string().max(200).optional(),
  effort: z.string().max(100).optional(),
  /** approve: optional target override (e.g. switching from project_bot to direct_cli new/reuse within project bounds) */
  target: ProposalTarget.optional(),
})

export const AcceptanceDecision = z.object({
  action: z.enum(['accept', 'reject', 'reply']),
  reason: z.string().max(2000).optional(),
  note: z.string().max(2000).optional(),
  /** Optional chosen preset option id/label for blocker/user-input cards (`cardKind === 'blocker'`). */
  optionId: z.string().max(120).optional(),
})
export type AcceptanceDecisionInput = z.infer<typeof AcceptanceDecision>
