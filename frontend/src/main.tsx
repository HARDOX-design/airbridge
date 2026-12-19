import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { ExtensionHostGate } from './components/ExtensionHostGate.tsx'
import { LiveAnnouncerProvider } from './components/LiveAnnouncer.tsx'
import { I18nProvider } from './i18n/I18nProvider.tsx'

const dashboard = window.location.protocol === 'chrome-extension:'
  ? <ExtensionHostGate><App /></ExtensionHostGate>
  : <App />

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <LiveAnnouncerProvider>
        {dashboard}
      </LiveAnnouncerProvider>
    </I18nProvider>
  </StrictMode>,
)
