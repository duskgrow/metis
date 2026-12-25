import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import 'katex/dist/katex.min.css'
import { App, hydrateAppearanceFromStorage } from './App'
import { MetisBridgeProvider } from './bridge/context'
import './styles/tokens.css'
import './styles/layout.css'
import './styles/sidebar.css'
import './styles/controls.css'
import './styles/composer.css'
import './styles/composer-editor.css'
import './styles/statusbar.css'
import './styles/git-picker.css'
import './styles/archive-view.css'
import './styles/work-view.css'
import './styles/work-os-shell.css'
import './styles/quick-summon.css'

hydrateAppearanceFromStorage()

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
