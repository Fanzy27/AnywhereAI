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

createRoot(document.getElementById('root')!).render(<StrictMode><StoreProvider><App /></StoreProvider></StrictMode>)
