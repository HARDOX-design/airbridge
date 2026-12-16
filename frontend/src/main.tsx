import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { ExtensionHostGate } from './components/ExtensionHostGate.tsx'
import { LiveAnnouncerProvider } from './components/LiveAnnouncer.tsx'

const dashboard = window.location.protocol === 'chrome-extension:'
  ? <ExtensionHostGate><App /></ExtensionHostGate>
  : <App />

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LiveAnnouncerProvider>
      {dashboard}
    </LiveAnnouncerProvider>
  </StrictMode>,
)
