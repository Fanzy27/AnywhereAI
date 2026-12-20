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
import { resolveInitialLang } from './lib/locale'
import { App } from './App'
import { installBackButton, installChrome } from './lib/native'
import { installGlobalCopyShortcut } from './lib/clipboard'
import { installGlobalErrorCollector } from './lib/diagnostics'
import { applyAccent, applyFontSize, applyMobileInboxStyle, applyMobileLayoutStyle, applySidebarStyle, getPrefs } from './kernel/prefs'
import { registerMarkdownRendererLoader } from './kernel/markdownBridge'
registerMarkdownRendererLoader(() => import('./pages/docs/markdown').then((m) => m.Markdown))
applyFontSize(getPrefs().fontSize)
applyAccent(getPrefs().accent)
applySidebarStyle(getPrefs().sidebarStyle)
applyMobileLayoutStyle(getPrefs().mobileLayoutStyle)
applyMobileInboxStyle(getPrefs().mobileInboxStyle)
installChrome()   // window chrome (drag strip insets) before the first paint, so nothing shifts under the mouse
installBackButton()
installGlobalCopyShortcut()
installGlobalErrorCollector()

// Same precedence as the store's `initialLang()`. Only zh is in the entry chunk; when the first screen is English its
// dictionary is loaded before the first render so no Chinese/raw-key frame is shown.
const initial = resolveInitialLang()
document.documentElement.lang = initial === 'zh' ? 'zh-CN' : 'en'
const render = () => createRoot(document.getElementById('root')!).render(<StrictMode><StoreProvider><App /></StoreProvider></StrictMode>)
ensureLang(initial).then(render, render)
