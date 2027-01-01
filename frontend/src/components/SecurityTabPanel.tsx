import React, { useId } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import {
  Copy,
  Check,
  RefreshCw,
  ShieldAlert,
  UserCheck,
  UserX,
  Users,
  Activity,
  FolderOpen,
  Inbox,
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Clipboard,
  ShieldCheck,
  SlidersHorizontal,
  MousePointer2,
  Music,
  Power,
} from 'lucide-react';
import type { RoomSettings } from '../hooks/useWebSocket';
import { getPairingApprovalCode } from '../utils/verificationCode';
import type { HostClipboardStatus } from '../utils/networkDiagnostics';
import type { TabPanelProps } from '../hooks/useTabList';
import {
  DEFAULT_HOST_CLIPBOARD_SYNC_POLICY,
  type HostClipboardSyncState,
  type HostClipboardSyncUpdateResult,
} from '../utils/hostClipboardSync';
import { ToggleCard } from './ToggleCard';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';
import { TlsFingerprintCard } from './TlsFingerprintCard';
import { buildPairingBaseUrl } from '../utils/pairing';
import { serverUrl } from '../utils/serverUrl';
import { translateSecurityAuditEventType, useTranslation } from '../i18n';
import type { SecurityAuditState, AuditLogViewState } from '../utils/securityAuditHelpers';
import {
  DEFAULT_SAVE_FOLDER_PRESETS,
  matchesSaveFolderPreset,
} from '../utils/saveFolderPresets';

export type RemoteHostControlKey =
  | 'allowRemoteInput'
  | 'allowRemoteMediaControl'
  | 'allowRemoteHostCommands';

export interface SecurityTabPanelProps {
  tabPanelProps?: TabPanelProps;
  shouldReduceMotion: boolean;
  isHost: boolean;
  serverInfo?: any;
  roomSettings?: RoomSettings;
  officePin: string;
  customPin: string;
  localEnabled: boolean;
  localRequireApproval: boolean;
  localRequireReceiveReview: boolean;
  defaultFolderInput: string;
  isSavingDefaultFolder: boolean;
  isPickingDefaultFolder?: boolean;
  defaultFolderError: string;
  customLimit: string;
  approvingId: string | null;
  isGeneratingPin: boolean;
  copiedPin: boolean;
  copiedLink: boolean;
  copiedFingerprint: boolean;
  auditState: SecurityAuditState;
  auditViewState: AuditLogViewState;
  expandedAuditIds: Set<string>;
  installedVersionTag: string;
  hasUpdateVaultDestination: boolean;
  hasPickVaultFolder?: boolean;
  hasUpdateRoomSettings: boolean;
  hasApproveDevice: boolean;
  hostClipboardPolicy?: HostClipboardSyncState;
  isUpdatingHostClipboardPolicy?: boolean;
  onUpdateHostClipboardPolicy?: (
    patch: Partial<HostClipboardSyncState>,
  ) => Promise<HostClipboardSyncUpdateResult>;
  updatingRemoteHostControlKey?: RemoteHostControlKey | null;
  onToggleRemoteHostControl?: (key: RemoteHostControlKey, nextValue: boolean) => void;
  onToggleProtection: () => void;
  onDefaultFolderInputChange: (value: string) => void;
  onSaveDefaultFolder: (e: React.SubmitEvent<HTMLFormElement>) => void;
  onBrowseDefaultFolder?: () => void;
  onSelectFolderPreset?: (presetPath: string) => void;
  onToggleReceiveReview: () => void;
  onCustomLimitChange: (value: string) => void;
  onCustomLimitBlur: () => void;
  onSelectRoomLimitPreset: (val: number) => void;
  onToggleRequireApproval: () => void;
  onApproveDeviceDecision: (deviceId: string, approved: boolean) => Promise<void>;
  onGenerateNewPin: () => void;
  onCopyPin: () => void;
  onCopyLink: () => void;
  onCopyFingerprint: () => void;
  onRefreshAuditEvents: () => void;
  onToggleExpandedAuditId: (id: string) => void;
}

export const SecurityTabPanel: React.FC<SecurityTabPanelProps> = ({
  tabPanelProps,
  shouldReduceMotion,
  isHost,
  serverInfo,
  roomSettings,
  officePin,
  customPin,
  localEnabled,
  localRequireApproval,
  localRequireReceiveReview,
  defaultFolderInput,
  isSavingDefaultFolder,
  isPickingDefaultFolder = false,
  defaultFolderError,
  customLimit,
  approvingId,
  isGeneratingPin,
  copiedPin,
  copiedLink,
  copiedFingerprint,
  auditState,
  auditViewState,
  expandedAuditIds,
  installedVersionTag,
  hasUpdateVaultDestination,
  hasPickVaultFolder = false,
  hasUpdateRoomSettings,
  hasApproveDevice,
  hostClipboardPolicy = DEFAULT_HOST_CLIPBOARD_SYNC_POLICY,
  isUpdatingHostClipboardPolicy = false,
  onUpdateHostClipboardPolicy,
  updatingRemoteHostControlKey = null,
  onToggleRemoteHostControl,
  onToggleProtection,
  onDefaultFolderInputChange,
  onSaveDefaultFolder,
  onBrowseDefaultFolder,
  onSelectFolderPreset,
  onToggleReceiveReview,
  onCustomLimitChange,
  onCustomLimitBlur,
  onSelectRoomLimitPreset,
  onToggleRequireApproval,
  onApproveDeviceDecision,
  onGenerateNewPin,
  onCopyPin,
  onCopyLink,
  onCopyFingerprint,
  onRefreshAuditEvents,
  onToggleExpandedAuditId,
}) => {
  const { t, locale } = useTranslation();
  const defaultFolderErrorId = useId();
  const remoteHostControlsHeadingId = useId();
  const pendingRequests = serverInfo?.pendingApprovalRequests || [];
  const approvedDevices = serverInfo?.approvedDevices || [];
  const hostClipboard: HostClipboardStatus | null = serverInfo?.hostClipboard ?? null;

  const remoteHostControlItems = [
    {
      key: 'allowRemoteInput' as const,
      title: t('tools.inputTitle'),
      description: t('officeSecurity.remoteHostControlsInputDesc'),
      enabled: Boolean(
        roomSettings?.allowRemoteInput ?? serverInfo?.roomSettings?.allowRemoteInput,
      ),
      icon: MousePointer2,
    },
    {
      key: 'allowRemoteMediaControl' as const,
      title: t('tools.mediaTitle'),
      description: t('officeSecurity.remoteHostControlsMediaDesc'),
      enabled: Boolean(
        roomSettings?.allowRemoteMediaControl ??
          serverInfo?.roomSettings?.allowRemoteMediaControl,
      ),
      icon: Music,
    },
    {
      key: 'allowRemoteHostCommands' as const,
      title: t('tools.hostCmdTitle'),
      description: t('officeSecurity.remoteHostControlsCmdDesc'),
      enabled: Boolean(
        roomSettings?.allowRemoteHostCommands ??
          serverInfo?.roomSettings?.allowRemoteHostCommands,
      ),
      icon: Power,
    },
  ];
  const activeRemoteHostControlCount = remoteHostControlItems.filter((item) => item.enabled).length;

  const hostClipboardAvailability = (() => {
    if (!hostClipboard) return null;
    const tools = Array.from(
      new Set(
        [hostClipboard.readTool, hostClipboard.writeTool].filter((tool): tool is string =>
          Boolean(tool),
        ),
      ),
    );
    const detailParts = [
      hostClipboard.displayServer && hostClipboard.displayServer !== 'native'
        ? hostClipboard.displayServer
        : null,
      tools.length > 0 ? tools.join(', ') : null,
    ].filter((part): part is string => Boolean(part));
    const detail = detailParts.length > 0 ? detailParts.join(' · ') : '';

    if (hostClipboard.status === 'ready') {
      return {
        tone: 'ready' as const,
        label: t('officeSecurity.hostClipboardReady'),
        detail,
        hint: '',
      };
    }
    if (hostClipboard.status === 'partial') {
      return {
        tone: 'warn' as const,
        label: t('officeSecurity.hostClipboardPartial'),
        detail,
        hint: hostClipboard.hint || '',
      };
    }
    if (hostClipboard.displayServer === 'none') {
      return {
        tone: 'warn' as const,
        label: t('officeSecurity.hostClipboardHeadless'),
        detail,
        hint: '',
      };
    }
    return {
      tone: 'warn' as const,
      label: t('officeSecurity.hostClipboardUnavailable'),
      detail,
      hint: hostClipboard.hint || '',
    };
  })();

  return (
    <m.div
      key="host-tab-security"
      {...(tabPanelProps ?? {})}
      initial={shouldReduceMotion ? false : { opacity: 0, x: -14 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
    >
      {/* Main Toggle Card */}
      <ToggleCard
        title={t('officeSecurity.enableProtection')}
        description={t('officeSecurity.enableProtectionDesc')}
        checked={localEnabled}
        onChange={onToggleProtection}
        disabled={!isHost}
        tone="success"
        className="mb-3"
      />

      {!isHost && (
        <div
          data-testid="office-security-host-only-notice"
          className="mb-3 px-3.5 py-2.5 rounded-xl bg-black/[0.04] dark:bg-white/[0.05] border border-black/[0.08] dark:border-white/[0.08] text-xs text-[#475569] dark:text-[#94A3B8] flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 shrink-0 text-[var(--text-tertiary)] dark:text-[#94A3B8]" aria-hidden="true" />
          <span>{t('officeSecurity.hostOnlyNotice')}</span>
        </div>
      )}

      {/* Host Default Save Folder & Per-Transfer Receive Review */}
      {isHost && (hasUpdateVaultDestination || hasUpdateRoomSettings) && (
        <div className="space-y-3 mb-3">
          {hasUpdateVaultDestination && (
            <form
              onSubmit={onSaveDefaultFolder}
              className="ab-card rounded-2xl p-4 border border-black/[0.06] dark:border-white/[0.08] space-y-2.5"
            >
              <div className="flex items-center gap-2">
                <FolderOpen className="w-4 h-4 text-[var(--accent)] dark:text-[#38BDF8] shrink-0" />
                <div>
                  <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-white">
                    {t('header.saveFolder')}
                  </h4>
                  <p className="text-xs text-[var(--text-tertiary)] dark:text-[#94A3B8]">
                    {t('officeSecurity.saveFolderDesc')}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  dir="ltr"
                  aria-label={t('header.saveFolder')}
                  aria-invalid={Boolean(defaultFolderError)}
                  aria-describedby={defaultFolderError ? defaultFolderErrorId : undefined}
                  value={defaultFolderInput}
                  onChange={(e) => onDefaultFolderInputChange(e.target.value)}
                  placeholder="~/Downloads/AirBridge"
                  className="ab-input flex-1 min-w-0 py-1.5 px-2.5 text-xs font-mono text-start"
                />
                {hasPickVaultFolder && onBrowseDefaultFolder && (
                  <button
                    type="button"
                    onClick={onBrowseDefaultFolder}
                    disabled={isSavingDefaultFolder || isPickingDefaultFolder}
                    aria-label={t('officeSecurity.browseFolderAria')}
                    className="ab-btn ab-btn-ghost px-2.5 py-1.5 rounded-xl text-xs shrink-0 inline-flex items-center gap-1.5 border border-black/[0.1] dark:border-white/[0.12] disabled:opacity-60 cursor-pointer"
                  >
                    <FolderOpen className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      {isPickingDefaultFolder
                        ? t('officeSecurity.browsingFolder')
                        : t('officeSecurity.browseFolder')}
                    </span>
                  </button>
                )}
                <button
                  type="submit"
                  disabled={isSavingDefaultFolder || isPickingDefaultFolder}
                  className="ab-btn ab-btn-primary px-3 py-1.5 rounded-xl text-xs shrink-0 disabled:opacity-60 cursor-pointer"
                >
                  {isSavingDefaultFolder ? t('officeSecurity.saving') : t('common.save')}
                </button>
              </div>
              <div
                role="group"
                aria-label={t('officeSecurity.saveFolderPresetsAria')}
                className="flex flex-wrap items-center gap-1.5"
              >
                {DEFAULT_SAVE_FOLDER_PRESETS.map((presetPath) => {
                  const active = matchesSaveFolderPreset(defaultFolderInput, presetPath);
                  return (
                    <button
                      key={presetPath}
                      type="button"
                      dir="ltr"
                      aria-pressed={active}
                      disabled={isSavingDefaultFolder || isPickingDefaultFolder}
                      onClick={() => {
                        if (onSelectFolderPreset) {
                          onSelectFolderPreset(presetPath);
                        } else {
                          onDefaultFolderInputChange(presetPath);
                        }
                      }}
                      className={`apple-press px-2.5 py-1 rounded-full text-[11px] font-mono border transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${
                        active
                          ? 'bg-[#111827] text-white dark:bg-[#FAFAFA] dark:text-[#111113] border-transparent font-semibold'
                          : 'border-ab-inputBorder text-[var(--text-tertiary)] dark:text-[#94A3B8] hover:text-[#0F1115] dark:hover:text-white'
                      }`}
                    >
                      {presetPath}
                    </button>
                  );
                })}
              </div>
              <LiveStatusRegion
                id={defaultFolderErrorId}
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

          {hasUpdateRoomSettings && (
            <ToggleCard
              title={t('officeSecurity.receiveReviewTitle')}
              description={t('officeSecurity.receiveReviewDesc')}
              icon={<Inbox className="w-4 h-4 text-[var(--accent)] dark:text-[#38BDF8]" />}
              checked={localRequireReceiveReview}
              onChange={onToggleReceiveReview}
              tone="accent"
            />
          )}
        </div>
      )}

      {/* Host Clipboard Privacy Section (Host-Only) */}
      {isHost && (
        <section
          data-testid="host-clipboard-privacy-section"
          aria-labelledby="host-clipboard-privacy-heading"
          className="ab-card rounded-2xl p-4 mb-3 border border-black/[0.06] dark:border-white/[0.08] space-y-3"
        >
          <div className="flex items-start justify-between gap-2.5 flex-wrap">
            <div className="flex items-start gap-2 min-w-0">
              <ShieldCheck
                aria-hidden="true"
                className="w-4 h-4 text-[var(--accent)] dark:text-[#38BDF8] shrink-0 mt-0.5"
              />
              <div className="min-w-0">
                <h4
                  id="host-clipboard-privacy-heading"
                  className="font-display text-sm font-bold text-[#0F1115] dark:text-white"
                >
                  {t('officeSecurity.hostClipboardTitle')}
                </h4>
                <p className="text-xs text-[var(--text-tertiary)] dark:text-[#94A3B8]">
                  {t('officeSecurity.hostClipboardDesc')}
                </p>
              </div>
            </div>
            {hostClipboardAvailability && (
              <span
                data-testid="host-clipboard-availability-badge"
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border shrink-0 ${
                  hostClipboardAvailability.tone === 'ready'
                    ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-300'
                    : 'bg-amber-500/10 border-amber-500/25 text-amber-800 dark:text-amber-300'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`w-1.5 h-1.5 rounded-full ${
                    hostClipboardAvailability.tone === 'ready'
                      ? 'bg-emerald-500'
                      : 'bg-amber-500'
                  }`}
                />
                <span>
                  {t('officeSecurity.hostClipboardAvailabilityLabel')}:{' '}
                  {hostClipboardAvailability.label}
                </span>
              </span>
            )}
          </div>

          {hostClipboardAvailability &&
            (hostClipboardAvailability.detail || hostClipboardAvailability.hint) && (
              <div className="px-3 py-2 rounded-xl bg-black/[0.03] dark:bg-white/[0.04] border border-black/[0.06] dark:border-white/[0.06] text-[11px] text-[#475569] dark:text-[#94A3B8] space-y-0.5">
                {hostClipboardAvailability.detail && (
                  <p className="font-mono">{hostClipboardAvailability.detail}</p>
                )}
                {hostClipboardAvailability.hint && <p>{hostClipboardAvailability.hint}</p>}
              </div>
            )}

          <div className="space-y-2.5">
            <ToggleCard
              title={t('officeSecurity.hostClipboardSyncTitle')}
              description={t('officeSecurity.hostClipboardSyncDesc')}
              icon={<Clipboard className="w-4 h-4 text-[var(--accent)] dark:text-[#38BDF8]" />}
              checked={!hostClipboardPolicy.paused}
              disabled={!onUpdateHostClipboardPolicy}
              busy={isUpdatingHostClipboardPolicy}
              onChange={() => {
                if (!onUpdateHostClipboardPolicy || isUpdatingHostClipboardPolicy) return;
                void onUpdateHostClipboardPolicy({ paused: !hostClipboardPolicy.paused });
              }}
              tone="success"
            />
            <ToggleCard
              title={t('officeSecurity.hostClipboardExcludePasswordsTitle')}
              description={t('officeSecurity.hostClipboardExcludePasswordsDesc')}
              icon={<ShieldCheck className="w-4 h-4 text-[var(--accent)] dark:text-[#38BDF8]" />}
              checked={hostClipboardPolicy.excludePasswords}
              disabled={!onUpdateHostClipboardPolicy}
              busy={isUpdatingHostClipboardPolicy}
              onChange={() => {
                if (!onUpdateHostClipboardPolicy || isUpdatingHostClipboardPolicy) return;
                void onUpdateHostClipboardPolicy({
                  excludePasswords: !hostClipboardPolicy.excludePasswords,
                });
              }}
              tone="accent"
            />
          </div>
        </section>
      )}

      {/* Remote Host Controls Section (Toggles for Hosts, Read-Only Status for Peers) */}
      <section
        data-testid="remote-host-controls-section"
        aria-labelledby={remoteHostControlsHeadingId}
        className="ab-card rounded-2xl p-4 mb-3 border border-black/[0.06] dark:border-white/[0.08] space-y-3"
      >
        <div className="flex items-start justify-between gap-2.5 flex-wrap">
          <div className="flex items-start gap-2 min-w-0">
            <SlidersHorizontal
              aria-hidden="true"
              className="w-4 h-4 text-[var(--accent)] dark:text-[#38BDF8] shrink-0 mt-0.5"
            />
            <div className="min-w-0">
              <h4
                id={remoteHostControlsHeadingId}
                className="font-display text-sm font-bold text-[#0F1115] dark:text-white"
              >
                {t('officeSecurity.remoteHostControlsTitle')}
              </h4>
              <p className="text-xs text-[var(--text-tertiary)] dark:text-[#94A3B8]">
                {t('officeSecurity.remoteHostControlsDesc')}
              </p>
            </div>
          </div>
          <span
            data-testid="security-remote-host-controls-count"
            className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-semibold border shrink-0 ${
              activeRemoteHostControlCount > 0
                ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-300'
                : 'bg-black/[0.04] dark:bg-white/[0.05] border-black/[0.08] dark:border-white/[0.08] text-[#475569] dark:text-[#94A3B8]'
            }`}
          >
            {t('tools.hostControlsCountBadge', {
              active: activeRemoteHostControlCount,
              total: remoteHostControlItems.length,
            })}
          </span>
        </div>

        <div className="space-y-2.5">
          {remoteHostControlItems.map((item) => {
            const Icon = item.icon;
            if (isHost) {
              return (
                <ToggleCard
                  key={item.key}
                  title={item.title}
                  description={item.description}
                  icon={<Icon className="w-4 h-4 text-[var(--accent)] dark:text-[#38BDF8]" aria-hidden="true" />}
                  checked={item.enabled}
                  disabled={!hasUpdateRoomSettings || !onToggleRemoteHostControl}
                  busy={updatingRemoteHostControlKey === item.key}
                  onChange={() => {
                    if (!onToggleRemoteHostControl || updatingRemoteHostControlKey !== null) return;
                    onToggleRemoteHostControl(item.key, !item.enabled);
                  }}
                  tone="success"
                />
              );
            }

            return (
              <div
                key={item.key}
                data-testid={`security-remote-host-control-status-${item.key}`}
                className="rounded-xl px-3.5 py-3 bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <p className="font-display text-xs font-bold text-[#0F1115] dark:text-white flex items-center gap-1.5">
                    <Icon className="w-3.5 h-3.5 text-[var(--accent)] dark:text-[#38BDF8] shrink-0" aria-hidden="true" />
                    <span>{item.title}</span>
                  </p>
                  <p className="text-[11px] text-[var(--text-tertiary)] dark:text-[#94A3B8] mt-0.5">
                    {item.description}
                  </p>
                </div>
                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border shrink-0 ${
                    item.enabled
                      ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-300'
                      : 'bg-black/[0.04] dark:bg-white/[0.05] border-black/[0.08] dark:border-white/[0.08] text-[#475569] dark:text-[#94A3B8]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`w-1.5 h-1.5 rounded-full ${
                      item.enabled ? 'bg-emerald-500' : 'bg-zinc-400 dark:bg-zinc-500'
                    }`}
                  />
                  <span>{item.enabled ? t('common.enabled') : t('common.disabled')}</span>
                </span>
              </div>
            );
          })}
        </div>
      </section>

      {/* Room Member Limit Selector */}
      {hasUpdateRoomSettings && (
        <div className="ab-card rounded-2xl p-4 mb-3 border border-black/[0.06] dark:border-white/[0.08] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-white">
                {t('header.peopleLimit')}
              </h4>
              <p className="text-xs text-[var(--text-tertiary)] dark:text-[#94A3B8]">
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
                onCustomLimitChange(e.target.value);
              }}
              onBlur={onCustomLimitBlur}
              className="ab-input w-16 text-center py-1 px-2 text-xs font-mono disabled:opacity-50 disabled:cursor-not-allowed"
            />
          </div>
          <div
            role="group"
            aria-label={t('header.peopleLimit')}
            className="flex flex-wrap items-center gap-1.5"
          >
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
                  aria-pressed={active}
                  disabled={!isHost}
                  onClick={() => onSelectRoomLimitPreset(p.val)}
                  className={`apple-press px-2.5 py-1 rounded-full text-[11px] font-mono border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                    active
                      ? 'bg-[#111827] text-white dark:bg-[#FAFAFA] dark:text-[#111113] border-transparent font-semibold'
                      : 'border-ab-inputBorder text-[var(--text-tertiary)] dark:text-[#94A3B8]'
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
              icon={<Users className="w-4 h-4 text-[var(--accent)] dark:text-[#38BDF8]" />}
              checked={localRequireApproval}
              onChange={onToggleRequireApproval}
              disabled={!isHost}
              tone="accent"
              className="mb-3"
            />
          </m.div>
        )}
      </AnimatePresence>

      {/* Pending Requests Section (Live Host Gate) */}
      <AnimatePresence>
        {pendingRequests.length > 0 && hasApproveDevice && (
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
                        <p className="text-[10px] text-ab-textSecondary font-mono mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span>{req.ip}</span>
                          {getPairingApprovalCode(req.id, serverInfo?.tlsFingerprint) && (
                            <span
                              data-testid="pending-approval-sas"
                              className="inline-flex items-center px-1.5 py-0.5 rounded font-bold tracking-wider text-ab-accent bg-[#0071E3]/10"
                              title={t('pairing.verifyCodeHint')}
                            >
                              {t('pairing.verifyCodeLabel')}: {getPairingApprovalCode(req.id, serverInfo?.tlsFingerprint)}
                            </span>
                          )}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => void onApproveDeviceDecision(req.id, true)}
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
                          onClick={() => void onApproveDeviceDecision(req.id, false)}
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
            <div className="px-3 py-2 rounded-xl bg-[#F8FAFC] dark:bg-white/[0.04] text-[11px] text-[var(--text-tertiary)] dark:text-[#94A3B8] flex items-center justify-between">
              <span>{t('officeSecurity.approvedDevices')}:</span>
              <span className="font-bold text-[#0F1115] dark:text-white">
                {approvedDevices.length} {t('common.devices')}
              </span>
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
                  onClick={onGenerateNewPin}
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
                  type="button"
                  onClick={onCopyPin}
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
              type="button"
              onClick={onCopyLink}
              className="ab-btn ab-btn-ghost w-full py-2.5 px-4 text-xs font-semibold cursor-pointer"
            >
              {copiedLink ? (
                <Check className="w-4 h-4 text-[#10B981]" />
              ) : (
                <Copy className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />
              )}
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

      {/* TLS Fingerprint (visible to both host and paired remote clients) */}
      {serverInfo?.tlsFingerprint && (
        <div className="mt-4 pt-4 border-t border-black/[0.06] dark:border-white/[0.06]">
          <TlsFingerprintCard
            fingerprint={serverInfo.tlsFingerprint}
            label={t('officeSecurity.tlsFingerprintLabel')}
            certDownloadHref={serverUrl('/api/office/tls-cert')}
            profileDownloadHref={serverUrl('/api/office/tls-cert?format=mobileconfig')}
            qrBaseUrl={buildPairingBaseUrl(serverInfo, { protocol: 'http' })}
            onCopy={onCopyFingerprint}
            copied={copiedFingerprint}
            announceCopyStatus={false}
          />
        </div>
      )}

      {/* Live Security Audit Log (Host-only) */}
      {isHost && (
        <div
          className={
            serverInfo?.tlsFingerprint
              ? 'mt-3 space-y-2.5'
              : 'mt-4 pt-4 border-t border-black/[0.06] dark:border-white/[0.06] space-y-2.5'
          }
        >

          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-tertiary)] dark:text-[#94A3B8] flex items-center gap-1.5">
              <Activity className="w-3.5 h-3.5 text-[#10B981]" />
              <span>{t('officeSecurity.auditLogTitle')}</span>
            </span>
            <button
              type="button"
              onClick={onRefreshAuditEvents}
              disabled={auditState.loading}
              className="ab-target-min px-1.5 text-[11px] font-semibold text-[var(--accent)] dark:text-[#38BDF8] gap-1 hover:underline disabled:opacity-60 cursor-pointer"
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
                  onClick={onRefreshAuditEvents}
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
            <p className="text-[11px] text-[var(--text-tertiary)] dark:text-[#94A3B8] py-2 px-3 rounded-xl bg-[#F8FAFC] dark:bg-white/[0.04]">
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
                        {ev.ip ? `${ev.ip} · ` : ''}
                        {new Date(ev.timestamp).toLocaleTimeString(locale)}
                      </span>
                    </div>
                    {hasDetail && (
                      <button
                        type="button"
                        onClick={() => onToggleExpandedAuditId(ev.id)}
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
        <p className="text-[10px] text-[var(--text-tertiary)] dark:text-[#94A3B8]">
          {t('officeSecurity.hostApprovalFooter')}
        </p>
        {!isHost && installedVersionTag && (
          <p
            data-testid="settings-readonly-version"
            className="mt-1.5 text-[11px] font-mono text-[var(--text-tertiary)] dark:text-[#94A3B8]"
          >
            {t('aboutUpdates.readonlyVersion', { version: installedVersionTag })}
          </p>
        )}
      </div>
    </m.div>
  );
};
