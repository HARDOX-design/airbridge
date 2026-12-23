import { useCallback, useEffect, useState } from 'react';
import type { ServerInfo } from './useWebSocket';
import { usePairingTicket } from './usePairingTicket';
import { usePairingCode } from './usePairingCode';
import { useTranslation } from '../i18n';
import { getHostToken } from '../utils/device';
import { serverUrl } from '../utils/serverUrl';
import {
  buildJoinPathUrl,
  buildPairingBaseUrl,
  formatPairingCode,
  formatPairingQrLabel,
  formatTicketCountdown,
  resolveActiveIp,
  resolveDefaultAddressMode,
  resolvePairingUrl,
  type PairingAddressMode,
  type PairingProtocol,
  type PairingTicketStatus,
} from '../utils/pairing';

export interface UsePairingStateOptions {
  serverInfo: ServerInfo | null;
  enabled: boolean;
  codeEnabled?: boolean;
  resetKey?: string;
}

export interface UsePairingStateResult {
  joinTicket: string;
  loadingTicket: boolean;
  ticketStatus: PairingTicketStatus;
  expiresAt: number | null;
  remainingSeconds: number;
  ticketError: string | null;
  autoRefreshCount: number;
  refreshJoinTicket: () => Promise<void>;
  pairingCode: string;
  formattedPairingCode: string;
  loadingCode: boolean;
  codeStatus: PairingTicketStatus;
  codeExpiresAt: number | null;
  codeRemainingSeconds: number;
  codeError: string | null;
  codeCountdownText: string;
  hasValidCode: boolean;
  refreshPairingCode: () => Promise<void>;
  selectedIp: string;
  setSelectedIp: (ip: string) => void;
  selectIp: (ip: string) => void;
  protocol: PairingProtocol;
  setProtocol: (protocol: PairingProtocol) => void;
  setAddressMode: (mode: PairingAddressMode) => void;
  hasHttps: boolean;
  useHttps: boolean;
  hasMdns: boolean;
  addressMode: PairingAddressMode;
  useMdns: boolean;
  activeIp: string;
  fallbackIpPort: string;
  baseUrl: string;
  joinUrl: string;
  hasValidTicket: boolean;
  currentUrl: string;
  qrLabel: string;
  countdownText: string;
  ticketButtonLabel: string;
}

export function usePairingState({
  serverInfo,
  enabled,
  codeEnabled = false,
  resetKey = '',
}: UsePairingStateOptions): UsePairingStateResult {
  const { t, locale } = useTranslation();
  const [selectedIp, setSelectedIp] = useState<string>('');
  const [protocol, setProtocol] = useState<PairingProtocol>('http');
  const [addressModeOverride, setAddressModeOverride] = useState<PairingAddressMode | null>(null);

  const {
    joinTicket,
    loadingTicket,
    status: ticketStatus,
    expiresAt,
    remainingSeconds,
    error: ticketError,
    autoRefreshCount,
    refreshJoinTicket,
  } = usePairingTicket({
    enabled,
    resetKey,
  });

  const {
    pairingCode,
    loadingCode,
    status: codeStatus,
    expiresAt: codeExpiresAt,
    remainingSeconds: codeRemainingSeconds,
    error: codeError,
    refreshPairingCode,
  } = usePairingCode({
    enabled: codeEnabled,
    resetKey,
  });

  const isHost = Boolean(serverInfo?.isHost);
  useEffect(() => {
    if (!isHost || (!enabled && !codeEnabled) || typeof EventSource !== 'function') {
      return;
    }
    const hostToken = getHostToken();
    if (!hostToken) {
      return;
    }

    const streamUrl = serverUrl(
      `/api/office/pairing-events?hostToken=${encodeURIComponent(hostToken)}`
    );
    const eventSource = new EventSource(streamUrl);

    const handleCredentialConsumed = (event: MessageEvent) => {
      try {
        const data = JSON.parse(String(event.data || '{}')) as {
          credentialType?: string;
        };
        if (data.credentialType === 'code' && codeEnabled) {
          void refreshPairingCode();
        } else if (data.credentialType === 'ticket' && enabled) {
          void refreshJoinTicket();
        }
      } catch {}
    };

    eventSource.addEventListener('credential_consumed', handleCredentialConsumed as EventListener);

    return () => {
      eventSource.removeEventListener(
        'credential_consumed',
        handleCredentialConsumed as EventListener
      );
      eventSource.close();
    };
  }, [codeEnabled, enabled, isHost, refreshJoinTicket, refreshPairingCode]);

  const setAddressMode = useCallback((mode: PairingAddressMode) => {
    setAddressModeOverride(mode);
  }, []);

  const selectIp = useCallback((ip: string) => {
    setSelectedIp(ip);
    setAddressModeOverride('ip');
  }, []);

  const hasHttps = Boolean(serverInfo?.httpsPort);
  const useHttps = hasHttps && protocol === 'https';
  const hasMdns = Boolean(serverInfo?.mdnsActive && serverInfo?.localHostname);
  const defaultAddressMode = resolveDefaultAddressMode(serverInfo);
  const addressMode: PairingAddressMode = hasMdns
    ? (addressModeOverride ?? defaultAddressMode)
    : 'ip';
  const useMdns = hasMdns && addressMode === 'mdns';

  const activeIp = resolveActiveIp(serverInfo, selectedIp);
  const activePort = useHttps ? serverInfo?.httpsPort : serverInfo?.port;
  const fallbackIpPort = activeIp && activePort ? `${activeIp}:${activePort}` : '';
  const baseUrl = buildPairingBaseUrl(serverInfo, { selectedIp, protocol, addressMode });
  const joinUrl = buildJoinPathUrl(baseUrl);
  const hasValidTicket = Boolean(joinTicket) && ticketStatus !== 'expired' && !ticketError;
  const hasValidCode = Boolean(pairingCode) && codeStatus !== 'expired' && !codeError;
  const currentUrl = resolvePairingUrl(baseUrl, {
    requiresTicket: enabled,
    ticket: hasValidTicket ? joinTicket : '',
  });
  const qrLabel = formatPairingQrLabel(currentUrl, locale);
  const countdownText = formatTicketCountdown(remainingSeconds);
  const codeCountdownText = formatTicketCountdown(codeRemainingSeconds);
  const formattedPairingCode = formatPairingCode(pairingCode);

  const ticketButtonLabel =
    ticketStatus === 'error'
      ? t('pairing.ticketRetry')
      : ticketStatus === 'expired'
        ? t('pairing.ticketExpired')
        : hasValidTicket
          ? t('pairing.expiresIn', { time: countdownText })
          : t('pairing.ticketRefreshing');

  return {
    joinTicket,
    loadingTicket,
    ticketStatus,
    expiresAt,
    remainingSeconds,
    ticketError,
    autoRefreshCount,
    refreshJoinTicket,
    pairingCode,
    formattedPairingCode,
    loadingCode,
    codeStatus,
    codeExpiresAt,
    codeRemainingSeconds,
    codeError,
    codeCountdownText,
    hasValidCode,
    refreshPairingCode,
    selectedIp,
    setSelectedIp,
    selectIp,
    protocol,
    setProtocol,
    setAddressMode,
    hasHttps,
    useHttps,
    hasMdns,
    addressMode,
    useMdns,
    activeIp,
    fallbackIpPort,
    baseUrl,
    joinUrl,
    hasValidTicket,
    currentUrl,
    qrLabel,
    countdownText,
    ticketButtonLabel,
  };
}
