import './devDemo'   // must stay first: runs before any module reads stored prefs
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/tokens.css'
import './styles/base.css'
import './styles/ui.css'
import './styles/shell.css'
import './styles/phone.css'
import './features/proposal.css'
import { StoreProvider } from './lib/store'
import { ensureLang } from './lib/i18n'
import { App } from './App'
import { installBackButton, installChrome } from './lib/native'
import { installGlobalCopyShortcut } from './lib/clipboard'
import { applyAccent, applyFontSize, applyMobileInboxStyle, applyMobileLayoutStyle, applySidebarStyle, getPrefs } from './pages/settings/prefs'
applyFontSize(getPrefs().fontSize)
applyAccent(getPrefs().accent)
applySidebarStyle(getPrefs().sidebarStyle)
applyMobileLayoutStyle(getPrefs().mobileLayoutStyle)
applyMobileInboxStyle(getPrefs().mobileInboxStyle)
installChrome()   // window chrome (drag strip insets) before the first paint, so nothing shifts under the mouse
installBackButton()
installGlobalCopyShortcut()

// Same precedence as the store's `initialLang()`. Only zh is in the entry chunk; when the first screen is English its
// dictionary is loaded before the first render so no Chinese/raw-key frame is shown.
const bootLang = (): 'zh' | 'en' => {
  try {
    const q = new URLSearchParams(window.location.search).get('lang')
    if (q === 'en' || q === 'zh') return q
    const pref = getPrefs().lang
    if (pref === 'en' || pref === 'zh') return pref
    const saved = localStorage.getItem('aa.lang')
    if (saved === 'en' || saved === 'zh') return saved
  } catch { /* storage unavailable */ }
  return navigator.language.startsWith('zh') ? 'zh' : 'en'
}
const render = () => createRoot(document.getElementById('root')!).render(<StrictMode><StoreProvider><App /></StoreProvider></StrictMode>)
ensureLang(bootLang()).then(render, render)
