/**
 * Shared plain-text linkifier for surfaces that preserve literal line breaks (`white-space: pre-wrap`)
 * without running full Markdown formatting: user chat bubbles, optimistic bubbles, automated hub rows,
 * and acceptance card user replies.
 *
 * Reuses `splitPlainTextTokensWithSessionRefs` so HTTP(S) URLs, `[[path|label]]` vault document links,
 * `[[worker:<id>|label]]` worker trace links, and inline session references (`ses_...` / `` `ses_...` ``)
 * stay 100% consistent with Markdown `<Rich />`.
 */
import { memo, useMemo } from 'react'
import { openWorkerDrawer } from '../../lib/api/reports'
import { usePluginEnabled } from '../../kernel/uiRegistry'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import {
  isValidSessionRefId,
  resolveSessionRefPresentation,
  splitPlainTextTokensWithSessionRefs,
  type SessionRefEntry,
} from './sessionRefs'
import { activateSessionRef, useResolvedSessionRefs } from './sessionRefStore'
import type { PlainTextToken } from './wikilinks'

const EMPTY_SESSION_IDS: readonly string[] = []

function PlainTextSessionLink({
  tok,
  entry,
  currentSessionId,
  onOpenSession,
}: {
  tok: Extract<PlainTextToken, { kind: 'session' }>
  entry: SessionRefEntry | undefined
  currentSessionId?: string
  onOpenSession?: (sessionId: string, label?: string) => void
}) {
  const t = useT()
  const { toast } = useStore()
  const isCanonicalId = isValidSessionRefId(tok.sessionId)
  const pres = isCanonicalId
    ? resolveSessionRefPresentation(tok.sessionId, entry, t, tok.explicitLabel ? { explicitLabel: tok.label } : undefined)
    : null
  const label = pres ? pres.label : tok.label
  const title = pres ? pres.tooltip : tok.sessionId
  const state = pres ? pres.state : 'resolved'
  const disabled = pres ? !pres.navigable : false

  return (
    <a
      className="cx-worker-pill cx-session-pill"
      href={tok.href}
      title={title}
      data-session-id={tok.sessionId}
      data-session-ref="1"
      data-session-ref-state={state}
      aria-disabled={disabled ? 'true' : undefined}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
          e.preventDefault()
          return
        }
        e.preventDefault()
        activateSessionRef(tok.sessionId, {
          currentSessionId,
          label,
          toast,
          t,
          onNavigate: (sid) => {
            if (onOpenSession) onOpenSession(sid, label)
            else if (typeof window !== 'undefined') window.location.hash = `#/chat/${encodeURIComponent(sid)}`
          },
        })
      }}
    >
      {label}
    </a>
  )
}

function PlainTextTokenList({
  tokens,
  resolvedMap,
  docsEnabled,
  currentSessionId,
  onOpenUrl,
  onOpenDoc,
  onOpenSession,
}: {
  tokens: readonly PlainTextToken[]
  resolvedMap: ReadonlyMap<string, SessionRefEntry | undefined>
  docsEnabled: boolean
  currentSessionId?: string
  onOpenUrl?: (url: string) => void
  onOpenDoc?: (docPath: string, label?: string) => void
  onOpenSession?: (sessionId: string, label?: string) => void
}) {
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
            <PlainTextSessionLink
              key={i}
              tok={tok}
              entry={resolvedMap.get(tok.sessionId)}
              currentSessionId={currentSessionId}
              onOpenSession={onOpenSession}
            />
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
}

const PlainTextWithSessionRefs = memo(function PlainTextWithSessionRefs({
  tokens,
  sessionIds,
  docsEnabled,
  currentSessionId,
  onOpenUrl,
  onOpenDoc,
  onOpenSession,
}: {
  tokens: readonly PlainTextToken[]
  sessionIds: readonly string[]
  docsEnabled: boolean
  currentSessionId?: string
  onOpenUrl?: (url: string) => void
  onOpenDoc?: (docPath: string, label?: string) => void
  onOpenSession?: (sessionId: string, label?: string) => void
}) {
  const resolvedMap = useResolvedSessionRefs(sessionIds)
  return (
    <PlainTextTokenList
      tokens={tokens}
      resolvedMap={resolvedMap}
      docsEnabled={docsEnabled}
      currentSessionId={currentSessionId}
      onOpenUrl={onOpenUrl}
      onOpenDoc={onOpenDoc}
      onOpenSession={onOpenSession}
    />
  )
})

const EMPTY_RESOLVED_MAP = new Map<string, SessionRefEntry | undefined>()

export const PlainTextWithLinks = memo(function PlainTextWithLinks({
  text,
  currentSessionId,
  onOpenUrl,
  onOpenDoc,
  onOpenSession,
}: {
  text: string
  currentSessionId?: string
  onOpenUrl?: (url: string) => void
  onOpenDoc?: (docPath: string, label?: string) => void
  onOpenSession?: (sessionId: string, label?: string) => void
}) {
  const docsEnabled = usePluginEnabled('anywhere.docs')
  const tokens = useMemo(() => splitPlainTextTokensWithSessionRefs(text), [text])
  const sessionIds = useMemo(() => {
    const seen = new Set<string>()
    const ids: string[] = []
    for (const tok of tokens) {
      if (tok.kind === 'session' && isValidSessionRefId(tok.sessionId) && !seen.has(tok.sessionId)) {
        seen.add(tok.sessionId)
        ids.push(tok.sessionId)
      }
    }
    return ids.length > 0 ? ids : EMPTY_SESSION_IDS
  }, [tokens])

  if (tokens.length === 1 && tokens[0]!.kind === 'text') return <>{text}</>
  if (sessionIds.length > 0) {
    return (
      <PlainTextWithSessionRefs
        tokens={tokens}
        sessionIds={sessionIds}
        docsEnabled={docsEnabled}
        currentSessionId={currentSessionId}
        onOpenUrl={onOpenUrl}
        onOpenDoc={onOpenDoc}
        onOpenSession={onOpenSession}
      />
    )
  }
  return (
    <PlainTextTokenList
      tokens={tokens}
      resolvedMap={EMPTY_RESOLVED_MAP}
      docsEnabled={docsEnabled}
      currentSessionId={currentSessionId}
      onOpenUrl={onOpenUrl}
      onOpenDoc={onOpenDoc}
      onOpenSession={onOpenSession}
    />
  )
})
