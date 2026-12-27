import { useCallback, useEffect, useRef, useState } from 'react';
import type { ServerInfo } from './useWebSocket';
import {
  usePairingCredential,
  type MintPairingCredentialParams,
  type MintPairingCredentialResult,
} from './usePairingCredential';
import { useTranslation } from '../i18n';
import { getHostToken } from '../utils/device';
import { isCapabilitySupported } from '../utils/serverCapabilities';
import { serverUrl } from '../utils/serverUrl';
import {
  PAIRING_CREDENTIAL_CONSUMED_EVENT,
  buildJoinPathUrl,
  buildPairingBaseUrl,
  formatPairingCode,
  formatPairingQrLabel,
  formatTicketCountdown,
  mintJoinTicket,
  mintPairingCode,
  resolveActiveIp,
  resolveDefaultAddressMode,
  resolvePairingUrl,
  type PairingAddressMode,
  type PairingCredentialConsumedDetail,
  type PairingProtocol,
  type PairingTicketStatus,
} from '../utils/pairing';

async function mintJoinTicketCredential({
  signal,
}: MintPairingCredentialParams): Promise<MintPairingCredentialResult> {
  const result = await mintJoinTicket(signal);
  if (result.ok) {
    return {
      ok: true,
      value: result.ticket,
      expiresInMs: result.expiresInMs,
      expiresAt: result.expiresAt,
    };
  }
  return {
    ok: false,
    value: '',
    expiresInMs: 0,
    expiresAt: null,
    error: result.error,
    ...(result.aborted ? { aborted: true } : {}),
  };
}

async function mintPairingCodeCredential({
  force,
  signal,
}: MintPairingCredentialParams): Promise<MintPairingCredentialResult> {
  const result = await mintPairingCode({ force, signal });
  if (result.ok) {
    return {
      ok: true,
      value: result.code,
      expiresInMs: result.expiresInMs,
      expiresAt: result.expiresAt,
    };
  }
  return {
    ok: false,
    value: '',
    expiresInMs: 0,
    expiresAt: null,
    error: result.error,
    ...(result.aborted ? { aborted: true } : {}),
  };
}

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
  ticketRotatedNotice: boolean;
  refreshJoinTicket: () => Promise<void>;
  pairingCode: string;
  formattedPairingCode: string;
  loadingCode: boolean;
  codeStatus: PairingTicketStatus;
  codeExpiresAt: number | null;
  codeRemainingSeconds: number;
  codeError: string | null;
  codeCountdownText: string;
  codeCountdownLabel: string;
  codeRefreshAriaLabel: string;
  codeAutoRefreshCount: number;
  codeRotatedNotice: boolean;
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
  const [ticketConsumedVersion, setTicketConsumedVersion] = useState(0);
  const [codeConsumedVersion, setCodeConsumedVersion] = useState(0);
  const [ticketRotatedNotice, setTicketRotatedNotice] = useState(false);
  const [codeRotatedNotice, setCodeRotatedNotice] = useState(false);
  const ticketNoticeTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const codeNoticeTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);

  const canUseQrJoinTickets = isCapabilitySupported(serverInfo?.capabilities, 'qrJoinTickets');
  const canUsePairingEvents = isCapabilitySupported(serverInfo?.capabilities, 'pairingEvents');
  const effectiveTicketEnabled = enabled && canUseQrJoinTickets;

  useEffect(() => {
    if ((!effectiveTicketEnabled && !codeEnabled) || typeof window === 'undefined') {
      return;
    }

    const handleCredentialConsumed = (event: Event) => {
      const detail = (event as CustomEvent<PairingCredentialConsumedDetail>).detail;
      if (!detail) return;
      if (detail.kind === 'ticket' && effectiveTicketEnabled) {
        setTicketConsumedVersion((v) => v + 1);
        setTicketRotatedNotice(true);
        if (ticketNoticeTimerRef.current !== null) {
          globalThis.clearTimeout(ticketNoticeTimerRef.current);
        }
        ticketNoticeTimerRef.current = globalThis.setTimeout(() => {
          ticketNoticeTimerRef.current = null;
          setTicketRotatedNotice(false);
        }, 4000);
      } else if (detail.kind === 'code' && codeEnabled) {
        setCodeConsumedVersion((v) => v + 1);
        setCodeRotatedNotice(true);
        if (codeNoticeTimerRef.current !== null) {
          globalThis.clearTimeout(codeNoticeTimerRef.current);
        }
        codeNoticeTimerRef.current = globalThis.setTimeout(() => {
          codeNoticeTimerRef.current = null;
          setCodeRotatedNotice(false);
        }, 4000);
      }
    };

    window.addEventListener(PAIRING_CREDENTIAL_CONSUMED_EVENT, handleCredentialConsumed);
    return () => {
      window.removeEventListener(PAIRING_CREDENTIAL_CONSUMED_EVENT, handleCredentialConsumed);
      if (ticketNoticeTimerRef.current !== null) {
        globalThis.clearTimeout(ticketNoticeTimerRef.current);
        ticketNoticeTimerRef.current = null;
      }
      if (codeNoticeTimerRef.current !== null) {
        globalThis.clearTimeout(codeNoticeTimerRef.current);
        codeNoticeTimerRef.current = null;
      }
    };
  }, [effectiveTicketEnabled, codeEnabled]);

  const {
    value: joinTicket,
    loading: loadingTicket,
    status: ticketStatus,
    expiresAt,
    remainingSeconds,
    error: ticketError,
    autoRefreshCount,
    refresh: refreshJoinTicket,
  } = usePairingCredential({
    enabled: effectiveTicketEnabled,
    resetKey,
    consumedVersion: ticketConsumedVersion,
    mint: mintJoinTicketCredential,
  });

  const {
    value: pairingCode,
    loading: loadingCode,
    status: codeStatus,
    expiresAt: codeExpiresAt,
    remainingSeconds: codeRemainingSeconds,
    error: codeError,
    autoRefreshCount: codeAutoRefreshCount,
    refresh: refreshPairingCode,
  } = usePairingCredential({
    enabled: codeEnabled,
    resetKey,
    consumedVersion: codeConsumedVersion,
    mint: mintPairingCodeCredential,
  });

  const isHost = Boolean(serverInfo?.isHost);
  useEffect(() => {
    if (
      !isHost ||
      !canUsePairingEvents ||
      (!effectiveTicketEnabled && !codeEnabled) ||
      typeof EventSource !== 'function'
    ) {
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
        } else if (data.credentialType === 'ticket' && effectiveTicketEnabled) {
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
  }, [
    canUsePairingEvents,
    codeEnabled,
    effectiveTicketEnabled,
    isHost,
    refreshJoinTicket,
    refreshPairingCode,
  ]);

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

  const codeCountdownLabel =
    codeStatus === 'error'
      ? t('pairing.ticketRetry')
      : codeStatus === 'expired'
        ? t('pairing.ticketExpired')
        : hasValidCode
          ? t('pairing.expiresIn', { time: codeCountdownText })
          : t('pairing.ticketRefreshing');

  const codeRefreshAriaLabel = `${codeCountdownLabel}. ${t('pairing.codeRefreshAriaLabel')}`;

  return {
    joinTicket,
    loadingTicket,
    ticketStatus,
    expiresAt,
    remainingSeconds,
    ticketError,
    autoRefreshCount,
    ticketRotatedNotice,
    refreshJoinTicket,
    pairingCode,
    formattedPairingCode,
    loadingCode,
    codeStatus,
    codeExpiresAt,
    codeRemainingSeconds,
    codeError,
    codeCountdownText,
    codeCountdownLabel,
    codeRefreshAriaLabel,
    codeAutoRefreshCount,
    codeRotatedNotice,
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
