export { I18nProvider } from './I18nProvider.tsx';
export { useTranslation, type I18nContextValue } from './useTranslation.ts';
export {
  SUPPORTED_LOCALES,
  LOCALE_METADATA,
  RTL_LOCALES,
  isSupportedLocale,
  normalizeLanguagePreference,
  matchLocaleTag,
  matchBrowserLocale,
  getBrowserLanguages,
  getSavedLanguagePreference,
  resolveLocale,
  getLocaleDirection,
  getLocaleMetadata,
  isLocaleCatalogLoaded,
  loadLocaleCatalog,
  interpolate,
  translate,
  formatNumber,
  selectPlural,
  formatDurationLocalized,
  translatePreflightError,
} from './locale.ts';
export type {
  SupportedLocale,
  LanguagePreference,
  TextDirection,
  TranslationKey,
  TranslationCatalog,
  TranslationParams,
  LocaleMetadata,
  PluralForms,
} from './types.ts';
