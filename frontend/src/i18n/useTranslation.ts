import { createContext, useContext, useEffect, useState } from 'react';
import {
  formatDurationLocalized,
  formatNumber as formatNumberForLocale,
  getFallbackTranslationLocale,
  isLocaleCatalogLoaded,
  loadLocaleCatalog,
  selectPlural as selectPluralForLocale,
  translate,
  translatePreflightError as translatePreflightErrorForLocale,
} from './locale.ts';
import type {
  LanguagePreference,
  PluralForms,
  SupportedLocale,
  TextDirection,
  TranslationKey,
  TranslationParams,
} from './types.ts';

export interface I18nContextValue {
  locale: SupportedLocale;
  dir: TextDirection;
  languagePreference: LanguagePreference;
  setLanguagePreference: (next: LanguagePreference) => void;
  t: (key: TranslationKey, params?: TranslationParams) => string;
  formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
  formatDuration: (totalSeconds: number) => string;
  selectPlural: (count: number, forms: PluralForms) => string;
  translatePreflightError: (errorCode?: string | null, fallbackMessage?: string | null) => string;
}

function createFallbackContextValue(): I18nContextValue {
  return {
    locale: 'en',
    dir: 'ltr',
    languagePreference: 'auto',
    setLanguagePreference: () => {},
    t: (key, params) => translate(getFallbackTranslationLocale(), key, params),
    formatNumber: (value, options) =>
      formatNumberForLocale(getFallbackTranslationLocale(), value, options),
    formatDuration: (totalSeconds) =>
      formatDurationLocalized(getFallbackTranslationLocale(), totalSeconds),
    selectPlural: (count, forms) =>
      selectPluralForLocale(getFallbackTranslationLocale(), count, forms),
    translatePreflightError: (errorCode, fallbackMessage) =>
      translatePreflightErrorForLocale(getFallbackTranslationLocale(), errorCode, fallbackMessage),
  };
}

const DEFAULT_CONTEXT_VALUE: I18nContextValue = createFallbackContextValue();
const LOADED_DEFAULT_CONTEXT_VALUE: I18nContextValue = createFallbackContextValue();

export const I18nContext = createContext<I18nContextValue>(DEFAULT_CONTEXT_VALUE);

export function useTranslation(): I18nContextValue {
  const ctx = useContext(I18nContext);
  const isDefault = ctx === DEFAULT_CONTEXT_VALUE;
  const [fallbackReady, setFallbackReady] = useState(() => isLocaleCatalogLoaded('en'));

  useEffect(() => {
    if (!isDefault || isLocaleCatalogLoaded('en')) return;
    let cancelled = false;
    loadLocaleCatalog('en')
      .then(() => {
        if (!cancelled) {
          setFallbackReady(true);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isDefault]);

  if (isDefault) {
    return fallbackReady ? LOADED_DEFAULT_CONTEXT_VALUE : DEFAULT_CONTEXT_VALUE;
  }
  return ctx;
}
