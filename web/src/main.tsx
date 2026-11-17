import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/tokens.css'
import './styles/base.css'
import './styles/ui.css'
import './styles/shell.css'
import './features/proposal.css'
import { StoreProvider } from './lib/store'
import { App } from './App'
import { installBackButton } from './lib/native'
installBackButton()

createRoot(document.getElementById('root')!).render(<StrictMode><StoreProvider><App /></StoreProvider></StrictMode>)
