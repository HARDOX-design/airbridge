import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { LiveAnnouncerProvider } from './components/LiveAnnouncer.tsx'
import { I18nProvider } from './i18n/I18nProvider.tsx'
import {
  getBrowserLanguages,
  getSavedLanguagePreference,
  loadLocaleCatalog,
  resolveLocale,
} from './i18n/locale.ts'

const BOOTSTRAP_CATALOG_TIMEOUT_MS = 5000

async function loadWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timerId = setTimeout(() => reject(new Error('Locale catalog load timed out')), timeoutMs)
      }),
    ])
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId)
    }
  }
}

async function bootstrap(): Promise<void> {
  void import('./utils/opfsStaging')
    .then((mod) => mod.cleanupOrphanedOpfsStagingFiles())
    .catch(() => {})

  const initialLocale = resolveLocale(getSavedLanguagePreference(), getBrowserLanguages())
  try {
    await loadWithTimeout(loadLocaleCatalog(initialLocale), BOOTSTRAP_CATALOG_TIMEOUT_MS)
  } catch {
    if (initialLocale !== 'en') {
      try {
        await loadWithTimeout(loadLocaleCatalog('en'), BOOTSTRAP_CATALOG_TIMEOUT_MS)
      } catch {
        // Proceed with mounting so the page never hangs on a blank screen.
      }
    }
  }

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <I18nProvider>
        <LiveAnnouncerProvider>
          <App />
        </LiveAnnouncerProvider>
      </I18nProvider>
    </StrictMode>,
  )
}

void bootstrap()
