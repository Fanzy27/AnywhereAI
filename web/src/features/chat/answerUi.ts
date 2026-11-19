/** AnswerState (lib/api/answers.ts) -> the text/disabled state the docks show. Pure; `t` is the i18n function. */
import type { TFn } from '../../lib/i18n'
import { canAnswer, canRecheck, type AnswerState } from '../../lib/api/answers'
import type { DockUi } from './docks'

export function dockUi(t: TFn, s: AnswerState, recheck: () => void): DockUi {
  const busy = !canAnswer(s)
  let note: string | undefined, tone: DockUi['tone']
  switch (s.phase) {
    case 'sending': note = t('live.answer.sending'); break
    case 'acked': note = t('live.answer.acked'); break
    case 'rechecking': note = t('live.answer.rechecking'); break
    case 'still_pending': note = s.kind === 'unknown' ? t('live.answer.unknown.retry') : undefined; break
    case 'error': tone = s.kind === 'unknown' || s.kind === 'conflict' ? 'info' : 'danger'; note = t(`live.answer.${s.kind ?? 'failed'}`, { code: s.code ?? '' }); break
    default: break
  }
  const rc = canRecheck(s) || s.phase === 'rechecking'
  return { busy, ...(note ? { note } : {}), ...(tone ? { tone } : {}), ...(rc ? { recheck: { label: s.phase === 'rechecking' ? t('live.answer.rechecking') : t('live.answer.recheck'), busy: s.phase === 'rechecking', onClick: recheck } } : {}) }
}
