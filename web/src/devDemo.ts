// Dev only: `?aa-demo` skips first-run onboarding so a phone simulator / device can open the demo data directly.
// `VITE_AA_DEMO=force` (simulator builds of the native shell, which cannot pass a query) skips it without the query.
// Imported first by main.tsx (ES imports are hoisted; prefs are read at module load).
if (import.meta.env.VITE_AA_DEMO === 'force' || ((import.meta.env.DEV || import.meta.env.VITE_AA_DEMO === '1') && new URLSearchParams(location.search).has('aa-demo'))) {
  try {
    const cur = JSON.parse(localStorage.getItem('aa.settings.v1') ?? '{}')
    localStorage.setItem('aa.settings.v1', JSON.stringify({ ...cur, onboardingDone: true, guideDone: true, packApplied: true, lang: cur.lang ?? 'zh' }))
    if (!localStorage.getItem('aa.lang')) localStorage.setItem('aa.lang', 'zh')
  } catch { /* private mode */ }
}
export {}

// Dev only: surface runtime errors on screen (no devtools in a phone simulator).
if ((import.meta.env.DEV || import.meta.env.VITE_AA_DEMO === '1') && new URLSearchParams(location.search).has('aa-demo')) {
  const show = (msg: string) => { const d = document.createElement('pre'); d.style.cssText = 'position:fixed;inset:auto 0 0 0;z-index:99999;max-height:40vh;overflow:auto;margin:0;padding:8px;background:#300;color:#fff;font:11px/1.4 ui-monospace,monospace;white-space:pre-wrap'; d.textContent = msg; document.documentElement.appendChild(d) }
  window.addEventListener('error', (e) => show('error: ' + (e.error?.stack ?? e.message)))
  window.addEventListener('unhandledrejection', (e) => show('rejection: ' + String((e.reason as Error)?.stack ?? e.reason)))
}
