import { serverUrl } from './serverUrl.ts';

export type TlsTrustPlatform = 'ios' | 'android' | 'desktop';

/**
 * Detects whether the current browser should use the iOS `.mobileconfig` profile
 * installer, the Android CA certificate installer, or desktop CA instructions.
 */
export function detectTlsTrustPlatform(
  userAgent?: string,
  maxTouchPoints?: number,
): TlsTrustPlatform {
  const ua =
    typeof userAgent === 'string'
      ? userAgent
      : typeof navigator !== 'undefined'
        ? navigator.userAgent || ''
        : '';
  const touchPoints =
    typeof maxTouchPoints === 'number'
      ? maxTouchPoints
      : typeof navigator !== 'undefined' && typeof navigator.maxTouchPoints === 'number'
        ? navigator.maxTouchPoints
        : 0;

  if (/iPhone|iPad|iPod/i.test(ua)) {
    return 'ios';
  }
  // iPadOS Safari in desktop mode reports Macintosh with multi-touch support
  if (/Macintosh/i.test(ua) && touchPoints > 1) {
    return 'ios';
  }
  if (/Android/i.test(ua)) {
    return 'android';
  }
  return 'desktop';
}

export interface TlsCertInstallTarget {
  platform: TlsTrustPlatform;
  href: string;
  caCertHref: string;
  profileHref: string;
  isIosProfile: boolean;
}

/**
 * Resolves the OS-appropriate HTTPS certificate install URL.
 * iOS Safari receives the `.mobileconfig` Configuration Profile; Android and desktop
 * receive the inline `application/x-x509-ca-cert` Root CA certificate.
 */
export function buildTlsCertInstallTarget(
  platform: TlsTrustPlatform,
  caCertHref: string = serverUrl('/api/office/tls-cert'),
  profileHref?: string,
): TlsCertInstallTarget {
  const resolvedProfileHref =
    profileHref ||
    (caCertHref.includes('?')
      ? `${caCertHref}&format=mobileconfig`
      : `${caCertHref}?format=mobileconfig`);
  const isIosProfile = platform === 'ios';
  return {
    platform,
    href: isIosProfile ? resolvedProfileHref : caCertHref,
    caCertHref,
    profileHref: resolvedProfileHref,
    isIosProfile,
  };
}
