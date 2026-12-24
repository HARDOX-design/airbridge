export function isMobileDevice(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '')
  );
}

export function isIosDevice(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    (/iphone|ipad|ipod/i.test(navigator.userAgent || '') ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
  );
}

export function getMobileSaveHint(): string {
  if (isIosDevice()) {
    return 'Safari Downloads (tap ↓ in address bar, or open Files app > Downloads)';
  }
  if (isMobileDevice()) {
    return 'Phone Downloads folder (notification bar or Files app > Downloads)';
  }
  return 'Browser Downloads folder';
}

export function supportsServiceWorkerStream(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return Boolean(
    'serviceWorker' in navigator &&
    navigator.serviceWorker?.controller &&
    typeof MessageChannel !== 'undefined' &&
    typeof ReadableStream !== 'undefined'
  );
}
