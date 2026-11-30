// Fixed browser bridge; arbitrary web pages have no preload and cannot access this API.
export interface BrowserFrameState {
  id: string
  url: string
  title: string
  loading: boolean
  canBack: boolean
  canForward: boolean
  error: string | null
}
export type BrowserEvent = { id: string; kind: 'state'; state: BrowserFrameState } | { id: string; kind: 'open'; url: string }
type BrowserResult<T> = { ok: true; value: T } | { ok: false; error: { code: string } }
export interface BrowserBridge {
  open(input: { id: string; url?: string }): Promise<BrowserResult<BrowserFrameState>>
  navigate(input: { id: string; url: string }): Promise<BrowserResult<BrowserFrameState>>
  action(input: { id: string; action: 'back' | 'forward' | 'reload' | 'stop' }): Promise<BrowserResult<BrowserFrameState>>
  layout(input: { id: string; visible: boolean; bounds?: { x: number; y: number; width: number; height: number } }): Promise<BrowserResult<void>>
  state(input: { id: string }): Promise<BrowserResult<BrowserFrameState>>
  close(input: { id: string }): Promise<BrowserResult<void>>
  onEvent(callback: (event: BrowserEvent) => void): () => void
}
declare global { interface Window { aaBrowser?: BrowserBridge } }
export const browserAvailable = () => typeof window !== 'undefined' && !!window.aaBrowser

// Single shared IPC subscription multiplexed by tab id so opening up to MAX_TABS (12) tabs
// only registers one Electron ipcRenderer listener (avoiding EventEmitter max-listener warnings).
type TabEventHandler = (event: BrowserEvent) => void
let boundBridge: BrowserBridge | undefined
let detachBridge: (() => void) | undefined
const tabListeners = new Map<string, Set<TabEventHandler>>()

function ensureBridgeSubscription(bridge: BrowserBridge): void {
  if (boundBridge === bridge && detachBridge) return
  detachBridge?.()
  boundBridge = bridge
  detachBridge = bridge.onEvent((event) => {
    const handlers = tabListeners.get(event.id)
    if (!handlers) return
    for (const handler of [...handlers]) handler(event)
  })
}

export function subscribeBrowserTabEvents(id: string, callback: TabEventHandler): () => void {
  const bridge = typeof window !== 'undefined' ? window.aaBrowser : undefined
  if (!bridge) return () => undefined
  ensureBridgeSubscription(bridge)
  let set = tabListeners.get(id)
  if (!set) {
    set = new Set()
    tabListeners.set(id, set)
  }
  set.add(callback)
  return () => {
    const current = tabListeners.get(id)
    if (!current) return
    current.delete(callback)
    if (current.size === 0) tabListeners.delete(id)
    if (tabListeners.size === 0) {
      detachBridge?.()
      detachBridge = undefined
      boundBridge = undefined
    }
  }
}
