import { serverUrl } from './serverUrl.ts';

export const MAX_DEVICE_NAME_LENGTH = 64;

let fallbackDeviceId = '';
let fallbackDeviceName = '';
let memOfficePin = '';
let memHostToken = '';
let memSessionToken = '';
let memDeviceToken = '';
let memDownloadToken = '';
let memDownloadTokenExp = 0;
let dlTokenInFlight: Promise<string> | null = null;

// Migrate/purge any legacy plaintext secrets from persistent localStorage
try {
  if (typeof localStorage !== 'undefined') {
    const legacyPin = localStorage.getItem('airbridge_office_pin');
    if (legacyPin) {
      memOfficePin = legacyPin;
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem('airbridge_office_pin', legacyPin);
      }
      localStorage.removeItem('airbridge_office_pin');
    }
    const legacyHost = localStorage.getItem('airbridge_host_token');
    if (legacyHost) {
      memHostToken = legacyHost;
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem('airbridge_host_token', legacyHost);
      }
      localStorage.removeItem('airbridge_host_token');
    }
  }
} catch {}

function generateCryptographicSuffix(length = 10): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += alphabet[bytes[i] % alphabet.length];
    }
    return out;
  }
  return Math.random().toString(36).substring(2, 2 + length);
}

export function getDeviceId(): string {
  try {
    let id = localStorage.getItem('airbridge_device_id');
    if (!id) {
      id = `dev_${generateCryptographicSuffix(10)}`;
      localStorage.setItem('airbridge_device_id', id);
    }
    return id;
  } catch {
    if (!fallbackDeviceId) {
      fallbackDeviceId = `dev_${generateCryptographicSuffix(10)}`;
    }
    return fallbackDeviceId;
  }
}

export function setDeviceId(id: string): void {
  const clean = (id || '').trim();
  if (!clean) return;
  try {
    localStorage.setItem('airbridge_device_id', clean);
  } catch {
    fallbackDeviceId = clean;
  }
}

function getDefaultDeviceName(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  let baseName = 'Colleague Device';
  if (/iPad|iPhone|iPod/.test(ua)) baseName = 'iPhone';
  else if (/Android/.test(ua)) baseName = 'Android Device';
  else if (/Macintosh/.test(ua)) baseName = 'MacBook';
  else if (/Windows/.test(ua)) baseName = 'Windows PC';
  else if (/Linux/.test(ua)) baseName = 'Linux Device';

  const rawId = getDeviceId().replace(/[^a-zA-Z0-9]/g, '');
  const shortTag = rawId.slice(-4).toUpperCase();
  return shortTag ? `${baseName}-${shortTag}` : baseName;
}

export function getDeviceName(): string {
  try {
    const stored = localStorage.getItem('airbridge_device_name')?.trim();
    if (stored) return stored.slice(0, MAX_DEVICE_NAME_LENGTH);
  } catch {
    if (fallbackDeviceName) return fallbackDeviceName;
  }

  return getDefaultDeviceName();
}

export function setDeviceName(name: string): string {
  const clean = (name || '').trim().slice(0, MAX_DEVICE_NAME_LENGTH);
  if (!clean) {
    fallbackDeviceName = '';
    try {
      localStorage.removeItem('airbridge_device_name');
    } catch {}
    return getDefaultDeviceName();
  }

  fallbackDeviceName = clean;
  try {
    localStorage.setItem('airbridge_device_name', clean);
  } catch {}
  return clean;
}

export function getOfficePin(): string {
  if (memOfficePin) return memOfficePin;
  try {
    return sessionStorage.getItem('airbridge_office_pin') || '';
  } catch {
    return '';
  }
}

export function setOfficePinSession(pin: string): void {
  const clean = (pin || '').trim();
  memOfficePin = clean;
  try {
    if (clean) sessionStorage.setItem('airbridge_office_pin', clean);
    else sessionStorage.removeItem('airbridge_office_pin');
    localStorage.removeItem('airbridge_office_pin');
  } catch {}
}

export function getHostToken(): string {
  if (memHostToken) return memHostToken;
  try {
    return sessionStorage.getItem('airbridge_host_token') || '';
  } catch {
    return '';
  }
}

export function setHostToken(token: string): void {
  const clean = (token || '').trim();
  memHostToken = clean;
  try {
    if (clean) sessionStorage.setItem('airbridge_host_token', clean);
    else sessionStorage.removeItem('airbridge_host_token');
    localStorage.removeItem('airbridge_host_token');
  } catch {}
}

export function getSessionAuthToken(): string {
  if (memSessionToken) return memSessionToken;
  try {
    return sessionStorage.getItem('airbridge_session_token') || '';
  } catch {
    return '';
  }
}

export function setSessionAuthToken(token: string): void {
  const clean = (token || '').trim();
  memSessionToken = clean;
  try {
    if (clean) sessionStorage.setItem('airbridge_session_token', clean);
    else sessionStorage.removeItem('airbridge_session_token');
  } catch {}
}

function getDeviceAuthToken(): string {
  if (memDeviceToken) return memDeviceToken;
  try {
    return sessionStorage.getItem('airbridge_device_token') || '';
  } catch {
    return '';
  }
}

export function setDeviceAuthToken(token: string): void {
  const clean = (token || '').trim();
  memDeviceToken = clean;
  try {
    if (clean) sessionStorage.setItem('airbridge_device_token', clean);
    else sessionStorage.removeItem('airbridge_device_token');
  } catch {}
}

export function getDownloadToken(): string {
  if (memDownloadToken && Date.now() < memDownloadTokenExp - 5000) {
    return memDownloadToken;
  }
  return '';
}

export function setDownloadToken(token: string, ttlMs = 120000): void {
  const clean = (token || '').trim();
  memDownloadToken = clean;
  memDownloadTokenExp = clean ? Date.now() + Math.max(10000, ttlMs) : 0;
}

export async function ensureDownloadToken(): Promise<string> {
  const cached = getDownloadToken();
  if (cached) return cached;
  if (dlTokenInFlight) return dlTokenInFlight;

  dlTokenInFlight = (async () => {
    try {
      const res = await fetch(serverUrl('/api/office/download-token'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      });
      if (!res.ok) return '';
      const data = await res.json().catch(() => null);
      if (data?.token) {
        setDownloadToken(data.token, Number(data.expiresInMs) || 120000);
        return data.token as string;
      }
      return '';
    } catch {
      return '';
    } finally {
      dlTokenInFlight = null;
    }
  })();

  return dlTokenInFlight;
}

export function getAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'x-airbridge-device-id': getDeviceId(),
    ...extra,
  };
  const sessionToken = getSessionAuthToken();
  if (sessionToken) {
    headers.Authorization = `Bearer ${sessionToken}`;
  }
  const deviceToken = getDeviceAuthToken();
  if (deviceToken) {
    headers['x-airbridge-device-token'] = deviceToken;
  }
  const pin = getOfficePin();
  if (pin) {
    headers['x-airbridge-pin'] = pin;
  }
  const hostToken = getHostToken();
  if (hostToken) {
    headers['x-airbridge-host-token'] = hostToken;
  }
  return headers;
}

export function appendAuthQueryParams(url: string): string {
  let dlToken = '';
  try {
    dlToken = getDownloadToken();
  } catch {
    dlToken = '';
  }

  let devId = '';
  try {
    devId = getDeviceId();
  } catch {
    devId = '';
  }

  const hashIndex = url.indexOf('#');
  const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : '';

  const queryIndex = base.indexOf('?');
  const existingQuery = queryIndex >= 0 ? base.slice(queryIndex + 1) : '';
  const hasParam = (key: string) =>
    existingQuery
      .split('&')
      .some((part) => part.startsWith(`${key}=`));

  const additions: string[] = [];
  if (dlToken && !hasParam('dlToken')) {
    additions.push(`dlToken=${encodeURIComponent(dlToken)}`);
  }
  if (devId && !hasParam('deviceId')) {
    additions.push(`deviceId=${encodeURIComponent(devId)}`);
  }

  if (additions.length === 0) {
    return url;
  }

  const separator = queryIndex >= 0 ? (base.endsWith('?') || base.endsWith('&') ? '' : '&') : '?';
  return `${base}${separator}${additions.join('&')}${hash}`;
}
