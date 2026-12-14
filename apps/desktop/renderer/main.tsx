import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { MetisBridgeProvider } from './bridge/context'
import './styles/tokens.css'
import './styles/layout.css'
import './styles/sidebar.css'
import './styles/controls.css'
import './styles/composer.css'
import './styles/statusbar.css'
import './styles/git-picker.css'
import './styles/archive-view.css'

const rootEl = document.getElementById('root')
if (!rootEl) {
  throw new Error('Root element #root not found')
}

createRoot(rootEl).render(
  <StrictMode>
    <MetisBridgeProvider>
      <App />
    </MetisBridgeProvider>
  </StrictMode>,
)
