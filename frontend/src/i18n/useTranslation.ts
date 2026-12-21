import { createContext, useContext } from 'react';
import {
  formatDurationLocalized,
  translate,
  translatePreflightError as translatePreflightErrorForLocale,
} from './locale.ts';
import type {
  LanguagePreference,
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
  formatDuration: (totalSeconds: number) => string;
  translatePreflightError: (errorCode?: string | null, fallbackMessage?: string | null) => string;
}

const DEFAULT_CONTEXT_VALUE: I18nContextValue = {
  locale: 'en',
  dir: 'ltr',
  languagePreference: 'auto',
  setLanguagePreference: () => {},
  t: (key, params) => translate('en', key, params),
  formatDuration: (totalSeconds) => formatDurationLocalized('en', totalSeconds),
  translatePreflightError: (errorCode, fallbackMessage) =>
    translatePreflightErrorForLocale('en', errorCode, fallbackMessage),
};

export const I18nContext = createContext<I18nContextValue>(DEFAULT_CONTEXT_VALUE);

export function useTranslation(): I18nContextValue {
  return useContext(I18nContext);
}
