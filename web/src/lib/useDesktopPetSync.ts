/**
 * Reactive Desktop Pet bridge mounted once in Shell (and synchronized with Settings/Onboarding).
 *
 * - Pushes live/demo snapshots (todos, schedule, reminders, pending approvals/questions, Super Agent `Anywhere`
 *   conversation stream, agent mood, theme/lang) to the always-on-top Electron Quiet Cat window (`window.aaPet`).
 * - Ordinary agent replies are NEVER raised as notifications — persistent alert cards appear strictly for
 *   pending approvals/questions and imminent schedule/reminder alerts.
 * - Executes interactive actions triggered directly from the pet (chatAnywhere with file/image/screenshot
 *   attachments, toggleTodo, addTodo, quickCapture, quickReply, answerPending) against the real live Hub API
 *   or demo Store, and reports completion back so the cat celebrates!
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from './store'
import { hubClient, hubKey, useDemoMode, useHub, useLiveMode } from './api'
import { isApiError } from './api/client'
import { translate } from './i18n'
import { errText } from '../features/live/errors'
import { compressImageIfNeeded, uploadAttachment } from './api/attachments'
import { useLiveInbox } from './api/inbox'
import { newAnswerKey, submitAnswer, type AnswerPayload } from './api/answers'
import { useServerReminders } from './reminders'
import { usePluginEnabled } from '../kernel/uiRegistry'
import {
  buildDesktopPetSnapshot,
  electronPet,
  extractPetChatMessages,
  type DesktopPetAction,
  type PetChatMessage,
  type PetUploadAttachment,
} from './desktopPet'
import { openLiveSession } from '../features/live/useLive'
import { findLatestAgentSession } from '../features/chat/botUi'
import { ensureSnapshot, storeView, subscribeSession } from '../features/live/sessionStore'
import { getPrefs, setPrefs, usePrefs } from '../kernel/prefs'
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
      ? `已收到截图 / 图片（${atts.map((a) => a.name).join('、')}）。当前为离线演示模式；连接服务器后我可以直接读取画面内容帮你定位问题、提取文字或生成待办。`
      : `Received your image (${atts.map((a) => a.name).join(', ')}). Connect a server to let Anywhere analyze screenshots directly and take action.`
  }
  if (hasFile) {
    return lang === 'zh'
      ? `已收到文件「${atts[0]?.name}」。离线演示模式下已暂存请求；连接服务器后我可以直接通读文档、提炼要点并同步到待办。`
      : `Received file "${atts[0]?.name}". Connect a server so Anywhere can read and summarize it directly.`
  }
  if (/待办|日程|安排|todo|schedule/i.test(text)) {
    return lang === 'zh'
      ? `当前共有 ${openTodoCount} 条未完成待办。你可以切到上方「待办」页签直接勾选，或点击任意条目直达主窗查看详情。`
      : `You currently have ${openTodoCount} open todos. Switch to the Todos tab above to check them off or open full details in AnywhereAI.`
  }
  return lang === 'zh'
    ? `收到！「${text.slice(0, 36)}」已同步到 Anywhere 总管队列（当前为演示模式）。`
    : `Got it! "${text.slice(0, 48)}" has been queued with Anywhere (demo mode).`
}

export function useDesktopPetSync(): void {
  const bridge = electronPet()
  const hub = useHub()
  const live = useLiveMode()
  const demo = useDemoMode()
  const store = useStore()
  const liveInbox = useLiveInbox()
  const dailyEnabled = usePluginEnabled('anywhere.daily')
  const serverReminders = useServerReminders(dailyEnabled)
  const prefs = usePrefs()

  const [minuteTick, setMinuteTick] = useState(0)
  const [chatTick, setChatTick] = useState(0)
  const [optimisticMsgs, setOptimisticMsgs] = useState<PetChatMessage[]>([])
  const [demoMsgs, setDemoMsgs] = useState<PetChatMessage[]>([])
  const [overrideChiefSid, setOverrideChiefSid] = useState('')

  // Resolve top-level Super Agent ("Anywhere") and its active session (survives executor/device rebind)
  const superAgent = useMemo(() => store.agents.find((a) => a.kind === 'super'), [store.agents])
  const chiefSessionId = useMemo(() => {
    if (overrideChiefSid) return overrideChiefSid
    if (!superAgent) return ''
    return findLatestAgentSession(superAgent, store.sessions)?.id || ''
  }, [superAgent, store.sessions, overrideChiefSid])

  const hk = hub ? hubKey(hub) : ''
  const latestRef = useRef({
    store,
    live,
    demo,
    hk,
    superAgent,
    chiefSessionId,
    liveInbox,
    serverReminders,
    prefs,
    optimisticMsgs,
    demoMsgs,
  })
  latestRef.current = {
    store,
    live,
    demo,
    hk,
    superAgent,
    chiefSessionId,
    liveInbox,
    serverReminders,
    prefs,
    optimisticMsgs,
    demoMsgs,
  }

  const lastFingerprintRef = useRef('')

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

  // Subscribe to the Super Agent ("Anywhere") live transcript so Scheme A's Chat tab streams in real time.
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

  // Push deduplicated snapshots to the Electron pet window.
  useEffect(() => {
    if (!bridge) return
    const timer = window.setTimeout(() => {
      const cur = latestRef.current
      const prefersDark = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches

      let chiefMessages: PetChatMessage[] = []
      if (cur.live && cur.hk && cur.chiefSessionId) {
        const view = storeView(cur.hk, cur.chiefSessionId)
        const base = extractPetChatMessages(view?.transcript.nodes ?? [], 10)
        const pendingOpt = cur.optimisticMsgs.filter((opt) => {
          const echoed = base.some((b) =>
            b.role === 'user' &&
            (b.at >= opt.at - 4_000 || b.text.trim() === opt.text.trim()))
          return !echoed
        })
        chiefMessages = [...base, ...pendingOpt].slice(-10)
      } else {
        chiefMessages = cur.demo ? cur.demoMsgs.slice(-10) : []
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

      if (!cur.live && !cur.demo && (action.type === 'toggleTodo' || action.type === 'addTodo' || action.type === 'quickCapture')) {
        reply(false, {
          message: cur.store.lang === 'zh'
            ? '尚未连接服务器，请先在主窗口连接服务器。'
            : 'Not connected to a server yet.',
        })
        return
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

        // Demo mode: interactive local Anywhere reply (NO notification popup on reply!)
        if (!cur.live) {
          if (!cur.demo) {
            reply(false, {
              message: cur.store.lang === 'zh'
                ? '尚未连接服务器，请先在主窗口「设置 › 服务器」连接服务器。'
                : 'Not connected to a server. Connect one in Settings › Server first.',
            })
            return
          }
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
            ...prev.slice(-8),
            userMsg,
            { id: thinkingId, role: 'agent', text: cur.store.lang === 'zh' ? '正在思考…' : 'Thinking…', streaming: true, at: now + 1 },
          ])
          reply(true)
          const openCount = cur.store.todos.filter((t) => !t.done && t.state !== 'done' && t.state !== 'cancelled').length
          const answerText = buildDemoAnywhereReply(displayText, atts, cur.store.lang, openCount)
          window.setTimeout(() => {
            setDemoMsgs((prev) => prev.map((m) => (m.id === thinkingId ? { ...m, text: answerText, streaming: false } : m)))
          }, 680)
          return
        }

        // Live mode: target top-level Super Agent (Anywhere), auto-opening its session if needed,
        // upload dropped/captured files through `/api/v1/attachments`, and stream reply in the Chat tab!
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
                agentId: cur.superAgent.hostAgentId ?? cur.superAgent.id,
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
              const compressed = await compressImageIfNeeded(file, { rasterizeSvg: true })
              const uploaded = await uploadAttachment(compressed.blob, {
                name: compressed.name,
                kind: rawAtt.kind,
                mediaType: compressed.mediaType,
                sessionId: sid,
              })
              wireAttachments.push(uploaded)
            }

            const inputUuid = globalThis.crypto?.randomUUID?.()
            await hubClient.post(`/api/v1/sessions/${encodeURIComponent(sid)}/messages`, {
              text: displayText,
              when: 'after_turn',
              ...(inputUuid ? { inputId: inputUuid } : {}),
              clientMessageId: inputUuid ? `cm_${inputUuid}` : `cm_pet_${Date.now()}`,
              origin: { kind: 'user' },
              ...(wireAttachments.length ? { attachments: wireAttachments } : {}),
            })

            if (cur.hk) {
              void ensureSnapshot(cur.hk, sid, { history: false })
                .then(() => setChatTick((n) => n + 1))
                .catch(() => undefined)
            }
            window.setTimeout(() => {
              setOptimisticMsgs((prev) => prev.filter((m) => m.id !== optId))
            }, 4_500)
            reply(true, { celebrate: true })
          } catch (err) {
            setOptimisticMsgs((prev) => prev.filter((m) => m.id !== optId))
            const tf = (k: string, p?: Record<string, string | number>) => translate(cur.store.lang, k, p)
            reply(false, {
              message: isApiError(err)
                ? errText(tf, err.code, err.details, err.message)
                : (cur.store.lang === 'zh' ? '发送或上传附件失败，请检查连接' : 'Failed to send message or attachment'),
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
        const inputUuid = globalThis.crypto?.randomUUID?.()
        void hubClient.post(`/api/v1/sessions/${encodeURIComponent(targetSessionId)}/messages`, {
          text: action.text,
          when: 'after_turn',
          ...(inputUuid ? { inputId: inputUuid } : {}),
          clientMessageId: inputUuid ? `cm_${inputUuid}` : `cm_pet_${Date.now()}`,
          origin: { kind: 'user' },
        })
          .then(() => reply(true, { celebrate: true }))
          .catch((err) => {
            const tf = (k: string, p?: Record<string, string | number>) => translate(cur.store.lang, k, p)
            reply(false, {
              message: isApiError(err)
                ? errText(tf, err.code, err.details, err.message)
                : (cur.store.lang === 'zh' ? '发送失败，请检查连接' : 'Failed to send'),
            })
          })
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
