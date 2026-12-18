import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Cable,
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  Network,
  Radio,
  RefreshCw,
  Shield,
  Terminal,
  WifiOff,
  X,
  XCircle,
} from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { useTabList } from '../hooks/useTabList';
import { ScrollableRegion } from './ScrollableRegion';
import type { ConnectionState, DisconnectInfo, ServerInfo } from '../hooks/useWebSocket';
import type { OnTheGoTab } from './OnTheGoModal';
import {
  buildFallbackFirewallCommands,
  createInitialProbes,
  runNetworkDiagnostics,
  type DiagnosticProbeResult,
  type DiagnosticsInterface,
  type FirewallOsKey,
  type ServerDiagnosticsPayload,
} from '../utils/networkDiagnostics';
import { copyToClipboard } from '../utils/clipboard';
import { useAnnouncer } from '../hooks/useAnnouncer';

interface NetworkTroubleshooterModalProps {
  isOpen: boolean;
  onClose: () => void;
  isConnected: boolean;
  connectionState: ConnectionState;
  lastCloseEvent: DisconnectInfo | null;
  serverInfo: ServerInfo | null;
  onReconnect: () => void;
  onOpenOnTheGo: (tab: OnTheGoTab) => void;
  showToast?: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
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
  isConnected,
  connectionState,
  lastCloseEvent,
  serverInfo,
  onReconnect,
  onOpenOnTheGo,
  showToast,
}) => {
  const titleId = useId();
  const { announcePolite } = useAnnouncer();
  const [probes, setProbes] = useState<DiagnosticProbeResult[]>(() => createInitialProbes());
  const [serverDiag, setServerDiag] = useState<ServerDiagnosticsPayload | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [durationMs, setDurationMs] = useState<number | null>(null);
  const [runNonce, setRunNonce] = useState(0);
  const [selectedOs, setSelectedOs] = useState<FirewallOsKey>(() => inferDefaultOs(serverInfo));
  const [hasUserPickedOs, setHasUserPickedOs] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const latestStateRef = useRef({ isConnected, connectionState, lastCloseEvent });
  useEffect(() => {
    latestStateRef.current = { isConnected, connectionState, lastCloseEvent };
  }, [isConnected, connectionState, lastCloseEvent]);

  useEffect(() => {
    if (!isOpen) return;

    const controller = new AbortController();
    let cancelled = false;

    const startTimer = window.setTimeout(() => {
      if (cancelled || controller.signal.aborted) return;
      setIsRunning(true);
      setDurationMs(null);
      setProbes(createInitialProbes());
      announcePolite('Running network diagnostics');

      const { isConnected: curConnected, connectionState: curState, lastCloseEvent: curClose } = latestStateRef.current;
      void runNetworkDiagnostics({
        isConnected: curConnected,
        connectionState: curState,
        lastCloseEvent: curClose,
        signal: controller.signal,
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
        setIsRunning(false);

        const failedCount = result.probes.filter((p) => p.status === 'fail').length;
        const warnCount = result.probes.filter((p) => p.status === 'warn').length;
        const outcome =
          failedCount > 0 ? 'Issues Detected' : warnCount > 0 ? 'Attention Needed' : 'All Checks Passed';
        const counts: string[] = [];
        if (failedCount > 0) counts.push(`${failedCount} failed`);
        if (warnCount > 0) counts.push(`${warnCount} ${warnCount === 1 ? 'warning' : 'warnings'}`);
        const countSuffix = counts.length > 0 ? ` (${counts.join(', ')})` : '';
        const seconds = (result.durationMs / 1000).toFixed(2);
        announcePolite(`Network diagnostics complete: ${outcome}${countSuffix}. Completed in ${seconds}s.`);
      });
    }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
      controller.abort();
    };
  }, [isOpen, runNonce, announcePolite]);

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
    label: 'Host operating system',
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

  const hasFailedProbe = probes.some((p) => p.status === 'fail');
  const hasWarnProbe = probes.some((p) => p.status === 'warn');
  const httpFailed = probes.find((p) => p.id === 'http_info')?.status === 'fail';
  const isKicked = connectionState === 'kicked' || lastCloseEvent?.code === 4004;
  const isRoomFull = connectionState === 'room_full' || lastCloseEvent?.code === 4003;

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
        className="apple-press absolute top-4 right-4 w-8 h-8 rounded-full flex items-center justify-center transition-colors"
        style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
        aria-label="Close network diagnostics"
      >
        <X className="w-4 h-4" />
      </button>

      {/* Header */}
      <div className="flex items-start gap-3 pr-10 mb-5">
        <div
          className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
          style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
        >
          <Activity className="w-5 h-5" aria-hidden="true" />
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 id={titleId} className="font-display text-lg font-bold" style={{ color: 'var(--text-primary)' }}>
              Network Diagnostics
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
            Live probe of browser network, HTTP reachability, host interfaces, and WebSocket session.
            {durationMs !== null ? ` Completed in ${(durationMs / 1000).toFixed(2)}s.` : ''}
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
            <span>{isRunning ? 'Running checks...' : 'Re-run Diagnostics'}</span>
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
              <span>{isKicked ? 'Rejoin' : isRoomFull ? 'Retry' : 'Reconnect'}</span>
            </button>
          )}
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
      <section aria-label="Diagnostic checks" className="space-y-2 mb-5">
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
      </section>

      {/* Offline Fallback Guidance when HTTP is Unreachable */}
      {httpFailed && (
        <section
          aria-label="Offline troubleshooting guidance"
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
          <ul className="text-xs space-y-1.5 list-disc pl-4" style={{ color: 'var(--text-secondary)' }}>
            <li>Confirm AirBridge is running on the host computer and listening on port <span className="font-mono font-semibold" style={{ color: 'var(--text-primary)' }}>{activeHttpPort}</span>.</li>
            <li>Ensure both devices are connected to the same Wi-Fi network (guest Wi-Fi often blocks peer-to-peer traffic with AP isolation).</li>
            <li>Temporarily pause VPN clients (Tailscale, WireGuard, corporate VPN) that reroute local LAN traffic.</li>
            <li>Allow port <span className="font-mono font-semibold" style={{ color: 'var(--text-primary)' }}>{activeHttpPort}</span> in the host firewall using the command below, or switch to Hotspot / USB Cable mode.</li>
          </ul>
        </section>
      )}

      {/* Host Network Interfaces */}
      {interfaces.length > 0 && (
        <section aria-label="Host network interfaces" className="mb-5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-display text-xs font-bold flex items-center gap-1.5" style={{ color: 'var(--text-primary)' }}>
              <Network className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span>Active Host Interfaces ({interfaces.length})</span>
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
                    title={`Copy ${urlToCopy}`}
                  >
                    {copiedKey === copyId ? (
                      <Check className="w-3 h-3" style={{ color: 'var(--status-success-text)' }} aria-hidden="true" />
                    ) : (
                      <Copy className="w-3 h-3" aria-hidden="true" />
                    )}
                    <span>{copiedKey === copyId ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Copyable OS-Specific Firewall Commands */}
      <section aria-label="Host firewall commands" className="mb-5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-display text-xs font-bold flex items-center gap-1.5" style={{ color: 'var(--text-primary)' }}>
            <Shield className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} aria-hidden="true" />
            <span>Host Firewall Commands</span>
          </h3>

          <div
            className="inline-flex items-center p-0.5 rounded-lg border text-[11px]"
            style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
            {...getFirewallTabListProps()}
          >
            {FIREWALL_OS_TABS.map((osTab) => {
              const active = effectiveOs === osTab.id;
              return (
                <button
                  key={osTab.id}
                  {...getFirewallTabProps(osTab.id)}
                  className="px-2.5 py-1 rounded-md font-medium transition-colors"
                  style={
                    active
                      ? { background: 'var(--text-primary)', color: 'var(--surface)' }
                      : { color: 'var(--text-secondary)' }
                  }
                >
                  {osTab.label}
                </button>
              );
            })}
          </div>
        </div>

        <div {...getFirewallTabPanelProps()} className="space-y-2">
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
                    <span>{copiedKey === cmdKey ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
                <ScrollableRegion
                  as="pre"
                  role="region"
                  aria-label={`${entry.label} command`}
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
        </div>
      </section>

      {/* Fallback Connection Modes -> OnTheGoModal */}
      <section
        aria-label="Alternative connection modes"
        className="rounded-2xl p-4 border flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
      >
        <div className="min-w-0">
          <h3 className="font-display text-xs font-bold" style={{ color: 'var(--text-primary)' }}>
            Still blocked on office Wi-Fi?
          </h3>
          <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            Bypass router isolation using a direct phone Hotspot or USB-C tethering cable.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenOnTheGo('hotspot');
            }}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
          >
            <Radio className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Hotspot Mode</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenOnTheGo('usb');
            }}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
          >
            <Cable className="w-3.5 h-3.5" aria-hidden="true" />
            <span>USB Cable</span>
          </button>
        </div>
      </section>
    </AccessibleModal>
  );
};
