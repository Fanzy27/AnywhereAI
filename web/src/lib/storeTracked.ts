/**
 * Render-tracked subscriptions for the global store. Own work.
 *
 * The store value is one big object that changes whenever any live list, toast, palette flag or document body changes.
 * Passing it through a React context re-rendered every `useStore()` consumer (all kept-alive pages and every transcript
 * row) on each change. Instead the provider publishes the value into a stable box, and `useTrackedStore` hands each
 * consumer a proxy that records which keys it reads; the consumer re-renders only when one of those keys changes
 * (Object.is). Destructuring (`const { toast, lang } = useStore()`) therefore subscribes to exactly `toast` and `lang`.
 *
 * Reads always go to the latest published value, so callbacks that read the store lazily never see stale data. The
 * proxy object keeps its identity until a tracked key changes, so `useMemo(..., [store])` / `useEffect(..., [store])`
 * behave as before (they re-run when something the component uses changed). Spreading or enumerating the proxy
 * (`{...store}`, `Object.keys(store)`) subscribes to every key.
 */
import { useLayoutEffect, useReducer, useRef } from 'react'

export interface StoreBox<S extends object> {
  get(): S
  /** Publish a new value without notifying (called during the provider's render). */
  set(v: S): void
  /** Notify subscribers after the provider committed. */
  notify(): void
  subscribe(fn: () => void): () => void
}

export function createStoreBox<S extends object>(initial: S): StoreBox<S> {
  let value = initial
  const subs = new Set<() => void>()
  return {
    get: () => value,
    set: (v) => { value = v },
    notify: () => { for (const fn of [...subs]) fn() },
    subscribe: (fn) => { subs.add(fn); return () => { subs.delete(fn) } },
  }
}

interface Tracker<S extends object> { proxy: S; snap: S; keys: Set<PropertyKey>; all: { v: boolean } }

function trackedChanged<S extends object>(r: Tracker<S>, cur: S): boolean {
  if (r.snap === cur) return false
  if (r.all.v) return true
  const a = r.snap as Record<PropertyKey, unknown>, b = cur as Record<PropertyKey, unknown>
  for (const k of r.keys) if (!Object.is(a[k], b[k])) return true
  return false
}

function makeProxy<S extends object>(box: StoreBox<S>, keys: Set<PropertyKey>, all: { v: boolean }): S {
  const live = () => box.get() as Record<PropertyKey, unknown>
  return new Proxy({} as S, {
    get(_t, k) { keys.add(k); return live()[k] },
    has(_t, k) { keys.add(k); return k in live() },
    ownKeys() { all.v = true; return Reflect.ownKeys(live()) },
    getOwnPropertyDescriptor(_t, k) {
      all.v = true
      const v = live()
      if (!Object.prototype.hasOwnProperty.call(v, k)) return undefined
      return { value: v[k], writable: false, enumerable: true, configurable: true }
    },
    set() { return false },
    defineProperty() { return false },
    deleteProperty() { return false },
  })
}

/** A proxy over the box's value that re-renders the caller only when a key it read changes. */
export function useTrackedStore<S extends object>(box: StoreBox<S>): S {
  const [, force] = useReducer((x: number) => x + 1, 0)
  const ref = useRef<Tracker<S> | null>(null)
  const cur = box.get()
  let r = ref.current
  if (r === null || trackedChanged(r, cur)) {
    // Keep the key set (a union over renders) so keys read only in callbacks/effects stay subscribed.
    const keys = r?.keys ?? new Set<PropertyKey>(), all = r?.all ?? { v: false }
    r = { proxy: makeProxy(box, keys, all), snap: cur, keys, all }
    ref.current = r
  } else {
    r.snap = cur
  }
  useLayoutEffect(() => {
    const check = () => { const t = ref.current; if (t !== null && trackedChanged(t, box.get())) force() }
    const off = box.subscribe(check)
    check() // a publish between render and subscribe
    return off
  }, [box])
  return r.proxy
}

/** Subscribe to one derived value of the store; re-renders only when `equal(prev, next)` is false. */
export function useStoreBoxSelector<S extends object, T>(box: StoreBox<S>, select: (s: S) => T, equal: (a: T, b: T) => boolean = Object.is): T {
  const [, force] = useReducer((x: number) => x + 1, 0)
  const selRef = useRef(select); selRef.current = select
  const eqRef = useRef(equal); eqRef.current = equal
  const value = select(box.get())
  const last = useRef(value); last.current = value
  useLayoutEffect(() => {
    const check = () => { if (!eqRef.current(last.current, selRef.current(box.get()))) force() }
    const off = box.subscribe(check)
    check()
    return off
  }, [box])
  return value
}
