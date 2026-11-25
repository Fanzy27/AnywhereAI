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
interface BrowserBridge {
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
