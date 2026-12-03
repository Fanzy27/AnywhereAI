/**
 * Zustand vanilla store + React hooks for MCP servers, OAuth 2.0 flows, test results,
 * Super Agent bindings, and real-time SSE `mcp_changed` synchronization.
 */
import { useEffect, useMemo } from 'react'
import { useStore } from 'zustand'
import { createStore, type StoreApi } from 'zustand/vanilla'
import type {
  McpAgentBinding,
  McpAgentBindingPut,
  McpEligibleAgent,
  McpServerCreate,
  McpServerPatch,
  McpServerSummary,
  McpServerView,
} from '../../data/types'
import { ApiError, isApiError } from '../../lib/api/client'
import { clientStream, type McpChangedEvent } from '../../lib/api/clientStream'
import { getHub, hubKey, onHubChange, useLiveMode } from '../../lib/api/hub'
import {
  mcpApi,
  type McpApi,
  type McpBotBindingRow,
  type McpOAuthFinishResult,
  type McpOAuthPopupMessage,
  type McpOAuthStartResult,
  type McpOAuthWaitResult,
  type McpTestConnectionResult,
} from '../../lib/api/mcp'

export interface McpOAuthFlowState {
  flowId: string
  authorizationUrl: string
  redirectUri: string
  expiresAt: number
  mode: 'popup' | 'manual'
  status: 'starting' | 'waiting' | 'completed' | 'failed' | 'expired'
  error?: string
}

export interface McpConflictState {
  reason: string
  expectedVersion?: number
  gotVersion?: number
  field?: string
  key?: string
}

export interface McpAmbiguousDeviceCandidate {
  deviceId: string
  deviceName: string
}

export interface McpServerDetailEntry {
  server: McpServerView
  bindings: McpAgentBinding[]
  fetchedAt: number
}

export interface McpStoreState {
  hubKey: string
  servers: McpServerSummary[]
  serversLoading: boolean
  serversLoaded: boolean
  serversError: ApiError | null
  detailsById: Record<string, McpServerDetailEntry>
  detailLoadingIds: Record<string, boolean>
  botBindingsByAgent: Record<string, McpBotBindingRow[]>
  botBindingsLoading: Record<string, boolean>
  eligibleAgents: McpEligibleAgent[]
  eligibleAgentsLoading: boolean
  testingIds: Record<string, boolean>
  testResultsById: Record<string, McpTestConnectionResult>
  ambiguousDevicesById: Record<string, McpAmbiguousDeviceCandidate[]>
  oauthFlowsByServer: Record<string, McpOAuthFlowState>
  conflictByServer: Record<string, McpConflictState>

  reset: (nextHubKey?: string) => void
  clearConflict: (serverId: string) => void
  clearOAuthFlow: (serverId: string) => void
  refreshServers: () => Promise<McpServerSummary[]>
  refreshServer: (id: string) => Promise<{ server: McpServerView; bindings: McpAgentBinding[] } | null>
  refreshEligibleAgents: (monitorAgentId?: string | null) => Promise<McpEligibleAgent[]>
  refreshBotBindings: (agentId: string) => Promise<McpBotBindingRow[]>
  createServer: (input: McpServerCreate) => Promise<McpServerView>
  patchServer: (id: string, input: McpServerPatch) => Promise<McpServerView>
  deleteServer: (id: string) => Promise<void>
  testServer: (id: string, opts?: { deviceId?: string; timeoutMs?: number }) => Promise<McpTestConnectionResult>
  upsertBinding: (serverId: string, agentId: string, body?: McpAgentBindingPut) => Promise<McpAgentBinding>
  deleteBinding: (serverId: string, agentId: string) => Promise<void>
  startOAuthFlow: (serverId: string, opts?: { origin?: string; mode?: 'popup' | 'manual' }) => Promise<McpOAuthStartResult>
  handleOAuthPostMessage: (msg: McpOAuthPopupMessage | unknown) => boolean
  pollOAuthFlow: (serverId: string, flowId: string, timeoutMs?: number) => Promise<McpOAuthWaitResult>
  finishOAuthManual: (serverId: string, flowId: string, callbackUrl: string) => Promise<McpOAuthFinishResult>
  signOutOAuth: (serverId: string) => Promise<void>
  applyMcpChanged: (ev: McpChangedEvent) => void
}

export interface McpStoreDeps {
  api: McpApi
  isLive: () => boolean
  getHubKey: () => string
  debounceMs?: number
  now?: () => number
}

const asApiErr = (e: unknown): ApiError =>
  isApiError(e) ? e : new ApiError('E_NETWORK', e instanceof Error ? e.message : 'hub unreachable')

function toSummary(view: McpServerView, bindingCount: number): McpServerSummary {
  return {
    ...view,
    toolCount: Array.isArray(view.cachedTools) ? view.cachedTools.length : 0,
    bindingCount,
  }
}

export function createMcpStore(deps: McpStoreDeps): StoreApi<McpStoreState> {
  const debounceMs = deps.debounceMs ?? 150
  const now = deps.now ?? (() => Date.now())

  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let pendingServers = false
  const pendingServerIds = new Set<string>()
  const pendingAgentIds = new Set<string>()
  let pendingAllCachedAgents = false

  const clearDebounce = () => {
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    pendingServers = false
    pendingServerIds.clear()
    pendingAgentIds.clear()
    pendingAllCachedAgents = false
  }

  const store = createStore<McpStoreState>((set, get) => {
    const syncSummaryInList = (view: McpServerView, bindingCountOverride?: number) => {
      set((s) => {
        const idx = s.servers.findIndex((x) => x.id === view.id)
        const prevCount = idx >= 0 ? s.servers[idx]!.bindingCount : (s.detailsById[view.id]?.bindings.length ?? 0)
        const summary = toSummary(view, bindingCountOverride ?? prevCount)
        const nextServers = idx >= 0
          ? s.servers.map((x, i) => (i === idx ? summary : x))
          : [...s.servers, summary]
        return { servers: nextServers }
      })
    }

    return {
      hubKey: deps.getHubKey(),
      servers: [],
      serversLoading: false,
      serversLoaded: false,
      serversError: null,
      detailsById: {},
      detailLoadingIds: {},
      botBindingsByAgent: {},
      botBindingsLoading: {},
      eligibleAgents: [],
      eligibleAgentsLoading: false,
      testingIds: {},
      testResultsById: {},
      ambiguousDevicesById: {},
      oauthFlowsByServer: {},
      conflictByServer: {},

      reset(nextHubKey) {
        clearDebounce()
        set({
          hubKey: nextHubKey ?? deps.getHubKey(),
          servers: [],
          serversLoading: false,
          serversLoaded: false,
          serversError: null,
          detailsById: {},
          detailLoadingIds: {},
          botBindingsByAgent: {},
          botBindingsLoading: {},
          eligibleAgents: [],
          eligibleAgentsLoading: false,
          testingIds: {},
          testResultsById: {},
          ambiguousDevicesById: {},
          oauthFlowsByServer: {},
          conflictByServer: {},
        })
      },

      clearConflict(serverId) {
        set((s) => {
          if (!s.conflictByServer[serverId]) return s
          const next = { ...s.conflictByServer }
          delete next[serverId]
          return { conflictByServer: next }
        })
      },

      clearOAuthFlow(serverId) {
        set((s) => {
          if (!s.oauthFlowsByServer[serverId]) return s
          const next = { ...s.oauthFlowsByServer }
          delete next[serverId]
          return { oauthFlowsByServer: next }
        })
      },

      async refreshServers() {
        if (!deps.isLive()) {
          set({ servers: [], serversLoading: false, serversLoaded: false, serversError: null })
          return []
        }
        const keyAtStart = deps.getHubKey()
        set({ serversLoading: true, serversError: null })
        try {
          const servers = await deps.api.list()
          if (deps.getHubKey() !== keyAtStart) return []
          set({ servers, serversLoading: false, serversLoaded: true, serversError: null })
          return servers
        } catch (e) {
          if (deps.getHubKey() !== keyAtStart) return []
          set({ serversLoading: false, serversError: asApiErr(e) })
          throw e
        }
      },

      async refreshServer(id) {
        if (!deps.isLive() || !id) return null
        const keyAtStart = deps.getHubKey()
        set((s) => ({ detailLoadingIds: { ...s.detailLoadingIds, [id]: true } }))
        try {
          const detail = await deps.api.get(id)
          if (deps.getHubKey() !== keyAtStart) return null
          set((s) => {
            const loading = { ...s.detailLoadingIds }
            delete loading[id]
            return {
              detailLoadingIds: loading,
              detailsById: {
                ...s.detailsById,
                [id]: { server: detail.server, bindings: detail.bindings, fetchedAt: now() },
              },
            }
          })
          syncSummaryInList(detail.server, detail.bindings.filter((b) => b.enabled).length)
          return detail
        } catch (e) {
          if (deps.getHubKey() !== keyAtStart) return null
          set((s) => {
            const loading = { ...s.detailLoadingIds }
            delete loading[id]
            return { detailLoadingIds: loading }
          })
          throw e
        }
      },

      async refreshEligibleAgents(monitorAgentId) {
        if (!deps.isLive()) {
          set({ eligibleAgents: [], eligibleAgentsLoading: false })
          return []
        }
        const keyAtStart = deps.getHubKey()
        set({ eligibleAgentsLoading: true })
        try {
          const eligibleAgents = await deps.api.listEligibleAgents(monitorAgentId)
          if (deps.getHubKey() !== keyAtStart) return []
          set({ eligibleAgents, eligibleAgentsLoading: false })
          return eligibleAgents
        } catch (e) {
          if (deps.getHubKey() !== keyAtStart) return []
          set({ eligibleAgentsLoading: false })
          throw e
        }
      },

      async refreshBotBindings(agentId) {
        if (!deps.isLive() || !agentId) return []
        const keyAtStart = deps.getHubKey()
        set((s) => ({ botBindingsLoading: { ...s.botBindingsLoading, [agentId]: true } }))
        try {
          const rows = await deps.api.listBindingsForAgent(agentId)
          if (deps.getHubKey() !== keyAtStart) return []
          set((s) => {
            const loading = { ...s.botBindingsLoading }
            delete loading[agentId]
            return {
              botBindingsLoading: loading,
              botBindingsByAgent: { ...s.botBindingsByAgent, [agentId]: rows },
            }
          })
          return rows
        } catch (e) {
          if (deps.getHubKey() !== keyAtStart) return []
          set((s) => {
            const loading = { ...s.botBindingsLoading }
            delete loading[agentId]
            return { botBindingsLoading: loading }
          })
          throw e
        }
      },

      async createServer(input) {
        const server = await deps.api.create(input)
        set((s) => ({
          detailsById: {
            ...s.detailsById,
            [server.id]: { server, bindings: [], fetchedAt: now() },
          },
          serversLoaded: true,
        }))
        syncSummaryInList(server, 0)
        return server
      },

      async patchServer(id, input) {
        try {
          const server = await deps.api.patch(id, input)
          set((s) => {
            const prevDetail = s.detailsById[id]
            const conflicts = { ...s.conflictByServer }
            delete conflicts[id]
            return {
              conflictByServer: conflicts,
              detailsById: {
                ...s.detailsById,
                [id]: {
                  server,
                  bindings: prevDetail?.bindings ?? [],
                  fetchedAt: now(),
                },
              },
            }
          })
          syncSummaryInList(server)
          return server
        } catch (e) {
          if (isApiError(e) && e.code === 'E_CONFLICT' && e.details && typeof e.details === 'object') {
            const d = e.details as Record<string, unknown>
            const reason = typeof d.reason === 'string' ? d.reason : 'conflict'
            set((s) => ({
              conflictByServer: {
                ...s.conflictByServer,
                [id]: {
                  reason,
                  ...(typeof d.expectedVersion === 'number' ? { expectedVersion: d.expectedVersion } : {}),
                  ...(typeof d.gotVersion === 'number' ? { gotVersion: d.gotVersion } : {}),
                  ...(typeof d.field === 'string' ? { field: d.field } : {}),
                  ...(typeof d.key === 'string' ? { key: d.key } : {}),
                },
              },
            }))
          }
          throw e
        }
      },

      async deleteServer(id) {
        await deps.api.remove(id)
        set((s) => {
          const detailsById = { ...s.detailsById }
          delete detailsById[id]
          const testResultsById = { ...s.testResultsById }
          delete testResultsById[id]
          const ambiguousDevicesById = { ...s.ambiguousDevicesById }
          delete ambiguousDevicesById[id]
          const oauthFlowsByServer = { ...s.oauthFlowsByServer }
          delete oauthFlowsByServer[id]
          const conflictByServer = { ...s.conflictByServer }
          delete conflictByServer[id]
          const botBindingsByAgent: Record<string, McpBotBindingRow[]> = {}
          for (const [agentId, rows] of Object.entries(s.botBindingsByAgent)) {
            botBindingsByAgent[agentId] = rows.filter((r) => r.serverId !== id)
          }
          return {
            servers: s.servers.filter((x) => x.id !== id),
            detailsById,
            testResultsById,
            ambiguousDevicesById,
            oauthFlowsByServer,
            conflictByServer,
            botBindingsByAgent,
          }
        })
      },

      async testServer(id, opts) {
        set((s) => {
          const amb = { ...s.ambiguousDevicesById }
          delete amb[id]
          return {
            testingIds: { ...s.testingIds, [id]: true },
            ambiguousDevicesById: amb,
          }
        })
        try {
          const res = await deps.api.test(id, opts)
          set((s) => {
            const testingIds = { ...s.testingIds }
            delete testingIds[id]
            const prevDetail = s.detailsById[id]
            return {
              testingIds,
              testResultsById: { ...s.testResultsById, [id]: res },
              ...(prevDetail && res?.server
                ? {
                    detailsById: {
                      ...s.detailsById,
                      [id]: { ...prevDetail, server: res.server, fetchedAt: now() },
                    },
                  }
                : {}),
            }
          })
          if (res?.server) syncSummaryInList(res.server)
          return res
        } catch (e) {
          set((s) => {
            const testingIds = { ...s.testingIds }
            delete testingIds[id]
            let nextAmb = s.ambiguousDevicesById
            if (isApiError(e) && e.code === 'E_DEVICE_AMBIGUOUS' && e.details && typeof e.details === 'object') {
              const rawCands = (e.details as { candidates?: unknown }).candidates
              if (Array.isArray(rawCands)) {
                const cands = rawCands.flatMap((c): McpAmbiguousDeviceCandidate[] => {
                  if (!c || typeof c !== 'object') return []
                  const o = c as Record<string, unknown>
                  if (typeof o.deviceId !== 'string') return []
                  return [{ deviceId: o.deviceId, deviceName: typeof o.deviceName === 'string' ? o.deviceName : o.deviceId }]
                })
                nextAmb = { ...s.ambiguousDevicesById, [id]: cands }
              }
            }
            return { testingIds, ambiguousDevicesById: nextAmb }
          })
          throw e
        }
      },

      async upsertBinding(serverId, agentId, body = { enabled: true }) {
        const binding = await deps.api.upsertBinding(serverId, agentId, body)
        set((s) => {
          const prevDetail = s.detailsById[serverId]
          const nextBindings = prevDetail
            ? [
                ...prevDetail.bindings.filter((b) => b.agentId !== agentId),
                binding,
              ]
            : undefined
          const nextEnabledCount = nextBindings ? nextBindings.filter((b) => b.enabled).length : undefined
          const nextServers = s.servers.map((srv) => {
            if (srv.id !== serverId) return srv
            if (nextEnabledCount !== undefined) return { ...srv, bindingCount: nextEnabledCount }
            return { ...srv, bindingCount: srv.bindingCount + (binding.enabled ? 1 : 0) }
          })

          // Update botBindingsByAgent cache if already loaded for this agent
          const prevBotRows = s.botBindingsByAgent[agentId]
          let nextBotBindings = s.botBindingsByAgent
          if (prevBotRows) {
            const serverObj = prevDetail?.server ?? s.servers.find((x) => x.id === serverId)
            const filtered = prevBotRows.filter((r) => r.serverId !== serverId)
            if (serverObj) {
              nextBotBindings = {
                ...s.botBindingsByAgent,
                [agentId]: [...filtered, { ...binding, server: serverObj }],
              }
            }
          }

          return {
            servers: nextServers,
            botBindingsByAgent: nextBotBindings,
            ...(prevDetail && nextBindings
              ? {
                  detailsById: {
                    ...s.detailsById,
                    [serverId]: { ...prevDetail, bindings: nextBindings, fetchedAt: now() },
                  },
                }
              : {}),
          }
        })
        return binding
      },

      async deleteBinding(serverId, agentId) {
        await deps.api.deleteBinding(serverId, agentId)
        set((s) => {
          const prevDetail = s.detailsById[serverId]
          const nextBindings = prevDetail ? prevDetail.bindings.filter((b) => b.agentId !== agentId) : undefined
          const nextServers = s.servers.map((srv) => {
            if (srv.id !== serverId) return srv
            if (nextBindings) return { ...srv, bindingCount: nextBindings.filter((b) => b.enabled).length }
            return { ...srv, bindingCount: Math.max(0, srv.bindingCount - 1) }
          })
          const prevBotRows = s.botBindingsByAgent[agentId]
          const nextBotBindings = prevBotRows
            ? { ...s.botBindingsByAgent, [agentId]: prevBotRows.filter((r) => r.serverId !== serverId) }
            : s.botBindingsByAgent
          return {
            servers: nextServers,
            botBindingsByAgent: nextBotBindings,
            ...(prevDetail && nextBindings
              ? {
                  detailsById: {
                    ...s.detailsById,
                    [serverId]: { ...prevDetail, bindings: nextBindings, fetchedAt: now() },
                  },
                }
              : {}),
          }
        })
      },

      async startOAuthFlow(serverId, opts) {
        const mode = opts?.mode ?? 'popup'
        set((s) => ({
          oauthFlowsByServer: {
            ...s.oauthFlowsByServer,
            [serverId]: {
              flowId: s.oauthFlowsByServer[serverId]?.flowId ?? '',
              authorizationUrl: '',
              redirectUri: '',
              expiresAt: 0,
              mode,
              status: 'starting',
            },
          },
        }))
        try {
          const started = await deps.api.startOAuth(serverId, opts)
          set((s) => ({
            oauthFlowsByServer: {
              ...s.oauthFlowsByServer,
              [serverId]: {
                flowId: started.flowId,
                authorizationUrl: started.authorizationUrl,
                redirectUri: started.redirectUri,
                expiresAt: started.expiresAt,
                mode,
                status: 'waiting',
              },
            },
          }))
          return started
        } catch (e) {
          const msg = isApiError(e) ? e.message : (e instanceof Error ? e.message : 'E_CONNECTOR_CONFIG')
          set((s) => ({
            oauthFlowsByServer: {
              ...s.oauthFlowsByServer,
              [serverId]: {
                flowId: '',
                authorizationUrl: '',
                redirectUri: '',
                expiresAt: 0,
                mode,
                status: 'failed',
                error: msg,
              },
            },
          }))
          throw e
        }
      },

      handleOAuthPostMessage(raw) {
        if (!raw || typeof raw !== 'object') return false
        const msg = raw as Partial<McpOAuthPopupMessage>
        if (msg.type !== 'anywhereai:mcp-oauth' || !msg.flowId) return false
        const entries = Object.entries(get().oauthFlowsByServer)
        const match = entries.find(([sid, flow]) => {
          if (msg.serverId && sid !== msg.serverId) return false
          return flow.flowId === msg.flowId
        })
        if (!match) return false
        const [serverId, flow] = match
        if (msg.ok) {
          set((s) => ({
            oauthFlowsByServer: {
              ...s.oauthFlowsByServer,
              [serverId]: { ...flow, status: 'completed', error: undefined },
            },
          }))
          void get().refreshServer(serverId).catch(() => {})
          void get().refreshServers().catch(() => {})
        } else {
          set((s) => ({
            oauthFlowsByServer: {
              ...s.oauthFlowsByServer,
              [serverId]: {
                ...flow,
                status: 'failed',
                error: msg.errorMessage || msg.errorCode || 'OAuth authorization failed',
              },
            },
          }))
        }
        return true
      },

      async pollOAuthFlow(serverId, flowId, timeoutMs = 10_000) {
        const res = await deps.api.waitOAuth(serverId, flowId, timeoutMs)
        const current = get().oauthFlowsByServer[serverId]
        if (current && current.flowId === flowId) {
          if (res.status === 'completed') {
            set((s) => ({
              oauthFlowsByServer: {
                ...s.oauthFlowsByServer,
                [serverId]: { ...current, status: 'completed', error: undefined },
              },
            }))
            void get().refreshServer(serverId).catch(() => {})
            void get().refreshServers().catch(() => {})
          } else if (res.status === 'failed' || res.status === 'expired') {
            const nextStatus: 'failed' | 'expired' = res.status
            set((s) => ({
              oauthFlowsByServer: {
                ...s.oauthFlowsByServer,
                [serverId]: {
                  ...current,
                  status: nextStatus,
                  ...(res.error ? { error: res.error } : {}),
                },
              },
            }))
          }
        }
        return res
      },

      async finishOAuthManual(serverId, flowId, callbackUrl) {
        const res = await deps.api.finishOAuth(serverId, flowId, callbackUrl)
        const current = get().oauthFlowsByServer[serverId]
        if (current && current.flowId === flowId) {
          set((s) => ({
            oauthFlowsByServer: {
              ...s.oauthFlowsByServer,
              [serverId]: {
                ...current,
                status: res.ok ? 'completed' : 'failed',
                ...(res.error ? { error: res.error } : {}),
              },
            },
          }))
        }
        if (res.ok) {
          await Promise.all([
            get().refreshServer(serverId).catch(() => null),
            get().refreshServers().catch(() => []),
          ])
        }
        return res
      },

      async signOutOAuth(serverId) {
        await deps.api.signOutOAuth(serverId)
        set((s) => {
          const flows = { ...s.oauthFlowsByServer }
          delete flows[serverId]
          const prevDetail = s.detailsById[serverId]
          return {
            oauthFlowsByServer: flows,
            servers: s.servers.map((x) =>
              x.id === serverId ? { ...x, authStatus: 'signed_out', credentials: { ...x.credentials, hasAccessToken: false, hasRefreshToken: false } } : x,
            ),
            ...(prevDetail
              ? {
                  detailsById: {
                    ...s.detailsById,
                    [serverId]: {
                      ...prevDetail,
                      server: {
                        ...prevDetail.server,
                        authStatus: 'signed_out',
                        credentials: { ...prevDetail.server.credentials, hasAccessToken: false, hasRefreshToken: false },
                      },
                    },
                  },
                }
              : {}),
          }
        })
        await Promise.all([
          get().refreshServer(serverId).catch(() => null),
          get().refreshServers().catch(() => []),
        ])
      },

      applyMcpChanged(ev) {
        if (!deps.isLive()) return
        pendingServers = true
        if (ev.serverId) {
          if (ev.action === 'deleted') {
            set((s) => {
              const detailsById = { ...s.detailsById }
              delete detailsById[ev.serverId!]
              return { detailsById }
            })
          } else if (get().detailsById[ev.serverId]) {
            pendingServerIds.add(ev.serverId)
          }
        }
        if (ev.agentId && get().botBindingsByAgent[ev.agentId]) {
          pendingAgentIds.add(ev.agentId)
        } else if (!ev.agentId && (ev.action === 'updated' || ev.action === 'deleted' || ev.action === 'auth_changed')) {
          pendingAllCachedAgents = true
        }

        if (refreshTimer !== null) return
        refreshTimer = setTimeout(() => {
          refreshTimer = null
          const doServers = pendingServers
          const serverIds = [...pendingServerIds]
          const agentIds = pendingAllCachedAgents
            ? Object.keys(get().botBindingsByAgent)
            : [...pendingAgentIds]
          pendingServers = false
          pendingServerIds.clear()
          pendingAgentIds.clear()
          pendingAllCachedAgents = false

          if (doServers) void get().refreshServers().catch(() => {})
          for (const sid of serverIds) void get().refreshServer(sid).catch(() => {})
          for (const aid of agentIds) void get().refreshBotBindings(aid).catch(() => {})
        }, debounceMs)
      },
    }
  })

  return store
}

// ── App Singleton & SSE / Hub Lifecycle Wiring ────────────────────────────────────────────────────────────────────

let singleton: StoreApi<McpStoreState> | null = null
let wiringInstalled = false

export function getMcpStore(): StoreApi<McpStoreState> {
  if (!singleton) {
    singleton = createMcpStore({
      api: mcpApi,
      isLive: () => getHub() !== null,
      getHubKey: () => hubKey(getHub()),
    })
  }
  if (!wiringInstalled && typeof window !== 'undefined') {
    wiringInstalled = true
    const stream = clientStream()
    stream.subscribeMcpChanged((ev) => {
      singleton?.getState().applyMcpChanged(ev)
    })
    stream.subscribeReset(() => {
      if (getHub() === null) return
      const st = singleton?.getState()
      if (!st) return
      void st.refreshServers().catch(() => {})
      for (const sid of Object.keys(st.detailsById)) void st.refreshServer(sid).catch(() => {})
      for (const aid of Object.keys(st.botBindingsByAgent)) void st.refreshBotBindings(aid).catch(() => {})
    })
    let prevState = stream.state
    let mcpStagger: ReturnType<typeof setTimeout> | null = null
    stream.onState((nextState) => {
      if (nextState === 'live' && prevState !== 'live' && getHub() !== null && stream.shouldReconcileRest()) {
        if (mcpStagger === null) {
          mcpStagger = setTimeout(() => {
            mcpStagger = null
            if (getHub() === null) return
            const st = singleton?.getState()
            if (st?.serversLoaded) void st.refreshServers().catch(() => {})
          }, 2_200)
        }
      }
      prevState = nextState
    })
    onHubChange(() => {
      singleton?.getState().reset(hubKey(getHub()))
    })
  }
  return singleton
}

export function useMcpStore<T>(selector: (state: McpStoreState) => T): T {
  return useStore(getMcpStore(), selector)
}

export function useMcpServers(enabled = true) {
  const liveOn = useLiveMode()
  const servers = useMcpStore((s) => s.servers)
  const loading = useMcpStore((s) => s.serversLoading)
  const loaded = useMcpStore((s) => s.serversLoaded)
  const error = useMcpStore((s) => s.serversError)
  const hk = useMcpStore((s) => s.hubKey)
  const refresh = useMcpStore((s) => s.refreshServers)

  useEffect(() => {
    if (!enabled || !liveOn) return
    if (!loaded && !loading) void refresh().catch(() => {})
  }, [enabled, liveOn, hk, loaded, loading, refresh])

  return { servers, loading: enabled && liveOn && loading && !loaded, loaded, error, refresh }
}

export function useMcpServerDetail(serverId: string | null | undefined) {
  const liveOn = useLiveMode()
  const entry = useMcpStore((s) => (serverId ? s.detailsById[serverId] : undefined))
  const loading = useMcpStore((s) => (serverId ? Boolean(s.detailLoadingIds[serverId]) : false))
  const hk = useMcpStore((s) => s.hubKey)
  const refreshServer = useMcpStore((s) => s.refreshServer)

  useEffect(() => {
    if (!serverId || !liveOn) return
    void refreshServer(serverId).catch(() => {})
  }, [serverId, liveOn, hk, refreshServer])

  return {
    server: entry?.server ?? null,
    bindings: entry?.bindings ?? [],
    loading: Boolean(serverId && liveOn && loading && !entry),
    refresh: () => (serverId ? refreshServer(serverId) : Promise.resolve(null)),
  }
}

export function useMcpEligibleAgents(monitorAgentId?: string | null, enabled = true) {
  const liveOn = useLiveMode()
  const agents = useMcpStore((s) => s.eligibleAgents)
  const loading = useMcpStore((s) => s.eligibleAgentsLoading)
  const hk = useMcpStore((s) => s.hubKey)
  const refresh = useMcpStore((s) => s.refreshEligibleAgents)

  useEffect(() => {
    if (!enabled || !liveOn) return
    void refresh(monitorAgentId).catch(() => {})
  }, [enabled, liveOn, hk, monitorAgentId, refresh])

  return useMemo(
    () => ({ agents, loading: enabled && liveOn && loading, refresh: () => refresh(monitorAgentId) }),
    [agents, enabled, liveOn, loading, monitorAgentId, refresh],
  )
}

export function useBotMcpBindings(agentId: string | null | undefined, enabled = true) {
  const liveOn = useLiveMode()
  const bindings = useMcpStore((s) => (agentId ? s.botBindingsByAgent[agentId] : undefined))
  const loading = useMcpStore((s) => (agentId ? Boolean(s.botBindingsLoading[agentId]) : false))
  const hk = useMcpStore((s) => s.hubKey)
  const refresh = useMcpStore((s) => s.refreshBotBindings)

  useEffect(() => {
    if (!enabled || !agentId || !liveOn) return
    void refresh(agentId).catch(() => {})
  }, [enabled, agentId, liveOn, hk, refresh])

  return {
    bindings: bindings ?? [],
    loading: Boolean(agentId && liveOn && loading && !bindings),
    refresh: () => (agentId ? refresh(agentId) : Promise.resolve([])),
  }
}
