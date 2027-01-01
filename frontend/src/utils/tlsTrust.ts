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

export interface PhoneTlsCertInstallUrls {
  caCertUrl: string;
  profileUrl: string;
}

/**
 * Builds LAN-reachable HTTP certificate install URLs for phone QR handoff.
 * Using the plain HTTP LAN origin ensures phones that do not yet trust the local CA
 * can still fetch the Root CA or iOS `.mobileconfig` profile without a TLS interstitial.
 */
export function buildPhoneTlsCertInstallUrls(
  baseUrl?: string | null,
): PhoneTlsCertInstallUrls | null {
  const trimmed = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const origin = parsed.origin;
    return {
      caCertUrl: `${origin}/api/office/tls-cert`,
      profileUrl: `${origin}/api/office/tls-cert?format=mobileconfig`,
    };
  } catch {
    return null;
  }
}

export const HTTPS_PROBE_DEFAULT_TIMEOUT_MS = 2500;
export const HTTPS_PROBE_MAX_TIMEOUT_MS = 3000;

export type HttpsReachabilityStatus =
  | 'idle'
  | 'checking'
  | 'reachable'
  | 'untrusted_or_unreachable'
  | 'timeout';

export interface HttpsReachabilityResult {
  status: 'reachable' | 'untrusted_or_unreachable' | 'timeout';
  targetOrigin: string;
  probeUrl: string;
  durationMs: number;
  aborted?: boolean;
  errorMessage?: string;
}

export interface ProbeHttpsReachabilityOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/**
 * Performs a short, bounded client-side reachability check against the target HTTPS origin.
 * Uses `mode: 'no-cors'` so a trusted TLS handshake resolves cleanly across HTTP->HTTPS origins,
 * while an untrusted local CA or unreachable port rejects or times out without throwing.
 */
export async function probeHttpsReachability(
  httpsSwitchUrl: string,
  options: ProbeHttpsReachabilityOptions = {},
): Promise<HttpsReachabilityResult> {
  const startedAt = Date.now();
  const {
    timeoutMs = HTTPS_PROBE_DEFAULT_TIMEOUT_MS,
    fetchImpl = fetch,
    signal,
  } = options;

  let targetOrigin = '';
  try {
    const parsed = new URL(httpsSwitchUrl);
    if (parsed.protocol !== 'https:') {
      return {
        status: 'untrusted_or_unreachable',
        targetOrigin: '',
        probeUrl: '',
        durationMs: Math.max(0, Date.now() - startedAt),
        errorMessage: 'Target URL is not HTTPS',
      };
    }
    targetOrigin = parsed.origin;
  } catch {
    return {
      status: 'untrusted_or_unreachable',
      targetOrigin: '',
      probeUrl: '',
      durationMs: Math.max(0, Date.now() - startedAt),
      errorMessage: 'Invalid HTTPS target URL',
    };
  }

  const probeUrl = `${targetOrigin}/api/info`;
  const effectiveTimeoutMs = Math.min(
    HTTPS_PROBE_MAX_TIMEOUT_MS,
    Math.max(250, Number.isFinite(timeoutMs) ? timeoutMs : HTTPS_PROBE_DEFAULT_TIMEOUT_MS),
  );

  if (signal?.aborted) {
    return {
      status: 'untrusted_or_unreachable',
      targetOrigin,
      probeUrl,
      durationMs: Math.max(0, Date.now() - startedAt),
      aborted: true,
    };
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeoutMs);

  try {
    await fetchImpl(probeUrl, {
      method: 'GET',
      mode: 'no-cors',
      cache: 'no-store',
      signal: controller.signal,
    });
    return {
      status: 'reachable',
      targetOrigin,
      probeUrl,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (timedOut) {
      return {
        status: 'timeout',
        targetOrigin,
        probeUrl,
        durationMs,
        errorMessage: 'HTTPS probe timed out',
      };
    }
    if (signal?.aborted) {
      return {
        status: 'untrusted_or_unreachable',
        targetOrigin,
        probeUrl,
        durationMs,
        aborted: true,
      };
    }
    return {
      status: 'untrusted_or_unreachable',
      targetOrigin,
      probeUrl,
      durationMs,
      errorMessage: err instanceof Error && err.message ? err.message : 'HTTPS connection failed',
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}
