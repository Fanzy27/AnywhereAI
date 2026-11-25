/**
 * Pure rules behind the inline decision cards (question / approval) — no React, so scripts can check them.
 *
 * Reference: linger `apps/web/src/features/rooms/cards/decision-question-view.tsx`. The card is a set of
 * rows the Human picks; a single choice moves on after a short lit beat, multiple choices collect until
 * an explicit Send, and only a request that allows it offers a written answer.
 */
import type { AgentQuestion } from '../../lib/agentEvents'

/** How long a chosen row stays lit before a single-choice card moves on (linger's `choiceBeatMs`). */
export const choiceBeatMs = 140
/** Internal marker for "the written answer row is active"; never sent to a device. */
export const OTHER_PICK = '__other'

export type QuestionPicks = Record<string, string[]>
export type QuestionOther = Record<string, string>

/**
 * Only a request that says `allowOther === true` offers an "Other…" row: a strict Codex question
 * (`isOther: false`) must not get a free-text escape. A question with no options at all is answered by
 * typing, so its field is the answer rather than an Other escape.
 */
export function allowsOther(q: AgentQuestion): boolean { return q.allowOther === true }
export function freeForm(q: AgentQuestion): boolean { return q.options.length === 0 }

/** The written answer that counts for this question, or '' when the request does not allow one. */
export function writtenAnswer(q: AgentQuestion, other: QuestionOther): string {
  return allowsOther(q) || freeForm(q) ? (other[q.id] ?? '').trim() : ''
}

/** Option ids picked for one question, plus its written answer (a single choice's text replaces the option). */
export function pickedValues(q: AgentQuestion, picks: QuestionPicks, other: QuestionOther): string[] {
  const written = writtenAnswer(q, other)
  if (written && q.multi !== true) return [written]
  const ids = (picks[q.id] ?? []).filter((v) => v !== OTHER_PICK)
  return written ? [...ids, written] : ids
}

export function questionAnswered(q: AgentQuestion, picks: QuestionPicks, other: QuestionOther): boolean {
  return pickedValues(q, picks, other).length > 0
}
export function questionsAnswered(questions: readonly AgentQuestion[], picks: QuestionPicks, other: QuestionOther): boolean {
  return questions.every((q) => questionAnswered(q, picks, other))
}

/** A multiple choice question collects until the Human presses Send; a written answer needs one too. */
export function showsSend(q: AgentQuestion, other: QuestionOther): boolean {
  return q.multi === true || writtenAnswer(q, other) !== ''
}

/**
 * Answers for the wire. Live mode takes option ids (`answers: {<question id>: <option id | JSON array>}`);
 * demo mode takes the labels. A multiple-choice answer is a JSON array string — the device protocol's
 * shape — while a single answer stays a plain value.
 */
export function encodeAnswers(
  questions: readonly AgentQuestion[],
  picks: QuestionPicks,
  other: QuestionOther,
  o: { labels?: boolean } = {},
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const q of questions) {
    const values = pickedValues(q, picks, other).map((v) => (o.labels ? q.options.find((opt) => opt.id === v)?.label ?? v : v))
    out[q.id] = q.multi === true ? JSON.stringify(values) : values[0] ?? ''
  }
  return out
}

/**
 * A late-joining client may learn about a pending request twice (snapshot `pendingRequestDetails` and the
 * timeline). The timeline node wins: a request already known to the fold never repeats from the snapshot,
 * and a duplicate snapshot entry collapses (by request id).
 */
export function pendingOnce<T extends { id: string }>(knownIds: ReadonlySet<string>, cards: readonly T[]): T[] {
  const seen = new Set(knownIds)
  const out: T[] = []
  for (const card of cards) {
    if (seen.has(card.id)) continue
    seen.add(card.id)
    out.push(card)
  }
  return out
}

/** The three kinds one decision queue can hold, in the order the composer takeover serves them. */
export type DecisionKind = 'question' | 'approval' | 'unknown'
const DECISION_RANK: Record<DecisionKind, number> = { question: 0, approval: 1, unknown: 2 }

/**
 * One queue for every pending request: questions first, then approvals, then requests this client cannot
 * answer (DSH serves one request at a time; the order keeps the agent's own question ahead of its tool gate).
 * Duplicates collapse by request id — the timeline node and the late-join snapshot describe the same request.
 */
export function orderPending<T extends { id: string; kind: DecisionKind; at?: number }>(items: readonly T[]): T[] {
  const seen = new Set<string>()
  const unique: T[] = []
  for (const item of items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    unique.push(item)
  }
  return unique.sort((a, b) => DECISION_RANK[a.kind] - DECISION_RANK[b.kind] || (a.at ?? 0) - (b.at ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}
