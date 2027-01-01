import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { m, useReducedMotion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Loader2,
  Network,
  RefreshCw,
  Shield,
  ShieldCheck,
  Terminal,
  WifiOff,
  X,
  XCircle,
} from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import type { FocusTargetResolver } from '../utils/focusManagement';
import { CompactButton } from './CompactButton';
import { useDisclosure } from '../hooks/useDisclosure';
import { useTabList } from '../hooks/useTabList';
import { ScrollableRegion } from './ScrollableRegion';
import { SlidingIndicator } from './SlidingIndicator';
import type { ConnectionState, DisconnectInfo, ServerInfo } from '../hooks/useWebSocket';
import { formatApiError, isCapabilitySupported } from '../utils/serverCapabilities';
import {
  buildDiagnosticReport,
  buildFallbackFirewallCommands,
  buildProbeLogEntries,
  createInitialProbes,
  formatDiagnosticLogs,
  runNetworkDiagnostics,
  type DiagnosticLogEntry,
  type DiagnosticProbeResult,
  type DiagnosticsInterface,
  type FirewallOsKey,
  type HostClipboardStatus,
  type ServerDiagnosticsPayload,
} from '../utils/networkDiagnostics';
import type { SecurityAuditEvent } from '../utils/securityAuditHelpers';
import { getAsyncActionControlState } from '../utils/aria';
import { getAuthHeaders, getHostToken, getOfficePin, getSessionAuthToken } from '../utils/device';
import { serverUrl } from '../utils/serverUrl';
import { copyToClipboard } from '../utils/clipboard';
import { getFallbackLang, translateSecurityAuditEventType, useTranslation } from '../i18n';

interface NetworkTroubleshooterModalProps {
  isOpen: boolean;
  onClose: () => void;
  fallbackReturnFocusTarget?: FocusTargetResolver;
  isConnected: boolean;
  connectionState: ConnectionState;
  lastCloseEvent: DisconnectInfo | null;
  serverInfo: ServerInfo | null;
  onReconnect: () => void;
  showToast?: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

interface FirewallRuleStatus {
  key: string;
  name: string;
  protocol: string;
  port: number;
  verified: boolean;
}

interface FirewallApplyState {
  applied: boolean;
  verified: boolean;
  rules: FirewallRuleStatus[];
  error?: string;
  canceled?: boolean;
}

const FIREWALL_OS_TABS: readonly { id: FirewallOsKey; label: string }[] = [
  { id: 'macos', label: 'macOS' },
  { id: 'windows', label: 'Windows' },
  { id: 'linux', label: 'Linux' },
];
const FIREWALL_OS_TAB_IDS: readonly FirewallOsKey[] = ['macos', 'windows', 'linux'];

function inferDefaultOs(serverInfo: ServerInfo | null): FirewallOsKey {
  if (serverInfo?.isWindows) return 'windows';
  if (serverInfo?.isLinux) return 'linux';
  if (serverInfo?.isMac) return 'macos';
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent;
    if (/windows/i.test(ua)) return 'windows';
    if (/linux/i.test(ua) && !/android/i.test(ua)) return 'linux';
  }
  return 'macos';
}

export const NetworkTroubleshooterModal: React.FC<NetworkTroubleshooterModalProps> = ({
  isOpen,
  onClose,
  fallbackReturnFocusTarget,
  isConnected,
  connectionState,
  lastCloseEvent,
  serverInfo,
  onReconnect,
  showToast,
}) => {
  const { t, locale } = useTranslation();
  const titleId = useId();
  const shouldReduceMotion = Boolean(useReducedMotion());
  const [probes, setProbes] = useState<DiagnosticProbeResult[]>(() => createInitialProbes());
  const [serverDiag, setServerDiag] = useState<ServerDiagnosticsPayload | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [durationMs, setDurationMs] = useState<number | null>(null);
  const [lastCompletedAt, setLastCompletedAt] = useState<number>(() => Date.now());
  const [runNonce, setRunNonce] = useState(0);
  const [selectedOs, setSelectedOs] = useState<FirewallOsKey>(() => inferDefaultOs(serverInfo));
  const [hasUserPickedOs, setHasUserPickedOs] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [isOpeningFirewall, setIsOpeningFirewall] = useState(false);
  const [isApplyingFirewall, setIsApplyingFirewall] = useState(false);
  const [firewallApplyState, setFirewallApplyState] = useState<FirewallApplyState | null>(null);
  const [logsExpanded, setLogsExpanded] = useState(true);
  const {
    getTriggerProps: getLogsTriggerProps,
    getPanelProps: getLogsPanelProps,
  } = useDisclosure({
    isOpen: logsExpanded,
    onOpenChange: setLogsExpanded,
  });
  const [auditEvents, setAuditEvents] = useState<SecurityAuditEvent[]>([]);
  const [isLoadingAuditLogs, setIsLoadingAuditLogs] = useState(false);
  const [auditLogsUnavailable, setAuditLogsUnavailable] = useState(false);

  const latestStateRef = useRef({
    isConnected,
    connectionState,
    lastCloseEvent,
    serverCapabilities: serverInfo?.capabilities,
  });
  useEffect(() => {
    latestStateRef.current = {
      isConnected,
      connectionState,
      lastCloseEvent,
      serverCapabilities: serverInfo?.capabilities,
    };
  }, [isConnected, connectionState, lastCloseEvent, serverInfo?.capabilities]);

  useEffect(() => {
    if (!isOpen) return;

    const controller = new AbortController();
    let cancelled = false;

    const startTimer = window.setTimeout(() => {
      if (cancelled || controller.signal.aborted) return;
      setIsRunning(true);
      setDurationMs(null);
      setProbes(createInitialProbes());

      const {
        isConnected: curConnected,
        connectionState: curState,
        lastCloseEvent: curClose,
        serverCapabilities: curCapabilities,
      } = latestStateRef.current;
      void runNetworkDiagnostics({
        isConnected: curConnected,
        connectionState: curState,
        lastCloseEvent: curClose,
        signal: controller.signal,
        serverCapabilities: curCapabilities,
        onUpdate: (nextProbes, nextDiag) => {
          if (cancelled || controller.signal.aborted) return;
          setProbes(nextProbes);
          if (nextDiag) {
            setServerDiag(nextDiag);
          }
        },
      }).then((result) => {
        if (cancelled || controller.signal.aborted || result.aborted) return;
        setProbes(result.probes);
        setServerDiag(result.serverDiagnostics);
        setDurationMs(result.durationMs);
        setLastCompletedAt(Date.now());
        setIsRunning(false);
      });
    }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
      controller.abort();
    };
  }, [isOpen, runNonce]);

  const isHostSession = Boolean(serverDiag ? serverDiag.isHost : serverInfo?.isHost);
  const hostOs: FirewallOsKey | null =
    serverDiag?.firewall?.hostOs ??
    (serverInfo?.isWindows ? 'windows' : serverInfo?.isMac ? 'macos' : serverInfo?.isLinux ? 'linux' : null);
  const canOpenFirewallSettings =
    isHostSession &&
    isCapabilitySupported(serverInfo?.capabilities, 'openFirewall') &&
    (hostOs === 'macos' || hostOs === 'windows');
  const canApplyFirewallRule =
    isHostSession &&
    isCapabilitySupported(serverInfo?.capabilities, 'applyFirewallRule') &&
    hostOs === 'windows';

  useEffect(() => {
    if (!isOpen || !isHostSession) return;

    const controller = new AbortController();
    let cancelled = false;

    const timer = window.setTimeout(() => {
      if (cancelled || controller.signal.aborted) return;
      setIsLoadingAuditLogs(true);
      setAuditLogsUnavailable(false);

      void fetch(serverUrl('/api/office/security-audit?limit=25'), {
        headers: getAuthHeaders(),
        cache: 'no-store',
        signal: controller.signal,
      })
        .then(async (res) => {
          if (cancelled || controller.signal.aborted) return;
          if (!res.ok) {
            setAuditEvents([]);
            setAuditLogsUnavailable(true);
            return;
          }
          const data = (await res.json().catch(() => null)) as { events?: SecurityAuditEvent[] } | null;
          if (cancelled || controller.signal.aborted) return;
          setAuditEvents(Array.isArray(data?.events) ? data.events : []);
          setAuditLogsUnavailable(false);
        })
        .catch(() => {
          if (cancelled || controller.signal.aborted) return;
          setAuditEvents([]);
          setAuditLogsUnavailable(true);
        })
        .finally(() => {
          if (!cancelled && !controller.signal.aborted) {
            setIsLoadingAuditLogs(false);
          }
        });
    }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isOpen, isHostSession, runNonce]);

  const effectiveOs: FirewallOsKey = hasUserPickedOs
    ? selectedOs
    : serverDiag?.firewall?.hostOs || inferDefaultOs(serverInfo);

  const handleSelectFirewallOs = useCallback((osId: FirewallOsKey) => {
    setHasUserPickedOs(true);
    setSelectedOs(osId);
  }, []);

  const {
    getTabListProps: getFirewallTabListProps,
    getTabProps: getFirewallTabProps,
    getTabPanelProps: getFirewallTabPanelProps,
  } = useTabList<FirewallOsKey>({
    tabs: FIREWALL_OS_TAB_IDS,
    activeTab: effectiveOs,
    onChange: handleSelectFirewallOs,
    labelKey: 'troubleshooter.hostOsAria',
    panelMode: 'shared',
  });

  const activeHttpPort = serverDiag?.ports?.http ?? serverInfo?.port ?? 5050;
  const activeHttpsPort = serverDiag?.ports?.https ?? serverInfo?.httpsPort ?? null;

  const firewallCommands = serverDiag?.firewall?.commands ?? buildFallbackFirewallCommands(activeHttpPort, activeHttpsPort);
  const activeOsCommands = firewallCommands[effectiveOs] || firewallCommands.macos;

  const interfaces: DiagnosticsInterface[] = serverDiag?.interfaces ??
    (Array.isArray(serverInfo?.allIps)
      ? serverInfo.allIps.map((entry) => ({
          interface: entry.interface,
          address: entry.address,
          isWifi: Boolean(entry.isWifi),
          isEthernet: Boolean(entry.isEthernet),
          isHotspot: Boolean(entry.isHotspot),
          isVirtual: Boolean(entry.isVirtual),
          isVpn: Boolean(entry.isVpn),
          isPrimary: entry.address === serverInfo.primaryIp,
        }))
      : []);

  const hostClipboard: HostClipboardStatus | null =
    serverDiag?.hostClipboard ?? serverInfo?.hostClipboard ?? null;

  const hostClipboardCheck = useMemo<DiagnosticProbeResult | null>(() => {
    if (!hostClipboard) return null;
    const tools = Array.from(
      new Set([hostClipboard.readTool, hostClipboard.writeTool].filter((tool): tool is string => Boolean(tool)))
    );
    const detailParts = [
      hostClipboard.displayServer && hostClipboard.displayServer !== 'native'
        ? t('troubleshooter.hostClipboardDisplay', { displayServer: hostClipboard.displayServer })
        : null,
      tools.length > 0 ? t('troubleshooter.hostClipboardTools', { tools: tools.join(', ') }) : null,
    ].filter((part): part is string => Boolean(part));
    const detail = detailParts.length > 0 ? detailParts.join(' · ') : undefined;
    const label = t('troubleshooter.hostClipboardLabel');

    if (hostClipboard.status === 'ready') {
      return {
        id: 'host_diagnostics',
        label,
        status: 'pass',
        summary: t('troubleshooter.hostClipboardReady'),
        detail,
      };
    }
    if (hostClipboard.status === 'partial') {
      return {
        id: 'host_diagnostics',
        label,
        status: 'warn',
        summary:
          hostClipboard.canRead || hostClipboard.canWrite
            ? t('troubleshooter.hostClipboardPartialTextOnly')
            : t('troubleshooter.hostClipboardPartial'),
        detail,
        hint: hostClipboard.hint || undefined,
      };
    }
    if (hostClipboard.displayServer === 'none') {
      return {
        id: 'host_diagnostics',
        label,
        status: 'warn',
        summary: t('troubleshooter.hostClipboardHeadless'),
        detail: t('troubleshooter.hostClipboardDisplay', { displayServer: hostClipboard.displayServer }),
      };
    }
    return {
      id: 'host_diagnostics',
      label,
      status: 'warn',
      summary: t('troubleshooter.hostClipboardUnavailable', { displayServer: hostClipboard.displayServer }),
      detail,
      hint: hostClipboard.hint || undefined,
    };
  }, [hostClipboard, t]);

  const hasFailedProbe = probes.some((p) => p.status === 'fail');
  const hasWarnProbe = probes.some((p) => p.status === 'warn') || hostClipboardCheck?.status === 'warn';
  const httpFailed = probes.find((p) => p.id === 'http_info')?.status === 'fail';
  const isKicked = connectionState === 'kicked' || lastCloseEvent?.code === 4004;
  const isRoomFull = connectionState === 'room_full' || lastCloseEvent?.code === 4003;
  const isServerStopped = connectionState === 'server_stopped' || lastCloseEvent?.code === 4006;

  const handleCopy = async (key: string, text: string, label: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      showToast?.(`Copied ${label}`, 'success');
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    }
  };

  const getSecretsToRedact = useCallback(
    () => [getOfficePin(), getHostToken(), getSessionAuthToken()].filter(Boolean),
    []
  );

  const recentLogs = useMemo<DiagnosticLogEntry[]>(() => {
    const secrets = getSecretsToRedact();
    const probeLogs = buildProbeLogEntries(probes, lastCompletedAt, secrets);
    const hostAuditLogs: DiagnosticLogEntry[] = isHostSession
      ? auditEvents.map((evt) => {
          const eventLabel = translateSecurityAuditEventType(locale, evt.type);
          const ipPart = evt.ip ? ` (${evt.ip})` : '';
          return {
            timestamp: evt.timestamp,
            level: 'warn',
            source: 'audit',
            message: `${eventLabel}${ipPart}`,
            detail: evt.detail || undefined,
          };
        })
      : [];
    return [...probeLogs, ...hostAuditLogs];
  }, [probes, lastCompletedAt, isHostSession, auditEvents, locale, getSecretsToRedact]);

  const handleCopyDiagnosticReport = async () => {
    const report = buildDiagnosticReport({
      isConnected,
      connectionState,
      lastCloseEvent,
      isHost: isHostSession,
      httpPort: activeHttpPort,
      httpsPort: activeHttpsPort,
      probes,
      serverDiagnostics: serverDiag,
      interfaces,
      selectedOs: effectiveOs,
      logs: recentLogs,
      secretsToRedact: getSecretsToRedact(),
    });
    await handleCopy('diagnostic_report', report, t('troubleshooter.reportLabel'));
  };

  const handleCopyLogs = async () => {
    const formatted = formatDiagnosticLogs(recentLogs, getSecretsToRedact());
    if (!formatted) return;
    await handleCopy('connection_logs', formatted, t('troubleshooter.logsLabel'));
  };

  const applyFirewallControlState = getAsyncActionControlState(
    !canApplyFirewallRule,
    isApplyingFirewall
  );
  const openFirewallControlState = getAsyncActionControlState(
    !canOpenFirewallSettings,
    isOpeningFirewall
  );

  const handleOpenFirewallSettings = async () => {
    if (!openFirewallControlState.isInteractive) return;
    setIsOpeningFirewall(true);
    try {
      const res = await fetch(serverUrl('/api/diagnostics/open-firewall'), {
        method: 'POST',
        headers: getAuthHeaders(),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        supported?: boolean;
        code?: string;
        error?: string;
      } | null;

      if (!res.ok) {
        showToast?.(
          formatApiError({
            status: res.status,
            data,
            fallback: t('troubleshooter.firewallOpenFailed'),
            unavailableMessage: t('errors.featureUnavailable'),
          }),
          'error'
        );
        return;
      }
      if (data?.supported === false) {
        showToast?.(t('troubleshooter.firewallUnsupported'), 'info');
        return;
      }
      showToast?.(t('troubleshooter.firewallOpened'), 'success');
    } catch {
      showToast?.(t('troubleshooter.firewallOpenFailed'), 'error');
    } finally {
      setIsOpeningFirewall(false);
    }
  };

  const handleApplyFirewallRules = async () => {
    if (!applyFirewallControlState.isInteractive) return;
    setIsApplyingFirewall(true);
    try {
      const res = await fetch(serverUrl('/api/diagnostics/apply-firewall-rule'), {
        method: 'POST',
        headers: getAuthHeaders(),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        supported?: boolean;
        applied?: boolean;
        verified?: boolean;
        canceled?: boolean;
        code?: string;
        error?: string;
        rules?: FirewallRuleStatus[];
      } | null;

      const parsedRules = Array.isArray(data?.rules) ? data.rules : [];

      if (!res.ok) {
        const isCanceled = Boolean(data?.canceled || data?.code === 'UAC_CANCELED');
        const message = isCanceled
          ? t('troubleshooter.firewallApplyCanceled')
          : formatApiError({
              status: res.status,
              data,
              fallback: t('troubleshooter.firewallApplyFailed'),
              unavailableMessage: t('errors.featureUnavailable'),
            });
        setFirewallApplyState({
          applied: false,
          verified: false,
          rules: parsedRules,
          error: message,
          canceled: isCanceled,
        });
        showToast?.(message, isCanceled ? 'warning' : 'error');
        return;
      }

      if (data?.supported === false) {
        showToast?.(t('troubleshooter.firewallApplyUnsupported'), 'info');
        return;
      }

      const applied = Boolean(data?.applied);
      const verified = Boolean(data?.verified);
      setFirewallApplyState({
        applied,
        verified,
        rules: parsedRules,
      });

      if (verified) {
        showToast?.(t('troubleshooter.firewallAppliedVerified'), 'success');
        setRunNonce((n) => n + 1);
      } else {
        showToast?.(t('troubleshooter.firewallAppliedPartial'), 'warning');
      }
    } catch {
      const message = t('troubleshooter.firewallApplyFailed');
      setFirewallApplyState({
        applied: false,
        verified: false,
        rules: [],
        error: message,
      });
      showToast?.(message, 'error');
    } finally {
      setIsApplyingFirewall(false);
    }
  };

  const renderStatusBadge = (status: DiagnosticProbeResult['status']) => {
    switch (status) {
      case 'pass':
        return (
          <span className="ab-badge-success inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0">
            <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
            <span>Pass</span>
          </span>
        );
      case 'warn':
        return (
          <span className="ab-badge-warning inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0">
            <AlertTriangle className="w-3 h-3" aria-hidden="true" />
            <span>Warning</span>
          </span>
        );
      case 'fail':
        return (
          <span
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0 border"
            style={{
              background: 'rgba(225, 29, 72, 0.1)',
              color: 'var(--status-danger-text)',
              borderColor: 'rgba(225, 29, 72, 0.25)',
            }}
          >
            <XCircle className="w-3 h-3" aria-hidden="true" />
            <span>Failed</span>
          </span>
        );
      case 'running':
        return (
          <span
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0 border"
            style={{
              background: 'var(--accent-soft)',
              color: 'var(--accent)',
              borderColor: 'var(--border)',
            }}
          >
            <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
            <span>Checking</span>
          </span>
        );
      default:
        return (
          <span
            className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0 border"
            style={{
              background: 'var(--surface-alt)',
              color: 'var(--text-tertiary)',
              borderColor: 'var(--border)',
            }}
          >
            Queued
          </span>
        );
    }
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      fallbackReturnFocusTarget={fallbackReturnFocusTarget}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-2xl w-full p-5 sm:p-6 max-h-[90vh] overflow-y-auto transition-colors"
      panelInitial={{ opacity: 0, scale: 0.96, y: 8 }}
      panelAnimate={{ opacity: 1, scale: 1, y: 0 }}
      panelExit={{ opacity: 0, scale: 0.97, y: 4 }}
    >
      {/* Close Button */}
      <button
        type="button"
        onClick={onClose}
        className="group apple-press absolute top-4 end-4 w-8 h-8 rounded-full flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
        style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
        aria-label={t('common.close')}
      >
        <X className="w-4 h-4 transition-transform duration-200 group-hover:rotate-90" aria-hidden="true" />
      </button>

      {/* Header */}
      <div className="flex items-start gap-3 pe-10 mb-5">
        <div
          className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
          style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
        >
          <Activity className="w-5 h-5" aria-hidden="true" />
        </div>
        <div
          className="min-w-0"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          <div className="flex items-center gap-2 flex-wrap">
            <h2 id={titleId} className="font-display text-lg font-bold" style={{ color: 'var(--text-primary)' }}>
              {t('troubleshooter.title')}
            </h2>
            {!isRunning && (
              <span
                className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${
                  hasFailedProbe ? '' : hasWarnProbe ? 'ab-badge-warning' : 'ab-badge-success'
                }`}
                style={
                  hasFailedProbe
                    ? {
                        background: 'rgba(225, 29, 72, 0.1)',
                        color: 'var(--status-danger-text)',
                        border: '1px solid rgba(225, 29, 72, 0.25)',
                      }
                    : undefined
                }
              >
                {hasFailedProbe ? 'Issues Detected' : hasWarnProbe ? 'Attention Needed' : 'All Checks Passed'}
              </span>
            )}
          </div>
          <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>
            {t('troubleshooter.subtitle')}
            {durationMs !== null ? ` ${t('troubleshooter.completedIn', { seconds: (durationMs / 1000).toFixed(2) })}` : ''}
          </p>
        </div>
      </div>

      {/* Action Bar for Disconnect / Lockout / Re-run */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-5">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setRunNonce((n) => n + 1)}
            disabled={isRunning}
            className="ab-btn ab-btn-ghost text-xs h-8 px-3"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRunning ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{isRunning ? t('troubleshooter.runningChecks') : t('troubleshooter.rerun')}</span>
          </button>

          {!isConnected && (
            <button
              type="button"
              onClick={() => {
                onReconnect();
                setRunNonce((n) => n + 1);
              }}
              className="ab-btn ab-btn-primary text-xs h-8 px-3.5"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{isKicked ? t('app.rejoin') : isRoomFull ? t('common.retry') : t('troubleshooter.reconnect')}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleCopyDiagnosticReport()}
            className="ab-btn ab-btn-ghost text-xs h-8 px-3"
          >
            {copiedKey === 'diagnostic_report' ? (
              <Check className="w-3.5 h-3.5" style={{ color: 'var(--status-success-text)' }} aria-hidden="true" />
            ) : (
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{copiedKey === 'diagnostic_report' ? t('common.copied') : t('troubleshooter.copyReport')}</span>
          </button>
        </div>

        {serverDiag && (
          <span className="text-[11px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
            HTTP :{serverDiag.ports.http}
            {serverDiag.ports.https ? ` · HTTPS :${serverDiag.ports.https}` : ''}
            {` · ${serverDiag.websocket.activeClients} WS`}
          </span>
        )}
      </div>

      {/* Sequential Probe Results */}
      <section aria-label={t('troubleshooter.diagnosticChecksAria')} className="space-y-2 mb-5">
        {probes.map((probe) => (
          <div
            key={probe.id}
            className="ab-card-flush p-3.5 flex items-start justify-between gap-3"
          >
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-display text-xs font-bold" style={{ color: 'var(--text-primary)' }}>
                  {probe.label}
                </span>
                {probe.latencyMs !== undefined && (
                  <span className="text-[10px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
                    {probe.latencyMs}ms
                  </span>
                )}
              </div>
              <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                {probe.summary}
              </p>
              {probe.detail && (
                <p className="text-[11px] font-mono break-all" style={{ color: 'var(--text-tertiary)' }}>
                  {probe.detail}
                </p>
              )}
              {probe.hint && (
                <p className="text-[11px] leading-relaxed" style={{ color: 'var(--status-warning-text)' }}>
                  {probe.hint}
                </p>
              )}
            </div>
            {renderStatusBadge(probe.status)}
          </div>
        ))}
        {hostClipboardCheck && (
          <div
            data-testid="host-clipboard-status-card"
            className="ab-card-flush p-3.5 flex items-start justify-between gap-3"
          >
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-display text-xs font-bold" style={{ color: 'var(--text-primary)' }}>
                  {hostClipboardCheck.label}
                </span>
              </div>
              <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                {hostClipboardCheck.summary}
              </p>
              {hostClipboardCheck.detail && (
                <p className="text-[11px] font-mono break-all" style={{ color: 'var(--text-tertiary)' }}>
                  {hostClipboardCheck.detail}
                </p>
              )}
              {hostClipboardCheck.hint && (
                <p
                  lang={getFallbackLang(locale, true)}
                  className="text-[11px] leading-relaxed"
                  style={{ color: 'var(--status-warning-text)' }}
                >
                  {hostClipboardCheck.hint}
                </p>
              )}
            </div>
            {renderStatusBadge(hostClipboardCheck.status)}
          </div>
        )}
      </section>

      {/* Offline Fallback Guidance when HTTP is Unreachable */}
      {httpFailed && !isServerStopped && (
        <section
          aria-label={t('troubleshooter.offlineGuidanceAria')}
          className="rounded-2xl p-4 mb-5 border space-y-2"
          style={{
            background: 'var(--surface-alt)',
            borderColor: 'var(--border)',
          }}
        >
          <div className="flex items-center gap-2">
            <WifiOff className="w-4 h-4 shrink-0" style={{ color: 'var(--status-danger-text)' }} aria-hidden="true" />
            <h3 className="font-display text-xs font-bold" style={{ color: 'var(--text-primary)' }}>
              Host Unreachable: Quick Checks
            </h3>
          </div>
          <ul className="text-xs space-y-1.5 list-disc ps-4" style={{ color: 'var(--text-secondary)' }}>
            <li>Confirm AirBridge is running on the host computer and listening on port <span className="font-mono font-semibold" style={{ color: 'var(--text-primary)' }}>{activeHttpPort}</span>.</li>
            <li>Ensure both devices are connected to the same Wi-Fi network (guest Wi-Fi often blocks peer-to-peer traffic with AP isolation).</li>
            <li>Temporarily pause VPN clients (Tailscale, WireGuard, corporate VPN) that reroute local LAN traffic.</li>
            <li>Allow port <span className="font-mono font-semibold" style={{ color: 'var(--text-primary)' }}>{activeHttpPort}</span> in the host firewall using the command below, or connect both devices over a mobile hotspot or USB tethering and reload the host URL.</li>
          </ul>
        </section>
      )}

      {/* Host Network Interfaces */}
      {interfaces.length > 0 && (
        <section aria-label={t('troubleshooter.hostInterfacesAria')} className="mb-5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-display text-xs font-bold flex items-center gap-1.5" style={{ color: 'var(--text-primary)' }}>
              <Network className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span>{t('troubleshooter.lanAddresses')} ({interfaces.length})</span>
            </h3>
            <span className="text-[11px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
              Port {activeHttpPort}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {interfaces.map((iface) => {
              const urlToCopy = `http://${iface.address}:${activeHttpPort}`;
              const copyId = `iface_${iface.interface}_${iface.address}`;
              return (
                <div
                  key={`${iface.interface}_${iface.address}`}
                  className="ab-card-flush px-3 py-2.5 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs font-mono font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                        {iface.address}
                      </span>
                      {iface.isPrimary && (
                        <span className="ab-badge-success text-[10px] font-semibold px-1.5 py-0.2 rounded-full">
                          Primary
                        </span>
                      )}
                      {iface.isVpn && (
                        <span className="ab-badge-warning text-[10px] font-semibold px-1.5 py-0.2 rounded-full">
                          VPN
                        </span>
                      )}
                      {!iface.isVpn && iface.isVirtual && (
                        <span className="ab-badge-warning text-[10px] font-semibold px-1.5 py-0.2 rounded-full">
                          Virtual
                        </span>
                      )}
                      {!iface.isVirtual && iface.isWifi && (
                        <span className="text-[10px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
                          Wi-Fi
                        </span>
                      )}
                      {!iface.isVirtual && iface.isHotspot && (
                        <span className="text-[10px] font-mono" style={{ color: 'var(--status-info-text)' }}>
                          Hotspot
                        </span>
                      )}
                      {!iface.isVirtual && iface.isEthernet && (
                        <span className="text-[10px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
                          Ethernet
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
                      {iface.interface}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleCopy(copyId, urlToCopy, iface.address)}
                    className="ab-btn ab-btn-ghost h-7 px-2 text-[11px] shrink-0"
                    title={t('troubleshooter.copyUrlTitle', { url: urlToCopy })}
                  >
                    {copiedKey === copyId ? (
                      <Check className="w-3 h-3" style={{ color: 'var(--status-success-text)' }} aria-hidden="true" />
                    ) : (
                      <Copy className="w-3 h-3" aria-hidden="true" />
                    )}
                    <span>{copiedKey === copyId ? t('common.copied') : t('common.copy')}</span>
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Copyable OS-Specific Firewall Commands */}
      {!isServerStopped && (
      <section aria-label={t('troubleshooter.hostFirewallCommandsAria')} className="mb-5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-display text-xs font-bold flex items-center gap-1.5" style={{ color: 'var(--text-primary)' }}>
            <Shield className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} aria-hidden="true" />
            <span>Host Firewall Commands</span>
          </h3>

          <div className="flex flex-wrap items-center gap-2">
            {canApplyFirewallRule && (
              <button
                type="button"
                onClick={() => {
                  if (applyFirewallControlState.isInteractive) {
                    void handleApplyFirewallRules();
                  }
                }}
                disabled={applyFirewallControlState.disabled}
                aria-disabled={applyFirewallControlState['aria-disabled']}
                aria-busy={applyFirewallControlState['aria-busy']}
                className={`ab-btn ab-btn-primary h-7 px-2.5 text-[11px] ${
                  applyFirewallControlState.isInteractive
                    ? 'cursor-pointer'
                    : 'opacity-50 cursor-not-allowed'
                }`}
              >
                {isApplyingFirewall ? (
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                ) : (
                  <ShieldCheck className="w-3 h-3" aria-hidden="true" />
                )}
                <span>
                  {isApplyingFirewall
                    ? t('troubleshooter.applyingFirewall')
                    : t('troubleshooter.applyFirewallRules')}
                </span>
              </button>
            )}

            {canOpenFirewallSettings && (
              <button
                type="button"
                onClick={() => {
                  if (openFirewallControlState.isInteractive) {
                    void handleOpenFirewallSettings();
                  }
                }}
                disabled={openFirewallControlState.disabled}
                aria-disabled={openFirewallControlState['aria-disabled']}
                aria-busy={openFirewallControlState['aria-busy']}
                className={`ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] ${
                  openFirewallControlState.isInteractive
                    ? 'cursor-pointer'
                    : 'opacity-50 cursor-not-allowed'
                }`}
              >
                {isOpeningFirewall ? (
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                ) : (
                  <ExternalLink className="w-3 h-3" aria-hidden="true" />
                )}
                <span>
                  {isOpeningFirewall
                    ? t('troubleshooter.openingFirewall')
                    : t('troubleshooter.openFirewallSettings')}
                </span>
              </button>
            )}

            <div
              className="relative inline-flex items-center p-0.5 rounded-lg border text-[11px]"
              style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
              {...getFirewallTabListProps()}
            >
              <SlidingIndicator
                activeKey={effectiveOs}
                className="rounded-md shadow-sm"
                style={{ background: 'var(--text-primary)' }}
                stiffness={500}
                damping={36}
              />
              {FIREWALL_OS_TABS.map((osTab) => {
                const active = effectiveOs === osTab.id;
                return (
                  <button
                    key={osTab.id}
                    {...getFirewallTabProps(osTab.id)}
                    data-sliding-active={active ? 'true' : undefined}
                    className="apple-press relative z-10 px-2.5 py-1 rounded-md font-medium transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                    style={{
                      color: active ? 'var(--surface)' : 'var(--text-secondary)',
                    }}
                  >
                    {osTab.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {firewallApplyState && (
          <div
            role="status"
            aria-live="polite"
            className="ab-card-flush p-3 space-y-2"
          >
            {firewallApplyState.error && (
              <div
                className="flex items-start gap-2 text-[11px]"
                style={{
                  color: firewallApplyState.canceled
                    ? 'var(--status-warning-text)'
                    : 'var(--status-danger-text)',
                }}
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{firewallApplyState.error}</span>
              </div>
            )}

            {firewallApplyState.rules.length > 0 && (
              <div className="space-y-1.5">
                <div
                  className="text-[11px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {t('troubleshooter.firewallVerificationTitle')}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {firewallApplyState.rules.map((rule) => (
                    <span
                      key={rule.key}
                      className={`${
                        rule.verified ? 'ab-badge-success' : 'ab-badge-warning'
                      } inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold`}
                    >
                      {rule.verified ? (
                        <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                      ) : (
                        <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                      )}
                      <span>
                        {rule.protocol} {rule.port} ·{' '}
                        {rule.verified
                          ? t('troubleshooter.firewallRuleVerified')
                          : t('troubleshooter.firewallRuleUnverified')}
                      </span>
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <m.div
          key={effectiveOs}
          {...getFirewallTabPanelProps()}
          initial={shouldReduceMotion ? false : { opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          className="space-y-2"
        >
          {activeOsCommands.map((entry, idx) => {
            const cmdKey = `fw_${effectiveOs}_${idx}`;
            return (
              <div
                key={cmdKey}
                className="ab-card-flush p-3 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium flex items-center gap-1.5" style={{ color: 'var(--text-secondary)' }}>
                    <Terminal className="w-3 h-3 shrink-0" aria-hidden="true" />
                    <span>{entry.label}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopy(cmdKey, entry.command, 'firewall command')}
                    className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
                  >
                    {copiedKey === cmdKey ? (
                      <Check className="w-3 h-3" style={{ color: 'var(--status-success-text)' }} aria-hidden="true" />
                    ) : (
                      <Copy className="w-3 h-3" aria-hidden="true" />
                    )}
                    <span>{copiedKey === cmdKey ? t('common.copied') : t('common.copy')}</span>
                  </button>
                </div>
                <ScrollableRegion
                  as="pre"
                  role="region"
                  aria-label={t('troubleshooter.commandAria', { label: entry.label })}
                  className="text-[11px] font-mono p-2.5 rounded-lg overflow-x-auto select-all"
                  style={{
                    background: 'var(--surface-alt)',
                    color: 'var(--text-primary)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <code>{entry.command}</code>
                </ScrollableRegion>
              </div>
            );
          })}
        </m.div>
      </section>
      )}

      {/* Collapsible Recent Connection Logs */}
      <section
        aria-label={t('troubleshooter.recentLogsAria')}
        className="ab-card-flush p-3.5 mb-5 space-y-2.5"
      >
        <div className="flex items-center justify-between gap-2">
          <CompactButton
            {...getLogsTriggerProps()}
            variant="text"
            expandTouchTarget
            className="justify-start gap-1.5 text-start font-display text-xs font-bold transition-opacity hover:opacity-80"
            style={{ color: 'var(--text-primary)' }}
          >
            <Terminal className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />
            <span>{t('troubleshooter.recentLogs')}</span>
            {recentLogs.length > 0 && (
              <span
                className="text-[10px] font-mono px-1.5 py-0.5 rounded-full border"
                style={{
                  background: 'var(--surface-alt)',
                  color: 'var(--text-tertiary)',
                  borderColor: 'var(--border)',
                }}
              >
                {recentLogs.length}
              </span>
            )}
            {logsExpanded ? (
              <ChevronUp className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
            )}
          </CompactButton>

          <button
            type="button"
            onClick={() => void handleCopyLogs()}
            disabled={recentLogs.length === 0}
            className="ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] shrink-0"
          >
            {copiedKey === 'connection_logs' ? (
              <Check className="w-3 h-3" style={{ color: 'var(--status-success-text)' }} aria-hidden="true" />
            ) : (
              <Copy className="w-3 h-3" aria-hidden="true" />
            )}
            <span>{copiedKey === 'connection_logs' ? t('common.copied') : t('troubleshooter.copyLogs')}</span>
          </button>
        </div>

        {logsExpanded && (
          <div {...getLogsPanelProps()} className="space-y-2">
            {isHostSession && isLoadingAuditLogs && (
              <p className="text-[11px] font-mono flex items-center gap-1.5" style={{ color: 'var(--text-tertiary)' }}>
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                <span>{t('troubleshooter.loadingHostLogs')}</span>
              </p>
            )}

            {recentLogs.length > 0 ? (
              <ScrollableRegion
                as="div"
                role="region"
                aria-label={t('troubleshooter.recentLogsAria')}
                className="max-h-40 overflow-y-auto overflow-x-auto rounded-lg p-2.5 space-y-1 font-mono text-[11px] leading-relaxed"
                style={{
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                }}
              >
                {recentLogs.map((entry, idx) => {
                  const timeDate = new Date(entry.timestamp);
                  const timeStr = Number.isNaN(timeDate.getTime())
                    ? entry.timestamp
                    : `${String(timeDate.getHours()).padStart(2, '0')}:${String(timeDate.getMinutes()).padStart(2, '0')}:${String(timeDate.getSeconds()).padStart(2, '0')}.${String(timeDate.getMilliseconds()).padStart(3, '0')}`;
                  const levelColor =
                    entry.level === 'error'
                      ? 'var(--status-danger-text)'
                      : entry.level === 'warn'
                        ? 'var(--status-warning-text)'
                        : 'var(--status-success-text)';
                  return (
                    <p key={`${entry.source}_${idx}_${entry.timestamp}`} className="whitespace-nowrap">
                      <span style={{ color: 'var(--text-tertiary)' }}>[{timeStr}]</span>{' '}
                      <span className="font-semibold" style={{ color: levelColor }}>
                        {entry.level.toUpperCase()}
                      </span>{' '}
                      <span style={{ color: 'var(--text-primary)' }}>{entry.message}</span>
                      {entry.detail && (
                        <span style={{ color: 'var(--text-secondary)' }}> - {entry.detail}</span>
                      )}
                    </p>
                  );
                })}
              </ScrollableRegion>
            ) : (
              <p className="text-[11px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
                {t('troubleshooter.noLogs')}
              </p>
            )}

            {isHostSession && auditLogsUnavailable && !isLoadingAuditLogs && (
              <p className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                {t('troubleshooter.hostLogsUnavailable')}
              </p>
            )}
          </div>
        )}
      </section>
    </AccessibleModal>
  );
};
