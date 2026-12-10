/**
 * Safe Cancel Ticket Dialog (v4 §A4):
 *  - Clearly explains that associated todos return to Open (`待办`) by default.
 *  - Provides an UNCHECKED-by-default checkbox `同时取消关联待办`.
 *  - Displays modified repository file count + `[查看改动 Diff]` when dirty files exist.
 */
import { useEffect, useState } from 'react'
import { AlertTriangle, FileDiff, Loader2 } from 'lucide-react'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { Button, Check_, Overlay } from '../../ui'
import { errorCodeOf } from '../../lib/api/extraction'
import { cancelTaskSafe, getTaskCancelPreview, type TaskCancelPreviewResponse } from '../../lib/api/sessionLease'
import { errText } from '../live/errors'

export interface CancelTicketModalProps {
  open: boolean
  taskId: string
  title: string
  sessionId?: string
  linkedTodoCountHint?: number
  onClose: () => void
  onCancelled: (opts: { cancelTodos: boolean }) => Promise<void> | void
  onOpenSessionDiff?: (sessionId: string, filePath?: string) => void
}

export function CancelTicketModal({
  open,
  taskId,
  title,
  sessionId,
  linkedTodoCountHint = 0,
  onClose,
  onCancelled,
  onOpenSessionDiff,
}: CancelTicketModalProps) {
  const t = useT()
  const { toast } = useStore()
  const [preview, setPreview] = useState<TaskCancelPreviewResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [cancelTodos, setCancelTodos] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !taskId) return
    setCancelTodos(false)
    setError(null)
    let cancelled = false
    setLoading(true)
    void getTaskCancelPreview(taskId)
      .then((res) => { if (!cancelled) setPreview(res) })
      .catch(() => { if (!cancelled) setPreview(null) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [open, taskId])

  const todoCount = Math.max(preview?.linkedTodos.length ?? 0, linkedTodoCountHint)
  const dirtyCount = preview?.dirtyFiles.count ?? 0

  const handleConfirm = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await cancelTaskSafe(taskId, { cancelTodos })
      if (!res.ok) {
        setError('E_INTERNAL')
        return
      }
      toast(t(cancelTodos ? 'inbox.cancelTicket.doneWithTodos' : 'inbox.cancelTicket.done'), { tone: 'ok' })
      await onCancelled({ cancelTodos })
      onClose()
    } catch (e) {
      setError(errorCodeOf(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay
      open={open}
      onClose={() => !busy && onClose()}
      title={t('inbox.cancelTicket.title', { title })}
    >
      <div className="ext-cancel-modal" data-testid={`cancel-ticket-modal-${taskId}`}>
        <p className="ext-cancel-hint">{t('inbox.cancelTicket.defaultTodoHint')}</p>

        {loading && (
          <div className="ext-cancel-loading">
            <Loader2 size={13} className="cx-spin" aria-hidden />
            <span>{t('common.loading')}</span>
          </div>
        )}

        {dirtyCount > 0 && (
          <div className="ext-cancel-dirty" data-testid="cancel-ticket-dirty-files">
            <div className="ext-cancel-dirty-head">
              <div className="ext-cancel-dirty-copy">
                <AlertTriangle size={14} aria-hidden />
                <span>{t('inbox.cancelTicket.dirtyFilesHint', { n: dirtyCount })}</span>
              </div>
              {sessionId && onOpenSessionDiff && (
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="cancel-ticket-view-diff"
                  onClick={() => {
                    onClose()
                    onOpenSessionDiff(sessionId, preview?.dirtyFiles.files[0])
                  }}
                >
                  <FileDiff size={13} aria-hidden />
                  <span>{t('inbox.cancelTicket.viewDiff')}</span>
                </Button>
              )}
            </div>
            {preview && preview.dirtyFiles.files.length > 0 && (
              <ul className="ext-cancel-dirty-list" data-testid="cancel-ticket-dirty-file-list">
                {preview.dirtyFiles.files.slice(0, 8).map((fp) => (
                  <li key={fp} className="ext-cancel-dirty-item" title={fp}>{fp}</li>
                ))}
                {preview.dirtyFiles.files.length > 8 && (
                  <li className="ext-cancel-dirty-more">+{preview.dirtyFiles.files.length - 8}</li>
                )}
              </ul>
            )}
          </div>
        )}

        <div className="ext-cancel-todo-opt" data-testid="cancel-ticket-todos-checkbox" onClick={() => setCancelTodos((v) => !v)}>
          <span onClick={(e) => e.stopPropagation()}>
            <Check_
              checked={cancelTodos}
              onChange={() => setCancelTodos((v) => !v)}
              label={todoCount > 0
                ? t('inbox.cancelTicket.alsoCancelTodos', { n: todoCount })
                : t('inbox.cancelTicket.alsoCancelTodosNoCount')}
            />
          </span>
          <span>
            {todoCount > 0
              ? t('inbox.cancelTicket.alsoCancelTodos', { n: todoCount })
              : t('inbox.cancelTicket.alsoCancelTodosNoCount')}
          </span>
        </div>

        {error && (
          <p className="ext-error" role="alert">
            {t('inbox.extract.acceptance.error', { error: errText(t, error) })}
          </p>
        )}

        <div className="ext-cancel-acts">
          <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={busy}
            data-testid="cancel-ticket-confirm-btn"
            onClick={() => void handleConfirm()}
          >
            {busy ? t('common.loading') : t('inbox.cancelTicket.confirm')}
          </Button>
        </div>
      </div>
    </Overlay>
  )
}
