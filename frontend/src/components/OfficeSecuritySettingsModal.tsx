import { serverOrigin, serverUrl as buildServerUrl } from '../utils/serverUrl';
import React, { useState, useEffect, useCallback, useId, useMemo, useReducer, useRef } from 'react';
import { useReducedMotion } from 'framer-motion';
import { X, ShieldCheck } from 'lucide-react';
import { copyToClipboard } from '../utils/clipboard';
import { getAuthHeaders } from '../utils/device';
import { appendJoinTicket, mintJoinTicket } from '../utils/pairing';
import { formatApiError, isCapabilitySupported } from '../utils/serverCapabilities';
import type { PickVaultFolderResult, RoomSettings } from '../hooks/useWebSocket';
import {
  DEFAULT_HOST_CLIPBOARD_SYNC_POLICY,
  type HostClipboardSyncState,
  type HostClipboardSyncUpdateResult,
} from '../utils/hostClipboardSync';
import { AccessibleModal } from './AccessibleModal';
import type { FocusTargetResolver } from '../utils/focusManagement';
import { ConfirmModal } from './ConfirmModal';
import { SlidingIndicator } from './SlidingIndicator';
import { SecurityTabPanel, type RemoteHostControlKey } from './SecurityTabPanel';
import { NetworkTabPanel, type ManualRedirectFallback } from './NetworkTabPanel';
import { SystemAboutTabPanel } from './SystemAboutTabPanel';
import { useTranslation } from '../i18n';
import { useTabList } from '../hooks/useTabList';
import { useStatusAnnouncement } from '../hooks/useStatusAnnouncement';
import { useVisibilityAwarePoll } from '../hooks/useVisibilityAwarePoll';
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
  type NetworkSettings,
  type TransferSpeedPresetId,
} from '../utils/networkInterfaceFilter';
import {
  probeTargetOriginReachable,
  resolveRestartTarget,
} from '../utils/serverLifecycleTransition';
import { isAbortError } from '../utils/abortError';
import {
  createInitialSecurityAuditState,
  getAuditLogViewState,
  securityAuditReducer,
  toggleExpandedAuditId,
} from '../utils/securityAuditHelpers';
import {
  formatLastCheckedLabel,
  formatVersionTag,
  getRemainingCooldownSecondsFromDeadline,
  getSafeReleaseNotesUrl,
  getUpdateStatusSummary,
  isUpdateStatusActive,
  shouldStopUpdateStatusPoll,
  type UpdateStatusInfo,
} from '../utils/updateStatus';

const UPDATE_STATUS_POLL_INTERVAL_MS = 2000;
const MAX_CONSECUTIVE_UPDATE_POLL_FAILURES = 3;

export type HostSettingsTabId = 'security' | 'network' | 'system';
const HOST_SETTINGS_TABS: readonly HostSettingsTabId[] = ['security', 'network', 'system'];

type PendingDiscardAction =
  | { type: 'close' }
  | { type: 'tab'; tab: HostSettingsTabId };

interface OfficeSecuritySettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  fallbackReturnFocusTarget?: FocusTargetResolver;
  initialTab?: HostSettingsTabId;
  officeSecurityEnabled: boolean;
  officePin: string;
  serverUrl?: string;
  serverInfo?: any;
  roomSettings?: RoomSettings;
  onUpdateRoomSettings?: (patch: Partial<RoomSettings>) => Promise<boolean>;
  onUpdateVaultDestination?: (destination: string) => Promise<{ ok: boolean; downloadsDir?: string; error?: string }>;
  onPickVaultFolder?: (initialPath?: string) => Promise<PickVaultFolderResult>;
  onConfigureSecurity: (enabled: boolean, pin?: string, requireApproval?: boolean) => Promise<boolean>;
  onApproveDevice?: (deviceId: string, approved: boolean) => Promise<boolean>;
  hostClipboardPolicy?: HostClipboardSyncState;
  isUpdatingHostClipboardPolicy?: boolean;
  onUpdateHostClipboardPolicy?: (
    patch: Partial<HostClipboardSyncState>,
  ) => Promise<HostClipboardSyncUpdateResult>;
  onServerStopped?: () => void;
  showToast: (msg: string) => void;
}

export const OfficeSecuritySettingsModal: React.FC<OfficeSecuritySettingsModalProps> = ({
  isOpen,
  onClose,
  fallbackReturnFocusTarget,
  initialTab,
  officeSecurityEnabled,
  officePin,
  serverUrl = '',
  serverInfo,
  roomSettings,
  onUpdateRoomSettings,
  onUpdateVaultDestination,
  onPickVaultFolder,
  onConfigureSecurity,
  onApproveDevice,
  hostClipboardPolicy,
  isUpdatingHostClipboardPolicy = false,
  onUpdateHostClipboardPolicy,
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
  const [isPickingDefaultFolder, setIsPickingDefaultFolder] = useState(false);
  const [defaultFolderError, setDefaultFolderError] = useState('');
  const [updatingRemoteHostControlKey, setUpdatingRemoteHostControlKey] = useState<RemoteHostControlKey | null>(null);
  const [auditState, dispatchAudit] = useReducer(
    securityAuditReducer,
    Boolean(isOpen && serverInfo?.isHost),
    createInitialSecurityAuditState
  );
  const [expandedAuditIds, setExpandedAuditIds] = useState<Set<string>>(() => new Set());

  // Host Settings tab state (Security & Room, Network, System & About)
  const [prevIsOpen, setPrevIsOpen] = useState(isOpen);
  const [activeHostTab, setActiveHostTab] = useState<HostSettingsTabId>(initialTab ?? 'security');
  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen);
    if (isOpen) {
      setActiveHostTab(initialTab ?? 'security');
    }
  }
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
  const [manualRedirectFallback, setManualRedirectFallback] = useState<ManualRedirectFallback | null>(null);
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
  const [updateCooldownDeadlineMs, setUpdateCooldownDeadlineMs] = useState<number | null>(null);
  const [updateCooldownNowMs, setUpdateCooldownNowMs] = useState<number>(() => Date.now());
  const [isApplyingUpdateRestart, setIsApplyingUpdateRestart] = useState<boolean>(false);
  const networkAbortRef = useRef<AbortController | null>(null);
  const networkRequestIdRef = useRef<number>(0);
  const updateStatusAbortRef = useRef<AbortController | null>(null);
  const updatePollFailureCountRef = useRef<number>(0);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const isHost = Boolean(serverInfo?.isHost);
  const canUseQrJoinTickets = isCapabilitySupported(serverInfo?.capabilities, 'qrJoinTickets');
  const canUpdateRoomSettings = isCapabilitySupported(serverInfo?.capabilities, 'roomSettings');
  const canUpdateVaultDestination = isCapabilitySupported(
    serverInfo?.capabilities,
    'vaultDestination'
  );
  const canPickVaultFolder = isCapabilitySupported(
    serverInfo?.capabilities,
    'folderPicker'
  );
  const canManageNetworkSettings = isCapabilitySupported(
    serverInfo?.capabilities,
    'networkSettings'
  );
  const canManageAutostart = isCapabilitySupported(serverInfo?.capabilities, 'autostart');
  const canApplyUpdateRestart = isCapabilitySupported(
    serverInfo?.capabilities,
    'updateApplyRestart'
  );

  const visibleHostTabs = useMemo<readonly HostSettingsTabId[]>(
    () => (canManageNetworkSettings ? HOST_SETTINGS_TABS : ['security', 'system']),
    [canManageNetworkSettings]
  );

  const effectiveHostTab: HostSettingsTabId = !isHost
    ? 'security'
    : activeHostTab === 'network' && !canManageNetworkSettings
      ? 'security'
      : activeHostTab;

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
    setManualRedirectFallback(null);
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
    setManualRedirectFallback(null);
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
    tabs: visibleHostTabs,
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

  const fetchAuditEvents = useCallback(
    async (options?: { signal?: AbortSignal; skipFetchStart?: boolean }) => {
      if (!isHost) return;
      const externalSignal = options?.signal;
      let ownedController: AbortController | null = null;
      let signal: AbortSignal;
      if (externalSignal) {
        signal = externalSignal;
      } else {
        auditAbortRef.current?.abort();
        ownedController = new AbortController();
        auditAbortRef.current = ownedController;
        signal = ownedController.signal;
      }
      if (!options?.skipFetchStart) {
        dispatchAudit({ type: 'FETCH_START' });
      }
      try {
        const res = await fetch(buildServerUrl('/api/office/security-audit?limit=15'), {
          headers: getAuthHeaders(),
          signal,
        });
        if (signal.aborted) return;
        if (!res.ok) {
          dispatchAudit({
            type: 'FETCH_ERROR',
            error: tRef.current('officeSecurity.auditLoadFailed'),
          });
          return;
        }
        const data = await res.json().catch(() => null);
        if (signal.aborted) return;
        if (Array.isArray(data?.events)) {
          dispatchAudit({ type: 'FETCH_SUCCESS', events: data.events });
        } else {
          dispatchAudit({
            type: 'FETCH_ERROR',
            error: tRef.current('officeSecurity.auditLoadFailed'),
          });
        }
      } catch (err) {
        if (signal.aborted || isAbortError(err)) return;
        dispatchAudit({
          type: 'FETCH_ERROR',
          error: tRef.current('officeSecurity.auditLoadFailed'),
        });
      } finally {
        if (ownedController && auditAbortRef.current === ownedController) {
          auditAbortRef.current = null;
        }
      }
    },
    [isHost]
  );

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
      setLoadingNetwork(canManageNetworkSettings);
      setAutostartLoading(canManageAutostart);
      if (!canManageAutostart) {
        setAutostartSupported(false);
      }
      setConfirmingStop(false);
      setNetLoadFailed(false);
      setNetError('');
      setManualRedirectFallback(null);
      setSystemError('');
      setPendingDiscardAction(null);
      setUpdateCheckError('');
      setRefreshingAdapters(false);
    } else {
      setLoadingNetwork(false);
      setAutostartLoading(false);
      setConfirmingStop(false);
      setManualRedirectFallback(null);
      setPendingDiscardAction(null);
      setUpdateCheckError('');
      setRefreshingAdapters(false);
    }
  }

  useEffect(() => {
    if (!shouldLoadAudit) return;
    const controller = new AbortController();
    void fetchAuditEvents({ signal: controller.signal, skipFetchStart: true });
    return () => {
      controller.abort();
    };
  }, [shouldLoadAudit, fetchAuditEvents]);

  const hydrateNetworkSettingsState = useCallback(
    (
      rawSettings: Record<string, unknown> | Partial<NetworkSettings> | null | undefined,
      fallbackSettings?: NetworkSettings
    ) => {
      const ns = rawSettings && typeof rawSettings === 'object' ? rawSettings : null;
      const hasHttpPort = typeof ns?.httpPort === 'number';
      const hasHttpsEnabled = typeof ns?.httpsEnabled === 'boolean';
      const hasHttpsPort = typeof ns?.httpsPort === 'number';
      const hasValidFilterMode =
        ns?.interfaceFilterMode === 'none' ||
        ns?.interfaceFilterMode === 'allowlist' ||
        ns?.interfaceFilterMode === 'blocklist';
      const hasPatterns = Array.isArray(ns?.interfacePatterns);

      const nextHttpPort = hasHttpPort
        ? String(ns.httpPort)
        : String(fallbackSettings?.httpPort ?? '5050');
      const nextHttpsEnabled = hasHttpsEnabled
        ? (ns.httpsEnabled as boolean)
        : Boolean(fallbackSettings?.httpsEnabled ?? false);
      const nextHttpsPort = hasHttpsPort
        ? String(ns.httpsPort)
        : String(fallbackSettings?.httpsPort ?? '5443');
      const nextFilterMode: InterfaceFilterMode = hasValidFilterMode
        ? (ns.interfaceFilterMode as InterfaceFilterMode)
        : (fallbackSettings?.interfaceFilterMode ?? 'none');
      const nextPatterns = hasPatterns
        ? (ns.interfacePatterns as unknown[]).filter(
            (p: unknown): p is string => typeof p === 'string'
          )
        : fallbackSettings
          ? [...fallbackSettings.interfacePatterns]
          : [];
      const nextRateLimit =
        typeof ns?.transferRateLimitBytesPerSec === 'number'
          ? ns.transferRateLimitBytesPerSec
          : (fallbackSettings?.transferRateLimitBytesPerSec ?? 0);

      if (hasHttpPort || fallbackSettings) setNetHttpPort(nextHttpPort);
      if (hasHttpsEnabled || fallbackSettings) setNetHttpsEnabled(nextHttpsEnabled);
      if (hasHttpsPort || fallbackSettings) setNetHttpsPort(nextHttpsPort);
      if (hasValidFilterMode || fallbackSettings) setNetFilterMode(nextFilterMode);
      if (hasPatterns || fallbackSettings) setNetPatterns(nextPatterns);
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
    },
    []
  );

  const executeNetworkSettingsFetch = useCallback(async (adaptersOnly: boolean) => {
    if (!isHost) return;
    if (!canManageNetworkSettings && (!canManageAutostart || adaptersOnly)) {
      setLoadingNetwork(false);
      setRefreshingAdapters(false);
      setAutostartLoading(false);
      if (!canManageAutostart) {
        setAutostartSupported(false);
      }
      return;
    }
    networkAbortRef.current?.abort();
    const controller = new AbortController();
    networkAbortRef.current = controller;
    const requestId = ++networkRequestIdRef.current;

    try {
      if (!adaptersOnly) {
        if (canManageAutostart) {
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
        } else {
          setAutostartSupported(false);
          setAutostartLoading(false);
        }
      }

      if (!canManageNetworkSettings) {
        return;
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
        setNetError(
          formatApiError({
            status: res.status,
            data,
            fallback: tRef.current('networkSettings.loadError'),
            unavailableMessage: tRef.current('errors.featureUnavailable'),
          })
        );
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
          hydrateNetworkSettingsState(ns);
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
        isAbortError(err) ||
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
  }, [canManageAutostart, canManageNetworkSettings, hydrateNetworkSettingsState, isHost]);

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
    updatePollFailureCountRef.current = 0;
    const controller = new AbortController();
    updateStatusAbortRef.current = controller;
    fetch(buildServerUrl('/api/update/status'), {
      headers: getAuthHeaders(),
      signal: controller.signal,
    })
      .then(async (res) => {
        if (cancelled) return;
        setUpdateCooldownNowMs(Date.now());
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
      updatePollFailureCountRef.current = 0;
      controller.abort();
      if (updateStatusAbortRef.current === controller) {
        updateStatusAbortRef.current = null;
      }
    };
  }, [isOpen, isHost]);

  const pollUpdateStatus = useCallback(
    async (signal: AbortSignal): Promise<boolean> => {
      try {
        const res = await fetch(buildServerUrl('/api/update/status'), {
          headers: getAuthHeaders(),
          signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json().catch(() => null);
        if (!data || typeof data !== 'object') {
          throw new Error('Invalid update status payload');
        }
        const nextStatus = data as UpdateStatusInfo;
        updatePollFailureCountRef.current = 0;
        setUpdateStatus(nextStatus);
        setUpdateCheckError('');
        return shouldStopUpdateStatusPoll(nextStatus.status);
      } catch (err) {
        if (signal.aborted || isAbortError(err)) {
          return false;
        }
        updatePollFailureCountRef.current += 1;
        if (updatePollFailureCountRef.current >= MAX_CONSECUTIVE_UPDATE_POLL_FAILURES) {
          updatePollFailureCountRef.current = 0;
          if (isHost) {
            setUpdateCheckError(tRef.current('aboutUpdates.checkFailed'));
          }
          setUpdateStatus((prev) =>
            prev && isUpdateStatusActive(prev.status) ? { ...prev, status: 'error' } : prev
          );
          return true;
        }
        return false;
      }
    },
    [isHost]
  );

  useVisibilityAwarePoll({
    enabled: Boolean(isOpen && isUpdateStatusActive(updateStatus?.status)),
    intervalMs: UPDATE_STATUS_POLL_INTERVAL_MS,
    poll: pollUpdateStatus,
  });

  useEffect(() => {
    if (!isOpen || updateCooldownDeadlineMs === null) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setUpdateCooldownNowMs(now);
      if (now >= updateCooldownDeadlineMs) {
        setUpdateCooldownDeadlineMs(null);
      }
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [isOpen, updateCooldownDeadlineMs]);

  const handleCheckForUpdates = useCallback(async () => {
    if (!isHost || isCheckingUpdates || isApplyingUpdateRestart) return;
    setIsCheckingUpdates(true);
    setUpdateCheckError('');
    updatePollFailureCountRef.current = 0;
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
        const nextStatus = data as UpdateStatusInfo;
        setUpdateStatus(nextStatus);
        if (
          typeof nextStatus.cooldownRemainingMs === 'number' &&
          Number.isFinite(nextStatus.cooldownRemainingMs) &&
          nextStatus.cooldownRemainingMs > 0
        ) {
          const now = Date.now();
          setUpdateCooldownNowMs(now);
          setUpdateCooldownDeadlineMs(now + nextStatus.cooldownRemainingMs);
        } else {
          setUpdateCooldownDeadlineMs(null);
        }
      }
    } catch {
      setUpdateCheckError(tRef.current('aboutUpdates.checkFailed'));
    } finally {
      setIsCheckingUpdates(false);
    }
  }, [isHost, isCheckingUpdates, isApplyingUpdateRestart]);

  const handleApplyUpdateRestart = useCallback(async () => {
    if (
      !isHost ||
      !canApplyUpdateRestart ||
      isApplyingUpdateRestart ||
      isRestartingServer ||
      isStoppingServer
    ) {
      return;
    }
    setIsApplyingUpdateRestart(true);
    setUpdateCheckError('');
    try {
      const res = await fetch(buildServerUrl('/api/update/apply-restart'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAuthHeaders(),
        },
        body: '{}',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setUpdateCheckError(
          formatApiError({
            status: res.status,
            data,
            fallback: tRef.current('aboutUpdates.restartFailed'),
            unavailableMessage: tRef.current('aboutUpdates.manualRestartGuidance'),
          })
        );
        setIsApplyingUpdateRestart(false);
        return;
      }

      showToast(tRef.current('aboutUpdates.restartReconnecting'));

      if (typeof window !== 'undefined') {
        const reachable = await probeTargetOriginReachable(window.location.origin, {
          timeoutMs: 15000,
          intervalMs: 300,
          initialDelayMs: 600,
        });
        if (!reachable) {
          setUpdateCheckError(tRef.current('aboutUpdates.restartTimeout'));
          setIsApplyingUpdateRestart(false);
          return;
        }
        window.location.reload();
        return;
      }
      setIsApplyingUpdateRestart(false);
    } catch {
      setUpdateCheckError(tRef.current('aboutUpdates.restartFailed'));
      setIsApplyingUpdateRestart(false);
    }
  }, [
    canApplyUpdateRestart,
    isHost,
    isApplyingUpdateRestart,
    isRestartingServer,
    isStoppingServer,
    showToast,
  ]);

  const installedVersionTag = formatVersionTag(updateStatus?.currentVersion);
  const readyVersionTag = formatVersionTag(
    updateStatus?.downloadedVersion || updateStatus?.latestVersion
  );
  const releaseNotesUrl = getSafeReleaseNotesUrl(updateStatus);
  const updateStatusBusy =
    isCheckingUpdates || isUpdateStatusActive(updateStatus?.status);
  const updateCooldownSeconds = getRemainingCooldownSecondsFromDeadline(
    updateCooldownDeadlineMs,
    updateCooldownNowMs
  );
  const updateStatusSummary = getUpdateStatusSummary(updateStatus, isCheckingUpdates, t);
  const lastCheckedLabel = formatLastCheckedLabel(updateStatus?.checkedAt, locale, t);
  const isUpdateReady = updateStatus?.status === 'ready';
  const isStandaloneUpdate = Boolean(updateStatus?.isStandalone);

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
    if (manualRedirectFallback) setManualRedirectFallback(null);
  };

  const handleRemovePattern = (patternToRemove: string) => {
    if (networkInputsDisabled) return;
    setNetPatterns((prev) => prev.filter((p) => p !== patternToRemove));
    if (netError) setNetError('');
    if (manualRedirectFallback) setManualRedirectFallback(null);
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
    if (manualRedirectFallback) setManualRedirectFallback(null);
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
    if (manualRedirectFallback) setManualRedirectFallback(null);
  };

  const syncSavedNetworkState = (
    data: {
      networkSettings?: Partial<NetworkSettings>;
      activeRuntime?: NetworkRuntimeInfo;
      restartRequired?: boolean;
      preview?: { allIps?: NetworkAdapterEntry[] };
    } | null,
    fallbackSettings: NetworkSettings
  ) => {
    hydrateNetworkSettingsState(data?.networkSettings, fallbackSettings);

    if (data?.activeRuntime) {
      setNetActiveRuntime(data.activeRuntime);
    }
    if (typeof data?.restartRequired === 'boolean') {
      setNetSavedRestartRequired(data.restartRequired);
    }
    if (Array.isArray(data?.preview?.allIps)) {
      setNetAdapters(data.preview.allIps);
    }
  };

  type NetworkSettingsSaveResponse = {
    networkSettings?: Partial<NetworkSettings>;
    activeRuntime?: NetworkRuntimeInfo;
    restartRequired?: boolean;
    preview?: { allIps?: NetworkAdapterEntry[] };
    error?: string;
  };

  const persistNetworkSettingsDraft = async (options?: {
    onBeforeRequest?: () => void;
  }): Promise<
    | { ok: true; settings: NetworkSettings; data: NetworkSettingsSaveResponse | null }
    | { ok: false }
  > => {
    const flushed = flushPendingPatternInput();
    if (!flushed.ok) {
      setNetError(flushed.error);
      return { ok: false };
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
      return { ok: false };
    }

    options?.onBeforeRequest?.();
    setNetError('');
    setManualRedirectFallback(null);

    const res = await fetch(buildServerUrl('/api/network-settings'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(validation.settings),
    });
    const data = (await res.json().catch(() => null)) as NetworkSettingsSaveResponse | null;
    if (!res.ok) {
      setNetError(data?.error || t('networkSettings.saveError'));
      return { ok: false };
    }
    syncSavedNetworkState(data, validation.settings);
    return { ok: true, settings: validation.settings, data };
  };

  const handleSaveNetworkSettings = async () => {
    if (isSavingNetwork || loadingNetwork || netLoadFailed) return;
    let started = false;
    try {
      const persisted = await persistNetworkSettingsDraft({
        onBeforeRequest: () => {
          started = true;
          setIsSavingNetwork(true);
        },
      });
      if (!persisted.ok) {
        return;
      }
      showToast(
        persisted.data?.restartRequired
          ? t('networkSettings.savedRestartRequired')
          : t('networkSettings.saved')
      );
      return true;
    } catch {
      setNetError(t('networkSettings.saveFailed'));
      return false;
    } finally {
      if (started) {
        setIsSavingNetwork(false);
      }
    }
  };

  const handleApplyAndRestart = async () => {
    if (isRestartingServer || isSavingNetwork || isStoppingServer || loadingNetwork || netLoadFailed) {
      return;
    }
    let started = false;
    try {
      const persisted = await persistNetworkSettingsDraft({
        onBeforeRequest: () => {
          started = true;
          setIsRestartingServer(true);
        },
      });
      if (!persisted.ok) {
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
          httpPort: persisted.settings.httpPort,
          httpsPort: persisted.settings.httpsEnabled ? persisted.settings.httpsPort : null,
          httpsEnabled: persisted.settings.httpsEnabled,
        };

      if (typeof window !== 'undefined') {
        const resolved = resolveRestartTarget(window.location, targetRuntime);

        if (isBoundSynchronously && !resolved.isHttpsTarget) {
          showToast(
            t('networkSettings.restartRedirecting', {
              httpPort: resolved.httpPort,
            })
          );
          window.location.assign(resolved.targetUrl);
          return;
        }

        const reachable = await probeTargetOriginReachable(
          resolved.targetOrigin,
          isBoundSynchronously
            ? {
                timeoutMs: 1800,
                intervalMs: 250,
              }
            : {
                timeoutMs: 4500,
                intervalMs: 180,
                initialDelayMs: 180,
              }
        );
        if (!reachable) {
          if (resolved.isHttpsTarget) {
            if (isBoundSynchronously) {
              if (restartData?.activeRuntime) {
                setNetActiveRuntime(restartData.activeRuntime);
              }
              setNetSavedRestartRequired(false);
            }
            setManualRedirectFallback({
              targetUrl: resolved.targetUrl,
              targetOrigin: resolved.targetOrigin,
              fallbackHttpUrl: resolved.fallbackHttpUrl,
              httpPort: resolved.httpPort,
            });
          } else {
            setNetError(t('networkSettings.restartUnreachable', { url: resolved.targetOrigin }));
          }
          return;
        }

        showToast(
          resolved.isHttpsTarget && resolved.httpsPort !== null
            ? t('networkSettings.restartRedirectingHttps', {
                httpsPort: resolved.httpsPort,
              })
            : t('networkSettings.restartRedirecting', {
                httpPort: resolved.httpPort,
              })
        );
        window.location.assign(resolved.targetUrl);
      }
    } catch {
      setNetError(t('networkSettings.restartFailed'));
    } finally {
      if (started) {
        setIsRestartingServer(false);
      }
    }
  };

  const handleToggleAutostart = async (nextEnabled: boolean) => {
    if (!canManageAutostart || isTogglingAutostart || autostartLoading || !autostartSupported) return;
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
        setSystemError(
          formatApiError({
            status: res.status,
            data,
            fallback: t('networkSettings.autostartUpdateFailed'),
            unavailableMessage: t('errors.featureUnavailable'),
          })
        );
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
    if (!canManageNetworkSettings || isStoppingServer || isRestartingServer) return;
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
        setSystemError(
          formatApiError({
            status: res.status,
            data,
            fallback: t('networkSettings.stopFailed'),
            unavailableMessage: t('errors.featureUnavailable'),
          })
        );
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

  const saveDefaultFolderPath = async (rawPath: string) => {
    if (!onUpdateVaultDestination || isSavingDefaultFolder) return;
    const trimmed = rawPath.trim();
    if (!trimmed) {
      setDefaultFolderError(t('officeSecurity.saveFolderRequired'));
      return;
    }
    setIsSavingDefaultFolder(true);
    setDefaultFolderError('');
    try {
      const result = await onUpdateVaultDestination(trimmed);
      if (result.ok) {
        if (result.downloadsDir) {
          setDefaultFolderInput(result.downloadsDir);
        }
      } else {
        setDefaultFolderError(result.error || t('officeSecurity.saveFolderUpdateFailed'));
      }
    } finally {
      setIsSavingDefaultFolder(false);
    }
  };

  const handleSaveDefaultFolder = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    await saveDefaultFolderPath(defaultFolderInput);
  };

  const handleSelectFolderPreset = async (presetPath: string) => {
    setDefaultFolderInput(presetPath);
    await saveDefaultFolderPath(presetPath);
  };

  const handleBrowseDefaultFolder = async () => {
    if (!onPickVaultFolder || isPickingDefaultFolder || isSavingDefaultFolder) return;
    setIsPickingDefaultFolder(true);
    setDefaultFolderError('');
    try {
      const initialPath = defaultFolderInput.trim() || serverInfo?.downloadsDir || '';
      const result = await onPickVaultFolder(initialPath);
      if (result.ok && !result.cancelled && result.path) {
        setDefaultFolderInput(result.path);
        setIsPickingDefaultFolder(false);
        await saveDefaultFolderPath(result.path);
        return;
      }
      if (!result.ok && result.error) {
        setDefaultFolderError(result.error);
      }
    } finally {
      setIsPickingDefaultFolder(false);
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
    if (isHost && localEnabled && canUseQrJoinTickets) {
      const result = await mintJoinTicket(undefined, Date.now(), serverInfo?.capabilities);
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
        fallbackReturnFocusTarget={fallbackReturnFocusTarget}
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

          {/* Host-only Segmented Tab Switcher */}
          {isHost && (
            <div
              {...getHostTabListProps()}
              className={`relative w-full bg-black/[0.05] dark:bg-zinc-900/90 border border-black/[0.06] dark:border-white/[0.06] p-1 rounded-full grid ${
                canManageNetworkSettings ? 'grid-cols-3' : 'grid-cols-2'
              } gap-1 mt-4`}
            >
              <SlidingIndicator
                activeKey={effectiveHostTab}
                measureKey={`${locale}-${canManageNetworkSettings ? '3' : '2'}`}
                className="rounded-full bg-[var(--accent)] shadow-sm"
                stiffness={500}
                damping={36}
              />
              {(
                [
                  { id: 'security' as const, label: t('hostSettings.tabSecurity') },
                  ...(canManageNetworkSettings
                    ? [{ id: 'network' as const, label: t('hostSettings.tabNetwork') }]
                    : []),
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
                        ? 'text-[var(--accent-on)] font-semibold'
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
              manualRedirectFallback={manualRedirectFallback}
              isRestartingServer={isRestartingServer}
              isSavingNetwork={isSavingNetwork}
              isStoppingServer={isStoppingServer}
              onHttpPortChange={(value) => {
                setNetHttpPort(value.replace(/[^0-9]/g, '').slice(0, 5));
                if (netError) setNetError('');
                if (manualRedirectFallback) setManualRedirectFallback(null);
              }}
              onHttpsEnabledChange={(enabled) => {
                setNetHttpsEnabled(enabled);
                if (netError) setNetError('');
                if (manualRedirectFallback) setManualRedirectFallback(null);
              }}
              onHttpsPortChange={(value) => {
                setNetHttpsPort(value.replace(/[^0-9]/g, '').slice(0, 5));
                if (netError) setNetError('');
                if (manualRedirectFallback) setManualRedirectFallback(null);
              }}
              onSelectSpeedPreset={handleSelectSpeedPreset}
              onCustomSpeedChange={handleCustomSpeedChange}
              onFilterModeChange={(mode) => {
                setNetFilterMode(mode);
                if (netError) setNetError('');
                if (manualRedirectFallback) setManualRedirectFallback(null);
              }}
              onPatternInputChange={(value) => {
                setNetPatternInput(value);
                if (netError) setNetError('');
                if (manualRedirectFallback) setManualRedirectFallback(null);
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
              isStandaloneUpdate={isStandaloneUpdate}
              canManageAutostart={canManageAutostart}
              canManageNetworkSettings={canManageNetworkSettings}
              canApplyUpdateRestart={canApplyUpdateRestart}
              updateCooldownSeconds={updateCooldownSeconds}
              isApplyingUpdateRestart={isApplyingUpdateRestart}
              updateCheckError={updateCheckError}
              onToggleAutostart={(nextEnabled) => void handleToggleAutostart(nextEnabled)}
              onStartStopConfirm={() => setConfirmingStop(true)}
              onCancelStopConfirm={() => setConfirmingStop(false)}
              onConfirmStopServer={() => void handleConfirmStopServer()}
              onCheckForUpdates={() => void handleCheckForUpdates()}
              onApplyUpdateRestart={() => void handleApplyUpdateRestart()}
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
              isPickingDefaultFolder={isPickingDefaultFolder}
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
              hasUpdateVaultDestination={Boolean(onUpdateVaultDestination) && canUpdateVaultDestination}
              hasPickVaultFolder={Boolean(onPickVaultFolder) && canPickVaultFolder}
              hasUpdateRoomSettings={Boolean(onUpdateRoomSettings) && canUpdateRoomSettings}
              hasApproveDevice={Boolean(onApproveDevice)}
              hostClipboardPolicy={
                hostClipboardPolicy ??
                serverInfo?.hostClipboardSync ??
                DEFAULT_HOST_CLIPBOARD_SYNC_POLICY
              }
              isUpdatingHostClipboardPolicy={isUpdatingHostClipboardPolicy}
              onUpdateHostClipboardPolicy={onUpdateHostClipboardPolicy}
              updatingRemoteHostControlKey={updatingRemoteHostControlKey}
              onToggleRemoteHostControl={(key, nextValue) => {
                if (!isHost || !onUpdateRoomSettings || !canUpdateRoomSettings || updatingRemoteHostControlKey !== null) {
                  return;
                }
                setUpdatingRemoteHostControlKey(key);
                void Promise.resolve(onUpdateRoomSettings({ [key]: nextValue })).finally(() => {
                  setUpdatingRemoteHostControlKey(null);
                });
              }}
              onToggleProtection={() => void handleToggle()}
              onDefaultFolderInputChange={(value) => {
                setDefaultFolderInput(value);
                if (defaultFolderError) setDefaultFolderError('');
              }}
              onSaveDefaultFolder={(e) => void handleSaveDefaultFolder(e)}
              onBrowseDefaultFolder={() => void handleBrowseDefaultFolder()}
              onSelectFolderPreset={(presetPath) => void handleSelectFolderPreset(presetPath)}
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
                className="apple-press px-5 py-2 rounded-full bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] text-xs font-semibold shadow-sm transition-colors disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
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
