import type { TranslationKey } from '../i18n/types.ts';
import { isIosDevice } from './downloadCapabilities.ts';

export const PWA_INSTALL_DISMISSED_STORAGE_KEY = 'airbridge_pwa_install_dismissed';

export type PwaInstallBannerMode = 'native' | 'ios-safari' | 'hidden';
export type PwaInstallPromptOutcome = 'accepted' | 'dismissed' | 'error' | 'unavailable';

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void> | void;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>;
}

export async function triggerPwaInstallPrompt(
  deferredPrompt: BeforeInstallPromptEvent | null,
  onClearPrompt: () => void,
): Promise<PwaInstallPromptOutcome> {
  if (!deferredPrompt) {
    return 'unavailable';
  }
  try {
    await deferredPrompt.prompt();
    const choice = await deferredPrompt.userChoice;
    return choice?.outcome === 'accepted' ? 'accepted' : 'dismissed';
  } catch {
    return 'error';
  } finally {
    onClearPrompt();
  }
}

interface NavigatorLike {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
}

interface WindowLike {
  matchMedia?: (query: string) => { matches: boolean };
}

interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

const THIRD_PARTY_IOS_BROWSER_RE =
  /CriOS|FxiOS|EdgiOS|OPiOS|EdgA|DuckDuckGo|GSA|FBAN|FBAV|Instagram|YAApp_iOS|SamsungBrowser/i;

export function isStandaloneDisplayMode(
  win: WindowLike | undefined = typeof window !== 'undefined' ? window : undefined,
  nav: NavigatorLike | undefined = typeof navigator !== 'undefined' ? (navigator as NavigatorLike) : undefined,
): boolean {
  if (nav?.standalone === true) {
    return true;
  }
  if (typeof win?.matchMedia === 'function') {
    try {
      return Boolean(win.matchMedia('(display-mode: standalone)').matches);
    } catch {
      return false;
    }
  }
  return false;
}

export function isIosSafariBrowser(
  nav?: NavigatorLike,
): boolean {
  const targetNav: NavigatorLike | undefined =
    nav ?? (typeof navigator !== 'undefined' ? (navigator as NavigatorLike) : undefined);
  if (!targetNav) {
    return false;
  }

  const ua = targetNav.userAgent || '';
  const isIos = nav
    ? /iphone|ipad|ipod/i.test(ua) || (targetNav.platform === 'MacIntel' && (targetNav.maxTouchPoints ?? 0) > 1)
    : isIosDevice();

  if (!isIos) {
    return false;
  }

  return /Safari/i.test(ua) && !THIRD_PARTY_IOS_BROWSER_RE.test(ua);
}

export function readPwaInstallDismissed(
  storage?: StorageLike | null,
): boolean {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
    if (!target) {
      return false;
    }
    return target.getItem(PWA_INSTALL_DISMISSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function persistPwaInstallDismissed(
  storage?: StorageLike | null,
): boolean {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
    if (!target) {
      return false;
    }
    target.setItem(PWA_INSTALL_DISMISSED_STORAGE_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

export function resolvePwaInstallBannerMode(options: {
  hasDeferredPrompt: boolean;
  isStandalone: boolean;
  isDismissed: boolean;
  isIosSafari: boolean;
}): PwaInstallBannerMode {
  if (options.isStandalone || options.isDismissed) {
    return 'hidden';
  }
  if (options.hasDeferredPrompt) {
    return 'native';
  }
  if (options.isIosSafari) {
    return 'ios-safari';
  }
  return 'hidden';
}

export function getPwaInstallHintKey(options: {
  isAndroid: boolean;
  isIos: boolean;
}): TranslationKey {
  if (options.isIos) {
    return 'app.installPwaHintIos';
  }
  if (options.isAndroid) {
    return 'app.installPwaHintAndroid';
  }
  return 'app.installPwaHint';
}

export function getPwaInstallBannerSubtitleKey(
  mode: Exclude<PwaInstallBannerMode, 'hidden'>,
  options: { isMobile: boolean },
): TranslationKey {
  if (mode === 'ios-safari') {
    return 'app.installBannerIosSubtitle';
  }
  return options.isMobile ? 'app.installBannerSubtitle' : 'app.installBannerDesktopSubtitle';
}
