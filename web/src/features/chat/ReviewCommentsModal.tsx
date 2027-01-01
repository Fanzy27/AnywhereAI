/**
 * Full Sent-Message Review Comments Detail Modal (Ref 6: `评论 · 文件评论`).
 * Grouped by file with clickable inset quoted passages that jump & flash the Right Inspector.
 */
import { useEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { X } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import type { MessageReviewComment } from '../../lib/api/protocol'
import { FileTypeIcon } from '../inspector/fileIcons'
import {
  formatAnnotationLocation,
  groupReviewCommentsByFile,
  type InspectorJumpTarget,
} from './reviewComments'
import './review-annotations.css'

export function AnnotationFileIcon({ fileName, size = 15 }: { fileName: string; size?: number }) {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) {
    return (
      <span className="aa-rc-md-badge" aria-hidden="true">
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <path d="M3 17V7h2.4l3.1 4.2L11.6 7H14v10h-2.2v-6.2l-3.3 4.3-3.3-4.3V17H3z" fill="currentColor" />
          <path d="M18.2 7v6.6l-2.1-2.1-1.4 1.4 4.5 4.5 4.5-4.5-1.4-1.4-2.1 2.1V7h-2z" fill="currentColor" />
        </svg>
      </span>
    )
  }
  return <FileTypeIcon name={fileName} size={size} />
}

export function ReviewCommentsModal({
  open,
  comments,
  onClose,
  onJump,
}: {
  open: boolean
  comments: readonly MessageReviewComment[]
  onClose: () => void
  onJump?: (target: InspectorJumpTarget) => void
}) {
  const t = useT()
  const groups = useMemo(() => groupReviewCommentsByFile(comments), [comments])
  const closeBtnRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeBtnRef.current?.focus()
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      if (prevFocus && document.contains(prevFocus)) prevFocus.focus()
    }
  }, [open, onClose])

  if (!open || comments.length === 0 || typeof document === 'undefined') return null

  return createPortal(
    <div
      className="aa-rc-modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-labelledby="aa-rc-modal-title"
      data-testid="review-comments-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="aa-rc-modal">
        <div className="aa-rc-modal-head">
          <h2 className="aa-rc-modal-title" id="aa-rc-modal-title">{t('wb.rc.modalTitle')}</h2>
          <button
            ref={closeBtnRef}
            type="button"
            className="aa-rc-modal-close"
            onClick={onClose}
            aria-label={t('common.close')}
            data-testid="review-comments-modal-close"
          >
            <X size={17} aria-hidden />
          </button>
        </div>
        <div className="aa-rc-modal-body">
          <div className="aa-rc-modal-sub">{t('wb.rc.fileComments')}</div>
          {groups.map((grp) => (
            <div key={`${grp.deviceId ?? ''}\0${grp.path}`} className="aa-rc-modal-group">
              <button
                type="button"
                className="aa-rc-modal-file"
                title={grp.path}
                onClick={() => {
                  onClose()
                  onJump?.({ path: grp.path, ...(grp.deviceId ? { deviceId: grp.deviceId } : {}) })
                }}
              >
                <AnnotationFileIcon fileName={grp.fileName} size={16} />
                <span>{grp.fileName}</span>
              </button>
              {grp.items.map((cm) => {
                const loc = formatAnnotationLocation(cm)
                return (
                  <div key={cm.id} className="aa-rc-modal-item" data-testid="review-modal-item">
                    {(cm.quote || loc) && (
                      <button
                        type="button"
                        className="aa-rc-modal-quote-box"
                        onClick={() => {
                          onClose()
                          onJump?.({
                            path: cm.path,
                            ...(cm.lineStart !== undefined ? { line: cm.lineStart } : {}),
                            ...(cm.page !== undefined ? { page: cm.page } : {}),
                            ...(cm.quote ? { quote: cm.quote } : {}),
                            ...(cm.deviceId ? { deviceId: cm.deviceId } : {}),
                            anchorId: cm.id,
                          })
                        }}
                      >
                        <span className="aa-rc-modal-quote-content">{cm.quote || loc}</span>
                        <span className="aa-rc-modal-quote-side">
                          {loc && <span className="aa-rc-modal-quote-loc">{loc}</span>}
                          <span className="aa-rc-modal-quote-jump">{t('wb.rc.locate')}</span>
                        </span>
                      </button>
                    )}
                    <div className="aa-rc-modal-comment">{cm.comment}</div>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  )
}
