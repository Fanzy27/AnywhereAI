/** Re-render counter harness for the global store (run by store-rerender.mjs in headless Chromium). */
import React from 'react'
import { createRoot } from 'react-dom/client'
import { StoreProvider, useStore } from '../../src/lib/store.tsx'

const counts = { toastRows: 0, langRows: 0, devicesRows: 0, inboxRows: 0 }
const ROWS = 50
function ToastRow() { const { toast } = useStore(); void toast; counts.toastRows++; return null }
function LangRow() { const { lang } = useStore(); void lang; counts.langRows++; return null }
function DevicesRow() { const { devices } = useStore(); void devices; counts.devicesRows++; return null }
function InboxRow() { const { inbox } = useStore(); void inbox; counts.inboxRows++; return null }
const rows = Array.from({ length: ROWS }, (_, i) => i)
const Rows = React.memo(function Rows() {
  return <>{rows.map((i) => <React.Fragment key={i}><ToastRow /><LangRow /><DevicesRow /><InboxRow /></React.Fragment>)}</>
})
function Driver() {
  const s = useStore()
  ;(window as unknown as { __store: unknown }).__store = s
  return null
}
const w = window as unknown as { __counts: typeof counts; __reset: () => void }
w.__counts = counts
w.__reset = () => { for (const k of Object.keys(counts) as (keyof typeof counts)[]) counts[k] = 0 }
createRoot(document.getElementById('root')!).render(<StoreProvider><Driver /><Rows /></StoreProvider>)
