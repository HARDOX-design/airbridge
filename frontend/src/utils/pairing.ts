import { getAuthHeaders } from './device.ts';
import { serverOrigin, serverUrl } from './serverUrl.ts';

export type PairingProtocol = 'http' | 'https';

export interface PairingNetworkIp {
  interface: string;
  address: string;
  isWifi: boolean;
  isEthernet?: boolean;
  isHotspot?: boolean;
  isVirtual?: boolean;
  isVpn?: boolean;
}

export interface PairingServerInfo {
  primaryIp: string;
  allIps?: PairingNetworkIp[];
  port: number;
  httpsPort?: number | null;
}

export async function mintJoinTicket(signal?: AbortSignal): Promise<string> {
  try {
    const res = await fetch(serverUrl('/api/office/join-ticket'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) return '';
    const data = await res.json().catch(() => null);
    return typeof data?.ticket === 'string' ? data.ticket : '';
  } catch {
    return '';
  }
}

export function resolveActiveIp(
  serverInfo: PairingServerInfo | null | undefined,
  selectedIp?: string
): string {
  if (!serverInfo) return '';
  if (selectedIp && serverInfo.allIps?.some((ip) => ip.address === selectedIp)) {
    return selectedIp;
  }
  return serverInfo.primaryIp || '';
}

export function buildPairingBaseUrl(
  serverInfo: PairingServerInfo | null | undefined,
  options: {
    selectedIp?: string;
    protocol?: PairingProtocol;
    fallbackOrigin?: string;
  } = {}
): string {
  const { selectedIp, protocol = 'http', fallbackOrigin } = options;
  const activeIp = resolveActiveIp(serverInfo, selectedIp);
  if (serverInfo && activeIp) {
    const useHttps = protocol === 'https' && Boolean(serverInfo.httpsPort);
    return useHttps
      ? `https://${activeIp}:${serverInfo.httpsPort}`
      : `http://${activeIp}:${serverInfo.port}`;
  }
  if (fallbackOrigin !== undefined) {
    return fallbackOrigin;
  }
  return typeof window !== 'undefined' ? serverOrigin() : '';
}

export function appendJoinTicket(baseUrl: string, ticket?: string | null): string {
  if (!baseUrl || !ticket) return baseUrl;
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  return `${normalizedBase}/?ticket=${encodeURIComponent(ticket)}`;
}

export function formatPairingQrLabel(url?: string): string {
  return url
    ? `QR code to connect to AirBridge at ${url}`
    : 'QR code to connect to AirBridge';
}

export function formatNetworkIpOptionLabel(ip: PairingNetworkIp): string {
  const kind = ip.isHotspot
    ? 'Hotspot'
    : ip.isWifi
      ? 'Wi-Fi'
      : ip.isEthernet
        ? 'USB/LAN'
        : '';
  return kind ? `${ip.address} (${ip.interface}) ${kind}` : `${ip.address} (${ip.interface})`;
}
