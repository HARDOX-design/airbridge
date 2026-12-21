import { StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { LiveAnnouncerProvider } from './components/LiveAnnouncer.tsx'
import { I18nProvider } from './i18n/I18nProvider.tsx'
import { RouteLoadingShell } from './components/LoadingShells.tsx'
import { LazyExtensionHostGate } from './utils/lazyRegistry.ts'

const ExtensionHostGate = LazyExtensionHostGate.Component

const dashboard = window.location.protocol === 'chrome-extension:'
  ? (
    <Suspense fallback={<RouteLoadingShell />}>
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
