/**
 * Types for the backend usage analytics & traceable summary system. Own work.
 * Everything is designed to persist silently in the backend (Postgres + ${AA_DATA_DIR}/analytics/)
 * with full provenance back to sessions, seq ranges, monitor windows, candidates, proposals and changesets.
 */

export const ANALYTICS_SCHEMA_VERSION = 1

export type AnalyticsActorKind = 'user' | 'chief' | 'monitor' | 'reporter' | 'agent' | 'system'

export type ApprovalCategory =
  | 'session_approval'
  | 'session_question'
  | 'candidate_doc_patch'
  | 'candidate_todo'
  | 'proposal_gate1'
  | 'acceptance_gate2'
  | 'task_review'
  | 'doc_approval'

export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'auto_approved'
  | 'rejected'
  | 'deferred'
  | 'cancelled'
  | 'timeout'
  | 'expired'
  | 'unknown'

export type MonitorDisposition =
  | 'pending'
  | 'super_agent_done'
  | 'converted_to_todo_direct'
  | 'converted_to_todo_pending'
  | 'converted_to_proposal'
  | 'discarded_by_super_agent'
  | 'infeasible_discarded'
  | 'user_approved_applied'
  | 'auto_applied'
  | 'user_rejected'
  | 'needs_review'
  | 'expired'

export type MonitorOriginKind = 'monitor' | 'derived_from_task'

export interface AnalyticsEventInput {
  occurredAt?: number | undefined
  domain: string
  eventType: string
  actorKind?: AnalyticsActorKind | undefined
  actorId?: string | null | undefined
  sessionId?: string | null | undefined
  deviceId?: string | null | undefined
  agentId?: string | null | undefined
  taskId?: string | null | undefined
  sourceId?: string | null | undefined
  windowId?: string | null | undefined
  candidateId?: string | null | undefined
  proposalId?: string | null | undefined
  acceptanceId?: string | null | undefined
  requestId?: string | null | undefined
  changesetId?: string | null | undefined
  seqFrom?: number | null | undefined
  seqTo?: number | null | undefined
  turnNumber?: number | null | undefined
  outcome?: string | null | undefined
  note?: string | null | undefined
  payload?: Record<string, unknown> | undefined
  dedupeKey?: string | null | undefined
}

export interface LatencyStats {
  count: number
  avg: number | null
  p50: number | null
  p90: number | null
  min: number | null
  max: number | null
}

export interface ApprovalCategorySummary {
  total: number
  decided: number
  pending: number
  approved: number
  autoApproved: number
  rejected: number
  deferred: number
  cancelled: number
  timeout: number
  expired: number
  unknown: number
  /** (approved + autoApproved) / (approved + autoApproved + rejected); null when denominator is 0 */
  approvalRate: number | null
  /** approved / (approved + rejected), excluding auto-approved; null when denominator is 0 */
  userApprovalRate: number | null
  editedBeforeApproveCount: number
  editedBeforeApproveRate: number | null
  withNoteCount: number
  approvedWithNoteCount: number
  rejectedWithNoteCount: number
  deferredWithNoteCount: number
  latencyMs: LatencyStats
}

export interface ApprovalRemarkEntry {
  approvalId: string
  category: ApprovalCategory
  status: ApprovalStatus
  rawDecision: string | null
  decidedBy: string | null
  note: string | null
  reason: string | null
  replyDelivery: string | null
  at: number | null
  sessionId: string | null
  turnNumber: number | null
  seqRange: [number | null, number | null] | null
  agentId: string | null
  action: string | null
  candidateId: string | null
  proposalId: string | null
  taskId: string | null
}

export interface ApprovalTraceRecord {
  id: string
  category: ApprovalCategory
  status: ApprovalStatus
  rawDecision: string | null
  decidedBy: string | null
  note: string | null
  reason: string | null
  replyDelivery: string | null
  editedByUser: boolean
  title: string | null
  action: string | null
  detail: string | null
  risk: string | null
  requestedAt: number
  decidedAt: number | null
  latencyMs: number | null
  trace: {
    sessionId: string | null
    chiefSessionId: string | null
    monitorSessionId: string | null
    deviceId: string | null
    agentId: string | null
    agentKind: string | null
    model: string | null
    effort: string | null
    requestId: string | null
    callId: string | null
    turnNumber: number | null
    requestSeq: number | null
    resolvedSeq: number | null
    segmentFromSeq: number | null
    segmentToSeq: number | null
    segmentSnapshot: Record<string, unknown>
    sourceId: string | null
    windowId: string | null
    candidateId: string | null
    proposalId: string | null
    acceptanceId: string | null
    taskId: string | null
    changesetId: string | null
  }
  decisionHistory: Array<Record<string, unknown>>
  metadata: Record<string, unknown>
}

export interface MonitorItemTraceRecord {
  candidateId: string
  parentCandidateId: string | null
  originKind: MonitorOriginKind
  kind: 'doc_patch' | 'todo' | 'task'
  title: string
  confidence: number | null
  disposition: MonitorDisposition
  rawStatus: string
  decidedBy: string | null
  resolutionSummary: string | null
  resolutionDocPath: string | null
  editedByUser: boolean
  createdAt: number
  resolvedAt: number | null
  evaluationLatencyMs: number | null
  trace: {
    sourceId: string
    sourceKind: string | null
    sourceName: string | null
    subjectId: string | null
    subjectKind: string | null
    windowId: string | null
    monitorSessionId: string | null
    wakeId: number | null
    chiefSessionId: string | null
    chiefSeqFrom: number | null
    chiefSeqTo: number | null
    derivedTodoCandidateId: string | null
    proposalId: string | null
    proposalStatus: string | null
    taskId: string | null
    taskState: string | null
    executionSessionId: string | null
    acceptanceId: string | null
    acceptanceStatus: string | null
    appliedChangesetId: string | null
    revertedAt: number | null
    evidence: unknown[]
  }
}

export interface DailyBreakdownRow {
  date: string
  sessionsOpened: number
  turnsEnded: number
  approvalsTotal: number
  approvalsApproved: number
  approvalsAutoApproved: number
  approvalsRejected: number
  approvalsCancelled: number
  monitorWindowsDone: number
  monitorWindowsSkipped: number
  monitorTasksProposed: number
  monitorTasksDiscarded: number
  monitorTasksSuperAgentDone: number
  monitorTasksToTodo: number
  monitorTasksToProposal: number
  docCommits: number
  docReverts: number
}

export interface SummaryReport {
  schemaVersion: number
  generatedAt: number
  generatedAtIso: string
  scope: 'cumulative' | 'daily' | 'custom'
  period: {
    key: string
    timezone: string
    fromAt: number | null
    toAt: number | null
  }
  privacyMode: 'full' | 'research_anonymized'
  platform: {
    instanceId: string
    serverVersion: string
  }
  overview: {
    devices: {
      total: number
      active: number
      byPlatform: Record<string, number>
    }
    sessions: {
      total: number
      normal: number
      worker: number
      byStartedBy: Record<string, number>
      byAgent: Record<string, number>
      byPermissionMode: Record<string, number>
      byState: Record<string, number>
      forked: number
      imported: number
      stoppedByUser: number
    }
    turns: {
      total: number
      byOutcome: Record<string, number>
      byOrigin: Record<string, number>
      durationMs: LatencyStats
      tokens: {
        input: number
        output: number
        reasoning: number
        cacheRead: number
        cacheWrite: number
      }
    }
    sources: {
      total: number
      byKind: Record<string, number>
      totalEventsIngested: number
    }
    documents: {
      totalCurrentDocs: number
      totalChangesets: number
      revertedChangesets: number
      revertRate: number | null
      byAuthorGroup: Record<string, number>
      revertedByAuthorGroup: Record<string, number>
      revertRateByAuthorGroup: Record<string, number | null>
      commitFailuresTotal: number
      commitFailuresByCode: Record<string, number>
    }
  }
  approvals: {
    totals: ApprovalCategorySummary
    byCategory: Record<string, ApprovalCategorySummary>
    byAgent: Record<string, ApprovalCategorySummary>
    byRawDecision: Record<string, number>
    remarks: {
      onApprove: ApprovalRemarkEntry[]
      onReject: ApprovalRemarkEntry[]
      onDefer: ApprovalRemarkEntry[]
    }
    records: ApprovalTraceRecord[]
    recordsTruncated: boolean
  }
  monitor: {
    windows: {
      total: number
      byState: Record<string, number>
      byClosedReason: Record<string, number>
      bySourceKind: Record<string, number>
      withWorkerSession: number
      skipReasons: Array<{
        windowId: string | null
        sourceId: string | null
        monitorSessionId: string | null
        reason: string | null
        at: number
      }>
      extractionRuns: {
        total: number
        tokensIn: number
        tokensOut: number
        byStage: Record<string, number>
        byOutcome: Record<string, number>
      }
      candidateWriteRejections: {
        total: number
        byCode: Record<string, number>
      }
    }
    candidates: {
      totalMonitorProduced: number
      totalDerivedFromTask: number
      byKind: Record<string, number>
    }
    taskFunnel: {
      proposedByMonitor: number
      pending: number
      discardedTotal: number
      discardedBySuperAgent: number
      infeasibleDiscarded: number
      userRejected: number
      handledBySuperAgentDirectly: number
      convertedToTodoTotal: number
      convertedToTodoDirect: number
      convertedToTodoPendingCard: number
      convertedToTodoOutcomes: {
        applied: number
        userRejected: number
        pending: number
        reverted: number
      }
      convertedToProposal: number
      proposalOutcomes: {
        pending: number
        approved: number
        dispatchedOrRunning: number
        awaitingAcceptance: number
        done: number
        failed: number
        rejected: number
        deferred: number
      }
      needsReview: number
      expired: number
      rates: {
        /** Denominator = resolved (non-pending) task candidates */
        discardRate: number | null
        superAgentDirectRate: number | null
        toTodoRate: number | null
        toProposalRate: number | null
      }
      evaluationLatencyMs: LatencyStats
    }
    docPatchFunnel: {
      proposedByMonitor: number
      pending: number
      userApprovedApplied: number
      autoApplied: number
      userRejected: number
      needsReview: number
      expired: number
      editedBeforeApprove: number
      revertedAfterApply: number
      approvalRate: number | null
    }
    directTodoFunnel: {
      proposedByMonitor: number
      pending: number
      userApprovedApplied: number
      autoApplied: number
      userRejected: number
      needsReview: number
      expired: number
      editedBeforeApprove: number
      revertedAfterApply: number
      approvalRate: number | null
    }
    items: MonitorItemTraceRecord[]
    itemsTruncated: boolean
  }
  superAgent: {
    wakes: {
      total: number
      byStatus: Record<string, number>
      byKind: Record<string, Record<string, number>>
    }
    mcpTools: {
      total: number
      byTool: Record<string, { total: number; ok: number; failed: number }>
      agentAskModes: {
        total: number
        byModeUsed: Record<string, number>
        downgradedCount: number
      }
    }
    tasks: {
      total: number
      byOrigin: Record<string, number>
      byState: Record<string, number>
      completionLatencyMs: LatencyStats
    }
    periodicReports: {
      totalRuns: number
      workerSessions: number
      byKind: Record<string, Record<string, number>>
    }
  }
  engagement: {
    notifications: {
      total: number
      read: number
      dismissed: number
      unread: number
      readRate: number | null
      byKind: Record<string, number>
      timeToReadMs: LatencyStats
    }
    reminders: {
      total: number
      byStatus: Record<string, number>
      acked: number
    }
  }
  dailyBreakdown: DailyBreakdownRow[]
}

export interface BuildSummaryOptions {
  scope?: 'cumulative' | 'daily' | 'custom' | undefined
  periodKey?: string | undefined
  timezone?: string | undefined
  fromAt?: number | null | undefined
  toAt?: number | null | undefined
  serverVersion?: string | undefined
  includeRecords?: boolean | undefined
  maxRecords?: number | undefined
  anonymize?: boolean | undefined
  anonymizeSalt?: string | undefined
  stripFreeText?: boolean | undefined
  now?: number | undefined
}

export interface ExportBundleOptions extends BuildSummaryOptions {
  includeEvents?: boolean | undefined
  maxEvents?: number | undefined
}

export interface AnalyticsExportBundle {
  schemaVersion: number
  exportedAt: number
  exportedAtIso: string
  mode: 'full' | 'research_anonymized'
  stripFreeText: boolean
  summary: SummaryReport
  events: Array<Record<string, unknown>>
  eventsTruncated: boolean
}
