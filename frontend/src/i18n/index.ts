export { I18nProvider } from './I18nProvider.tsx';
export { useTranslation, type I18nContextValue } from './useTranslation.ts';
export {
  SUPPORTED_LOCALES,
  LOCALE_METADATA,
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
  formatDurationLocalized,
  translatePreflightError,
  SECURITY_AUDIT_EVENT_KEY_MAP,
  translateSecurityAuditEventType,
} from './locale.ts';
export type {
  SupportedLocale,
  LanguagePreference,
  TextDirection,
  TranslationKey,
  TranslationCatalog,
  TranslationParams,
  LocaleMetadata,
} from './types.ts';
