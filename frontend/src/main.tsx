import { StrictMode, lazy, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { LiveAnnouncerProvider } from './components/LiveAnnouncer.tsx'
import { I18nProvider } from './i18n/I18nProvider.tsx'

// oxlint-disable-next-line react/only-export-components
const ExtensionHostGate = lazy(() =>
  import('./components/ExtensionHostGate.tsx').then((m) => ({ default: m.ExtensionHostGate }))
)

const dashboard = window.location.protocol === 'chrome-extension:'
  ? (
    <Suspense fallback={null}>
      <ExtensionHostGate><App /></ExtensionHostGate>
    </Suspense>
  )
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
