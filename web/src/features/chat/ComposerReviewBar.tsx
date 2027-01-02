/**
 * Integrated Chat Composer Staged Review Comments Bar + Floating File-Grouped Popover
 * (Ref 3, 4 & 5) and Inline File Quote Chips Tray (`引用 ⌘L`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MessageSquare, Pencil, Quote, Trash2 } from 'lucide-react'
import { X } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { createImeGuard, isImeEvent } from '../../ui/ime'
import type { MessageQuoteRef, MessageReviewComment } from '../../lib/api/protocol'
import { cx } from '../../ui'
import { AnnotationFileIcon } from './ReviewCommentsModal'
import type { AgentReplyJumpTarget } from './reviewAnnotationContext'
import {
  annotationFileName,
  extractAgentReplyMessageId,
  formatAnnotationLocation,
  formatCommentCountLabel,
  groupReviewCommentsByFile,
  isAgentReplyQuoteRef,
  type InspectorJumpTarget,
} from './reviewComments'
import './review-annotations.css'

export function ComposerReviewCommentsBar({
  comments,
  openTick = 0,
  onUpdate,
  onDelete,
  onJump,
}: {
  comments: readonly MessageReviewComment[]
  openTick?: number
  onUpdate: (id: string, nextComment: string) => void
  onDelete: (id: string) => void
  onJump?: (target: InspectorJumpTarget) => void
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editValue, setEditValue] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const editTaRef = useRef<HTMLTextAreaElement>(null)
  const closeTimerRef = useRef<number | undefined>(undefined)
  const imeRef = useRef(createImeGuard())
  const prevTickRef = useRef(openTick)

  const groups = useMemo(() => groupReviewCommentsByFile(comments), [comments])

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = undefined
    }
  }, [])

  useEffect(() => clearCloseTimer, [clearCloseTimer])

  // Close popover cleanly if all comments were removed or sent; clear stale editingId if deleted externally
  useEffect(() => {
    if (comments.length === 0) {
      clearCloseTimer()
      setOpen(false)
      setPinned(false)
      setEditingId(null)
    } else if (editingId && !comments.some((c) => c.id === editingId)) {
      setEditingId(null)
    }
  }, [comments, editingId, clearCloseTimer])

  // External open request (e.g. clicking a staged highlight badge in the right sidebar)
  useEffect(() => {
    if (openTick > prevTickRef.current && comments.length > 0) {
      clearCloseTimer()
      setOpen(true)
      setPinned(true)
    }
    prevTickRef.current = openTick
  }, [openTick, comments.length, clearCloseTimer])

  // Autofocus inline edit textarea
  useEffect(() => {
    if (!editingId) return
    const ta = editTaRef.current
    if (ta) {
      ta.focus()
      ta.setSelectionRange(ta.value.length, ta.value.length)
    }
  }, [editingId])

  // Dismiss on outside click or Escape
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      const targetEl = e.target instanceof Element ? e.target : null
      // PDF staged pills open this Composer popover, so don't dismiss before their click triggers;
      // Markdown/Code right-gutter 💬 bubbles open their own view/edit card, so let outside-click dismiss cleanly.
      if (targetEl?.closest('.orca-pdf-mark-pill')) return
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        clearCloseTimer()
        setOpen(false)
        setPinned(false)
        setEditingId(null)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (isImeEvent(e) || imeRef.current.shouldIgnore(e)) return
      if (editingId) {
        e.preventDefault()
        setEditingId(null)
        return
      }
      e.preventDefault()
      clearCloseTimer()
      setOpen(false)
      setPinned(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open, editingId, clearCloseTimer])

  const scheduleHoverClose = () => {
    if (pinned || editingId) return
    clearCloseTimer()
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false)
    }, 170)
  }

  const handleSaveEdit = (id: string) => {
    const trimmed = editValue.trim()
    if (!trimmed) return
    onUpdate(id, trimmed)
    setEditingId(null)
  }

  if (comments.length === 0) return null

  return (
    <div
      ref={rootRef}
      className="aa-rc-staged-bar"
      data-testid="composer-review-comments-bar"
    >
      {open && (
        <div
          className="aa-rc-popover"
          role="dialog"
          aria-label={t('wb.rc.stagedAria')}
          data-testid="composer-review-comments-popover"
          onMouseEnter={clearCloseTimer}
          onMouseLeave={scheduleHoverClose}
        >
          {groups.map((grp) => (
            <div key={`${grp.deviceId ?? ''}\0${grp.path}`} className="aa-rc-pop-group">
              <div className="aa-rc-pop-file-head">
                <button
                  type="button"
                  className="aa-rc-pop-file-btn"
                  title={grp.path}
                  onClick={() => onJump?.({ path: grp.path, ...(grp.deviceId ? { deviceId: grp.deviceId } : {}) })}
                >
                  <AnnotationFileIcon fileName={grp.fileName} size={16} />
                  <span className="aa-rc-pop-file-name">{grp.fileName}</span>
                </button>
                <span className="aa-rc-pop-file-count">{grp.items.length}</span>
              </div>

              {grp.items.map((cm) => {
                const isEditing = editingId === cm.id
                const loc = formatAnnotationLocation(cm)
                const handleJumpCard = () => {
                  if (isEditing) return
                  onJump?.({
                    path: cm.path,
                    ...(cm.lineStart !== undefined ? { line: cm.lineStart } : {}),
                    ...(cm.page !== undefined ? { page: cm.page } : {}),
                    quote: cm.quote,
                    ...(cm.deviceId ? { deviceId: cm.deviceId } : {}),
                    anchorId: cm.id,
                  })
                }
                return (
                  <div
                    key={cm.id}
                    className="aa-rc-pop-card"
                    role={isEditing ? undefined : 'button'}
                    tabIndex={isEditing ? undefined : 0}
                    title={cm.quote || undefined}
                    data-testid="staged-comment-card"
                    onClick={handleJumpCard}
                    onKeyDown={(e) => {
                      if (isEditing || e.target !== e.currentTarget) return
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        handleJumpCard()
                      }
                    }}
                  >
                    <div className="aa-rc-pop-card-top">
                      <span className="aa-rc-pop-line">{loc || grp.fileName}</span>
                      {!isEditing && (
                        <div className="aa-rc-pop-actions" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="aa-rc-pop-act-btn"
                            aria-label={t('wb.rc.editComment')}
                            data-testid="staged-comment-edit-btn"
                            onClick={() => {
                              setPinned(true)
                              setEditingId(cm.id)
                              setEditValue(cm.comment)
                            }}
                          >
                            <span className="aa-rc-pop-tip">{t('wb.rc.editComment')}</span>
                            <Pencil size={13.5} strokeWidth={1.9} aria-hidden />
                          </button>
                          <button
                            type="button"
                            className="aa-rc-pop-act-btn is-delete"
                            aria-label={t('wb.rc.deleteComment')}
                            data-testid="staged-comment-delete-btn"
                            onClick={() => {
                              if (editingId === cm.id) setEditingId(null)
                              onDelete(cm.id)
                            }}
                          >
                            <span className="aa-rc-pop-tip">{t('wb.rc.deleteShort')}</span>
                            <Trash2 size={13.5} strokeWidth={1.9} aria-hidden />
                          </button>
                        </div>
                      )}
                    </div>

                    {isEditing ? (
                      <div className="aa-rc-pop-edit" onClick={(e) => e.stopPropagation()}>
                        <textarea
                          ref={editTaRef}
                          className="aa-rc-pop-edit-ta"
                          rows={2}
                          value={editValue}
                          data-testid="staged-comment-edit-input"
                          onChange={(e) => setEditValue(e.target.value)}
                          onCompositionStart={(e) => imeRef.current.onCompositionStart(e.currentTarget)}
                          onCompositionEnd={() => imeRef.current.onCompositionEnd()}
                          onKeyDown={(e) => {
                            if (isImeEvent(e) || imeRef.current.shouldIgnore(e)) return
                            if (e.key === 'Escape') {
                              e.preventDefault()
                              setEditingId(null)
                            } else if (e.key === 'Enter' && !e.shiftKey) {
                              e.preventDefault()
                              handleSaveEdit(cm.id)
                            }
                          }}
                        />
                        <div className="aa-rc-pop-edit-footer">
                          <button
                            type="button"
                            className="aa-rc-xs-ghost"
                            onClick={() => setEditingId(null)}
                          >
                            {t('common.cancel')}
                          </button>
                          <button
                            type="button"
                            className="aa-rc-xs-primary"
                            disabled={!editValue.trim()}
                            data-testid="staged-comment-save-btn"
                            onClick={() => handleSaveEdit(cm.id)}
                          >
                            {t('common.save')}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="aa-rc-pop-body">{cm.comment}</div>
                    )}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      )}

      <button
        type="button"
        className={cx('aa-rc-staged-trigger', open && 'is-open')}
        aria-expanded={open}
        data-testid="composer-review-comments-trigger"
        onMouseEnter={() => {
          clearCloseTimer()
          setOpen(true)
        }}
        onMouseLeave={scheduleHoverClose}
        onClick={() => {
          clearCloseTimer()
          if (open && pinned) {
            setPinned(false)
            setOpen(false)
            setEditingId(null)
          } else {
            setOpen(true)
            setPinned(true)
          }
        }}
      >
        <MessageSquare size={15} strokeWidth={1.9} aria-hidden />
        <span>{formatCommentCountLabel(comments.length)}</span>
      </button>
      <span className="aa-rc-staged-hint">{t('wb.rc.stagedHint')}</span>
    </div>
  )
}

export function ComposerQuoteRefsTray({
  quotes,
  onRemove,
  onJump,
  onJumpAgentReply,
}: {
  quotes: readonly MessageQuoteRef[]
  onRemove: (id: string) => void
  onJump?: (target: InspectorJumpTarget) => void
  onJumpAgentReply?: (target: AgentReplyJumpTarget) => void
}) {
  const t = useT()
  if (quotes.length === 0) return null
  return (
    <div
      className="aa-rc-quotes-tray"
      role="list"
      aria-label={t('wb.rc.quotesAria')}
      data-testid="composer-quote-refs"
    >
      {quotes.map((qt) => {
        const isReply = isAgentReplyQuoteRef(qt)
        const replyLabel = t('wb.rc.agentReplySource')
        const name = isReply ? replyLabel : annotationFileName(qt.path, qt.fileName)
        const loc = isReply ? '' : formatAnnotationLocation(qt)
        const label = loc ? `${name}:${loc}` : name
        return (
          <div
            key={qt.id}
            className={cx('aa-rc-quote-chip', isReply && 'is-agent-reply')}
            role="listitem"
            data-testid="composer-quote-chip"
            data-quote-source={isReply ? 'agent_reply' : 'file'}
          >
            <button
              type="button"
              className="aa-rc-quote-chip-main"
              title={isReply ? `${replyLabel}\n${qt.quote}` : `${qt.path}${loc ? ` (${loc})` : ''}\n${qt.quote}`}
              onClick={() => {
                if (isReply) {
                  onJumpAgentReply?.({
                    messageId: extractAgentReplyMessageId(qt),
                    seq: qt.turnSeq,
                    quote: qt.quote,
                  })
                  return
                }
                onJump?.({
                  path: qt.path,
                  ...(qt.lineStart !== undefined ? { line: qt.lineStart } : {}),
                  ...(qt.page !== undefined ? { page: qt.page } : {}),
                  quote: qt.quote,
                  ...(qt.deviceId ? { deviceId: qt.deviceId } : {}),
                  anchorId: qt.id,
                })
              }}
            >
              {isReply ? (
                <Quote size={12.5} strokeWidth={2} className="aa-rc-reply-quote-ic" aria-hidden />
              ) : (
                <AnnotationFileIcon fileName={name} size={13} />
              )}
              <span className="aa-rc-quote-loc">{label}</span>
              <span className="aa-rc-quote-excerpt">{qt.quote}</span>
            </button>
            <button
              type="button"
              className="aa-rc-quote-rm"
              aria-label={t('wb.rc.removeQuote')}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onRemove(qt.id)}
            >
              <X size={11} aria-hidden />
            </button>
          </div>
        )
      })}
    </div>
  )
}
