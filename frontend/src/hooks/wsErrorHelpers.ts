import {
  getBrowserLanguages,
  getFallbackLang,
  getSavedLanguagePreference,
  resolveLocale,
  translate,
} from '../i18n/locale.ts';
import type { SupportedLocale, TranslationKey, TranslationParams } from '../i18n/types.ts';
import { formatApiError } from '../utils/serverCapabilities.ts';

export type ErrorToastSeverity = 'error' | 'warning';

export interface ErrorToastOptions {
  lang?: string;
}

export interface ErrorToastPayload {
  message: string;
  type: ErrorToastSeverity;
  options?: ErrorToastOptions;
}

export interface BuildServerErrorToastParams {
  data: unknown;
  fallbackKey: TranslationKey;
  fallbackParams?: TranslationParams;
  severity?: ErrorToastSeverity;
  locale?: SupportedLocale;
}

export interface BuildFormattedApiErrorToastParams {
  status?: number | null;
  data?: unknown;
  fallbackKey: TranslationKey;
  fallbackParams?: TranslationParams;
  severity?: ErrorToastSeverity;
  locale?: SupportedLocale;
}

export function getActiveLocale(): SupportedLocale {
  return resolveLocale(getSavedLanguagePreference(), getBrowserLanguages());
}

export function buildServerErrorToast({
  data,
  fallbackKey,
  fallbackParams,
  severity = 'error',
  locale = getActiveLocale(),
}: BuildServerErrorToastParams): ErrorToastPayload {
  const rawError =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as { error?: unknown }).error
      : undefined;
  const serverError = typeof rawError === 'string' && rawError.trim() ? rawError.trim() : '';

  return {
    message: serverError || translate(locale, fallbackKey, fallbackParams),
    type: severity,
    options: serverError ? { lang: getFallbackLang(locale, true) } : undefined,
  };
}

export function buildFormattedApiErrorToast({
  status,
  data,
  fallbackKey,
  fallbackParams,
  severity = 'error',
  locale = getActiveLocale(),
}: BuildFormattedApiErrorToastParams): ErrorToastPayload {
  const fallbackMsg = translate(locale, fallbackKey, fallbackParams);
  const unavailableMsg = translate(locale, 'errors.featureUnavailable');
  const message = formatApiError({
    status,
    data,
    fallback: fallbackMsg,
    unavailableMessage: unavailableMsg,
  });

  return {
    message,
    type: severity,
    options:
      message === fallbackMsg || message === unavailableMsg
        ? undefined
        : { lang: getFallbackLang(locale, true) },
  };
}
