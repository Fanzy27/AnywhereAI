/**
 * Reactive App → Native Widget bridge mounted once in Shell.
 * Keeps Android AppWidgets and iOS WidgetKit timelines up to date within ~400 ms whenever live data or
 * widget settings change, flushes immediately when the app goes to background, and wipes native credentials
 * the moment the user disconnects from the hub.
 */
import { useEffect, useRef } from 'react'
import { useStore } from './store'
import { useHub } from './api'
import { kind, onNativeAppState } from './native'
import {
  buildWidgetSnapshot,
  clearWidgetCredentials,
  syncWidgetToNative,
  useWidgetConfig,
} from './mobileWidgets'

export function useWidgetSync(): void {
  const { todos, events, inbox, docs, documentBodies, lang, theme } = useStore()
  const hub = useHub()
  const config = useWidgetConfig()

  const latestRef = useRef({ todos, events, inbox, docs, documentBodies, lang, theme, hub, config })
  latestRef.current = { todos, events, inbox, docs, documentBodies, lang, theme, hub, config }

  const lastFingerprintRef = useRef<string>('')
  const hadHubRef = useRef<boolean>(Boolean(hub))

  // Disconnect: immediately wipe stored hub credentials + private items from native widget storage.
  useEffect(() => {
    if (kind() !== 'capacitor') return
    if (!hub) {
      if (hadHubRef.current) {
        hadHubRef.current = false
        lastFingerprintRef.current = ''
        void clearWidgetCredentials()
      }
      return
    }
    hadHubRef.current = true
  }, [hub])

  // Debounced foreground sync whenever real data or widget preferences change.
  useEffect(() => {
    if (kind() !== 'capacitor') return
    const timer = window.setTimeout(() => {
      const cur = latestRef.current
      const snapshot = buildWidgetSnapshot({
        todos: cur.todos,
        events: cur.events,
        inbox: cur.inbox,
        docs: cur.docs,
        documentBodies: cur.documentBodies,
        config: cur.config,
        live: Boolean(cur.hub),
        lang: cur.lang,
        theme: cur.theme,
        hubUrl: cur.hub?.url,
        source: 'app',
      })
      // Avoid redundant native bridge writes when only generatedAt changed.
      const fingerprint = JSON.stringify({
        hub: cur.hub ? `${cur.hub.url}\0${cur.hub.token.slice(0, 8)}` : '',
        config: cur.config,
        mode: snapshot.mode,
        lang: snapshot.lang,
        theme: snapshot.theme,
        todos: snapshot.todos,
        inbox: snapshot.inbox,
        events: snapshot.events,
        projects: snapshot.projects,
      })
      if (fingerprint === lastFingerprintRef.current) return
      lastFingerprintRef.current = fingerprint
      void syncWidgetToNative({ config: cur.config, snapshot, hub: cur.hub })
    }, 400)
    return () => window.clearTimeout(timer)
  }, [todos, events, inbox, docs, documentBodies, lang, theme, hub, config])

  // Immediate flush when the mobile app transitions to background (deduplicated across visibilitychange/pagehide/appStateChange burst).
  useEffect(() => {
    if (kind() !== 'capacitor') return
    const flushNow = () => {
      const cur = latestRef.current
      if (!cur.hub) return
      const snapshot = buildWidgetSnapshot({
        todos: cur.todos,
        events: cur.events,
        inbox: cur.inbox,
        docs: cur.docs,
        documentBodies: cur.documentBodies,
        config: cur.config,
        live: true,
        lang: cur.lang,
        theme: cur.theme,
        hubUrl: cur.hub.url,
        source: 'app',
      })
      const fingerprint = JSON.stringify({
        hub: `${cur.hub.url}\0${cur.hub.token.slice(0, 8)}`,
        config: cur.config,
        mode: snapshot.mode,
        lang: snapshot.lang,
        theme: snapshot.theme,
        todos: snapshot.todos,
        inbox: snapshot.inbox,
        events: snapshot.events,
        projects: snapshot.projects,
      })
      if (fingerprint === lastFingerprintRef.current) return
      lastFingerprintRef.current = fingerprint
      void syncWidgetToNative({ config: cur.config, snapshot, hub: cur.hub })
    }
    const offAppState = onNativeAppState((active) => {
      if (!active) flushNow()
    })
    const onVis = () => {
      if (document.visibilityState === 'hidden') flushNow()
    }
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('pagehide', flushNow)
    return () => {
      offAppState()
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('pagehide', flushNow)
    }
  }, [])
}
