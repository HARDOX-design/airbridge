import { importLocaleCatalog } from './catalogs.ts';
import type {
  LanguagePreference,
  LocaleMetadata,
  SupportedLocale,
  TextDirection,
  TranslationCatalog,
  TranslationKey,
  TranslationParams,
} from './types.ts';

const loadedCatalogs = new Map<SupportedLocale, TranslationCatalog>();
const pendingCatalogLoads = new Map<SupportedLocale, Promise<TranslationCatalog>>();

export function isLocaleCatalogLoaded(locale: SupportedLocale): boolean {
  return loadedCatalogs.has(locale);
}

export function loadLocaleCatalog(locale: SupportedLocale): Promise<TranslationCatalog> {
  const cached = loadedCatalogs.get(locale);
  if (cached) {
    return Promise.resolve(cached);
  }

  const pending = pendingCatalogLoads.get(locale);
  if (pending) {
    return pending;
  }

  const request = importLocaleCatalog(locale)
    .then((catalog) => {
      loadedCatalogs.set(locale, catalog);
      pendingCatalogLoads.delete(locale);
      return catalog;
    })
    .catch((error: unknown) => {
      pendingCatalogLoads.delete(locale);
      throw error;
    });

  pendingCatalogLoads.set(locale, request);
  return request;
}

export function getFallbackTranslationLocale(): SupportedLocale {
  if (loadedCatalogs.has('en')) return 'en';
  const active = resolveLocale(getSavedLanguagePreference(), getBrowserLanguages());
  if (loadedCatalogs.has(active)) return active;
  const firstLoaded = loadedCatalogs.keys().next().value;
  return firstLoaded ?? 'en';
}

export const SUPPORTED_LOCALES: readonly SupportedLocale[] = [
  'en',
  'es',
  'fr',
  'de',
  'zh-Hans',
  'ja',
  'hi',
  'ar',
] as const;

export const LOCALE_METADATA: readonly LocaleMetadata[] = [
  { code: 'en', nativeName: 'English', englishName: 'English', dir: 'ltr' },
  { code: 'es', nativeName: 'Español', englishName: 'Spanish', dir: 'ltr' },
  { code: 'fr', nativeName: 'Français', englishName: 'French', dir: 'ltr' },
  { code: 'de', nativeName: 'Deutsch', englishName: 'German', dir: 'ltr' },
  { code: 'zh-Hans', nativeName: '简体中文', englishName: 'Chinese (Simplified)', dir: 'ltr' },
  { code: 'ja', nativeName: '日本語', englishName: 'Japanese', dir: 'ltr' },
  { code: 'hi', nativeName: 'हिन्दी', englishName: 'Hindi', dir: 'ltr' },
  { code: 'ar', nativeName: 'العربية', englishName: 'Arabic', dir: 'rtl' },
] as const;

const RTL_LOCALES: ReadonlySet<SupportedLocale> = new Set(['ar']);

const SUPPORTED_LOCALE_LOOKUP: ReadonlyMap<string, SupportedLocale> = new Map(
  SUPPORTED_LOCALES.map((code) => [code.toLowerCase(), code])
);

function isSupportedLocale(value: unknown): value is SupportedLocale {
  return typeof value === 'string' && SUPPORTED_LOCALE_LOOKUP.has(value.toLowerCase());
}

export function normalizeLanguagePreference(value: unknown): LanguagePreference {
  if (value === 'auto') return 'auto';
  if (typeof value === 'string') {
    const matched = SUPPORTED_LOCALE_LOOKUP.get(value.trim().toLowerCase());
    if (matched) return matched;
  }
  return 'auto';
}

export function matchLocaleTag(tag: string): SupportedLocale | null {
  if (!tag || typeof tag !== 'string') return null;
  const normalized = tag.trim().replace(/_/g, '-').toLowerCase();
  if (!normalized) return null;

  const exact = SUPPORTED_LOCALE_LOOKUP.get(normalized);
  if (exact) return exact;

  // Map Simplified Chinese tags (zh, zh-CN, zh-SG, zh-Hans-CN, etc.) to zh-Hans
  if (
    normalized === 'zh' ||
    normalized.startsWith('zh-hans') ||
    normalized === 'zh-cn' ||
    normalized === 'zh-sg'
  ) {
    return 'zh-Hans';
  }

  // BCP-47 base-language fallback (e.g. es-MX -> es, fr-CA -> fr, ar-SA -> ar)
  const base = normalized.split('-')[0];
  if (base === 'zh') {
    return 'zh-Hans';
  }
  return SUPPORTED_LOCALE_LOOKUP.get(base) ?? null;
}

export function matchBrowserLocale(languages?: readonly string[] | null): SupportedLocale {
  if (languages && languages.length > 0) {
    for (const lang of languages) {
      const matched = matchLocaleTag(lang);
      if (matched) return matched;
    }
  }
  return 'en';
}

export function getBrowserLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return ['en'];
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
    return navigator.languages;
  }
  if (typeof navigator.language === 'string' && navigator.language) {
    return [navigator.language];
  }
  return ['en'];
}

export function getSavedLanguagePreference(): LanguagePreference {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return 'auto';
  }
  try {
    const raw = window.localStorage.getItem('airbridge_ui_prefs');
    if (!raw) return 'auto';
    const parsed = JSON.parse(raw) as { language?: unknown } | null;
    return normalizeLanguagePreference(parsed?.language);
  } catch {
    return 'auto';
  }
}

export function resolveLocale(
  preference: LanguagePreference,
  browserLanguages?: readonly string[] | null
): SupportedLocale {
  if (preference !== 'auto' && isSupportedLocale(preference)) {
    return preference;
  }
  return matchBrowserLocale(browserLanguages ?? getBrowserLanguages());
}

export function getLocaleDirection(locale: SupportedLocale): TextDirection {
  return RTL_LOCALES.has(locale) ? 'rtl' : 'ltr';
}

export function getLocaleMetadata(locale: SupportedLocale): LocaleMetadata {
  return LOCALE_METADATA.find((item) => item.code === locale) ?? LOCALE_METADATA[0];
}

export function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, token: string) => {
    const value = params[token];
    return value === undefined || value === null ? match : String(value);
  });
}

export function translate(
  locale: SupportedLocale,
  key: TranslationKey,
  params?: TranslationParams
): string {
  const catalog = loadedCatalogs.get(locale);
  const fallback = loadedCatalogs.get('en');
  const raw = catalog?.[key] ?? fallback?.[key] ?? key;
  return interpolate(raw, params);
}

type DurationUnit = 'second' | 'minute' | 'hour' | 'day';

const durationFormatterCache = new Map<string, Intl.NumberFormat | null>();

function getDurationFormatter(
  locale: SupportedLocale,
  unit: DurationUnit
): Intl.NumberFormat | null {
  const key = `${locale}:${unit}`;
  if (durationFormatterCache.has(key)) {
    return durationFormatterCache.get(key) ?? null;
  }
  try {
    const formatter = new Intl.NumberFormat(locale, {
      style: 'unit',
      unit,
      unitDisplay: 'narrow',
    });
    durationFormatterCache.set(key, formatter);
    return formatter;
  } catch {
    durationFormatterCache.set(key, null);
    return null;
  }
}

export function formatDurationLocalized(
  locale: SupportedLocale,
  totalSeconds: number
): string {
  const safeSeconds = Math.max(0, Math.round(totalSeconds));
  const formatUnit = (val: number, unit: DurationUnit) => {
    const formatter = getDurationFormatter(locale, unit);
    if (formatter) {
      try {
        return formatter.format(val);
      } catch {
        // Fall through to suffix fallback
      }
    }
    const suffix =
      unit === 'day' ? 'd' : unit === 'hour' ? 'h' : unit === 'minute' ? 'm' : 's';
    return `${val}${suffix}`;
  };

  if (safeSeconds < 60) {
    return formatUnit(safeSeconds, 'second');
  }
  const totalMinutes = Math.floor(safeSeconds / 60);
  if (totalMinutes < 60) {
    const remSecs = safeSeconds % 60;
    return remSecs > 0
      ? `${formatUnit(totalMinutes, 'minute')} ${formatUnit(remSecs, 'second')}`
      : formatUnit(totalMinutes, 'minute');
  }
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours >= 24) {
    const days = Math.floor(totalHours / 24);
    const remHours = totalHours % 24;
    return remHours > 0
      ? `${formatUnit(days, 'day')} ${formatUnit(remHours, 'hour')}`
      : formatUnit(days, 'day');
  }
  const remMins = totalMinutes % 60;
  return remMins > 0
    ? `${formatUnit(totalHours, 'hour')} ${formatUnit(remMins, 'minute')}`
    : formatUnit(totalHours, 'hour');
}

const PREFLIGHT_ERROR_KEY_MAP: Readonly<Record<string, TranslationKey>> = {
  PREFLIGHT_RENAME_NOT_STRING: 'preflight.error.PREFLIGHT_RENAME_NOT_STRING',
  PREFLIGHT_RENAME_EMPTY: 'preflight.error.PREFLIGHT_RENAME_EMPTY',
  PREFLIGHT_RENAME_INVALID: 'preflight.error.PREFLIGHT_RENAME_INVALID',
  PREFLIGHT_RENAME_CONTROL_CHARS: 'preflight.error.PREFLIGHT_RENAME_CONTROL_CHARS',
  PREFLIGHT_RENAME_BACKSLASH: 'preflight.error.PREFLIGHT_RENAME_BACKSLASH',
  PREFLIGHT_RENAME_INVALID_PATH: 'preflight.error.PREFLIGHT_RENAME_INVALID_PATH',
  PREFLIGHT_RENAME_HIDDEN_NAME: 'preflight.error.PREFLIGHT_RENAME_HIDDEN_NAME',
  PREFLIGHT_RENAME_TRAILING_DOT_OR_SPACE: 'preflight.error.PREFLIGHT_RENAME_TRAILING_DOT_OR_SPACE',
  PREFLIGHT_RENAME_HIDDEN_SEGMENT: 'preflight.error.PREFLIGHT_RENAME_HIDDEN_SEGMENT',
  PREFLIGHT_RENAME_INVALID_SEGMENT: 'preflight.error.PREFLIGHT_RENAME_INVALID_SEGMENT',
  PREFLIGHT_RENAME_RESERVED_NAME: 'preflight.error.PREFLIGHT_RENAME_RESERVED_NAME',
  PREFLIGHT_DESTINATION_REQUIRED: 'preflight.error.PREFLIGHT_DESTINATION_REQUIRED',
  PREFLIGHT_DESTINATION_INVALID: 'preflight.error.PREFLIGHT_DESTINATION_INVALID',
  PREFLIGHT_DESTINATION_HIDDEN: 'preflight.error.PREFLIGHT_DESTINATION_HIDDEN',
  PREFLIGHT_DESTINATION_UNWRITABLE: 'preflight.error.PREFLIGHT_DESTINATION_UNWRITABLE',
  PREFLIGHT_MANIFEST_EMPTY: 'preflight.error.PREFLIGHT_MANIFEST_EMPTY',
  PREFLIGHT_MANIFEST_TOO_MANY_FILES: 'preflight.error.PREFLIGHT_MANIFEST_TOO_MANY_FILES',
  PREFLIGHT_SAVE_DIR_UNAVAILABLE: 'preflight.error.PREFLIGHT_SAVE_DIR_UNAVAILABLE',
  PREFLIGHT_INVALID_MANIFEST_ENTRY: 'preflight.error.PREFLIGHT_INVALID_MANIFEST_ENTRY',
  PREFLIGHT_INVALID_OR_HIDDEN_PATH: 'preflight.error.PREFLIGHT_INVALID_OR_HIDDEN_PATH',
  PREFLIGHT_PATH_TRAVERSAL: 'preflight.error.PREFLIGHT_PATH_TRAVERSAL',
  PREFLIGHT_SYMLINK_NOT_ALLOWED: 'preflight.error.PREFLIGHT_SYMLINK_NOT_ALLOWED',
  PREFLIGHT_DESTINATION_INSPECT_FAILED: 'preflight.error.PREFLIGHT_DESTINATION_INSPECT_FAILED',
  PREFLIGHT_SESSION_NOT_FOUND: 'preflight.error.PREFLIGHT_SESSION_NOT_FOUND',
  PREFLIGHT_SESSION_EXPIRED: 'preflight.error.PREFLIGHT_SESSION_EXPIRED',
  PREFLIGHT_SESSION_ALREADY_RESOLVED: 'preflight.error.PREFLIGHT_SESSION_ALREADY_RESOLVED',
  PREFLIGHT_INVALID_CONFLICT_ACTION: 'preflight.error.PREFLIGHT_INVALID_CONFLICT_ACTION',
  PREFLIGHT_SESSION_FORBIDDEN: 'preflight.error.PREFLIGHT_SESSION_FORBIDDEN',
  PREFLIGHT_TRANSFER_DECLINED: 'preflight.error.PREFLIGHT_TRANSFER_DECLINED',
  PREFLIGHT_TRANSFER_TIMED_OUT: 'preflight.error.PREFLIGHT_TRANSFER_TIMED_OUT',
  PREFLIGHT_TOKEN_INVALID_OR_EXPIRED: 'preflight.error.PREFLIGHT_TOKEN_INVALID_OR_EXPIRED',
  PREFLIGHT_APPROVAL_REQUIRED: 'preflight.error.PREFLIGHT_APPROVAL_REQUIRED',
  PREFLIGHT_TOKEN_EXPIRED: 'preflight.error.PREFLIGHT_TOKEN_EXPIRED',
  PREFLIGHT_TOKEN_FORBIDDEN: 'preflight.error.PREFLIGHT_TOKEN_FORBIDDEN',
  PREFLIGHT_HOST_ONLY_DECISION: 'preflight.error.PREFLIGHT_HOST_ONLY_DECISION',
};

export function translatePreflightError(
  locale: SupportedLocale,
  errorCode?: string | null,
  fallbackMessage?: string | null
): string {
  if (errorCode && errorCode in PREFLIGHT_ERROR_KEY_MAP) {
    return translate(locale, PREFLIGHT_ERROR_KEY_MAP[errorCode]);
  }
  if (fallbackMessage && fallbackMessage.trim()) {
    return fallbackMessage;
  }
  return translate(locale, 'preflight.error.UNKNOWN');
}

export const SECURITY_AUDIT_EVENT_KEY_MAP: Readonly<Record<string, TranslationKey>> = {
  origin_rejected: 'officeSecurity.auditEvent.origin_rejected',
  sec_fetch_blocked: 'officeSecurity.auditEvent.sec_fetch_blocked',
  ws_rate_limited: 'officeSecurity.auditEvent.ws_rate_limited',
  pin_failed: 'officeSecurity.auditEvent.pin_failed',
  ip_locked: 'officeSecurity.auditEvent.ip_locked',
  ticket_redeemed_pending: 'officeSecurity.auditEvent.ticket_redeemed_pending',
  ticket_redeemed: 'officeSecurity.auditEvent.ticket_redeemed',
  ticket_rejected: 'officeSecurity.auditEvent.ticket_rejected',
  device_approved: 'officeSecurity.auditEvent.device_approved',
  device_denied: 'officeSecurity.auditEvent.device_denied',
  office_security_updated: 'officeSecurity.auditEvent.office_security_updated',
  device_kicked: 'officeSecurity.auditEvent.device_kicked',
  share_link_rate_limited: 'officeSecurity.auditEvent.share_link_rate_limited',
  share_link_quota_exceeded: 'officeSecurity.auditEvent.share_link_quota_exceeded',
  share_link_capacity_reached: 'officeSecurity.auditEvent.share_link_capacity_reached',
  share_link_created: 'officeSecurity.auditEvent.share_link_created',
  share_link_updated: 'officeSecurity.auditEvent.share_link_updated',
  share_link_revoked: 'officeSecurity.auditEvent.share_link_revoked',
  symlink_blocked: 'officeSecurity.auditEvent.symlink_blocked',
  host_stage_denied: 'officeSecurity.auditEvent.host_stage_denied',
  network_settings_updated: 'officeSecurity.auditEvent.network_settings_updated',
  ws_device_reg_rate_limited: 'officeSecurity.auditEvent.ws_device_reg_rate_limited',
  remote_host_command_executed: 'officeSecurity.auditEvent.remote_host_command_executed',
  remote_host_command_rejected: 'officeSecurity.auditEvent.remote_host_command_rejected',
  remote_host_command_rate_limited: 'officeSecurity.auditEvent.remote_host_command_rate_limited',
  remote_host_command_failed: 'officeSecurity.auditEvent.remote_host_command_failed',
};

function formatUnknownAuditEventType(rawType: string): string {
  const words = rawType
    .trim()
    .split(/[_\-\s]+/)
    .filter(Boolean);
  if (words.length === 0) return 'Unknown Event';
  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

export function translateSecurityAuditEventType(
  locale: SupportedLocale,
  eventType?: string | null
): string {
  const normalized = typeof eventType === 'string' ? eventType.trim() : '';
  if (!normalized) {
    return 'Unknown Event';
  }
  if (Object.prototype.hasOwnProperty.call(SECURITY_AUDIT_EVENT_KEY_MAP, normalized)) {
    return translate(locale, SECURITY_AUDIT_EVENT_KEY_MAP[normalized]);
  }
  return formatUnknownAuditEventType(normalized);
}

export const OFFICE_ERROR_KEY_MAP: Readonly<Record<string, TranslationKey>> = {
  OFFICE_PIN_LOCKED: 'office.error.OFFICE_PIN_LOCKED',
  OFFICE_DEVICE_ID_TOO_LONG: 'office.error.OFFICE_DEVICE_ID_TOO_LONG',
  OFFICE_DEVICE_ID_BOUND_OTHER_IP: 'office.error.OFFICE_DEVICE_ID_BOUND_OTHER_IP',
  OFFICE_ROOM_FULL: 'office.error.OFFICE_ROOM_FULL',
  OFFICE_APPROVAL_IP_LIMIT: 'office.error.OFFICE_APPROVAL_IP_LIMIT',
  OFFICE_APPROVAL_QUEUE_FULL: 'office.error.OFFICE_APPROVAL_QUEUE_FULL',
  OFFICE_PIN_LOCKED_15M: 'office.error.OFFICE_PIN_LOCKED_15M',
  OFFICE_PIN_INCORRECT: 'office.error.OFFICE_PIN_INCORRECT',
  OFFICE_QR_TICKET_INVALID: 'office.error.OFFICE_QR_TICKET_INVALID',
  OFFICE_PAIRING_CODE_INVALID_FORMAT: 'office.error.OFFICE_PAIRING_CODE_INVALID_FORMAT',
  OFFICE_PAIRING_CODE_INVALID: 'office.error.OFFICE_PAIRING_CODE_INVALID',
};

export const OFFICE_STATUS_KEY_MAP: Readonly<Record<string, TranslationKey>> = {
  OFFICE_PAIRING_CODE_PENDING_APPROVAL: 'office.status.OFFICE_PAIRING_CODE_PENDING_APPROVAL',
  OFFICE_QR_TICKET_PENDING_APPROVAL: 'office.status.OFFICE_QR_TICKET_PENDING_APPROVAL',
  OFFICE_PIN_PENDING_APPROVAL: 'office.status.OFFICE_PIN_PENDING_APPROVAL',
};

export const SHARE_ERROR_KEY_MAP: Readonly<Record<string, TranslationKey>> = {
  SHARE_RATE_LIMITED: 'share.error.SHARE_RATE_LIMITED',
  SHARE_HOST_ONLY: 'share.error.SHARE_HOST_ONLY',
  SHARE_INVALID_MODE: 'share.error.SHARE_INVALID_MODE',
  SHARE_NO_VAULT: 'share.error.SHARE_NO_VAULT',
  SHARE_INVALID_PATH: 'share.error.SHARE_INVALID_PATH',
  SHARE_INVALID_EXPIRY: 'share.error.SHARE_INVALID_EXPIRY',
  SHARE_INVALID_DOWNLOAD_LIMIT: 'share.error.SHARE_INVALID_DOWNLOAD_LIMIT',
  SHARE_QUOTA_EXCEEDED: 'share.error.SHARE_QUOTA_EXCEEDED',
  SHARE_NOT_FOUND: 'share.error.SHARE_NOT_FOUND',
  SHARE_REVOKED: 'share.error.SHARE_REVOKED',
  SHARE_EXPIRED: 'share.error.SHARE_EXPIRED',
  SHARE_UNAVAILABLE: 'share.error.SHARE_UNAVAILABLE',
  SHARE_PIN_REQUIRED: 'share.error.SHARE_PIN_REQUIRED',
  SHARE_APPROVAL_REQUIRED: 'share.error.SHARE_APPROVAL_REQUIRED',
  SHARE_INVALID_ITEM_INDEX: 'share.error.SHARE_INVALID_ITEM_INDEX',
  SHARE_UPLOAD_EXHAUSTED_SINGLE_USE: 'share.error.SHARE_UPLOAD_EXHAUSTED_SINGLE_USE',
  SHARE_UPLOAD_EXHAUSTED_LIMIT: 'share.error.SHARE_UPLOAD_EXHAUSTED_LIMIT',
  SHARE_DOWNLOAD_EXHAUSTED_SINGLE_USE: 'share.error.SHARE_DOWNLOAD_EXHAUSTED_SINGLE_USE',
  SHARE_DOWNLOAD_EXHAUSTED_LIMIT: 'share.error.SHARE_DOWNLOAD_EXHAUSTED_LIMIT',
  SHARE_PIN_LOCKED: 'share.error.SHARE_PIN_LOCKED',
  SHARE_PIN_LOCKED_15M: 'share.error.SHARE_PIN_LOCKED_15M',
  SHARE_PIN_INCORRECT: 'share.error.SHARE_PIN_INCORRECT',
  SHARE_ACCESS_REQUEST_NOT_FOUND: 'share.error.SHARE_ACCESS_REQUEST_NOT_FOUND',
  SHARE_ACCESS_REQUEST_INVALID_ACTION: 'share.error.SHARE_ACCESS_REQUEST_INVALID_ACTION',
  SHARE_ACCESS_REQUEST_EXPIRED: 'share.error.SHARE_ACCESS_REQUEST_EXPIRED',
  SHARE_ACCESS_REQUEST_FAILED: 'share.error.SHARE_ACCESS_REQUEST_FAILED',
  SHARE_ACCESS_REQUEST_RATE_LIMITED: 'share.error.SHARE_ACCESS_REQUEST_RATE_LIMITED',
  SHARE_BUNDLE_TOO_MANY_ITEMS: 'share.error.SHARE_BUNDLE_TOO_MANY_ITEMS',
  SHARE_HOST_REVIEW_REQUIRED: 'share.error.SHARE_HOST_REVIEW_REQUIRED',
  SHARE_INVALID_PIN_FORMAT: 'share.error.SHARE_INVALID_PIN_FORMAT',
  SHARE_INVALID_UPLOAD_MANIFEST: 'share.error.SHARE_INVALID_UPLOAD_MANIFEST',
  SHARE_LINK_CAPACITY_REACHED: 'share.error.SHARE_LINK_CAPACITY_REACHED',
  SHARE_LINK_QUOTA_EXCEEDED: 'share.error.SHARE_LINK_QUOTA_EXCEEDED',
  SHARE_LINK_RATE_LIMITED: 'share.error.SHARE_LINK_RATE_LIMITED',
  SHARE_TARGET_PATH_REQUIRED: 'share.error.SHARE_TARGET_PATH_REQUIRED',
  SHARE_UPLOADS_DISABLED: 'share.error.SHARE_UPLOADS_DISABLED',
};

function translateMappedServerCode(
  locale: SupportedLocale,
  keyMap: Readonly<Record<string, TranslationKey>>,
  code?: string | null,
  params?: TranslationParams,
  fallbackMessage?: string | null,
  defaultKey?: TranslationKey
): { text: string; isFallback: boolean } {
  if (code && Object.prototype.hasOwnProperty.call(keyMap, code)) {
    return { text: translate(locale, keyMap[code], params), isFallback: false };
  }
  if (fallbackMessage && fallbackMessage.trim()) {
    return { text: fallbackMessage, isFallback: true };
  }
  return {
    text: defaultKey ? translate(locale, defaultKey, params) : '',
    isFallback: false,
  };
}

export function translateOfficeError(
  locale: SupportedLocale,
  errorCode?: string | null,
  params?: TranslationParams,
  fallbackMessage?: string | null,
  defaultKey: TranslationKey = 'joinRoom.invalidCode'
): { text: string; isFallback: boolean } {
  return translateMappedServerCode(
    locale,
    OFFICE_ERROR_KEY_MAP,
    errorCode,
    params,
    fallbackMessage,
    defaultKey
  );
}

export function translateOfficeStatus(
  locale: SupportedLocale,
  statusCode?: string | null,
  fallbackMessage?: string | null,
  defaultKey: TranslationKey = 'joinRoom.pendingApproval'
): { text: string; isFallback: boolean } {
  return translateMappedServerCode(
    locale,
    OFFICE_STATUS_KEY_MAP,
    statusCode,
    undefined,
    fallbackMessage,
    defaultKey
  );
}

export function translateShareError(
  locale: SupportedLocale,
  errorCode?: string | null,
  params?: TranslationParams,
  fallbackMessage?: string | null,
  defaultKey: TranslationKey = 'shareDownload.linkInactive'
): { text: string; isFallback: boolean } {
  return translateMappedServerCode(
    locale,
    SHARE_ERROR_KEY_MAP,
    errorCode,
    params,
    fallbackMessage,
    defaultKey
  );
}

export function getFallbackLang(locale: SupportedLocale, isFallback: boolean): 'en' | undefined {
  return isFallback && locale !== 'en' ? 'en' : undefined;
}

/**
 * H58_DEFERRED_EN: Returns `'en'` when the active locale is non-English so
 * deferred English passages can be tagged with `lang="en"` per WCAG 2.2
 * Technique H58 (SC 3.1.2 Language of Parts).
 */
export function getDeferredEnglishLang(locale: SupportedLocale): 'en' | undefined {
  return getFallbackLang(locale, true);
}

