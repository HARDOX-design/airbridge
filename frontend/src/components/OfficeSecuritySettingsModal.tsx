import { serverOrigin, serverUrl as buildServerUrl } from '../utils/serverUrl';
import React, { useState, useEffect, useCallback, useId, useMemo, useReducer, useRef } from 'react';
import { m, AnimatePresence, useReducedMotion } from 'framer-motion';
import { X, Copy, Check, RefreshCw, ShieldCheck, ShieldAlert, UserCheck, UserX, Users, Activity, FolderOpen, Inbox, AlertCircle, ChevronDown, ChevronRight, ChevronUp, Power, Info } from 'lucide-react';
import { copyToClipboard } from '../utils/clipboard';
import { getAuthHeaders } from '../utils/device';
import { appendJoinTicket, mintJoinTicket } from '../utils/pairing';
import type { RoomSettings } from '../hooks/useWebSocket';
import { ToggleCard } from './ToggleCard';
import { AccessibleModal } from './AccessibleModal';
import { AccessibleSwitch } from './AccessibleSwitch';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';
import { SlidingIndicator } from './SlidingIndicator';
import { translateSecurityAuditEventType, useTranslation } from '../i18n';
import { useTabList } from '../hooks/useTabList';
import { useStatusAnnouncement } from '../hooks/useStatusAnnouncement';
import {
  BYTES_PER_MB,
  TRANSFER_SPEED_PRESETS_MBS,
  evaluateAdapterPreview,
  flushPendingInterfacePattern,
  formatRestartSummary,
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

type HostSettingsTabId = 'security' | 'network';
const HOST_SETTINGS_TABS: readonly HostSettingsTabId[] = ['security', 'network'];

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

  // Host Settings tab state (Security & Room vs Network & Interfaces)
  const [activeHostTab, setActiveHostTab] = useState<HostSettingsTabId>('security');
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
  const [savedNetworkSnapshot, setSavedNetworkSnapshot] = useState<NetworkDraftSnapshot | null>(null);
  const [speedSaveStatus, setSpeedSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [speedError, setSpeedError] = useState<string>('');
  const lastSavedSpeedBytesRef = useRef<number>(0);
  const speedSaveRequestIdRef = useRef<number>(0);
  const [pendingUnsavedAction, setPendingUnsavedAction] = useState<'close' | 'tab-security' | null>(null);
  const [aboutUpdatesExpanded, setAboutUpdatesExpanded] = useState<boolean>(false);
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

  const isNetworkDirty = useMemo(
    () =>
      !networkInputsDisabled &&
      isNetworkDraftDirty(
        {
          httpPort: netHttpPort,
          httpsEnabled: netHttpsEnabled,
          httpsPort: netHttpsPort,
          interfaceFilterMode: netFilterMode,
          interfacePatterns: netPatterns,
        },
        savedNetworkSnapshot
      ),
    [
      networkInputsDisabled,
      netHttpPort,
      netHttpsEnabled,
      netHttpsPort,
      netFilterMode,
      netPatterns,
      savedNetworkSnapshot,
    ]
  );

  if (!isNetworkDirty && pendingUnsavedAction !== null) {
    setPendingUnsavedAction(null);
  }

  const handleRequestTabChange = useCallback(
    (nextTab: HostSettingsTabId) => {
      if (nextTab === effectiveHostTab) return;
      if (effectiveHostTab === 'network' && nextTab !== 'network' && isNetworkDirty) {
        setPendingUnsavedAction('tab-security');
        return;
      }
      setPendingUnsavedAction(null);
      setActiveHostTab(nextTab);
    },
    [effectiveHostTab, isNetworkDirty]
  );

  const handleRequestClose = useCallback(() => {
    if (isHost && isNetworkDirty) {
      if (effectiveHostTab !== 'network') {
        setActiveHostTab('network');
      }
      setPendingUnsavedAction('close');
      return;
    }
    setPendingUnsavedAction(null);
    onClose();
  }, [effectiveHostTab, isHost, isNetworkDirty, onClose]);

  const {
    getTabListProps: getHostTabListProps,
    getTabProps: getHostTabProps,
    getTabPanelProps: getHostTabPanelProps,
  } = useTabList<HostSettingsTabId>({
    tabs: HOST_SETTINGS_TABS,
    activeTab: effectiveHostTab,
    onChange: handleRequestTabChange,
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
      setUpdateCheckError('');
      setRefreshingAdapters(false);
      setSavedNetworkSnapshot(null);
      setSpeedSaveStatus('idle');
      setSpeedError('');
      setPendingUnsavedAction(null);
      setAboutUpdatesExpanded(false);
    } else {
      setLoadingNetwork(false);
      setAutostartLoading(false);
      setConfirmingStop(false);
      setUpdateCheckError('');
      setRefreshingAdapters(false);
      setSavedNetworkSnapshot(null);
      setSpeedSaveStatus('idle');
      setSpeedError('');
      setPendingUnsavedAction(null);
      setAboutUpdatesExpanded(false);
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
            ns.interfaceFilterMode === 'none' || ns.interfaceFilterMode === 'allowlist' || ns.interfaceFilterMode === 'blocklist'
              ? ns.interfaceFilterMode
              : 'none';
          const nextPatterns = Array.isArray(ns.interfacePatterns)
            ? ns.interfacePatterns.filter((p: unknown): p is string => typeof p === 'string')
            : [];
          const nextSpeedBytes =
            typeof ns.transferRateLimitBytesPerSec === 'number' ? ns.transferRateLimitBytesPerSec : 0;

          if (typeof ns.httpPort === 'number') setNetHttpPort(nextHttpPort);
          if (typeof ns.httpsEnabled === 'boolean') setNetHttpsEnabled(nextHttpsEnabled);
          if (typeof ns.httpsPort === 'number') setNetHttpsPort(nextHttpsPort);
          if (ns.interfaceFilterMode === 'none' || ns.interfaceFilterMode === 'allowlist' || ns.interfaceFilterMode === 'blocklist') {
            setNetFilterMode(nextFilterMode);
          }
          if (Array.isArray(ns.interfacePatterns)) {
            setNetPatterns(nextPatterns);
          }
          setSavedNetworkSnapshot({
            httpPort: nextHttpPort,
            httpsEnabled: nextHttpsEnabled,
            httpsPort: nextHttpsPort,
            interfaceFilterMode: nextFilterMode,
            interfacePatterns: nextPatterns,
          });
          lastSavedSpeedBytesRef.current = nextSpeedBytes;
          if (typeof ns.transferRateLimitBytesPerSec === 'number') {
            setNetSpeedPreset(resolveTransferSpeedPreset(nextSpeedBytes));
            setNetCustomSpeedMBs(formatTransferSpeedMBs(nextSpeedBytes));
          }
        }
        if (typeof data.restartRequired === 'boolean') {
          setNetSavedRestartRequired(data.restartRequired);
        }
        setNetLoadFailed(false);
        setNetError('');
        setSpeedError('');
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

  const resolveDraftTransferRateLimitBytes = (): number => {
    if (netSpeedPreset === 'unlimited') return 0;
    if (netSpeedPreset === '2' || netSpeedPreset === '10' || netSpeedPreset === '25') {
      return Number(netSpeedPreset) * BYTES_PER_MB;
    }
    const parsed = parseCustomTransferSpeedMBs(netCustomSpeedMBs);
    return parsed === null ? -1 : parsed;
  };

  const saveTransferSpeedLimit = async (bytesPerSec: number) => {
    if (networkInputsDisabled) return;
    const reqId = ++speedSaveRequestIdRef.current;
    setNetSpeedPreset(resolveTransferSpeedPreset(bytesPerSec));
    setNetCustomSpeedMBs(formatTransferSpeedMBs(bytesPerSec));
    setSpeedSaveStatus('saving');
    setSpeedError('');
    if (netError) setNetError('');

    try {
      const res = await fetch(buildServerUrl('/api/network-settings'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAuthHeaders(),
        },
        body: JSON.stringify({ transferRateLimitBytesPerSec: bytesPerSec }),
      });
      const data = await res.json().catch(() => null);
      if (speedSaveRequestIdRef.current !== reqId) return;

      if (!res.ok) {
        const prevBytes = lastSavedSpeedBytesRef.current;
        setNetSpeedPreset(resolveTransferSpeedPreset(prevBytes));
        setNetCustomSpeedMBs(formatTransferSpeedMBs(prevBytes));
        setSpeedSaveStatus('error');
        setSpeedError(data?.error || t('networkSettings.speedSaveFailed'));
        return;
      }

      const confirmedBytes =
        typeof data?.networkSettings?.transferRateLimitBytesPerSec === 'number'
          ? data.networkSettings.transferRateLimitBytesPerSec
          : bytesPerSec;
      lastSavedSpeedBytesRef.current = confirmedBytes;
      setNetSpeedPreset(resolveTransferSpeedPreset(confirmedBytes));
      setNetCustomSpeedMBs(formatTransferSpeedMBs(confirmedBytes));
      setSpeedSaveStatus('saved');
      setSpeedError('');
    } catch {
      if (speedSaveRequestIdRef.current !== reqId) return;
      const prevBytes = lastSavedSpeedBytesRef.current;
      setNetSpeedPreset(resolveTransferSpeedPreset(prevBytes));
      setNetCustomSpeedMBs(formatTransferSpeedMBs(prevBytes));
      setSpeedSaveStatus('error');
      setSpeedError(t('networkSettings.speedSaveFailed'));
    }
  };

  const handleApplyCustomSpeed = async () => {
    if (networkInputsDisabled || speedSaveStatus === 'saving') return;
    const parsed = parseCustomTransferSpeedMBs(netCustomSpeedMBs);
    if (parsed === null) {
      setSpeedSaveStatus('error');
      setSpeedError(t('networkSettings.errorTransferRateLimit'));
      return;
    }
    await saveTransferSpeedLimit(parsed);
  };

  const handleDiscardNetworkDraft = () => {
    if (savedNetworkSnapshot) {
      setNetHttpPort(savedNetworkSnapshot.httpPort);
      setNetHttpsEnabled(savedNetworkSnapshot.httpsEnabled);
      setNetHttpsPort(savedNetworkSnapshot.httpsPort);
      setNetFilterMode(savedNetworkSnapshot.interfaceFilterMode);
      setNetPatterns([...savedNetworkSnapshot.interfacePatterns]);
    }
    setNetPatternInput('');
    setNetError('');
    setPendingUnsavedAction(null);
  };

  const handleConfirmDiscardAndContinue = () => {
    const action = pendingUnsavedAction;
    handleDiscardNetworkDraft();
    if (action === 'close') {
      onClose();
    } else if (action === 'tab-security') {
      setActiveHostTab('security');
    }
  };

  const handleConfirmSaveAndContinue = async () => {
    const action = pendingUnsavedAction;
    const ok = await handleSaveNetworkSettings();
    if (ok) {
      setPendingUnsavedAction(null);
      if (action === 'close') {
        onClose();
      } else if (action === 'tab-security') {
        setActiveHostTab('security');
      }
    }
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
      if (data?.networkSettings) {
        const nextHttpPort = String(data.networkSettings.httpPort);
        const nextHttpsEnabled = Boolean(data.networkSettings.httpsEnabled);
        const nextHttpsPort = String(data.networkSettings.httpsPort);
        const nextFilterMode = data.networkSettings.interfaceFilterMode;
        const nextPatterns = Array.isArray(data.networkSettings.interfacePatterns)
          ? data.networkSettings.interfacePatterns
          : [];
        setNetHttpPort(nextHttpPort);
        setNetHttpsEnabled(nextHttpsEnabled);
        setNetHttpsPort(nextHttpsPort);
        setNetFilterMode(nextFilterMode);
        setNetPatterns(nextPatterns);
        setSavedNetworkSnapshot({
          httpPort: nextHttpPort,
          httpsEnabled: nextHttpsEnabled,
          httpsPort: nextHttpsPort,
          interfaceFilterMode: nextFilterMode,
          interfacePatterns: nextPatterns,
        });
        if (typeof data.networkSettings.transferRateLimitBytesPerSec === 'number') {
          lastSavedSpeedBytesRef.current = data.networkSettings.transferRateLimitBytesPerSec;
          setNetSpeedPreset(resolveTransferSpeedPreset(data.networkSettings.transferRateLimitBytesPerSec));
          setNetCustomSpeedMBs(formatTransferSpeedMBs(data.networkSettings.transferRateLimitBytesPerSec));
          setSpeedError('');
        }
      } else {
        setSavedNetworkSnapshot({
          httpPort: String(validation.settings.httpPort),
          httpsEnabled: validation.settings.httpsEnabled,
          httpsPort: String(validation.settings.httpsPort),
          interfaceFilterMode: validation.settings.interfaceFilterMode,
          interfacePatterns: [...validation.settings.interfacePatterns],
        });
      }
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
    setNetError('');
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
        setNetError(data?.error || t('networkSettings.autostartUpdateFailed'));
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
      setNetError(t('networkSettings.autostartUpdateFailed'));
    } finally {
      setIsTogglingAutostart(false);
    }
  };

  const handleConfirmStopServer = async () => {
    if (isStoppingServer || isRestartingServer) return;
    setIsStoppingServer(true);
    setNetError('');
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
        setNetError(data?.error || t('networkSettings.stopFailed'));
        setConfirmingStop(false);
        return;
      }
      setConfirmingStop(false);
      onServerStopped?.();
      showToast(t('networkSettings.serverStopped'));
      onClose();
    } catch {
      setNetError(t('networkSettings.stopFailed'));
      setConfirmingStop(false);
    } finally {
      setIsStoppingServer(false);
    }
  };

  const requireApproval = Boolean(serverInfo?.officeSecurity?.requireApproval);
  const pendingRequests = serverInfo?.pendingApprovalRequests || [];
  const approvedDevices = serverInfo?.approvedDevices || [];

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

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={handleRequestClose}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-md max-h-[90vh] flex flex-col overflow-hidden p-0"
    >
      {/* Fixed Top Header & Tabs */}
      <div className="shrink-0 relative px-6 pt-6 pb-3 sm:px-7 sm:pt-7">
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
        <div className="flex items-start gap-3 mb-4 pe-8">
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

        {/* Host-only Two-Tab Segmented Switcher */}
        {isHost && (
          <div
            {...getHostTabListProps()}
            className="relative w-full bg-black/[0.05] dark:bg-zinc-900/90 border border-black/[0.06] dark:border-white/[0.06] p-1 rounded-full grid grid-cols-2 gap-1"
          >
            <SlidingIndicator
              activeKey={effectiveHostTab}
              className="rounded-full bg-[#111827] dark:bg-white shadow-sm"
              stiffness={500}
              damping={36}
            />
            {(
              [
                { id: 'security' as const, label: t('hostSettings.tabSecurity') },
                { id: 'network' as const, label: t('hostSettings.tabNetwork') },
              ]
            ).map((tab) => {
              const selected = effectiveHostTab === tab.id;
              return (
                <button
                  key={tab.id}
                  {...getHostTabProps(tab.id)}
                  data-sliding-active={selected ? 'true' : undefined}
                  className={`apple-press relative z-10 py-1.5 px-3 rounded-full text-xs text-center transition-colors duration-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3] ${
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

      {/* Scrollable Modal Body */}
      <div className="flex-1 min-h-0 overflow-y-auto px-6 pb-5 sm:px-7">
      {effectiveHostTab === 'network' && isHost ? (
        <m.div
          key="host-tab-network"
          {...getHostTabPanelProps('network')}
          initial={shouldReduceMotion ? false : { opacity: 0, x: 14 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          className="space-y-3"
        >
          {/* Transfer Speed Limit Card (Instant-Save) */}
          <section className="ab-card rounded-2xl p-3.5 border border-black/[0.08] dark:border-white/[0.07] space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-[#64748B] dark:text-zinc-400">
                {t('networkSettings.transferSpeedLimitTitle')}
              </h4>
              <LiveStatusRegion
                politeness="polite"
                active={speedSaveStatus === 'saving' || speedSaveStatus === 'saved'}
                data-testid="network-speed-status"
              >
                {speedSaveStatus === 'saving' && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-black/[0.05] dark:bg-white/[0.08] text-[#475569] dark:text-zinc-300 text-[11px] font-medium">
                    <RefreshCw className="w-3 h-3 animate-spin" aria-hidden="true" />
                    <span>{t('networkSettings.speedSaving')}</span>
                  </span>
                )}
                {speedSaveStatus === 'saved' && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-[#047857] dark:text-emerald-300 text-[11px] font-semibold">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#059669] dark:bg-emerald-400" aria-hidden="true" />
                    <span>{t('networkSettings.speedSaved')}</span>
                  </span>
                )}
              </LiveStatusRegion>
            </div>

            {/* Wrapping Pill Chips */}
            <div
              role="group"
              aria-label={t('networkSettings.transferSpeedLimitLabel')}
              className="flex flex-wrap gap-1.5"
            >
              {(
                [
                  { id: 'unlimited' as const, label: t('networkSettings.speedUnlimited') },
                  ...TRANSFER_SPEED_PRESETS_MBS.map((mbs) => ({
                    id: String(mbs) as TransferSpeedPresetId,
                    label: `${mbs} MB/s`,
                  })),
                  { id: 'custom' as const, label: t('networkSettings.speedCustom') },
                ]
              ).map((option) => {
                const active = netSpeedPreset === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={active}
                    disabled={networkInputsDisabled}
                    onClick={() => {
                      if (option.id === 'unlimited') {
                        void saveTransferSpeedLimit(0);
                      } else if (option.id === '2' || option.id === '10' || option.id === '25') {
                        void saveTransferSpeedLimit(Number(option.id) * BYTES_PER_MB);
                      } else if (option.id === 'custom') {
                        setNetSpeedPreset('custom');
                        setSpeedSaveStatus('idle');
                        setSpeedError('');
                        requestAnimationFrame(() => {
                          customSpeedInputRef.current?.focus();
                        });
                      }
                    }}
                    className={`min-h-[30px] py-1.5 px-3 rounded-full text-xs whitespace-nowrap border transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3] ${
                      active
                        ? 'bg-[#111827] text-white border-[#111827] dark:bg-white dark:text-zinc-950 dark:border-white font-semibold shadow-sm'
                        : 'bg-white/70 dark:bg-zinc-900/70 border-black/[0.1] dark:border-white/[0.12] text-[#334155] hover:text-[#0F1115] hover:bg-black/[0.04] dark:text-zinc-300 dark:hover:text-white dark:hover:bg-white/[0.08] font-medium'
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>

            {/* Inline Custom Limit Row */}
            <div className="flex items-center justify-between gap-3">
              <label
                htmlFor="airbridge-transfer-speed-limit"
                className="text-sm font-medium text-[#0F1115] dark:text-white shrink-0"
              >
                {t('networkSettings.customSpeedLimit')}
              </label>
              <div className="flex items-center gap-1.5 min-w-0">
                <div className="ab-input w-28 px-2.5 py-0 flex items-center justify-end gap-1.5 focus-within:ring-2 focus-within:ring-[#0071E3]">
                  <input
                    ref={customSpeedInputRef}
                    id="airbridge-transfer-speed-limit"
                    type="text"
                    dir="ltr"
                    inputMode="decimal"
                    value={netSpeedPreset === 'unlimited' ? '' : netCustomSpeedMBs}
                    placeholder={t('networkSettings.customSpeedPlaceholder')}
                    onChange={(e) => {
                      const sanitized = e.target.value
                        .replace(/[^0-9.]/g, '')
                        .replace(/(\..*)\./g, '$1')
                        .slice(0, 8);
                      setNetCustomSpeedMBs(sanitized);
                      setNetSpeedPreset('custom');
                      if (speedSaveStatus !== 'idle') setSpeedSaveStatus('idle');
                      if (speedError) setSpeedError('');
                      if (netError) setNetError('');
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleApplyCustomSpeed();
                      }
                    }}
                    disabled={networkInputsDisabled}
                    className="w-full min-w-0 py-1.5 min-h-[24px] bg-transparent text-sm font-mono text-end text-[#0F1115] dark:text-white placeholder:text-[#64748B] dark:placeholder:text-zinc-500 focus:outline-none disabled:opacity-50"
                  />
                  <span className="text-xs font-mono text-[#475569] dark:text-zinc-400 shrink-0">
                    MB/s
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleApplyCustomSpeed()}
                  disabled={networkInputsDisabled || speedSaveStatus === 'saving'}
                  className="apple-press min-h-[32px] px-3 py-1.5 rounded-xl border border-black/[0.12] dark:border-white/[0.14] bg-white dark:bg-white/[0.06] hover:bg-black/[0.04] dark:hover:bg-white/[0.12] text-[#0F1115] dark:text-white text-xs font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                >
                  {t('networkSettings.applySpeed')}
                </button>
              </div>
            </div>

            <LiveStatusRegion
              politeness="assertive"
              active={Boolean(speedError)}
              data-testid="network-speed-error"
            >
              {speedError && (
                <p className="text-xs font-medium text-red-600 dark:text-red-400">
                  {speedError}
                </p>
              )}
            </LiveStatusRegion>

            {/* Immediate Apply Helper Text */}
            <p className="text-xs text-[#64748B] dark:text-zinc-400 leading-relaxed">
              {t('networkSettings.transferSpeedLimitHint')}
            </p>
          </section>

          {/* Server Ports & HTTPS Card */}
          <section className="ab-card rounded-2xl p-3.5 border border-black/[0.08] dark:border-white/[0.07] space-y-3">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[#64748B] dark:text-zinc-400">
              {t('networkSettings.serverPortsTitle')}
            </h4>

            {/* HTTP Port Row */}
            <div className="flex items-center justify-between gap-4">
              <label htmlFor="airbridge-http-port" className="text-sm font-medium text-[#0F1115] dark:text-white">
                {t('networkSettings.httpPort')}
              </label>
              <input
                id="airbridge-http-port"
                type="text"
                dir="ltr"
                inputMode="numeric"
                value={netHttpPort}
                onChange={(e) => {
                  setNetHttpPort(e.target.value.replace(/[^0-9]/g, '').slice(0, 5));
                  if (netError) setNetError('');
                }}
                disabled={networkInputsDisabled}
                className="ab-input w-24 px-3 py-1.5 text-sm font-mono text-end disabled:opacity-50"
              />
            </div>

            <div className="border-t border-black/[0.06] dark:border-white/[0.06]" />

            {/* HTTPS Encryption Toggle & Port */}
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-4">
                <span className="text-sm font-medium text-[#0F1115] dark:text-white">
                  {t('networkSettings.httpsEncryption')}
                </span>
                <AccessibleSwitch
                  checked={netHttpsEnabled}
                  aria-label={t('networkSettings.toggleHttps')}
                  disabled={networkInputsDisabled}
                  inactiveColor="bg-black/20 dark:bg-zinc-700"
                  expandTouchTarget
                  onChange={(nextHttpsEnabled) => {
                    setNetHttpsEnabled(nextHttpsEnabled);
                    if (netError) setNetError('');
                  }}
                />
              </div>

              <div className="flex items-center justify-between gap-4">
                <label
                  htmlFor="airbridge-https-port"
                  className={`text-sm font-medium ${
                    netHttpsEnabled
                      ? 'text-[#334155] dark:text-zinc-300'
                      : 'text-[#64748B] dark:text-zinc-500'
                  }`}
                >
                  {t('networkSettings.httpsPort')}
                </label>
                <input
                  id="airbridge-https-port"
                  type="text"
                  dir="ltr"
                  inputMode="numeric"
                  value={netHttpsPort}
                  onChange={(e) => {
                    setNetHttpsPort(e.target.value.replace(/[^0-9]/g, '').slice(0, 5));
                    if (netError) setNetError('');
                  }}
                  disabled={!netHttpsEnabled || networkInputsDisabled}
                  className="ab-input w-24 px-3 py-1.5 text-sm font-mono text-end disabled:opacity-50"
                />
              </div>
            </div>
          </section>

          {/* Adapter Filtering Card */}
          <section className="ab-card rounded-2xl p-3.5 border border-black/[0.08] dark:border-white/[0.07] space-y-3">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[#64748B] dark:text-zinc-400">
              {t('networkSettings.adapterFilteringTitle')}
            </h4>

            {/* 3-Way Mode Selector */}
            <div
              role="group"
              aria-label={t('networkSettings.filterModeLabel')}
              className="w-full bg-black/[0.05] dark:bg-zinc-950/80 border border-black/[0.06] dark:border-white/[0.06] p-1 rounded-xl grid grid-cols-3 gap-1"
            >
              {(
                [
                  { id: 'none' as const, label: t('common.off') },
                  { id: 'allowlist' as const, label: t('networkSettings.modeAllowlist') },
                  { id: 'blocklist' as const, label: t('networkSettings.modeBlocklist') },
                ]
              ).map((mode) => {
                const active = netFilterMode === mode.id;
                return (
                  <button
                    key={mode.id}
                    type="button"
                    aria-pressed={active}
                    disabled={networkInputsDisabled}
                    onClick={() => {
                      setNetFilterMode(mode.id);
                      if (netError) setNetError('');
                    }}
                    className={`py-1.5 px-2 rounded-lg text-xs transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                      active
                        ? 'bg-[#111827] text-white dark:bg-white dark:text-zinc-950 font-semibold shadow-sm'
                        : 'text-[#475569] hover:text-[#0F1115] dark:text-zinc-400 dark:hover:text-zinc-200 font-medium'
                    }`}
                  >
                    {mode.label}
                  </button>
                );
              })}
            </div>

            {/* Pattern Input */}
            <div className="flex items-center gap-2">
              <input
                type="text"
                aria-label={t('networkSettings.patternInputLabel')}
                value={netPatternInput}
                onChange={(e) => {
                  setNetPatternInput(e.target.value);
                  if (netError) setNetError('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddPattern();
                  }
                }}
                disabled={networkInputsDisabled}
                placeholder={t('networkSettings.patternPlaceholder')}
                className="ab-input flex-1 px-3 py-1.5 text-xs disabled:opacity-50"
              />
              <button
                type="button"
                onClick={handleAddPattern}
                disabled={networkInputsDisabled || !netPatternInput.trim()}
                className="ab-btn ab-btn-ghost px-3 py-2 rounded-xl text-xs font-semibold shrink-0 disabled:opacity-50 cursor-pointer"
              >
                {t('networkSettings.addPattern')}
              </button>
            </div>

            {/* Removable Filter Chips */}
            {netPatterns.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {netPatterns.map((pattern) => (
                  <span
                    key={pattern}
                    className="inline-flex items-center gap-1 ps-2.5 pe-1 py-0.5 max-w-full rounded-full bg-black/[0.06] dark:bg-zinc-800/90 border border-black/[0.08] dark:border-white/10 text-xs font-mono text-[#0F1115] dark:text-zinc-200"
                  >
                    <span dir="ltr" className="truncate">{pattern}</span>
                    <button
                      type="button"
                      disabled={networkInputsDisabled}
                      onClick={() => handleRemovePattern(pattern)}
                      aria-label={t('networkSettings.removePattern', { pattern })}
                      className="ab-target-min -my-0.5 -me-0.5 rounded-full shrink-0 text-[#475569] hover:text-[#0F1115] hover:bg-black/[0.06] dark:text-zinc-400 dark:hover:text-white dark:hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/* Live Adapter Preview */}
            <div className="pt-2 border-t border-black/[0.06] dark:border-white/[0.06] space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] font-medium uppercase tracking-wider text-[#64748B] dark:text-zinc-400">
                  {t('networkSettings.livePreview')}
                </p>
                <button
                  type="button"
                  onClick={() => void fetchNetworkSettings({ adaptersOnly: !netLoadFailed })}
                  disabled={loadingNetwork || refreshingAdapters}
                  className="min-h-[24px] px-1.5 text-[11px] font-semibold text-[#0071E3] dark:text-[#38BDF8] flex items-center gap-1 hover:underline disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${refreshingAdapters || loadingNetwork ? 'animate-spin' : ''}`} aria-hidden="true" />
                  <span>{t('common.refresh')}</span>
                </button>
              </div>

              <LiveStatusRegion
                politeness="polite"
                active={adapterPreview.allIgnored}
                data-testid="network-all-ignored-status"
              >
                {adapterPreview.allIgnored && (
                  <div className="p-2.5 rounded-xl bg-[#FFFBEB] dark:bg-amber-950/30 border border-[#F59E0B]/30 text-[#92400E] dark:text-amber-300 text-[11px] leading-relaxed">
                    {t('networkSettings.allAdaptersExcluded', { ip: adapterPreview.primaryIp })}
                  </div>
                )}
              </LiveStatusRegion>

              {adapterPreview.adapters.length === 0 ? (
                <p className="text-xs font-mono text-[#64748B] dark:text-zinc-400">
                  {t('networkSettings.noAdaptersDetected')}
                </p>
              ) : (
                <ul className="space-y-1.5 text-xs font-mono">
                  {adapterPreview.adapters.map((entry) => (
                    <li
                      key={`${entry.interface}-${entry.address}`}
                      className={`flex items-center gap-2 ${
                        entry.ignored
                          ? 'text-ab-textTertiary line-through'
                          : 'text-[#0F1115] dark:text-white'
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          entry.ignored
                            ? 'bg-[#94A3B8] dark:bg-zinc-600'
                            : entry.isPrimary
                              ? 'bg-emerald-500 dark:bg-emerald-400'
                              : 'bg-[#64748B] dark:bg-zinc-400'
                        }`}
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        <span dir="ltr" className="inline-block">
                          {entry.interface} · {entry.address}
                        </span>
                        {entry.isPrimary && !entry.ignored ? ` (${t('networkSettings.primaryBadge')})` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          {/* Restart Required Notice Card */}
          <LiveStatusRegion
            politeness="polite"
            active={showRestartBanner}
            data-testid="network-restart-status"
          >
            {showRestartBanner && (
              <section className="bg-[#FFFBEB] dark:bg-amber-950/25 border border-[#F59E0B]/35 dark:border-amber-500/25 rounded-2xl p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 min-w-0">
                  <AlertCircle className="w-4 h-4 text-[#B45309] dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="min-w-0">
                    <h4 className="text-xs font-semibold text-[#92400E] dark:text-amber-400">
                      {t('networkSettings.restartRequired')}
                    </h4>
                    <p className="text-xs text-[#92400E] dark:text-amber-200/90 mt-1 leading-relaxed">
                      {formatRestartSummary(
                        {
                          httpPort: Number.isInteger(parsedPendingHttp) ? parsedPendingHttp : (netActiveRuntime?.httpPort || 5050),
                          httpsEnabled: netHttpsEnabled,
                          httpsPort: Number.isInteger(parsedPendingHttps) ? parsedPendingHttps : (netActiveRuntime?.httpsPort || 5443),
                        },
                        netActiveRuntime,
                        adapterPreview.primaryIp,
                        t
                      )}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handleApplyAndRestart()}
                  disabled={isRestartingServer || isSavingNetwork || isStoppingServer || networkInputsDisabled}
                  className="apple-press shrink-0 self-start sm:self-center inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-[#111827] hover:bg-[#1F2937] text-white dark:bg-white dark:hover:bg-zinc-200 dark:text-zinc-950 text-xs font-semibold shadow-sm transition-colors disabled:opacity-60 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRestartingServer ? 'animate-spin' : ''}`} aria-hidden="true" />
                  <span>
                    {isRestartingServer
                      ? t('networkSettings.restarting')
                      : t('networkSettings.applyAndRestart')}
                  </span>
                </button>
              </section>
            )}
          </LiveStatusRegion>

          {/* Server & Startup Card */}
          <section className="ab-card rounded-2xl p-3.5 border border-black/[0.08] dark:border-white/[0.07] space-y-3">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[#64748B] dark:text-zinc-400">
              {t('networkSettings.serverStartupTitle')}
            </h4>

            {/* Launch at Startup Row */}
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-medium text-[#0F1115] dark:text-white leading-tight">
                  {t('networkSettings.launchAtStartup')}
                </div>
                <p className="text-xs text-[#64748B] dark:text-zinc-400 mt-0.5 leading-snug">
                  {t('networkSettings.launchAtStartupDesc')}
                </p>
              </div>
              <AccessibleSwitch
                checked={autostartEnabled}
                aria-label={t('networkSettings.toggleAutostart')}
                disabled={autostartLoading || isTogglingAutostart || !autostartSupported}
                inactiveColor="bg-black/20 dark:bg-zinc-700"
                expandTouchTarget
                onChange={(nextEnabled) => void handleToggleAutostart(nextEnabled)}
              />
            </div>

            <div className="border-t border-black/[0.06] dark:border-white/[0.06]" />

            {/* Host Server Row */}
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-medium text-[#0F1115] dark:text-white leading-tight">
                  {t('networkSettings.hostServerTitle')}
                </div>
                <p className="text-xs text-[#64748B] dark:text-zinc-400 mt-0.5 leading-snug font-mono">
                  {netActiveRuntime?.httpsPort
                    ? t('networkSettings.runningWithHttps', {
                        httpPort: netActiveRuntime.httpPort,
                        httpsPort: netActiveRuntime.httpsPort,
                      })
                    : t('networkSettings.runningHttpOnly', {
                        httpPort: netActiveRuntime?.httpPort || 5050,
                      })}
                </p>
              </div>
              {confirmingStop ? (
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setConfirmingStop(false)}
                    disabled={isStoppingServer}
                    className="px-2.5 py-1.5 rounded-full border border-black/[0.1] dark:border-white/[0.12] bg-black/[0.04] hover:bg-black/[0.08] dark:bg-white/[0.06] dark:hover:bg-white/[0.12] text-[#334155] dark:text-zinc-200 text-xs font-medium transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    {t('networkSettings.cancelStop')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleConfirmStopServer()}
                    disabled={isStoppingServer}
                    className="px-3 py-1.5 rounded-full bg-red-600 hover:bg-red-700 text-white text-xs font-semibold transition-colors disabled:opacity-60 cursor-pointer"
                  >
                    {isStoppingServer
                      ? t('networkSettings.stopping')
                      : t('networkSettings.confirmStop')}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmingStop(true)}
                  disabled={isStoppingServer || isRestartingServer}
                  className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-red-600/30 bg-red-50 hover:bg-red-100 text-red-700 dark:border-red-500/25 dark:bg-red-500/10 dark:hover:bg-red-500/15 dark:text-red-300 text-xs font-medium transition-colors disabled:opacity-50 cursor-pointer"
                >
                  <Power className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{t('networkSettings.stopServer')}</span>
                </button>
              )}
            </div>
          </section>
        </m.div>
      ) : (
        <m.div
          key="host-tab-security"
          {...(isHost ? getHostTabPanelProps('security') : {})}
          initial={shouldReduceMotion ? false : { opacity: 0, x: -14 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
        >

            {/* Main Toggle Card */}
            <ToggleCard
              title={t('officeSecurity.enableProtection')}
              description={t('officeSecurity.enableProtectionDesc')}
              checked={localEnabled}
              onChange={handleToggle}
              disabled={!isHost}
              activeColor="bg-[#10B981]"
              ariaLabel={t('officeSecurity.enableProtection')}
              className="mb-3"
            />

            {!isHost && (
              <div
                data-testid="office-security-host-only-notice"
                className="mb-3 px-3.5 py-2.5 rounded-xl bg-black/[0.04] dark:bg-white/[0.05] border border-black/[0.08] dark:border-white/[0.08] text-xs text-[#475569] dark:text-[#94A3B8] flex items-center gap-2"
              >
                <AlertCircle className="w-4 h-4 shrink-0 text-[#64748B] dark:text-[#94A3B8]" aria-hidden="true" />
                <span>{t('officeSecurity.hostOnlyNotice')}</span>
              </div>
            )}

            {/* Host Default Save Folder & Per-Transfer Receive Review */}
            {isHost && (onUpdateVaultDestination || onUpdateRoomSettings) && (
              <div className="space-y-3 mb-3">
                {onUpdateVaultDestination && (
                  <form
                    onSubmit={handleSaveDefaultFolder}
                    className="ab-card rounded-2xl p-4 border border-black/[0.06] dark:border-white/[0.08] space-y-2.5"
                  >
                    <div className="flex items-center gap-2">
                      <FolderOpen className="w-4 h-4 text-[#0071E3] dark:text-[#38BDF8] shrink-0" />
                      <div>
                        <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-white">
                          {t('header.saveFolder')}
                        </h4>
                        <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                          {t('officeSecurity.saveFolderDesc')}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        dir="ltr"
                        aria-label={t('header.saveFolder')}
                        value={defaultFolderInput}
                        onChange={(e) => {
                          setDefaultFolderInput(e.target.value);
                          if (defaultFolderError) setDefaultFolderError('');
                        }}
                        placeholder="~/Downloads/AirBridge"
                        className="ab-input flex-1 py-1.5 px-2.5 text-xs font-mono text-start"
                      />
                      <button
                        type="submit"
                        disabled={isSavingDefaultFolder}
                        className="ab-btn ab-btn-primary px-3 py-1.5 rounded-xl text-xs shrink-0 disabled:opacity-60 cursor-pointer"
                      >
                        {isSavingDefaultFolder ? t('officeSecurity.saving') : t('common.save')}
                      </button>
                    </div>
                    <LiveStatusRegion
                      politeness="assertive"
                      active={Boolean(defaultFolderError)}
                      data-testid="default-folder-error"
                    >
                      {defaultFolderError && (
                        <p className="text-[11px] font-medium text-red-600 dark:text-red-400">
                          {defaultFolderError}
                        </p>
                      )}
                    </LiveStatusRegion>
                  </form>
                )}

                {onUpdateRoomSettings && (
                  <ToggleCard
                    title={t('officeSecurity.receiveReviewTitle')}
                    description={t('officeSecurity.receiveReviewDesc')}
                    icon={<Inbox className="w-4 h-4 text-[#0071E3] dark:text-[#38BDF8]" />}
                    checked={localRequireReceiveReview}
                    onChange={handleToggleReceiveReview}
                    activeColor="bg-[#0071E3]"
                    ariaLabel={t('officeSecurity.receiveReviewAriaLabel')}
                  />
                )}
              </div>
            )}

            {/* Room Member Limit Selector */}
            {onUpdateRoomSettings && (
              <div className="ab-card rounded-2xl p-4 mb-3 border border-black/[0.06] dark:border-white/[0.08] space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-white">
                      {t('header.peopleLimit')}
                    </h4>
                    <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                      {t('header.peopleLimitDesc')}
                    </p>
                  </div>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={customLimit}
                    disabled={!isHost}
                    onChange={(e) => {
                      if (!isHost) return;
                      setCustomLimit(e.target.value);
                    }}
                    onBlur={() => {
                      if (!isHost) return;
                      const n = parseInt(customLimit, 10);
                      if (!isNaN(n) && n >= 0 && n <= 100 && n !== (roomSettings?.maxParticipants || 0)) {
                        onUpdateRoomSettings({ maxParticipants: n });
                      }
                    }}
                    className="ab-input w-16 text-center py-1 px-2 text-xs font-mono disabled:opacity-50 disabled:cursor-not-allowed"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {[
                    { label: t('common.unlimited'), val: 0 },
                    { label: '2', val: 2 },
                    { label: '5', val: 5 },
                    { label: '10', val: 10 },
                    { label: '20', val: 20 },
                  ].map((p) => {
                    const active = (roomSettings?.maxParticipants || 0) === p.val;
                    return (
                      <button
                        key={p.val}
                        type="button"
                        disabled={!isHost}
                        onClick={() => {
                          if (!isHost) return;
                          setCustomLimit(String(p.val));
                          onUpdateRoomSettings({ maxParticipants: p.val });
                        }}
                        className={`apple-press px-2.5 py-1 rounded-full text-[11px] font-mono border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                          active
                            ? 'bg-[#111827] text-white dark:bg-[#FAFAFA] dark:text-[#111113] border-transparent font-semibold'
                            : 'border-black/10 dark:border-white/10 text-[#64748B] dark:text-[#94A3B8]'
                        }`}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Strict Device Approval Gate (5-people group isolation) */}
            <AnimatePresence initial={false}>
              {localEnabled && (
                <m.div
                  key="whitelist-gate-card"
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
                  className="overflow-hidden px-1 -mx-1 py-0.5"
                >
                  <ToggleCard
                    title={t('officeSecurity.requireApproval')}
                    description={t('officeSecurity.requireApprovalDesc')}
                    icon={<Users className="w-4 h-4 text-[#0071E3] dark:text-[#38BDF8]" />}
                    checked={localRequireApproval}
                    onChange={handleToggleRequireApproval}
                    disabled={!isHost}
                    activeColor="bg-[#0071E3]"
                    ariaLabel={t('officeSecurity.requireApproval')}
                    className="mb-3"
                  />
                </m.div>
              )}
            </AnimatePresence>

            {/* Pending Requests Section (Live Host Gate) */}
            <AnimatePresence>
              {pendingRequests.length > 0 && onApproveDevice && (
                <m.div
                  key="pending-requests-container"
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                  className="mb-4 overflow-hidden"
                >
                  <div className="p-4 rounded-2xl bg-ab-accentSoft border border-[#0071E3]/30 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-ab-accent">
                        {t('officeSecurity.pendingRequests')} ({pendingRequests.length})
                      </span>
                    </div>
                    <div className="space-y-2">
                      <AnimatePresence>
                        {pendingRequests.map((req: any) => (
                          <m.div
                            key={req.id}
                            initial={{ opacity: 0, scale: 0.96, y: -4 }}
                            animate={{ opacity: 1, scale: 1, y: 0 }}
                            exit={{ opacity: 0, scale: 0.92, height: 0, marginBottom: 0, padding: 0 }}
                            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                            className="flex items-center justify-between p-3 rounded-xl bg-white dark:bg-[#1A1D26] border border-black/[0.08] dark:border-white/[0.08] shadow-sm gap-2 overflow-hidden"
                          >
                            <div className="min-w-0 flex-1">
                              <p className="text-xs font-bold text-[#0F1115] dark:text-white truncate">
                                {req.name}
                              </p>
                              <p className="text-[10px] text-ab-textSecondary font-mono mt-0.5">
                                {req.ip}
                              </p>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <button
                                type="button"
                                onClick={async () => {
                                  if (approvingId) return;
                                  setApprovingId(req.id);
                                  try {
                                    await onApproveDevice(req.id, true);
                                  } finally {
                                    setApprovingId(null);
                                  }
                                }}
                                disabled={approvingId === req.id}
                                className="ab-btn-success flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold active:scale-95 shadow-sm transition-all duration-150 disabled:opacity-60 cursor-pointer"
                                title={t('officeSecurity.approveAccessTitle')}
                              >
                                {approvingId === req.id ? (
                                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <UserCheck className="w-3.5 h-3.5" />
                                )}
                                <span>{t('officeSecurity.approve')}</span>
                              </button>
                              <button
                                type="button"
                                onClick={async () => {
                                  if (approvingId) return;
                                  setApprovingId(req.id);
                                  try {
                                    await onApproveDevice(req.id, false);
                                  } finally {
                                    setApprovingId(null);
                                  }
                                }}
                                disabled={approvingId === req.id}
                                className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-bold bg-red-500/10 hover:bg-red-500/20 active:scale-95 text-ab-danger border border-red-500/20 transition-all duration-150 disabled:opacity-60 cursor-pointer"
                                title={t('officeSecurity.deny')}
                              >
                                <UserX className="w-3.5 h-3.5" />
                                <span>{t('officeSecurity.deny')}</span>
                              </button>
                            </div>
                          </m.div>
                        ))}
                      </AnimatePresence>
                    </div>
                  </div>
                </m.div>
              )}
            </AnimatePresence>

            {/* Approved Devices Count */}
            <AnimatePresence>
              {localEnabled && localRequireApproval && (
                <m.div
                  key="approved-devices-count"
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.2 }}
                  className="overflow-hidden mb-3"
                >
                  <div className="px-3 py-2 rounded-xl bg-[#F8FAFC] dark:bg-white/[0.04] text-[11px] text-[#64748B] dark:text-[#94A3B8] flex items-center justify-between">
                    <span>{t('officeSecurity.approvedDevices')}:</span>
                    <span className="font-bold text-[#0F1115] dark:text-white">{approvedDevices.length} {t('common.devices')}</span>
                  </div>
                </m.div>
              )}
            </AnimatePresence>

            {/* PIN Card / Public Mode (Smooth Cross-fade) */}
            <AnimatePresence mode="wait">
              {localEnabled ? (
                <m.div
                  key="pin-card-section"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                  className="space-y-3"
                >
                  <div className="p-4 rounded-2xl bg-ab-surfaceAlt border border-black/[0.06] dark:border-white/[0.06] space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-ab-textSecondary">
                        {t('officeSecurity.currentPin')}
                      </span>
                      <button
                        type="button"
                        onClick={handleGenerateNewPin}
                        disabled={!isHost || isGeneratingPin}
                        className="apple-press ab-target-min px-1.5 text-[11px] font-semibold text-ab-accent gap-1 hover:underline cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed disabled:no-underline"
                      >
                        <RefreshCw className={`w-3 h-3 ${isGeneratingPin ? 'animate-spin' : ''}`} />
                        <span>{t('officeSecurity.regeneratePin')}</span>
                      </button>
                    </div>

                    <div className="flex items-center justify-between gap-3 bg-white dark:bg-[#0B0F19] px-4 py-2.5 rounded-xl border border-black/[0.08] dark:border-white/[0.08]">
                      <span className="font-mono text-2xl font-black tracking-widest text-[#0F1115] dark:text-white">
                        {officePin || customPin}
                      </span>
                      <button
                        onClick={handleCopyPin}
                        className="ab-btn ab-btn-primary px-3.5 py-1.5 rounded-xl text-xs"
                      >
                        {copiedPin ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copiedPin ? t('common.copied') : t('common.copy')}</span>
                      </button>
                    </div>

                    <p className="text-[11px] text-ab-textSecondary">
                      {t('officeSecurity.pinAccessHint')}
                    </p>
                  </div>

                  {/* Single-Use Join Link Button */}
                  <button
                    onClick={handleCopyLink}
                    className="ab-btn ab-btn-ghost w-full py-2.5 px-4 text-xs font-semibold cursor-pointer"
                  >
                    {copiedLink ? <Check className="w-4 h-4 text-[#10B981]" /> : <Copy className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />}
                    <span>{copiedLink ? t('officeSecurity.singleUseLinkCopied') : t('officeSecurity.copySingleUseLink')}</span>
                  </button>
                </m.div>
              ) : (
                <m.div
                  key="public-mode-section"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                  className="p-4 rounded-2xl bg-[#FFFBEB] dark:bg-[#78350F]/20 border border-[#F59E0B]/30 text-[#92400E] dark:text-[#FCD34D] text-xs space-y-1"
                >
                  <p className="font-bold flex items-center gap-1.5">
                    <ShieldAlert className="w-4 h-4 shrink-0" />
                    <span>{t('officeSecurity.publicModeTitle')}</span>
                  </p>
                  <p className="text-[11px] leading-relaxed">
                    {t('officeSecurity.publicModeDesc')}
                  </p>
                </m.div>
              )}
            </AnimatePresence>

            {/* TLS Fingerprint & Live Security Audit Log (Host-only) */}
            {isHost && (
              <div className="mt-4 pt-4 border-t border-black/[0.06] dark:border-white/[0.06] space-y-2.5">
                {serverInfo?.tlsFingerprint && (
                  <div className="p-2.5 rounded-xl bg-[#F8FAFC] dark:bg-white/[0.04] border border-black/[0.05] dark:border-white/[0.06] text-[11px] space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[#0F1115] dark:text-white">
                        {t('officeSecurity.tlsFingerprintLabel')}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopyFingerprint()}
                        aria-label={t('officeSecurity.copyTlsFingerprint')}
                        className="apple-press inline-flex items-center gap-1 px-2 py-1 min-h-[24px] rounded-lg bg-white dark:bg-white/[0.08] border border-black/[0.1] dark:border-white/[0.12] hover:bg-black/[0.04] dark:hover:bg-white/[0.14] text-[10px] font-semibold text-[#0F1115] dark:text-white shrink-0 transition-colors cursor-pointer"
                      >
                        {copiedFingerprint ? (
                          <Check className="w-3 h-3 text-[#059669] dark:text-emerald-400" aria-hidden="true" />
                        ) : (
                          <Copy className="w-3 h-3 text-[#475569] dark:text-[#CBD5E1]" aria-hidden="true" />
                        )}
                        <span>{copiedFingerprint ? t('common.copied') : t('common.copy')}</span>
                      </button>
                    </div>
                    <span dir="ltr" className="font-mono text-[10px] text-[#475569] dark:text-[#94A3B8] break-all block text-start">
                      {serverInfo.tlsFingerprint}
                    </span>
                  </div>
                )}

                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[#64748B] dark:text-[#94A3B8] flex items-center gap-1.5">
                    <Activity className="w-3.5 h-3.5 text-[#10B981]" />
                    <span>{t('officeSecurity.auditLogTitle')}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void fetchAuditEvents()}
                    disabled={auditState.loading}
                    className="ab-target-min px-1.5 text-[11px] font-semibold text-[#0071E3] dark:text-[#38BDF8] gap-1 hover:underline disabled:opacity-60 cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${auditState.loading ? 'animate-spin' : ''}`} />
                    <span>{t('common.refresh')}</span>
                  </button>
                </div>

                <LiveStatusRegion
                  politeness="assertive"
                  active={Boolean(auditState.error)}
                  data-testid="audit-log-error"
                >
                  {auditState.error && (
                    <div className="flex items-start justify-between gap-2 p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-500/30 text-[11px] text-red-700 dark:text-red-300">
                      <div className="flex items-start gap-1.5 min-w-0">
                        <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                        <span className="leading-snug">{auditState.error}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void fetchAuditEvents()}
                        disabled={auditState.loading}
                        className="apple-press shrink-0 px-2.5 py-1 min-h-[24px] rounded-lg bg-red-700 hover:bg-red-800 dark:bg-red-500 dark:hover:bg-red-400 text-white dark:text-zinc-950 text-[10px] font-semibold transition-colors disabled:opacity-60 cursor-pointer"
                      >
                        {t('common.retry')}
                      </button>
                    </div>
                  )}
                </LiveStatusRegion>

                {auditViewState === 'loading' ? (
                  <div
                    data-testid="audit-log-loading"
                    className="space-y-1.5"
                  >
                    <span className="sr-only">{t('officeSecurity.auditLoading')}</span>
                    {[0, 1, 2].map((skeletonIdx) => (
                      <div
                        key={skeletonIdx}
                        aria-hidden="true"
                        className="px-2.5 py-2 rounded-lg bg-[#F8FAFC] dark:bg-white/[0.04] border border-black/[0.04] dark:border-white/[0.06] animate-pulse space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="h-2.5 w-28 rounded bg-black/[0.08] dark:bg-white/[0.1]" />
                          <div className="h-2.5 w-20 rounded bg-black/[0.06] dark:bg-white/[0.08]" />
                        </div>
                        <div className="h-2 w-4/5 rounded bg-black/[0.06] dark:bg-white/[0.08]" />
                      </div>
                    ))}
                  </div>
                ) : auditViewState === 'empty' ? (
                  <p className="text-[11px] text-[#64748B] dark:text-[#94A3B8] py-2 px-3 rounded-xl bg-[#F8FAFC] dark:bg-white/[0.04]">
                    {t('officeSecurity.noAuditEvents')}
                  </p>
                ) : auditViewState === 'list' || auditViewState === 'stale_error' ? (
                  <ScrollableRegion
                    role="region"
                    aria-label={t('officeSecurity.auditLogAriaLabel')}
                    className="max-h-44 overflow-y-auto space-y-1.5 pe-1"
                  >
                    {auditState.events.map((ev) => {
                      const eventLabel = translateSecurityAuditEventType(locale, ev.type);
                      const hasDetail = Boolean(ev.detail && ev.detail.trim().length > 0);
                      const isExpanded = expandedAuditIds.has(ev.id);
                      return (
                        <div
                          key={ev.id}
                          className="px-2.5 py-1.5 rounded-lg bg-[#F8FAFC] dark:bg-white/[0.04] border border-black/[0.04] dark:border-white/[0.06] text-[10px]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span
                              title={ev.type}
                              className="font-semibold text-[#0F1115] dark:text-white truncate min-w-0"
                            >
                              {eventLabel}
                            </span>
                            <span className="font-mono text-[#475569] dark:text-[#94A3B8] shrink-0">
                              {ev.ip ? `${ev.ip} · ` : ''}{new Date(ev.timestamp).toLocaleTimeString(locale)}
                            </span>
                          </div>
                          {hasDetail && (
                            <button
                              type="button"
                              onClick={() => setExpandedAuditIds((prev) => toggleExpandedAuditId(prev, ev.id))}
                              aria-expanded={isExpanded}
                              title={ev.detail}
                              className="w-full min-h-[24px] py-1 text-start mt-0.5 text-[#475569] dark:text-[#CBD5E1] hover:text-[#0F1115] dark:hover:text-white flex items-start justify-between gap-1.5 transition-colors cursor-pointer"
                            >
                              <span className={isExpanded ? 'whitespace-pre-wrap break-words min-w-0 flex-1' : 'truncate min-w-0 flex-1'}>
                                {ev.detail}
                              </span>
                              {isExpanded ? (
                                <ChevronUp className="w-3 h-3 shrink-0 mt-0.5" aria-hidden="true" />
                              ) : (
                                <ChevronDown className="w-3 h-3 shrink-0 mt-0.5" aria-hidden="true" />
                              )}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </ScrollableRegion>
                ) : null}
              </div>
            )}

            {/* Explanatory footer */}
            <div className="mt-5 pt-3 border-t border-black/[0.06] dark:border-white/[0.06] text-center">
              <p className="text-[10px] text-[#64748B] dark:text-[#94A3B8]">
                {t('officeSecurity.hostApprovalFooter')}
              </p>
              {!isHost && installedVersionTag && (
                <p
                  data-testid="settings-readonly-version"
                  className="mt-1.5 text-[11px] font-mono text-[#64748B] dark:text-[#94A3B8]"
                >
                  {t('aboutUpdates.readonlyVersion', { version: installedVersionTag })}
                </p>
              )}
            </div>
        </m.div>
      )}
      </div>

      {/* Pinned Sticky Network Footer & Collapsible About & Updates Disclosure */}
      {effectiveHostTab === 'network' && isHost && (
        <div className="shrink-0 border-t border-black/[0.08] dark:border-white/[0.08] bg-white/95 dark:bg-zinc-950/95">
          <LiveStatusRegion
            politeness="assertive"
            active={Boolean(netError)}
            data-testid="network-settings-error"
          >
            {netError && (
              <div className="flex items-center justify-between gap-2 px-6 pt-2.5 sm:px-7">
                <p className="text-xs font-medium text-red-600 dark:text-red-400">
                  {netError}
                </p>
                {netLoadFailed && (
                  <button
                    type="button"
                    onClick={() => void fetchNetworkSettings()}
                    disabled={loadingNetwork}
                    className="min-h-[24px] px-2 py-0.5 rounded-lg text-xs font-semibold text-[#0071E3] dark:text-[#38BDF8] hover:underline shrink-0 disabled:opacity-50 cursor-pointer"
                  >
                    {t('common.retry')}
                  </button>
                )}
              </div>
            )}
          </LiveStatusRegion>

          <LiveStatusRegion
            politeness="assertive"
            active={pendingUnsavedAction !== null}
            data-testid="network-unsaved-prompt"
          >
            {pendingUnsavedAction !== null && (
              <div className="mx-6 mt-3 sm:mx-7 p-3 rounded-xl bg-[#FFFBEB] dark:bg-amber-950/35 border border-[#F59E0B]/40 dark:border-amber-500/30 space-y-2.5">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-[#B45309] dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-[#78350F] dark:text-amber-300">
                      {t('networkSettings.unsavedPromptTitle')}
                    </p>
                    <p className="text-xs text-[#92400E] dark:text-amber-200/90 mt-0.5 leading-snug">
                      {t('networkSettings.unsavedPromptDesc')}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setPendingUnsavedAction(null)}
                    disabled={isSavingNetwork}
                    className="min-h-[28px] px-3 py-1 rounded-full text-xs font-medium text-[#78350F] dark:text-amber-200 hover:bg-amber-500/10 transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                  >
                    {t('networkSettings.keepEditing')}
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmDiscardAndContinue}
                    disabled={isSavingNetwork}
                    className="min-h-[28px] px-3 py-1 rounded-full border border-[#B45309]/30 dark:border-amber-400/30 bg-white dark:bg-zinc-900 text-[#78350F] dark:text-amber-200 hover:bg-amber-50 dark:hover:bg-amber-950/60 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                  >
                    {t('networkSettings.discardChanges')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleConfirmSaveAndContinue()}
                    disabled={isSavingNetwork}
                    className="min-h-[28px] px-3.5 py-1 rounded-full bg-[#111827] hover:bg-[#1F2937] text-white dark:bg-white dark:hover:bg-zinc-200 dark:text-zinc-950 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                  >
                    {isSavingNetwork ? t('officeSecurity.saving') : t('networkSettings.saveAndContinue')}
                  </button>
                </div>
              </div>
            )}
          </LiveStatusRegion>

          {/* Sticky Save Bar */}
          <div
            data-testid="network-sticky-save-bar"
            data-dirty={isNetworkDirty ? 'true' : 'false'}
            className={`px-6 py-3 sm:px-7 flex flex-wrap items-center gap-2 ${
              isNetworkDirty
                ? 'justify-between bg-black/[0.025] dark:bg-white/[0.03]'
                : 'justify-end'
            }`}
          >
            {isNetworkDirty && (
              <div className="flex items-center gap-1.5 text-xs font-medium text-[#334155] dark:text-zinc-300">
                <span className="w-2 h-2 rounded-full bg-[#B45309] dark:bg-amber-400 shrink-0" aria-hidden="true" />
                <span>{t('networkSettings.unsavedChanges')}</span>
              </div>
            )}
            <div className="flex items-center gap-2 ms-auto">
              {isNetworkDirty && (
                <button
                  type="button"
                  onClick={handleDiscardNetworkDraft}
                  disabled={isSavingNetwork || networkInputsDisabled}
                  className="apple-press min-h-[34px] px-3.5 py-1.5 rounded-full border border-black/[0.14] dark:border-white/[0.16] bg-white dark:bg-zinc-900 hover:bg-black/[0.04] dark:hover:bg-white/[0.08] text-[#0F1115] dark:text-white text-xs font-semibold transition-colors disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                >
                  {t('networkSettings.discardChanges')}
                </button>
              )}
              <button
                type="button"
                onClick={handleSaveNetworkSettings}
                disabled={isSavingNetwork || networkInputsDisabled}
                className="apple-press min-h-[34px] px-4 py-1.5 rounded-full bg-[#111827] hover:bg-[#1F2937] text-white dark:bg-white dark:hover:bg-zinc-200 dark:text-zinc-950 text-xs font-semibold shadow-sm transition-colors disabled:opacity-60 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
              >
                {isSavingNetwork ? t('officeSecurity.saving') : t('networkSettings.saveButton')}
              </button>
            </div>
          </div>

          {/* Collapsible About & Updates Footer Disclosure */}
          <div className="border-t border-black/[0.06] dark:border-white/[0.06]">
            <button
              type="button"
              data-testid="about-updates-toggle"
              aria-expanded={aboutUpdatesExpanded}
              onClick={() => setAboutUpdatesExpanded((prev) => !prev)}
              className="w-full min-h-[38px] px-6 py-2 sm:px-7 flex items-center justify-between gap-2 text-xs font-medium text-[#475569] dark:text-zinc-300 hover:text-[#0F1115] dark:hover:text-white hover:bg-black/[0.03] dark:hover:bg-white/[0.04] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#0071E3]"
            >
              <span className="truncate">
                {t('aboutUpdates.title')}
                {installedVersionTag ? ` · ${installedVersionTag}` : ''}
              </span>
              <ChevronRight
                className={`w-4 h-4 shrink-0 transition-transform duration-150 ${
                  aboutUpdatesExpanded ? 'rotate-90' : ''
                }`}
                aria-hidden="true"
              />
            </button>

            {aboutUpdatesExpanded && (
              <section
                data-testid="about-updates-card"
                className="px-6 pb-4 pt-2 sm:px-7 space-y-3 border-t border-black/[0.05] dark:border-white/[0.05] max-h-56 overflow-y-auto"
              >
                <div className="flex items-start sm:items-center justify-between gap-3 flex-wrap sm:flex-nowrap">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-medium text-[#0F1115] dark:text-white leading-tight">
                        {t('aboutUpdates.installedVersion')}
                      </span>
                      {installedVersionTag && (
                        <span
                          dir="ltr"
                          data-testid="about-updates-version"
                          className="font-mono text-xs font-medium px-2 py-0.5 rounded-md bg-black/[0.04] dark:bg-white/[0.07] border border-black/[0.08] dark:border-white/[0.1] text-[#0F1115] dark:text-zinc-100"
                        >
                          {installedVersionTag}
                        </span>
                      )}
                    </div>
                    <p
                      data-testid="about-updates-status"
                      className="text-xs text-[#475569] dark:text-zinc-300 mt-1 leading-snug"
                    >
                      {updateStatusSummary}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1">
                      <span className="text-xs text-[#64748B] dark:text-zinc-400">
                        {lastCheckedLabel}
                      </span>
                      <a
                        href={releaseNotesUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="about-updates-release-notes"
                        className="inline-flex items-center min-h-[24px] text-xs font-medium text-[#0071E3] dark:text-[#38BDF8] hover:underline"
                      >
                        {t('aboutUpdates.viewReleaseNotes')}
                      </a>
                    </div>
                  </div>

                  <button
                    type="button"
                    data-testid="about-updates-check-btn"
                    onClick={() => void handleCheckForUpdates()}
                    disabled={updateStatusBusy}
                    className="shrink-0 inline-flex items-center gap-1.5 px-3.5 py-1.5 min-h-[32px] rounded-full border border-black/[0.12] dark:border-white/[0.14] bg-black/[0.03] hover:bg-black/[0.07] dark:bg-white/[0.06] dark:hover:bg-white/[0.12] text-[#0F1115] dark:text-white text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${updateStatusBusy ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    <span>
                      {updateStatusBusy
                        ? t('aboutUpdates.checking')
                        : t('aboutUpdates.checkForUpdates')}
                    </span>
                  </button>
                </div>

                <LiveStatusRegion
                  politeness="assertive"
                  active={Boolean(updateCheckError)}
                  data-testid="about-updates-error"
                >
                  {updateCheckError && (
                    <p className="text-xs font-medium text-red-600 dark:text-red-400">
                      {updateCheckError}
                    </p>
                  )}
                </LiveStatusRegion>

                <LiveStatusRegion
                  politeness="polite"
                  active={isUpdateReady}
                  data-testid="about-updates-ready-callout"
                >
                  {isUpdateReady && (
                    <div className="rounded-xl bg-[#FFFBEB] dark:bg-amber-950/30 border border-[#F59E0B]/40 dark:border-amber-500/30 p-3 flex items-start gap-2.5">
                      <Info
                        className="w-4 h-4 text-[#B45309] dark:text-amber-400 shrink-0 mt-0.5"
                        aria-hidden="true"
                      />
                      <div className="min-w-0 text-xs text-[#92400E] dark:text-amber-200 leading-relaxed">
                        <p className="font-semibold text-[#78350F] dark:text-amber-300">
                          {readyVersionTag
                            ? t('aboutUpdates.readyCalloutTitle', { version: readyVersionTag })
                            : t('aboutUpdates.readyCalloutTitleGeneric')}
                        </p>
                        <p className="mt-0.5">
                          {t('aboutUpdates.readyCalloutBodyBefore')}{' '}
                          <code
                            dir="ltr"
                            className="font-mono text-[11px] bg-amber-100/90 dark:bg-amber-900/50 px-1.5 py-0.5 rounded text-[#78350F] dark:text-amber-100"
                          >
                            airbridge restart
                          </code>{' '}
                          {t('aboutUpdates.readyCalloutBodyAfter')}
                        </p>
                      </div>
                    </div>
                  )}
                </LiveStatusRegion>
              </section>
            )}
          </div>
        </div>
      )}
    </AccessibleModal>
  );
};
