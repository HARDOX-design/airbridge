import { serverOrigin, serverUrl as buildServerUrl } from '../utils/serverUrl';
import React, { useState, useEffect, useCallback, useId, useMemo, useReducer, useRef } from 'react';
import { useReducedMotion } from 'framer-motion';
import { X, ShieldCheck } from 'lucide-react';
import { copyToClipboard } from '../utils/clipboard';
import { getAuthHeaders } from '../utils/device';
import { appendJoinTicket, mintJoinTicket } from '../utils/pairing';
import type { RoomSettings } from '../hooks/useWebSocket';
import { AccessibleModal } from './AccessibleModal';
import { ConfirmModal } from './ConfirmModal';
import { SlidingIndicator } from './SlidingIndicator';
import { SecurityTabPanel } from './SecurityTabPanel';
import { NetworkTabPanel } from './NetworkTabPanel';
import { SystemAboutTabPanel } from './SystemAboutTabPanel';
import { useTranslation } from '../i18n';
import { useTabList } from '../hooks/useTabList';
import { useStatusAnnouncement } from '../hooks/useStatusAnnouncement';
import {
  BYTES_PER_MB,
  evaluateAdapterPreview,
  flushPendingInterfacePattern,
  formatTransferSpeedMBs,
  isNetworkDraftDirty,
  isPortRestartRequired,
  isValidInterfacePattern,
  parseCustomTransferSpeedMBs,
  resolveTransferSpeedPreset,
  validateNetworkSettingsDraft,
  type InterfaceFilterMode,
  type NetworkAdapterEntry,
  type NetworkDraftSnapshot,
  type NetworkRuntimeInfo,
  type TransferSpeedPresetId,
} from '../utils/networkInterfaceFilter';
import {
  probeTargetOriginReachable,
  resolveRestartTarget,
} from '../utils/serverLifecycleTransition';
import {
  createInitialSecurityAuditState,
  getAuditLogViewState,
  isAbortError,
  securityAuditReducer,
  toggleExpandedAuditId,
} from '../utils/securityAuditHelpers';
import {
  formatLastCheckedLabel,
  formatVersionTag,
  getSafeReleaseNotesUrl,
  getUpdateStatusSummary,
  type UpdateStatusInfo,
} from '../utils/updateStatus';

type HostSettingsTabId = 'security' | 'network' | 'system';
const HOST_SETTINGS_TABS: readonly HostSettingsTabId[] = ['security', 'network', 'system'];

type PendingDiscardAction =
  | { type: 'close' }
  | { type: 'tab'; tab: HostSettingsTabId };

interface OfficeSecuritySettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  officeSecurityEnabled: boolean;
  officePin: string;
  serverUrl?: string;
  serverInfo?: any;
  roomSettings?: RoomSettings;
  onUpdateRoomSettings?: (patch: Partial<RoomSettings>) => Promise<boolean>;
  onUpdateVaultDestination?: (destination: string) => Promise<{ ok: boolean; downloadsDir?: string; error?: string }>;
  onConfigureSecurity: (enabled: boolean, pin?: string, requireApproval?: boolean) => Promise<boolean>;
  onApproveDevice?: (deviceId: string, approved: boolean) => Promise<boolean>;
  onServerStopped?: () => void;
  showToast: (msg: string) => void;
}

export const OfficeSecuritySettingsModal: React.FC<OfficeSecuritySettingsModalProps> = ({
  isOpen,
  onClose,
  officeSecurityEnabled,
  officePin,
  serverUrl = '',
  serverInfo,
  roomSettings,
  onUpdateRoomSettings,
  onUpdateVaultDestination,
  onConfigureSecurity,
  onApproveDevice,
  onServerStopped,
  showToast,
}) => {
  const { t, locale } = useTranslation();
  const titleId = useId();
  const shouldReduceMotion = Boolean(useReducedMotion());
  const [copiedPin, setCopiedPin] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedFingerprint, setCopiedFingerprint] = useState(false);
  const copiedFingerprintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const auditAbortRef = useRef<AbortController | null>(null);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [isGeneratingPin, setIsGeneratingPin] = useState(false);
  const [customPin, setCustomPin] = useState(officePin || '');
  const [customLimit, setCustomLimit] = useState<string>(String(roomSettings?.maxParticipants || 0));
  const [defaultFolderInput, setDefaultFolderInput] = useState<string>(serverInfo?.downloadsDir || '~/Downloads/AirBridge');
  const [isSavingDefaultFolder, setIsSavingDefaultFolder] = useState(false);
  const [defaultFolderError, setDefaultFolderError] = useState('');
  const [auditState, dispatchAudit] = useReducer(
    securityAuditReducer,
    Boolean(isOpen && serverInfo?.isHost),
    createInitialSecurityAuditState
  );
  const [expandedAuditIds, setExpandedAuditIds] = useState<Set<string>>(() => new Set());

  // Host Settings tab state (Security & Room, Network, System & About)
  const [activeHostTab, setActiveHostTab] = useState<HostSettingsTabId>('security');
  const [pendingDiscardAction, setPendingDiscardAction] = useState<PendingDiscardAction | null>(null);
  const [netHttpPort, setNetHttpPort] = useState<string>(String(serverInfo?.port || 5050));
  const [netHttpsEnabled, setNetHttpsEnabled] = useState<boolean>(
    Boolean(typeof serverInfo?.httpsPort === 'number' ? serverInfo.httpsPort : null)
  );
  const [netHttpsPort, setNetHttpsPort] = useState<string>(String(serverInfo?.httpsPort || 5443));
  const [netFilterMode, setNetFilterMode] = useState<InterfaceFilterMode>('none');
  const [netPatterns, setNetPatterns] = useState<string[]>([]);
  const [netPatternInput, setNetPatternInput] = useState<string>('');
  const [netSpeedPreset, setNetSpeedPreset] = useState<TransferSpeedPresetId>('unlimited');
  const [netCustomSpeedMBs, setNetCustomSpeedMBs] = useState<string>('');
  const [netSavedSnapshot, setNetSavedSnapshot] = useState<NetworkDraftSnapshot | null>(null);
  const customSpeedInputRef = useRef<HTMLInputElement | null>(null);
  const [netActiveRuntime, setNetActiveRuntime] = useState<NetworkRuntimeInfo | null>(() => {
    if (!serverInfo?.port) return null;
    const httpsPort = typeof serverInfo.httpsPort === 'number' ? serverInfo.httpsPort : null;
    return {
      httpPort: Number(serverInfo.port) || 5050,
      httpsPort,
      httpsEnabled: Boolean(httpsPort),
    };
  });
  const [netSavedRestartRequired, setNetSavedRestartRequired] = useState<boolean>(false);
  const [netAdapters, setNetAdapters] = useState<NetworkAdapterEntry[]>(() => (
    Array.isArray(serverInfo?.allIps) ? serverInfo.allIps : []
  ));
  const [netError, setNetError] = useState<string>('');
  const [systemError, setSystemError] = useState<string>('');
  const [netLoadFailed, setNetLoadFailed] = useState<boolean>(false);
  const [isSavingNetwork, setIsSavingNetwork] = useState<boolean>(false);
  const [isRestartingServer, setIsRestartingServer] = useState<boolean>(false);
  const [isStoppingServer, setIsStoppingServer] = useState<boolean>(false);
  const [confirmingStop, setConfirmingStop] = useState<boolean>(false);
  const [autostartEnabled, setAutostartEnabled] = useState<boolean>(false);
  const [autostartSupported, setAutostartSupported] = useState<boolean>(true);
  const [autostartLoading, setAutostartLoading] = useState<boolean>(false);
  const [isTogglingAutostart, setIsTogglingAutostart] = useState<boolean>(false);
  const [loadingNetwork, setLoadingNetwork] = useState<boolean>(() => Boolean(isOpen && serverInfo?.isHost));
  const [refreshingAdapters, setRefreshingAdapters] = useState<boolean>(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatusInfo | null>(null);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState<boolean>(false);
  const [updateCheckError, setUpdateCheckError] = useState<string>('');
  const networkAbortRef = useRef<AbortController | null>(null);
  const networkRequestIdRef = useRef<number>(0);
  const updateStatusAbortRef = useRef<AbortController | null>(null);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const isHost = Boolean(serverInfo?.isHost);
  const effectiveHostTab: HostSettingsTabId = isHost ? activeHostTab : 'security';

  const networkInputsDisabled = loadingNetwork || netLoadFailed;

  const resolveDraftTransferRateLimitBytes = useCallback((): number => {
    if (netSpeedPreset === 'unlimited') return 0;
    if (netSpeedPreset === '2' || netSpeedPreset === '10' || netSpeedPreset === '25') {
      return Number(netSpeedPreset) * BYTES_PER_MB;
    }
    const parsed = parseCustomTransferSpeedMBs(netCustomSpeedMBs);
    return parsed === null ? -1 : parsed;
  }, [netCustomSpeedMBs, netSpeedPreset]);

  const isNetworkDirty = useMemo(() => {
    if (!isHost || networkInputsDisabled) return false;
    return isNetworkDraftDirty(
      {
        httpPort: netHttpPort,
        httpsEnabled: netHttpsEnabled,
        httpsPort: netHttpsPort,
        interfaceFilterMode: netFilterMode,
        interfacePatterns: netPatterns,
        transferRateLimitBytesPerSec: resolveDraftTransferRateLimitBytes(),
        pendingPatternInput: netPatternInput,
      },
      netSavedSnapshot
    );
  }, [
    isHost,
    netFilterMode,
    netHttpPort,
    netHttpsEnabled,
    netHttpsPort,
    netPatternInput,
    netPatterns,
    netSavedSnapshot,
    networkInputsDisabled,
    resolveDraftTransferRateLimitBytes,
  ]);

  const handleResetNetworkDraft = useCallback(() => {
    if (!netSavedSnapshot) return;
    setNetHttpPort(netSavedSnapshot.httpPort);
    setNetHttpsEnabled(netSavedSnapshot.httpsEnabled);
    setNetHttpsPort(netSavedSnapshot.httpsPort);
    setNetFilterMode(netSavedSnapshot.interfaceFilterMode);
    setNetPatterns([...netSavedSnapshot.interfacePatterns]);
    setNetPatternInput('');
    setNetSpeedPreset(resolveTransferSpeedPreset(netSavedSnapshot.transferRateLimitBytesPerSec));
    setNetCustomSpeedMBs(formatTransferSpeedMBs(netSavedSnapshot.transferRateLimitBytesPerSec));
    setNetError('');
  }, [netSavedSnapshot]);

  const handleSelectHostTab = useCallback(
    (nextTab: HostSettingsTabId) => {
      if (nextTab === effectiveHostTab) return;
      if (isHost && effectiveHostTab === 'network' && isNetworkDirty) {
        setPendingDiscardAction({ type: 'tab', tab: nextTab });
        return;
      }
      setActiveHostTab(nextTab);
    },
    [effectiveHostTab, isHost, isNetworkDirty]
  );

  const handleRequestClose = useCallback(() => {
    if (isHost && effectiveHostTab === 'network' && isNetworkDirty) {
      setPendingDiscardAction({ type: 'close' });
      return;
    }
    onClose();
  }, [effectiveHostTab, isHost, isNetworkDirty, onClose]);

  const handleConfirmDiscard = useCallback(() => {
    const action = pendingDiscardAction;
    handleResetNetworkDraft();
    setPendingDiscardAction(null);
    if (!action) return;
    if (action.type === 'close') {
      onClose();
    } else {
      setActiveHostTab(action.tab);
    }
  }, [handleResetNetworkDraft, onClose, pendingDiscardAction]);

  const {
    getTabListProps: getHostTabListProps,
    getTabProps: getHostTabProps,
    getTabPanelProps: getHostTabPanelProps,
  } = useTabList<HostSettingsTabId>({
    tabs: HOST_SETTINGS_TABS,
    activeTab: effectiveHostTab,
    onChange: handleSelectHostTab,
    labelKey: 'hostSettings.tabsLabel',
    panelMode: 'per-tab',
  });

  const currentDownloadsDir = serverInfo?.downloadsDir || '~/Downloads/AirBridge';
  const [prevDownloadsDir, setPrevDownloadsDir] = useState(currentDownloadsDir);
  if (currentDownloadsDir !== prevDownloadsDir) {
    setPrevDownloadsDir(currentDownloadsDir);
    setDefaultFolderInput(currentDownloadsDir);
    setDefaultFolderError('');
  }

  const requireReceiveReview = Boolean(roomSettings?.requireReceiveReview);
  const [localRequireReceiveReview, setLocalRequireReceiveReview] = useState(requireReceiveReview);
  const [prevRequireReceiveReview, setPrevRequireReceiveReview] = useState(requireReceiveReview);
  if (requireReceiveReview !== prevRequireReceiveReview) {
    setPrevRequireReceiveReview(requireReceiveReview);
    setLocalRequireReceiveReview(requireReceiveReview);
  }

  useEffect(() => {
    return () => {
      if (copiedFingerprintTimerRef.current) {
        clearTimeout(copiedFingerprintTimerRef.current);
        copiedFingerprintTimerRef.current = null;
      }
      auditAbortRef.current?.abort();
      auditAbortRef.current = null;
    };
  }, []);

  const fetchAuditEvents = useCallback(async () => {
    if (!isHost) return;
    auditAbortRef.current?.abort();
    const controller = new AbortController();
    auditAbortRef.current = controller;
    dispatchAudit({ type: 'FETCH_START' });
    try {
      const res = await fetch(buildServerUrl('/api/office/security-audit?limit=15'), {
        headers: getAuthHeaders(),
        signal: controller.signal,
      });
      if (!res.ok) {
        dispatchAudit({ type: 'FETCH_ERROR', error: t('officeSecurity.auditLoadFailed') });
        return;
      }
      const data = await res.json().catch(() => null);
      if (Array.isArray(data?.events)) {
        dispatchAudit({ type: 'FETCH_SUCCESS', events: data.events });
      } else {
        dispatchAudit({ type: 'FETCH_ERROR', error: t('officeSecurity.auditLoadFailed') });
      }
    } catch (err) {
      if (isAbortError(err)) return;
      dispatchAudit({ type: 'FETCH_ERROR', error: t('officeSecurity.auditLoadFailed') });
    } finally {
      if (auditAbortRef.current === controller) {
        auditAbortRef.current = null;
      }
    }
  }, [isHost, t]);

  const maxParticipantsStr = String(roomSettings?.maxParticipants || 0);
  const [prevMaxParticipantsStr, setPrevMaxParticipantsStr] = useState(maxParticipantsStr);
  if (maxParticipantsStr !== prevMaxParticipantsStr) {
    setPrevMaxParticipantsStr(maxParticipantsStr);
    setCustomLimit(maxParticipantsStr);
  }

  const shouldLoadAudit = isOpen && isHost;
  const [prevShouldLoadAudit, setPrevShouldLoadAudit] = useState(shouldLoadAudit);
  if (shouldLoadAudit !== prevShouldLoadAudit) {
    setPrevShouldLoadAudit(shouldLoadAudit);
    if (shouldLoadAudit) {
      dispatchAudit({ type: 'FETCH_START' });
      setLoadingNetwork(true);
      setAutostartLoading(true);
      setConfirmingStop(false);
      setNetLoadFailed(false);
      setNetError('');
      setSystemError('');
      setPendingDiscardAction(null);
      setUpdateCheckError('');
      setRefreshingAdapters(false);
    } else {
      setLoadingNetwork(false);
      setAutostartLoading(false);
      setConfirmingStop(false);
      setPendingDiscardAction(null);
      setUpdateCheckError('');
      setRefreshingAdapters(false);
    }
  }

  useEffect(() => {
    if (!shouldLoadAudit) return;
    let cancelled = false;
    const controller = new AbortController();
    fetch(buildServerUrl('/api/office/security-audit?limit=15'), {
      headers: getAuthHeaders(),
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          if (!cancelled) {
            dispatchAudit({ type: 'FETCH_ERROR', error: tRef.current('officeSecurity.auditLoadFailed') });
          }
          return;
        }
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        if (Array.isArray(data?.events)) {
          dispatchAudit({ type: 'FETCH_SUCCESS', events: data.events });
        } else {
          dispatchAudit({ type: 'FETCH_ERROR', error: tRef.current('officeSecurity.auditLoadFailed') });
        }
      })
      .catch((err) => {
        if (cancelled || isAbortError(err)) return;
        dispatchAudit({ type: 'FETCH_ERROR', error: tRef.current('officeSecurity.auditLoadFailed') });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [shouldLoadAudit]);

  const executeNetworkSettingsFetch = useCallback(async (adaptersOnly: boolean) => {
    if (!isHost) return;
    networkAbortRef.current?.abort();
    const controller = new AbortController();
    networkAbortRef.current = controller;
    const requestId = ++networkRequestIdRef.current;

    try {
      if (!adaptersOnly) {
        fetch(buildServerUrl('/api/network-settings/autostart'), {
          headers: getAuthHeaders(),
          signal: controller.signal,
        })
          .then(async (autoRes) => {
            if (controller.signal.aborted || networkRequestIdRef.current !== requestId) return;
            const autoData = await autoRes.json().catch(() => null);
            if (autoRes.ok && autoData && typeof autoData === 'object') {
              setAutostartEnabled(Boolean(autoData.enabled));
              setAutostartSupported(autoData.supported !== false);
            }
          })
          .catch(() => {})
          .finally(() => {
            if (networkRequestIdRef.current === requestId) {
              setAutostartLoading(false);
            }
          });
      }

      const res = await fetch(buildServerUrl('/api/network-settings'), {
        headers: getAuthHeaders(),
        signal: controller.signal,
      });
      if (controller.signal.aborted || networkRequestIdRef.current !== requestId) return;

      const data = await res.json().catch(() => null);
      if (controller.signal.aborted || networkRequestIdRef.current !== requestId) return;

      if (!res.ok) {
        if (!adaptersOnly) setNetLoadFailed(true);
        const serverError = data && typeof data === 'object' && typeof data.error === 'string' ? data.error : '';
        setNetError(serverError || tRef.current('networkSettings.loadError'));
        return;
      }

      if (!data || typeof data !== 'object') {
        if (!adaptersOnly) setNetLoadFailed(true);
        setNetError(tRef.current('networkSettings.loadError'));
        return;
      }

      if (!adaptersOnly) {
        const ns = data.networkSettings;
        if (ns && typeof ns === 'object') {
          const nextHttpPort = typeof ns.httpPort === 'number' ? String(ns.httpPort) : '5050';
          const nextHttpsEnabled = typeof ns.httpsEnabled === 'boolean' ? ns.httpsEnabled : false;
          const nextHttpsPort = typeof ns.httpsPort === 'number' ? String(ns.httpsPort) : '5443';
          const nextFilterMode: InterfaceFilterMode =
            ns.interfaceFilterMode === 'none' ||
            ns.interfaceFilterMode === 'allowlist' ||
            ns.interfaceFilterMode === 'blocklist'
              ? ns.interfaceFilterMode
              : 'none';
          const nextPatterns = Array.isArray(ns.interfacePatterns)
            ? ns.interfacePatterns.filter((p: unknown): p is string => typeof p === 'string')
            : [];
          const nextRateLimit =
            typeof ns.transferRateLimitBytesPerSec === 'number'
              ? ns.transferRateLimitBytesPerSec
              : 0;

          if (typeof ns.httpPort === 'number') setNetHttpPort(nextHttpPort);
          if (typeof ns.httpsEnabled === 'boolean') setNetHttpsEnabled(nextHttpsEnabled);
          if (typeof ns.httpsPort === 'number') setNetHttpsPort(nextHttpsPort);
          if (
            ns.interfaceFilterMode === 'none' ||
            ns.interfaceFilterMode === 'allowlist' ||
            ns.interfaceFilterMode === 'blocklist'
          ) {
            setNetFilterMode(nextFilterMode);
          }
          if (Array.isArray(ns.interfacePatterns)) {
            setNetPatterns(nextPatterns);
          }
          setNetPatternInput('');
          setNetSpeedPreset(resolveTransferSpeedPreset(nextRateLimit));
          setNetCustomSpeedMBs(formatTransferSpeedMBs(nextRateLimit));
          setNetSavedSnapshot({
            httpPort: nextHttpPort,
            httpsEnabled: nextHttpsEnabled,
            httpsPort: nextHttpsPort,
            interfaceFilterMode: nextFilterMode,
            interfacePatterns: [...nextPatterns],
            transferRateLimitBytesPerSec: nextRateLimit,
          });
        }
        if (typeof data.restartRequired === 'boolean') {
          setNetSavedRestartRequired(data.restartRequired);
        }
        setNetLoadFailed(false);
        setNetError('');
      }

      if (data.activeRuntime && typeof data.activeRuntime === 'object') {
        setNetActiveRuntime({
          httpPort: Number(data.activeRuntime.httpPort) || 5050,
          httpsPort: typeof data.activeRuntime.httpsPort === 'number' ? data.activeRuntime.httpsPort : null,
          httpsEnabled: Boolean(data.activeRuntime.httpsEnabled),
        });
      }
      if (Array.isArray(data.preview?.allIps)) {
        setNetAdapters(data.preview.allIps);
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        networkRequestIdRef.current !== requestId
      ) {
        return;
      }
      if (!adaptersOnly) setNetLoadFailed(true);
      setNetError(tRef.current('networkSettings.loadFailed'));
    } finally {
      if (networkRequestIdRef.current === requestId) {
        if (networkAbortRef.current === controller) {
          networkAbortRef.current = null;
        }
        if (adaptersOnly) {
          setRefreshingAdapters(false);
        } else {
          setLoadingNetwork(false);
        }
      }
    }
  }, [isHost]);

  const fetchNetworkSettings = useCallback(async (options?: { adaptersOnly?: boolean }) => {
    if (!isHost) return;
    const adaptersOnly = Boolean(options?.adaptersOnly);
    if (adaptersOnly) {
      setRefreshingAdapters(true);
    } else {
      setLoadingNetwork(true);
      setNetLoadFailed(false);
      setNetError('');
    }
    await executeNetworkSettingsFetch(adaptersOnly);
  }, [executeNetworkSettingsFetch, isHost]);

  // Fetch persisted network settings & live adapter list for host users when modal opens
  useEffect(() => {
    if (!shouldLoadAudit) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void executeNetworkSettingsFetch(false);
      }
    });
    return () => {
      cancelled = true;
      networkRequestIdRef.current += 1;
      networkAbortRef.current?.abort();
      networkAbortRef.current = null;
    };
  }, [shouldLoadAudit, executeNetworkSettingsFetch]);

  // Fetch installed version and update status when modal opens (both host and non-host)
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const controller = new AbortController();
    updateStatusAbortRef.current = controller;
    fetch(buildServerUrl('/api/update/status'), {
      headers: getAuthHeaders(),
      signal: controller.signal,
    })
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          if (isHost) {
            setUpdateCheckError(tRef.current('aboutUpdates.checkFailed'));
          }
          return;
        }
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        if (data && typeof data === 'object') {
          setUpdateStatus(data as UpdateStatusInfo);
          setUpdateCheckError('');
        } else if (isHost) {
          setUpdateCheckError(tRef.current('aboutUpdates.checkFailed'));
        }
      })
      .catch((err) => {
        if (cancelled || isAbortError(err)) return;
        if (isHost) {
          setUpdateCheckError(tRef.current('aboutUpdates.checkFailed'));
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
      if (updateStatusAbortRef.current === controller) {
        updateStatusAbortRef.current = null;
      }
    };
  }, [isOpen, isHost]);

  const handleCheckForUpdates = useCallback(async () => {
    if (!isHost || isCheckingUpdates) return;
    setIsCheckingUpdates(true);
    setUpdateCheckError('');
    try {
      const res = await fetch(buildServerUrl('/api/update/check'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAuthHeaders(),
        },
        body: '{}',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const serverError =
          data && typeof data === 'object' && typeof data.error === 'string'
            ? data.error
            : '';
        setUpdateCheckError(serverError || tRef.current('aboutUpdates.checkFailed'));
        return;
      }
      if (data && typeof data === 'object') {
        setUpdateStatus(data as UpdateStatusInfo);
      }
    } catch {
      setUpdateCheckError(tRef.current('aboutUpdates.checkFailed'));
    } finally {
      setIsCheckingUpdates(false);
    }
  }, [isHost, isCheckingUpdates]);

  const installedVersionTag = formatVersionTag(updateStatus?.currentVersion);
  const readyVersionTag = formatVersionTag(
    updateStatus?.downloadedVersion || updateStatus?.latestVersion
  );
  const releaseNotesUrl = getSafeReleaseNotesUrl(updateStatus);
  const updateStatusBusy =
    isCheckingUpdates ||
    updateStatus?.status === 'checking' ||
    updateStatus?.status === 'downloading';
  const updateStatusSummary = getUpdateStatusSummary(updateStatus, isCheckingUpdates, t);
  const lastCheckedLabel = formatLastCheckedLabel(updateStatus?.checkedAt, locale, t);
  const isUpdateReady = updateStatus?.status === 'ready';

  const serverAllIps = serverInfo?.allIps;
  const effectiveAdapters = useMemo<NetworkAdapterEntry[]>(() => {
    if (netAdapters.length > 0) return netAdapters;
    return Array.isArray(serverAllIps) ? serverAllIps : [];
  }, [netAdapters, serverAllIps]);

  const adapterPreview = useMemo(
    () => evaluateAdapterPreview(effectiveAdapters, netFilterMode, netPatterns),
    [effectiveAdapters, netFilterMode, netPatterns]
  );

  const parsedPendingHttp = Number(netHttpPort.trim());
  const parsedPendingHttps = Number(netHttpsPort.trim());
  const draftDiffersFromRuntime = useMemo(() => {
    if (!Number.isInteger(parsedPendingHttp) || !Number.isInteger(parsedPendingHttps)) {
      return netSavedRestartRequired;
    }
    return isPortRestartRequired(
      {
        httpPort: parsedPendingHttp,
        httpsEnabled: netHttpsEnabled,
        httpsPort: parsedPendingHttps,
      },
      netActiveRuntime
    );
  }, [netActiveRuntime, netHttpsEnabled, netSavedRestartRequired, parsedPendingHttp, parsedPendingHttps]);

  const showRestartBanner = netSavedRestartRequired || draftDiffersFromRuntime;

  const handleAddPattern = () => {
    if (networkInputsDisabled) return;
    const trimmed = netPatternInput.trim();
    if (!trimmed) return;
    if (!isValidInterfacePattern(trimmed)) {
      setNetError(t('networkSettings.invalidPatternHint'));
      return;
    }
    const lower = trimmed.toLowerCase();
    if (netPatterns.some((p) => p.toLowerCase() === lower)) {
      setNetPatternInput('');
      setNetError('');
      return;
    }
    setNetPatterns((prev) => [...prev, trimmed]);
    setNetPatternInput('');
    setNetError('');
  };

  const handleRemovePattern = (patternToRemove: string) => {
    if (networkInputsDisabled) return;
    setNetPatterns((prev) => prev.filter((p) => p !== patternToRemove));
    if (netError) setNetError('');
  };

  const flushPendingPatternInput = (): { ok: true; patterns: string[] } | { ok: false; error: string } => {
    const result = flushPendingInterfacePattern(netPatterns, netPatternInput, t);
    if (!result.ok) {
      return result;
    }
    if (result.flushed) {
      setNetPatterns(result.patterns);
      setNetPatternInput('');
    }
    return { ok: true, patterns: result.patterns };
  };

  const handleSelectSpeedPreset = (preset: TransferSpeedPresetId) => {
    setNetSpeedPreset(preset);
    if (preset === 'unlimited') {
      setNetCustomSpeedMBs('');
    } else if (preset === '2' || preset === '10' || preset === '25') {
      setNetCustomSpeedMBs(preset);
    } else if (preset === 'custom') {
      if (!netCustomSpeedMBs.trim() || parseCustomTransferSpeedMBs(netCustomSpeedMBs) === 0) {
        setNetCustomSpeedMBs('10');
      }
      requestAnimationFrame(() => {
        customSpeedInputRef.current?.focus();
      });
    }
    if (netError) setNetError('');
  };

  const handleCustomSpeedChange = (raw: string) => {
    const sanitized = raw
      .replace(/[^0-9.]/g, '')
      .replace(/(\..*)\./g, '$1')
      .slice(0, 8);
    setNetCustomSpeedMBs(sanitized);
    if (!sanitized) {
      setNetSpeedPreset('unlimited');
    } else {
      const parsed = parseCustomTransferSpeedMBs(sanitized);
      if (parsed === 0) {
        setNetSpeedPreset('unlimited');
      } else if (parsed !== null) {
        setNetSpeedPreset(resolveTransferSpeedPreset(parsed));
      } else {
        setNetSpeedPreset('custom');
      }
    }
    if (netError) setNetError('');
  };

  const handleSaveNetworkSettings = async () => {
    if (isSavingNetwork || loadingNetwork || netLoadFailed) return;
    const flushed = flushPendingPatternInput();
    if (!flushed.ok) {
      setNetError(flushed.error);
      return;
    }

    const validation = validateNetworkSettingsDraft(
      {
        httpPort: netHttpPort,
        httpsEnabled: netHttpsEnabled,
        httpsPort: netHttpsPort,
        interfaceFilterMode: netFilterMode,
        interfacePatterns: flushed.patterns,
        transferRateLimitBytesPerSec: resolveDraftTransferRateLimitBytes(),
      },
      t
    );
    if (!validation.ok) {
      setNetError(validation.error);
      return;
    }

    setIsSavingNetwork(true);
    setNetError('');
    try {
      const res = await fetch(buildServerUrl('/api/network-settings'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAuthHeaders(),
        },
        body: JSON.stringify(validation.settings),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setNetError(data?.error || t('networkSettings.saveError'));
        return;
      }
      const savedSettings = data?.networkSettings ?? validation.settings;
      const savedHttpPort = String(savedSettings.httpPort);
      const savedHttpsEnabled = Boolean(savedSettings.httpsEnabled);
      const savedHttpsPort = String(savedSettings.httpsPort);
      const savedFilterMode: InterfaceFilterMode = savedSettings.interfaceFilterMode;
      const savedPatterns: string[] = Array.isArray(savedSettings.interfacePatterns)
        ? savedSettings.interfacePatterns
        : [];
      const savedRateLimit =
        typeof savedSettings.transferRateLimitBytesPerSec === 'number'
          ? savedSettings.transferRateLimitBytesPerSec
          : validation.settings.transferRateLimitBytesPerSec;

      setNetHttpPort(savedHttpPort);
      setNetHttpsEnabled(savedHttpsEnabled);
      setNetHttpsPort(savedHttpsPort);
      setNetFilterMode(savedFilterMode);
      setNetPatterns(savedPatterns);
      setNetPatternInput('');
      setNetSpeedPreset(resolveTransferSpeedPreset(savedRateLimit));
      setNetCustomSpeedMBs(formatTransferSpeedMBs(savedRateLimit));
      setNetSavedSnapshot({
        httpPort: savedHttpPort,
        httpsEnabled: savedHttpsEnabled,
        httpsPort: savedHttpsPort,
        interfaceFilterMode: savedFilterMode,
        interfacePatterns: [...savedPatterns],
        transferRateLimitBytesPerSec: savedRateLimit,
      });

      if (data?.activeRuntime) {
        setNetActiveRuntime(data.activeRuntime);
      }
      if (typeof data?.restartRequired === 'boolean') {
        setNetSavedRestartRequired(data.restartRequired);
      }
      if (Array.isArray(data?.preview?.allIps)) {
        setNetAdapters(data.preview.allIps);
      }
      showToast(
        data?.restartRequired
          ? t('networkSettings.savedRestartRequired')
          : t('networkSettings.saved')
      );
      return true;
    } catch {
      setNetError(t('networkSettings.saveFailed'));
      return false;
    } finally {
      setIsSavingNetwork(false);
    }
  };

  const handleApplyAndRestart = async () => {
    if (isRestartingServer || isSavingNetwork || isStoppingServer || loadingNetwork || netLoadFailed) {
      return;
    }
    const flushed = flushPendingPatternInput();
    if (!flushed.ok) {
      setNetError(flushed.error);
      return;
    }

    const validation = validateNetworkSettingsDraft(
      {
        httpPort: netHttpPort,
        httpsEnabled: netHttpsEnabled,
        httpsPort: netHttpsPort,
        interfaceFilterMode: netFilterMode,
        interfacePatterns: flushed.patterns,
        transferRateLimitBytesPerSec: resolveDraftTransferRateLimitBytes(),
      },
      t
    );
    if (!validation.ok) {
      setNetError(validation.error);
      return;
    }

    setIsRestartingServer(true);
    setNetError('');
    try {
      const saveRes = await fetch(buildServerUrl('/api/network-settings'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAuthHeaders(),
        },
        body: JSON.stringify(validation.settings),
      });
      const saveData = await saveRes.json().catch(() => null);
      if (!saveRes.ok) {
        setNetError(saveData?.error || t('networkSettings.saveError'));
        return;
      }

      const restartRes = await fetch(buildServerUrl('/api/network-settings/restart'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAuthHeaders(),
        },
        body: '{}',
      });
      const restartData = await restartRes.json().catch(() => null);
      if (!restartRes.ok) {
        if (restartData?.activeRuntime) {
          setNetActiveRuntime(restartData.activeRuntime);
        }
        setNetError(restartData?.error || t('networkSettings.restartFailed'));
        return;
      }

      const isBoundSynchronously = Boolean(restartData?.bound);
      const targetRuntime =
        (isBoundSynchronously ? restartData?.activeRuntime : null) ||
        restartData?.targetRuntime || {
          httpPort: validation.settings.httpPort,
          httpsPort: validation.settings.httpsEnabled ? validation.settings.httpsPort : null,
          httpsEnabled: validation.settings.httpsEnabled,
        };

      if (typeof window !== 'undefined') {
        const resolved = resolveRestartTarget(window.location, targetRuntime);

        if (isBoundSynchronously) {
          showToast(
            t('networkSettings.restartRedirecting', {
              httpPort: resolved.httpPort,
            })
          );
          window.location.assign(resolved.targetUrl);
          return;
        }

        // Verified fallback probing for close-then-bind same-port transitions
        const reachable = await probeTargetOriginReachable(resolved.targetOrigin, {
          timeoutMs: 4500,
          intervalMs: 180,
          initialDelayMs: 180,
        });
        if (!reachable) {
          setNetError(t('networkSettings.restartUnreachable', { url: resolved.targetOrigin }));
          return;
        }

        showToast(
          t('networkSettings.restartRedirecting', {
            httpPort: resolved.httpPort,
          })
        );
        window.location.assign(resolved.targetUrl);
      }
    } catch {
      setNetError(t('networkSettings.restartFailed'));
    } finally {
      setIsRestartingServer(false);
    }
  };

  const handleToggleAutostart = async (nextEnabled: boolean) => {
    if (isTogglingAutostart || autostartLoading || !autostartSupported) return;
    setAutostartEnabled(nextEnabled);
    setIsTogglingAutostart(true);
    setSystemError('');
    try {
      const res = await fetch(buildServerUrl('/api/network-settings/autostart'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAuthHeaders(),
        },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setAutostartEnabled(!nextEnabled);
        setSystemError(data?.error || t('networkSettings.autostartUpdateFailed'));
        return;
      }
      const confirmed = typeof data?.enabled === 'boolean' ? data.enabled : nextEnabled;
      setAutostartEnabled(confirmed);
      showToast(
        confirmed
          ? t('networkSettings.autostartEnabled')
          : t('networkSettings.autostartDisabled')
      );
    } catch {
      setAutostartEnabled(!nextEnabled);
      setSystemError(t('networkSettings.autostartUpdateFailed'));
    } finally {
      setIsTogglingAutostart(false);
    }
  };

  const handleConfirmStopServer = async () => {
    if (isStoppingServer || isRestartingServer) return;
    setIsStoppingServer(true);
    setSystemError('');
    try {
      const res = await fetch(buildServerUrl('/api/network-settings/stop'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAuthHeaders(),
        },
        body: '{}',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setSystemError(data?.error || t('networkSettings.stopFailed'));
        setConfirmingStop(false);
        return;
      }
      setConfirmingStop(false);
      onServerStopped?.();
      showToast(t('networkSettings.serverStopped'));
      onClose();
    } catch {
      setSystemError(t('networkSettings.stopFailed'));
      setConfirmingStop(false);
    } finally {
      setIsStoppingServer(false);
    }
  };

  const requireApproval = Boolean(serverInfo?.officeSecurity?.requireApproval);

  // Instant optimistic state for zero-latency toggle animations
  const [localEnabled, setLocalEnabled] = useState(officeSecurityEnabled);
  const [localRequireApproval, setLocalRequireApproval] = useState(requireApproval);

  const [prevOfficeSecurityEnabled, setPrevOfficeSecurityEnabled] = useState(officeSecurityEnabled);
  if (officeSecurityEnabled !== prevOfficeSecurityEnabled) {
    setPrevOfficeSecurityEnabled(officeSecurityEnabled);
    setLocalEnabled(officeSecurityEnabled);
  }

  const [prevRequireApproval, setPrevRequireApproval] = useState(requireApproval);
  if (requireApproval !== prevRequireApproval) {
    setPrevRequireApproval(requireApproval);
    setLocalRequireApproval(requireApproval);
  }

  const [prevOfficePin, setPrevOfficePin] = useState(officePin);
  if (officePin !== prevOfficePin) {
    setPrevOfficePin(officePin);
    if (officePin) {
      setCustomPin(officePin);
    }
  }

  const baseJoinUrl = serverUrl
    ? serverUrl
    : typeof window !== 'undefined'
    ? serverOrigin()
    : '';

  const handleToggle = async () => {
    if (!isHost) return;
    const next = !localEnabled;
    setLocalEnabled(next); // Instant 0ms visual flip
    try {
      const pinToSet = officePin || customPin;
      const ok = await onConfigureSecurity(next, pinToSet, localRequireApproval);
      if (!ok) {
        setLocalEnabled(!next);
      }
    } catch {
      setLocalEnabled(!next);
      showToast(t('officeSecurity.toggleFailed'));
    }
  };

  const handleToggleRequireApproval = async () => {
    if (!isHost) return;
    const next = !localRequireApproval;
    setLocalRequireApproval(next); // Instant 0ms visual flip
    try {
      const pinToSet = officePin || customPin;
      const ok = await onConfigureSecurity(localEnabled, pinToSet, next);
      if (!ok) {
        setLocalRequireApproval(!next);
      }
    } catch {
      setLocalRequireApproval(!next);
      showToast(t('officeSecurity.approvalModeUpdateFailed'));
    }
  };

  const handleToggleReceiveReview = async () => {
    if (!onUpdateRoomSettings) return;
    const next = !localRequireReceiveReview;
    setLocalRequireReceiveReview(next);
    try {
      const ok = await onUpdateRoomSettings({ requireReceiveReview: next });
      if (!ok) {
        setLocalRequireReceiveReview(!next);
      }
    } catch {
      setLocalRequireReceiveReview(!next);
      showToast(t('officeSecurity.receiveReviewSaveFailed'));
    }
  };

  const handleSaveDefaultFolder = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!onUpdateVaultDestination || isSavingDefaultFolder) return;
    const trimmed = defaultFolderInput.trim();
    if (!trimmed) {
      setDefaultFolderError(t('officeSecurity.saveFolderRequired'));
      return;
    }
    setIsSavingDefaultFolder(true);
    setDefaultFolderError('');
    try {
      const result = await onUpdateVaultDestination(trimmed);
      if (!result.ok) {
        setDefaultFolderError(result.error || t('officeSecurity.saveFolderUpdateFailed'));
      }
    } finally {
      setIsSavingDefaultFolder(false);
    }
  };

  const handleGenerateNewPin = async () => {
    if (!isHost || isGeneratingPin) return;
    setIsGeneratingPin(true);
    try {
      let n = 0;
      if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const arr = new Uint32Array(1);
        crypto.getRandomValues(arr);
        n = 1000 + (arr[0] % 9000);
      } else {
        n = Math.floor(1000 + Math.random() * 9000);
      }
      const randomPin = n.toString();
      setCustomPin(randomPin);
      await onConfigureSecurity(true, randomPin, localRequireApproval);
    } finally {
      setIsGeneratingPin(false);
    }
  };

  const handleCopyPin = async () => {
    const pin = officePin || customPin;
    if (!pin) return;
    const ok = await copyToClipboard(pin);
    if (ok) {
      setCopiedPin(true);
      showToast(t('officeSecurity.copiedPin', { pin }));
      setTimeout(() => setCopiedPin(false), 2000);
    }
  };

  const handleCopyFingerprint = async () => {
    const fingerprint = serverInfo?.tlsFingerprint;
    if (!fingerprint) return;
    const ok = await copyToClipboard(fingerprint);
    if (ok) {
      setCopiedFingerprint(true);
      showToast(t('officeSecurity.tlsFingerprintCopied'));
      if (copiedFingerprintTimerRef.current) {
        clearTimeout(copiedFingerprintTimerRef.current);
      }
      copiedFingerprintTimerRef.current = setTimeout(() => {
        setCopiedFingerprint(false);
        copiedFingerprintTimerRef.current = null;
      }, 2000);
    }
  };

  const auditViewState = getAuditLogViewState(auditState);
  useStatusAnnouncement(
    isOpen && isHost && effectiveHostTab === 'security' && auditViewState === 'loading'
      ? t('officeSecurity.auditLoading')
      : null,
    'polite'
  );

  const handleCopyLink = async () => {
    if (!baseJoinUrl) return;
    let ticket = '';
    if (isHost && localEnabled) {
      const result = await mintJoinTicket();
      if (!result.ok) {
        showToast(t('officeSecurity.singleUseLinkGenerateFailed'));
        return;
      }
      ticket = result.ticket;
    }
    const urlToCopy = appendJoinTicket(baseJoinUrl, ticket);
    const ok = await copyToClipboard(urlToCopy);
    if (ok) {
      setCopiedLink(true);
      showToast(
        urlToCopy.includes('?ticket=')
          ? t('officeSecurity.singleUseLinkCopiedToast')
          : t('officeSecurity.roomLinkCopiedToast')
      );
      setTimeout(() => setCopiedLink(false), 2000);
    }
  };

  const handleApproveDeviceDecision = async (deviceId: string, approved: boolean) => {
    if (approvingId || !onApproveDevice) return;
    setApprovingId(deviceId);
    try {
      await onApproveDevice(deviceId, approved);
    } finally {
      setApprovingId(null);
    }
  };

  return (
    <>
      <AccessibleModal
        isOpen={isOpen}
        onClose={handleRequestClose}
        role="dialog"
        ariaLabelledBy={titleId}
        wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
        className="max-w-lg max-h-[90vh] flex flex-col overflow-hidden p-0"
      >
        {/* Fixed Header + Host Three-Tab Switcher */}
        <div className="relative shrink-0 px-6 sm:px-7 pt-6 sm:pt-7 pb-4">
          {/* Close Button */}
          <button
            type="button"
            onClick={handleRequestClose}
            className="group apple-press absolute top-4 end-4 w-8 h-8 rounded-full bg-black/[0.05] dark:bg-white/[0.08] hover:bg-black/[0.1] dark:hover:bg-white/[0.14] text-[#64748B] dark:text-[#94A3B8] flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
            aria-label={t('common.close')}
          >
            <X className="w-4 h-4 transition-transform duration-200 group-hover:rotate-90" aria-hidden="true" />
          </button>

          {/* Header */}
          <div className="flex items-start gap-3 pe-8">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-[#059669] dark:text-emerald-400 flex items-center justify-center shrink-0 mt-0.5">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h3 id={titleId} className="font-display text-[17px] font-bold tracking-tight text-[#0F1115] dark:text-[#F3F4F6] leading-snug">
                {isHost ? t('hostSettings.title') : t('officeSecurity.title')}
              </h3>
              <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5 leading-relaxed">
                {isHost ? t('hostSettings.subtitle') : t('officeSecurity.subtitle')}
              </p>
            </div>
          </div>

          {/* Host-only Three-Tab Segmented Switcher */}
          {isHost && (
            <div
              {...getHostTabListProps()}
              className="relative w-full bg-black/[0.05] dark:bg-zinc-900/90 border border-black/[0.06] dark:border-white/[0.06] p-1 rounded-full grid grid-cols-3 gap-1 mt-4"
            >
              <SlidingIndicator
                activeKey={effectiveHostTab}
                measureKey={locale}
                className="rounded-full bg-[#111827] dark:bg-white shadow-sm"
                stiffness={500}
                damping={36}
              />
              {(
                [
                  { id: 'security' as const, label: t('hostSettings.tabSecurity') },
                  { id: 'network' as const, label: t('hostSettings.tabNetwork') },
                  { id: 'system' as const, label: t('hostSettings.tabSystem') },
                ]
              ).map((tab) => {
                const selected = effectiveHostTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    {...getHostTabProps(tab.id)}
                    data-sliding-active={selected ? 'true' : undefined}
                    className={`apple-press relative z-10 min-w-0 py-1.5 px-2 sm:px-3 rounded-full text-xs leading-tight text-center transition-colors duration-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3] ${
                      selected
                        ? 'text-white dark:text-zinc-950 font-semibold'
                        : 'text-[#475569] hover:text-[#0F1115] dark:text-zinc-400 dark:hover:text-zinc-200 font-medium'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Scrollable Tab Body */}
        <div className="flex-1 min-h-0 overflow-y-auto px-6 sm:px-7 pb-6">
          {effectiveHostTab === 'network' && isHost ? (
            <NetworkTabPanel
              tabPanelProps={getHostTabPanelProps('network')}
              shouldReduceMotion={shouldReduceMotion}
              netHttpPort={netHttpPort}
              netHttpsEnabled={netHttpsEnabled}
              netHttpsPort={netHttpsPort}
              netSpeedPreset={netSpeedPreset}
              netCustomSpeedMBs={netCustomSpeedMBs}
              customSpeedInputRef={customSpeedInputRef}
              netFilterMode={netFilterMode}
              netPatterns={netPatterns}
              netPatternInput={netPatternInput}
              netActiveRuntime={netActiveRuntime}
              adapterPreview={adapterPreview}
              showRestartBanner={showRestartBanner}
              parsedPendingHttp={parsedPendingHttp}
              parsedPendingHttps={parsedPendingHttps}
              networkInputsDisabled={networkInputsDisabled}
              loadingNetwork={loadingNetwork}
              refreshingAdapters={refreshingAdapters}
              netLoadFailed={netLoadFailed}
              netError={netError}
              isRestartingServer={isRestartingServer}
              isSavingNetwork={isSavingNetwork}
              isStoppingServer={isStoppingServer}
              onHttpPortChange={(value) => {
                setNetHttpPort(value.replace(/[^0-9]/g, '').slice(0, 5));
                if (netError) setNetError('');
              }}
              onHttpsEnabledChange={(enabled) => {
                setNetHttpsEnabled(enabled);
                if (netError) setNetError('');
              }}
              onHttpsPortChange={(value) => {
                setNetHttpsPort(value.replace(/[^0-9]/g, '').slice(0, 5));
                if (netError) setNetError('');
              }}
              onSelectSpeedPreset={handleSelectSpeedPreset}
              onCustomSpeedChange={handleCustomSpeedChange}
              onFilterModeChange={(mode) => {
                setNetFilterMode(mode);
                if (netError) setNetError('');
              }}
              onPatternInputChange={(value) => {
                setNetPatternInput(value);
                if (netError) setNetError('');
              }}
              onAddPattern={handleAddPattern}
              onRemovePattern={handleRemovePattern}
              onRefreshAdapters={() => void fetchNetworkSettings({ adaptersOnly: !netLoadFailed })}
              onRetryLoad={() => void fetchNetworkSettings()}
              onApplyAndRestart={() => void handleApplyAndRestart()}
            />
          ) : effectiveHostTab === 'system' && isHost ? (
            <SystemAboutTabPanel
              tabPanelProps={getHostTabPanelProps('system')}
              shouldReduceMotion={shouldReduceMotion}
              autostartEnabled={autostartEnabled}
              autostartSupported={autostartSupported}
              autostartLoading={autostartLoading}
              isTogglingAutostart={isTogglingAutostart}
              netActiveRuntime={netActiveRuntime}
              confirmingStop={confirmingStop}
              isStoppingServer={isStoppingServer}
              isRestartingServer={isRestartingServer}
              systemError={systemError}
              installedVersionTag={installedVersionTag}
              readyVersionTag={readyVersionTag}
              releaseNotesUrl={releaseNotesUrl}
              updateStatusBusy={updateStatusBusy}
              updateStatusSummary={updateStatusSummary}
              lastCheckedLabel={lastCheckedLabel}
              isUpdateReady={isUpdateReady}
              updateCheckError={updateCheckError}
              onToggleAutostart={(nextEnabled) => void handleToggleAutostart(nextEnabled)}
              onStartStopConfirm={() => setConfirmingStop(true)}
              onCancelStopConfirm={() => setConfirmingStop(false)}
              onConfirmStopServer={() => void handleConfirmStopServer()}
              onCheckForUpdates={() => void handleCheckForUpdates()}
            />
          ) : (
            <SecurityTabPanel
              tabPanelProps={isHost ? getHostTabPanelProps('security') : undefined}
              shouldReduceMotion={shouldReduceMotion}
              isHost={isHost}
              serverInfo={serverInfo}
              roomSettings={roomSettings}
              officePin={officePin}
              customPin={customPin}
              localEnabled={localEnabled}
              localRequireApproval={localRequireApproval}
              localRequireReceiveReview={localRequireReceiveReview}
              defaultFolderInput={defaultFolderInput}
              isSavingDefaultFolder={isSavingDefaultFolder}
              defaultFolderError={defaultFolderError}
              customLimit={customLimit}
              approvingId={approvingId}
              isGeneratingPin={isGeneratingPin}
              copiedPin={copiedPin}
              copiedLink={copiedLink}
              copiedFingerprint={copiedFingerprint}
              auditState={auditState}
              auditViewState={auditViewState}
              expandedAuditIds={expandedAuditIds}
              installedVersionTag={installedVersionTag}
              hasUpdateVaultDestination={Boolean(onUpdateVaultDestination)}
              hasUpdateRoomSettings={Boolean(onUpdateRoomSettings)}
              hasApproveDevice={Boolean(onApproveDevice)}
              onToggleProtection={() => void handleToggle()}
              onDefaultFolderInputChange={(value) => {
                setDefaultFolderInput(value);
                if (defaultFolderError) setDefaultFolderError('');
              }}
              onSaveDefaultFolder={(e) => void handleSaveDefaultFolder(e)}
              onToggleReceiveReview={() => void handleToggleReceiveReview()}
              onCustomLimitChange={setCustomLimit}
              onCustomLimitBlur={() => {
                if (!isHost || !onUpdateRoomSettings) return;
                const n = parseInt(customLimit, 10);
                if (!isNaN(n) && n >= 0 && n <= 100 && n !== (roomSettings?.maxParticipants || 0)) {
                  void onUpdateRoomSettings({ maxParticipants: n });
                }
              }}
              onSelectRoomLimitPreset={(val) => {
                if (!isHost || !onUpdateRoomSettings) return;
                setCustomLimit(String(val));
                void onUpdateRoomSettings({ maxParticipants: val });
              }}
              onToggleRequireApproval={() => void handleToggleRequireApproval()}
              onApproveDeviceDecision={handleApproveDeviceDecision}
              onGenerateNewPin={() => void handleGenerateNewPin()}
              onCopyPin={() => void handleCopyPin()}
              onCopyLink={() => void handleCopyLink()}
              onCopyFingerprint={() => void handleCopyFingerprint()}
              onRefreshAuditEvents={() => void fetchAuditEvents()}
              onToggleExpandedAuditId={(id) =>
                setExpandedAuditIds((prev) => toggleExpandedAuditId(prev, id))
              }
            />
          )}
        </div>

        {/* Pinned Network Tab Footer */}
        {effectiveHostTab === 'network' && isHost && (
          <div
            data-testid="network-settings-footer"
            className="shrink-0 border-t border-black/[0.08] dark:border-white/[0.08] px-6 sm:px-7 py-3.5 bg-white/95 dark:bg-[#111318]/95 flex items-center justify-between gap-3 flex-wrap sm:flex-nowrap"
          >
            <span className="text-xs text-[#475569] dark:text-zinc-400">
              {t('networkSettings.changesApplyWhenSaved')}
            </span>
            <div className="flex items-center gap-2 shrink-0 ms-auto">
              <button
                type="button"
                onClick={handleResetNetworkDraft}
                disabled={!isNetworkDirty || isSavingNetwork || networkInputsDisabled}
                className="apple-press px-4 py-2 rounded-full border border-black/[0.14] dark:border-white/[0.16] bg-white dark:bg-white/[0.06] hover:bg-black/[0.04] dark:hover:bg-white/[0.12] text-[#0F1115] dark:text-white text-xs font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
              >
                {t('common.reset')}
              </button>
              <button
                type="button"
                onClick={() => void handleSaveNetworkSettings()}
                disabled={isSavingNetwork || networkInputsDisabled}
                className="apple-press px-5 py-2 rounded-full bg-[#111827] hover:bg-[#1F2937] text-white dark:bg-white dark:hover:bg-zinc-200 dark:text-zinc-950 text-xs font-semibold shadow-sm transition-colors disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
              >
                {isSavingNetwork ? t('officeSecurity.saving') : t('networkSettings.saveButton')}
              </button>
            </div>
          </div>
        )}
      </AccessibleModal>

      <ConfirmModal
        isOpen={pendingDiscardAction !== null}
        title={t('networkSettings.unsavedChangesTitle')}
        message={t('networkSettings.unsavedChangesMessage')}
        confirmLabel={t('networkSettings.discardChanges')}
        cancelLabel={t('networkSettings.keepEditing')}
        isDestructive={false}
        onConfirm={handleConfirmDiscard}
        onClose={() => setPendingDiscardAction(null)}
      />
    </>
  );
};
