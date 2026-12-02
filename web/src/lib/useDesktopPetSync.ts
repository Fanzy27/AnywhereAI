/**
 * Reactive Desktop Pet bridge mounted once in Shell (and synchronized with Settings/Onboarding).
 *
 * - Pushes live/demo snapshots (todos, schedule, reminders, pending approvals/questions, Super Agent `Anywhere`
 *   conversation bubbles, real-time incoming messages, agent mood, theme/lang) to the always-on-top Electron
 *   Quiet Cat window via `window.aaPet.syncSnapshot(...)`.
 * - Executes interactive actions triggered directly from the pet (chatAnywhere with file/image/screenshot
 *   attachments, toggleTodo, addTodo, quickCapture, quickReply, answerPending) against the real live Hub API
 *   or demo Store, and reports completion back so the cat celebrates!
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from './store'
import { hubClient, hubKey, useHub, useLiveMode } from './api'
import { clientStream } from './api/clientStream'
import { compressImageIfNeeded, uploadAttachment } from './api/attachments'
import { useLiveInbox } from './api/inbox'
import { newAnswerKey, submitAnswer, type AnswerPayload } from './api/answers'
import { useServerReminders } from './reminders'
import {
  buildDesktopPetSnapshot,
  electronPet,
  extractPetChatMessages,
  type DesktopPetAction,
  type PetChatMessage,
  type PetIncomingMessage,
  type PetUploadAttachment,
} from './desktopPet'
import { openLiveSession } from '../features/live/useLive'
import { ensureSnapshot, storeView, subscribeSession } from '../features/live/sessionStore'
import { getPrefs, setPrefs, usePrefs } from '../pages/settings/prefs'
import type { InputAttachment } from '../../../packages/protocol/src/deliver.ts'

function base64ToFile(att: PetUploadAttachment): File {
  const bin = atob(att.dataBase64.replace(/\s+/g, ''))
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  const mediaType = att.mediaType || (att.kind === 'image' ? 'image/png' : 'application/octet-stream')
  return new File([bytes], att.name || 'attachment', { type: mediaType })
}

function buildDemoAnywhereReply(
  text: string,
  atts: readonly PetUploadAttachment[],
  lang: 'zh' | 'en',
  openTodoCount: number,
): string {
  const hasImg = atts.some((a) => a.kind === 'image')
  const hasFile = atts.some((a) => a.kind === 'file')
  if (hasImg) {
    return lang === 'zh'
      ? `已收到截图 / 图片（${atts.map((a) => a.name).join('、')}）。当前为离线演示模式；连接 Hub 后我可以直接读取画面内容帮你定位问题、提取文字或生成待办。`
      : `Received your image (${atts.map((a) => a.name).join(', ')}). Connect a Hub to let Anywhere analyze screenshots directly and take action.`
  }
  if (hasFile) {
    return lang === 'zh'
      ? `已收到文件「${atts[0]?.name}」。离线演示模式下已暂存请求；连接 Hub 后我可以直接通读文档、提炼要点并同步到待办。`
      : `Received file "${atts[0]?.name}". Connect a Hub so Anywhere can read and summarize it directly.`
  }
  if (/待办|日程|安排|todo|schedule/i.test(text)) {
    return lang === 'zh'
      ? `当前共有 ${openTodoCount} 条未完成待办。你可以点输入框右侧的 ☰ 直接勾选，或点任意卡片直达主窗查看详情。`
      : `You currently have ${openTodoCount} open todos. Click ☰ to check them off or open full details in AnywhereAI.`
  }
  return lang === 'zh'
    ? `收到！「${text.slice(0, 36)}」已同步到 Anywhere 总管队列（当前为演示模式）。`
    : `Got it! "${text.slice(0, 48)}" has been queued with Anywhere (demo mode).`
}

export function useDesktopPetSync(): void {
  const bridge = electronPet()
  const hub = useHub()
  const live = useLiveMode()
  const store = useStore()
  const liveInbox = useLiveInbox()
  const serverReminders = useServerReminders()
  const prefs = usePrefs()

  const [minuteTick, setMinuteTick] = useState(0)
  const [chatTick, setChatTick] = useState(0)
  const [optimisticMsgs, setOptimisticMsgs] = useState<PetChatMessage[]>([])
  const [demoMsgs, setDemoMsgs] = useState<PetChatMessage[]>([])
  const [incomingMsgs, setIncomingMsgs] = useState<PetIncomingMessage[]>([])
  const [overrideChiefSid, setOverrideChiefSid] = useState('')

  // Resolve top-level Super Agent ("Anywhere") and its active session
  const superAgent = useMemo(() => store.agents.find((a) => a.kind === 'super'), [store.agents])
  const chiefSessionId = useMemo(() => {
    if (overrideChiefSid) return overrideChiefSid
    if (!superAgent) return ''
    const cands = store.sessions.filter((s) => s.agentId === superAgent.id && s.state !== 'archived')
    cands.sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''))
    return cands[0]?.id || ''
  }, [superAgent, store.sessions, overrideChiefSid])

  const hk = hub ? hubKey(hub) : ''
  const latestRef = useRef({
    store,
    live,
    hk,
    superAgent,
    chiefSessionId,
    liveInbox,
    serverReminders,
    prefs,
    optimisticMsgs,
    demoMsgs,
    incomingMsgs,
  })
  latestRef.current = {
    store,
    live,
    hk,
    superAgent,
    chiefSessionId,
    liveInbox,
    serverReminders,
    prefs,
    optimisticMsgs,
    demoMsgs,
    incomingMsgs,
  }

  const lastFingerprintRef = useRef('')

  // Clear stale override once store.sessions includes the newly created chief session.
  useEffect(() => {
    if (overrideChiefSid && store.sessions.some((s) => s.id === overrideChiefSid)) {
      setOverrideChiefSid('')
    }
  }, [overrideChiefSid, store.sessions])

  // 30-second heartbeat so imminent schedule countdowns and quiet hours stay fresh even when idle.
  useEffect(() => {
    if (!bridge) return
    const id = window.setInterval(() => setMinuteTick((n) => n + 1), 30_000)
    return () => window.clearInterval(id)
  }, [bridge])

  // Subscribe to the Super Agent ("Anywhere") live transcript so Spotlight bubbles stream in real time.
  useEffect(() => {
    if (!bridge || !live || !hk || !chiefSessionId || !prefs.desktopPet.enabled) return
    const off = subscribeSession(hk, chiefSessionId, () => setChatTick((n) => n + 1))
    const curView = storeView(hk, chiefSessionId)
    if (!curView || curView.events.length === 0) {
      void ensureSnapshot(hk, chiefSessionId, { history: false })
        .then(() => setChatTick((n) => n + 1))
        .catch(() => undefined)
    }
    return off
  }, [bridge, live, hk, chiefSessionId, prefs.desktopPet.enabled])

  // Watch whole-shell SSE stream for newly completed assistant replies -> auto-pop persistent alert card!
  useEffect(() => {
    if (!bridge || !live || !hk || !prefs.desktopPet.enabled) return
    const draftBySession = new Map<string, string>()
    const off = clientStream().subscribe((frame) => {
      if (frame.msg.type !== 'event') return
      const ev = frame.msg.event
      if (ev.agentPath && ev.agentPath.length > 0) return // ignore internal sub-agent noise
      const sid = frame.sessionId || ev.sessionId
      if (!sid) return

      if (ev.kind === 'user_message' || ev.kind === 'turn_started') {
        draftBySession.set(sid, '')
        return
      }
      if (ev.kind === 'text_delta' && typeof ev.text === 'string') {
        const prev = draftBySession.get(sid) ?? ''
        if (prev.length < 700) draftBySession.set(sid, (prev + ev.text).slice(0, 700))
        return
      }
      if (ev.kind === 'turn_ended') {
        let text = (draftBySession.get(sid) ?? '').trim()
        draftBySession.delete(sid)
        if (!text) {
          const view = storeView(hk, sid)
          const nodes = view?.transcript.nodes ?? []
          for (let i = nodes.length - 1; i >= 0; i--) {
            const n = nodes[i]!
            if (n.k === 'assistant' && n.text.trim()) {
              text = n.text.trim()
              break
            }
          }
        }
        if (!text) return

        // Suppress persistent popup only if the user is actively looking straight at this session in a focused main window.
        const focusedHere =
          typeof document !== 'undefined' &&
          document.visibilityState === 'visible' &&
          document.hasFocus() &&
          typeof window !== 'undefined' &&
          window.location.hash.includes(sid)
        if (focusedHere) return

        const cur = latestRef.current
        const sess = cur.store.sessions.find((s) => s.id === sid)
        const ag = sess ? cur.store.agents.find((a) => a.id === sess.agentId) : undefined
        const isChief = sid === cur.chiefSessionId || ag?.kind === 'super'
        const agentName = ag?.name || sess?.title || cur.superAgent?.name || 'Anywhere'
        const msgId = `msg:${sid}:${ev.seq ?? Date.now()}`
        const item: PetIncomingMessage = {
          id: msgId,
          sessionId: sid,
          agentName,
          text: text.slice(0, 320),
          at: Date.now(),
          isChief,
        }
        setIncomingMsgs((prev) => {
          if (prev.some((x) => x.id === msgId)) return prev
          return [item, ...prev].slice(0, 6)
        })
      }
    })
    return off
  }, [bridge, live, hk, prefs.desktopPet.enabled])

  // Sync Electron pet config <-> web prefs on mount & when toggled via OS Tray menu.
  useEffect(() => {
    if (!bridge) return
    let alive = true
    void bridge.status().then((res) => {
      if (!alive || !res?.ok || !res.value) return
      const cur = getPrefs().desktopPet
      if (res.value.configured) {
        if (
          cur.enabled !== res.value.enabled ||
          cur.scale !== res.value.scale ||
          cur.autoSleep !== res.value.autoSleep ||
          cur.showProactivePill !== res.value.showProactivePill
        ) {
          setPrefs({
            desktopPet: {
              enabled: res.value.enabled,
              scale: res.value.scale,
              autoSleep: res.value.autoSleep,
              showProactivePill: res.value.showProactivePill,
            },
          })
        }
      } else if (getPrefs().onboardingDone && cur.enabled) {
        void bridge.configure({
          enabled: cur.enabled,
          scale: cur.scale,
          autoSleep: cur.autoSleep,
          showProactivePill: cur.showProactivePill,
        })
      }
    }).catch(() => undefined)

    const offCfg = bridge.onConfig((cfg) => {
      if (!cfg) return
      const cur = getPrefs().desktopPet
      if (
        cur.enabled !== cfg.enabled ||
        cur.scale !== cfg.scale ||
        cur.autoSleep !== cfg.autoSleep ||
        cur.showProactivePill !== cfg.showProactivePill
      ) {
        setPrefs({
          desktopPet: {
            enabled: cfg.enabled,
            scale: cfg.scale,
            autoSleep: cfg.autoSleep,
            showProactivePill: cfg.showProactivePill,
          },
        })
      }
    })
    return () => { alive = false; offCfg() }
  }, [bridge])

  // Push deduplicated snapshots to the Electron pet window (faster 120ms cadence for snappy streaming bubbles!).
  useEffect(() => {
    if (!bridge) return
    const timer = window.setTimeout(() => {
      const cur = latestRef.current
      const prefersDark = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches

      let chiefMessages: PetChatMessage[] = []
      if (cur.live && cur.hk && cur.chiefSessionId) {
        const view = storeView(cur.hk, cur.chiefSessionId)
        const base = extractPetChatMessages(view?.transcript.nodes ?? [], 8)
        // Append only optimistic user messages not yet echoed by the real transcript.
        const pendingOpt = cur.optimisticMsgs.filter((opt) => {
          const echoed = base.some((b) =>
            b.role === 'user' &&
            (b.at >= opt.at - 4_000 || b.text.trim() === opt.text.trim()))
          return !echoed
        })
        chiefMessages = [...base, ...pendingOpt].slice(-8)
      } else {
        chiefMessages = cur.demoMsgs.slice(-8)
      }

      const snapshot = buildDesktopPetSnapshot({
        lang: cur.store.lang,
        theme: cur.store.theme,
        prefersDark,
        accent: cur.store.accent,
        live: cur.live,
        quietHours: cur.store.quietHours,
        agents: cur.store.agents,
        sessions: cur.store.sessions,
        todos: cur.store.todos,
        events: cur.store.events,
        demoInbox: cur.store.inbox,
        liveInbox: cur.liveInbox.data,
        serverReminders: cur.serverReminders,
        chiefMessages,
        incomingMessages: cur.incomingMsgs,
      })
      const fp = JSON.stringify(snapshot)
      if (fp === lastFingerprintRef.current) return
      lastFingerprintRef.current = fp
      bridge.syncSnapshot(snapshot)
    }, 120)
    return () => window.clearTimeout(timer)
  }, [
    bridge,
    live,
    hk,
    chiefSessionId,
    store.lang,
    store.theme,
    store.accent,
    store.quietHours,
    store.agents,
    store.sessions,
    store.todos,
    store.events,
    store.inbox,
    liveInbox.data,
    serverReminders,
    prefs.desktopPet.enabled,
    minuteTick,
    chatTick,
    optimisticMsgs,
    demoMsgs,
    incomingMsgs,
  ])

  // Handle interactive quick actions dispatched from the Desktop Pet window!
  useEffect(() => {
    if (!bridge) return
    return bridge.onAction((action: DesktopPetAction) => {
      const cur = latestRef.current
      const reply = (ok: boolean, opts?: { message?: string; celebrate?: boolean }) => {
        bridge.notifyResult({
          reqId: action.reqId,
          ok,
          ...(opts?.message ? { message: opts.message } : {}),
          ...(opts?.celebrate ? { celebrate: true } : {}),
        })
      }

      if (action.type === 'toggleTodo') {
        cur.store.toggleTodo(action.id)
        reply(true, { celebrate: true })
        return
      }

      if (action.type === 'addTodo') {
        cur.store.addTodo({ text: action.text })
        reply(true, { celebrate: true })
        return
      }

      if (action.type === 'quickCapture') {
        cur.store.addCapture(action.text)
        reply(true, { celebrate: true })
        return
      }

      if (action.type === 'chatAnywhere') {
        const atts = action.attachments ?? []
        const cleanText = (action.text || '').trim()
        const displayText = cleanText || (
          atts.some((a) => a.kind === 'image')
            ? (cur.store.lang === 'zh' ? '帮我看看这张截图/图片' : 'Please inspect this image')
            : (cur.store.lang === 'zh' ? `帮我看看 ${atts[0]?.name || '这个文件'}` : `Please review ${atts[0]?.name || 'this file'}`)
        )
        const attSummaries = atts.map((a) => ({ name: a.name, kind: a.kind }))

        // Demo mode: full interactive local Anywhere reply so pet works out-of-the-box without Hub
        if (!cur.live) {
          const now = Date.now()
          const userMsg: PetChatMessage = {
            id: `demo_u_${now}`,
            role: 'user',
            text: displayText,
            at: now,
            ...(attSummaries.length ? { attachments: attSummaries } : {}),
          }
          const thinkingId = `demo_a_${now + 1}`
          setDemoMsgs((prev) => [
            ...prev.slice(-6),
            userMsg,
            { id: thinkingId, role: 'agent', text: cur.store.lang === 'zh' ? '正在思考…' : 'Thinking…', streaming: true, at: now + 1 },
          ])
          reply(true)
          const openCount = cur.store.todos.filter((t) => !t.done && t.state !== 'done' && t.state !== 'cancelled').length
          const answerText = buildDemoAnywhereReply(displayText, atts, cur.store.lang, openCount)
          window.setTimeout(() => {
            setDemoMsgs((prev) => prev.map((m) => (m.id === thinkingId ? { ...m, text: answerText, streaming: false } : m)))
            setIncomingMsgs((prev) => [{
              id: `msg:demo:${thinkingId}`,
              sessionId: 'chief',
              agentName: cur.superAgent?.name || 'Anywhere',
              text: answerText,
              at: Date.now(),
              isChief: true,
            }, ...prev].slice(0, 6))
          }, 680)
          return
        }

        // Live mode: target the top-level Super Agent (Anywhere), auto-opening its session if needed,
        // upload any dropped/captured files through `/api/v1/attachments`, and stream reply right back!
        const optId = `opt_u_${Date.now()}`
        const optAt = Date.now()
        setOptimisticMsgs((prev) => [
          ...prev.slice(-3),
          {
            id: optId,
            role: 'user',
            text: displayText,
            at: optAt,
            ...(attSummaries.length ? { attachments: attSummaries } : {}),
          },
        ])

        void (async () => {
          try {
            let sid = cur.chiefSessionId
            if (!sid && cur.superAgent?.deviceId) {
              const created = await openLiveSession({
                deviceId: cur.superAgent.deviceId,
                agentId: cur.superAgent.id,
              })
              sid = created.id
              setOverrideChiefSid(sid)
            }
            if (!sid) {
              sid = cur.store.sessions.find((s) => s.state !== 'archived')?.id || ''
            }
            if (!sid) {
              setOptimisticMsgs((prev) => prev.filter((m) => m.id !== optId))
              reply(false, {
                message: cur.store.lang === 'zh' ? '尚未连接 Anywhere 总管，请先打开主窗配置' : 'Anywhere agent not ready yet',
              })
              return
            }

            const wireAttachments: InputAttachment[] = []
            for (const rawAtt of atts) {
              const file = base64ToFile(rawAtt)
              const compressed = await compressImageIfNeeded(file)
              const uploaded = await uploadAttachment(compressed.blob, {
                name: compressed.name,
                kind: rawAtt.kind,
                mediaType: compressed.mediaType,
                sessionId: sid,
              })
              wireAttachments.push(uploaded)
            }

            const inputId = globalThis.crypto?.randomUUID?.() ?? `pet_${Date.now()}`
            await hubClient.post(`/api/v1/sessions/${encodeURIComponent(sid)}/messages`, {
              text: displayText,
              when: 'after_turn',
              inputId,
              clientMessageId: `cm_${inputId}`,
              origin: { kind: 'user' },
              ...(wireAttachments.length ? { attachments: wireAttachments } : {}),
            })

            if (cur.hk) {
              void ensureSnapshot(cur.hk, sid, { history: false })
                .then(() => setChatTick((n) => n + 1))
                .catch(() => undefined)
            }
            // Clear optimistic bubble after transcript catches up
            window.setTimeout(() => {
              setOptimisticMsgs((prev) => prev.filter((m) => m.id !== optId))
            }, 4_500)
            reply(true, { celebrate: true })
          } catch {
            setOptimisticMsgs((prev) => prev.filter((m) => m.id !== optId))
            reply(false, {
              message: cur.store.lang === 'zh' ? '发送或上传附件失败，请检查连接' : 'Failed to send message or attachment',
            })
          }
        })()
        return
      }

      if (action.type === 'quickReply') {
        if (!cur.live) {
          cur.store.addCapture(action.text)
          reply(true, { celebrate: true })
          return
        }
        const targetSessionId = action.sessionId || cur.chiefSessionId ||
          cur.store.sessions.find((s) => s.state !== 'archived')?.id || ''
        if (!targetSessionId) {
          cur.store.addCapture(action.text)
          reply(true, { celebrate: true })
          return
        }
        const inputId = globalThis.crypto?.randomUUID?.() ?? `pet_${Date.now()}`
        void hubClient.post(`/api/v1/sessions/${encodeURIComponent(targetSessionId)}/messages`, {
          text: action.text,
          when: 'after_turn',
          inputId,
          clientMessageId: `cm_${inputId}`,
          origin: { kind: 'user' },
        })
          .then(() => reply(true, { celebrate: true }))
          .catch(() => reply(false, { message: cur.store.lang === 'zh' ? '发送失败，请检查连接' : 'Failed to send' }))
        return
      }

      if (action.type === 'answerPending') {
        if (action.source === 'demo' || !cur.live) {
          if (action.decision === 'deny') cur.store.reject(action.id)
          else if (action.decision) cur.store.approve(action.id)
          else cur.store.answer(action.id, action.message || action.optionLabel || '')
          reply(true, { celebrate: true })
          return
        }
        if (!action.sessionId || !action.requestId) {
          reply(false)
          return
        }
        const payload: AnswerPayload = {}
        if (action.decision) {
          payload.decision = action.decision
          if (action.optionId) payload.optionId = action.optionId
          if (action.message) payload.message = action.message
        } else if (action.questionId) {
          payload.answers = { [action.questionId]: action.message || action.optionLabel || action.optionId || '' }
        } else if (action.message) {
          payload.message = action.message
        }
        void submitAnswer(hubClient, action.sessionId, action.requestId, payload, newAnswerKey())
          .then(() => {
            void cur.liveInbox.refresh()
            reply(true, { celebrate: true })
          })
          .catch(() => reply(false, { message: cur.store.lang === 'zh' ? '提交失败，请重试' : 'Submit failed' }))
      }
    })
  }, [bridge])
}
