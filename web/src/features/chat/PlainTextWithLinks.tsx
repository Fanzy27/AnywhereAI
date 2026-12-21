/**
 * Shared plain-text linkifier for surfaces that preserve literal line breaks (`white-space: pre-wrap`)
 * without running full Markdown formatting: user chat bubbles, optimistic bubbles, automated hub rows,
 * and acceptance card user replies.
 *
 * Reuses `splitPlainTextTokens` from `./wikilinks` so HTTP(S) URLs, `[[path|label]]` vault document links,
 * and `[[worker:<id>|label]]` worker trace links stay 100% consistent with Markdown `<Rich />`.
 */
import { memo, useMemo } from 'react'
import { openWorkerDrawer } from '../../lib/api/reports'
import { usePluginEnabled } from '../../kernel/uiRegistry'
import { splitPlainTextTokens } from './wikilinks'

export const PlainTextWithLinks = memo(function PlainTextWithLinks({
  text,
  onOpenUrl,
  onOpenDoc,
  onOpenSession,
}: {
  text: string
  onOpenUrl?: (url: string) => void
  onOpenDoc?: (docPath: string, label?: string) => void
  onOpenSession?: (sessionId: string, label?: string) => void
}) {
  const docsEnabled = usePluginEnabled('anywhere.docs')
  const tokens = useMemo(() => splitPlainTextTokens(text), [text])
  if (tokens.length === 1 && tokens[0]!.kind === 'text') return <>{text}</>
  return (
    <>
      {tokens.map((tok, i) => {
        if (tok.kind === 'text') return tok.value
        if (tok.kind === 'url') {
          return (
            <a
              key={i}
              className="cx-user-link"
              href={tok.href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={onOpenUrl ? (e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                e.preventDefault()
                onOpenUrl(tok.href)
              } : undefined}
            >
              {tok.label}
            </a>
          )
        }
        if (tok.kind === 'worker') {
          return (
            <a
              key={i}
              className="cx-worker-pill"
              href={tok.href}
              onClick={(e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                e.preventDefault()
                openWorkerDrawer(tok.sessionId, { title: tok.label })
              }}
            >
              {tok.label}
            </a>
          )
        }
        if (tok.kind === 'session') {
          return (
            <a
              key={i}
              className="cx-worker-pill cx-session-pill"
              href={tok.href}
              data-session-id={tok.sessionId}
              onClick={onOpenSession ? (e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                e.preventDefault()
                onOpenSession(tok.sessionId, tok.label)
              } : undefined}
            >
              {tok.label}
            </a>
          )
        }
        if (!docsEnabled) {
          return (
            <code key={i} className="cx-doc-pill-disabled" title={tok.path}>
              {tok.label}
            </code>
          )
        }
        return (
          <a
            key={i}
            className="cx-doc-pill"
            href={tok.href}
            title={tok.path}
            onClick={onOpenDoc ? (e) => {
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
              e.preventDefault()
              onOpenDoc(tok.path, tok.label)
            } : undefined}
          >
            {tok.label}
          </a>
        )
      })}
    </>
  )
})
