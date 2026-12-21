import React, {
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  formatDurationLocalized,
  formatNumber as formatNumberForLocale,
  getBrowserLanguages,
  getLocaleDirection,
  isLocaleCatalogLoaded,
  loadLocaleCatalog,
  normalizeLanguagePreference,
  resolveLocale,
  selectPlural as selectPluralForLocale,
  translate,
  translatePreflightError as translatePreflightErrorForLocale,
} from './locale.ts';
import { I18nContext, type I18nContextValue } from './useTranslation.ts';
import type {
  LanguagePreference,
  PluralForms,
  SupportedLocale,
  TextDirection,
  TranslationKey,
  TranslationParams,
} from './types.ts';

function readSavedLanguagePreference(): LanguagePreference {
  try {
    const raw = localStorage.getItem('airbridge_ui_prefs');
    if (raw) {
      const parsed = JSON.parse(raw);
      return normalizeLanguagePreference(parsed?.language);
    }
  } catch {}
  return 'auto';
}

function applyDocumentLocale(locale: SupportedLocale, dir: TextDirection): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = locale;
  document.documentElement.dir = dir;
}

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [languagePreference, setLanguagePreferenceState] = useState<LanguagePreference>(
    readSavedLanguagePreference
  );
  const [browserLanguages, setBrowserLanguages] = useState<readonly string[]>(getBrowserLanguages);
  const [activeState, setActiveState] = useState<{ locale: SupportedLocale; version: number }>(() => {
    const initial = resolveLocale(readSavedLanguagePreference(), getBrowserLanguages());
    const initialLocale = isLocaleCatalogLoaded(initial)
      ? initial
      : isLocaleCatalogLoaded('en')
        ? 'en'
        : initial;
    return { locale: initialLocale, version: 0 };
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleLanguageChange = () => {
      const nextLangs = getBrowserLanguages();
      setBrowserLanguages(nextLangs);
      const nextLocale = resolveLocale(readSavedLanguagePreference(), nextLangs);
      if (isLocaleCatalogLoaded(nextLocale)) {
        setActiveState((prev) =>
          prev.locale === nextLocale ? prev : { locale: nextLocale, version: prev.version + 1 }
        );
      }
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === 'airbridge_ui_prefs') {
        const nextPref = readSavedLanguagePreference();
        setLanguagePreferenceState(nextPref);
        const nextLocale = resolveLocale(nextPref, getBrowserLanguages());
        if (isLocaleCatalogLoaded(nextLocale)) {
          setActiveState((prev) =>
            prev.locale === nextLocale ? prev : { locale: nextLocale, version: prev.version + 1 }
          );
        }
      }
    };
    window.addEventListener('languagechange', handleLanguageChange);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener('languagechange', handleLanguageChange);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  const requestedLocale = useMemo(
    () => resolveLocale(languagePreference, browserLanguages),
    [languagePreference, browserLanguages]
  );

  useEffect(() => {
    if (isLocaleCatalogLoaded(requestedLocale)) {
      return;
    }
    let cancelled = false;
    loadLocaleCatalog(requestedLocale)
      .then(() => {
        if (!cancelled) {
          setActiveState((prev) => ({ locale: requestedLocale, version: prev.version + 1 }));
        }
      })
      .catch(() => {
        // Keep the currently active locale stable if the requested chunk fails to load.
      });
    return () => {
      cancelled = true;
    };
  }, [requestedLocale]);

  const { locale, version } = activeState;
  const dir = useMemo(() => getLocaleDirection(locale), [locale]);

  useEffect(() => {
    applyDocumentLocale(locale, dir);
  }, [locale, dir]);

  const setLanguagePreference = useCallback((next: LanguagePreference) => {
    const normalized = normalizeLanguagePreference(next);
    setLanguagePreferenceState(normalized);
    try {
      const raw = localStorage.getItem('airbridge_ui_prefs');
      const existing = raw ? JSON.parse(raw) : {};
      localStorage.setItem(
        'airbridge_ui_prefs',
        JSON.stringify({ ...existing, language: normalized })
      );
    } catch {}
    const nextLocale = resolveLocale(normalized, getBrowserLanguages());
    if (isLocaleCatalogLoaded(nextLocale)) {
      setActiveState((prev) =>
        prev.locale === nextLocale ? prev : { locale: nextLocale, version: prev.version + 1 }
      );
    }
  }, []);

  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) => {
      void version;
      return translate(locale, key, params);
    },
    [locale, version]
  );

  const formatNumber = useCallback(
    (value: number, options?: Intl.NumberFormatOptions) =>
      formatNumberForLocale(locale, value, options),
    [locale]
  );

  const formatDuration = useCallback(
    (totalSeconds: number) => formatDurationLocalized(locale, totalSeconds),
    [locale]
  );

  const selectPlural = useCallback(
    (count: number, forms: PluralForms) => selectPluralForLocale(locale, count, forms),
    [locale]
  );

  const translatePreflightError = useCallback(
    (errorCode?: string | null, fallbackMessage?: string | null) =>
      translatePreflightErrorForLocale(locale, errorCode, fallbackMessage),
    [locale]
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      dir,
      languagePreference,
      setLanguagePreference,
      t,
      formatNumber,
      formatDuration,
      selectPlural,
      translatePreflightError,
    }),
    [
      locale,
      dir,
      languagePreference,
      setLanguagePreference,
      t,
      formatNumber,
      formatDuration,
      selectPlural,
      translatePreflightError,
    ]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};
