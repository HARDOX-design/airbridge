import React, { useRef } from 'react';
import { m } from 'framer-motion';
import { RefreshCw, Power, Info } from 'lucide-react';
import type { TabPanelProps } from '../hooks/useTabList';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { AccessibleSwitch } from './AccessibleSwitch';
import { LiveStatusRegion } from './LiveStatusRegion';
import { useTranslation } from '../i18n';
import type { NetworkRuntimeInfo } from '../utils/networkInterfaceFilter';

export interface SystemAboutTabPanelProps {
  tabPanelProps: TabPanelProps;
  shouldReduceMotion: boolean;
  autostartEnabled: boolean;
  autostartSupported: boolean;
  autostartLoading: boolean;
  isTogglingAutostart: boolean;
  netActiveRuntime: NetworkRuntimeInfo | null;
  confirmingStop: boolean;
  isStoppingServer: boolean;
  isRestartingServer: boolean;
  systemError: string;
  installedVersionTag: string;
  readyVersionTag: string;
  releaseNotesUrl: string;
  updateStatusBusy: boolean;
  updateStatusSummary: string;
  lastCheckedLabel: string;
  isUpdateReady: boolean;
  isStandaloneUpdate: boolean;
  canManageAutostart?: boolean;
  canManageNetworkSettings?: boolean;
  canApplyUpdateRestart?: boolean;
  updateCooldownSeconds: number;
  isApplyingUpdateRestart: boolean;
  updateCheckError: string;
  onToggleAutostart: (nextEnabled: boolean) => void;
  onStartStopConfirm: () => void;
  onCancelStopConfirm: () => void;
  onConfirmStopServer: () => void;
  onCheckForUpdates: () => void;
  onApplyUpdateRestart: () => void;
}

export const SystemAboutTabPanel: React.FC<SystemAboutTabPanelProps> = ({
  tabPanelProps,
  shouldReduceMotion,
  autostartEnabled,
  autostartSupported,
  autostartLoading,
  isTogglingAutostart,
  netActiveRuntime,
  confirmingStop,
  isStoppingServer,
  isRestartingServer,
  systemError,
  installedVersionTag,
  readyVersionTag,
  releaseNotesUrl,
  updateStatusBusy,
  updateStatusSummary,
  lastCheckedLabel,
  isUpdateReady,
  isStandaloneUpdate,
  canManageAutostart = true,
  canManageNetworkSettings = true,
  canApplyUpdateRestart = true,
  updateCooldownSeconds,
  isApplyingUpdateRestart,
  updateCheckError,
  onToggleAutostart,
  onStartStopConfirm,
  onCancelStopConfirm,
  onConfirmStopServer,
  onCheckForUpdates,
  onApplyUpdateRestart,
}) => {
  const { t } = useTranslation();
  const stopServerButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelStopButtonRef = useRef<HTMLButtonElement | null>(null);

  useFocusTransition({
    transitionKey: confirmingStop,
    resolveTarget: (isConfirming) =>
      isConfirming ? cancelStopButtonRef.current : stopServerButtonRef.current,
  });

  return (
    <m.div
      key="host-tab-system"
      {...tabPanelProps}
      initial={shouldReduceMotion ? false : { opacity: 0, x: 14 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      className="space-y-3.5"
    >
      {/* Server & Startup Card */}
      <section className="ab-card rounded-2xl p-4 border border-black/[0.08] dark:border-white/[0.07] space-y-3">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-tertiary)] dark:text-zinc-400">
          {t('networkSettings.serverStartupTitle')}
        </h4>

        {/* Launch at Startup Row */}
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-[#0F1115] dark:text-white leading-tight">
              {t('networkSettings.launchAtStartup')}
            </div>
            <p className="text-xs text-[var(--text-tertiary)] dark:text-zinc-400 mt-0.5 leading-snug">
              {canManageAutostart
                ? t('networkSettings.launchAtStartupDesc')
                : t('networkSettings.autostartUnavailable')}
            </p>
          </div>
          {canManageAutostart && (
            <AccessibleSwitch
              checked={autostartEnabled}
              aria-label={t('networkSettings.toggleAutostart')}
              disabled={autostartLoading || isTogglingAutostart || !autostartSupported}
              inactiveColor="bg-black/20 dark:bg-zinc-700"
              expandTouchTarget
              onChange={onToggleAutostart}
            />
          )}
        </div>

        <div className="border-t border-black/[0.06] dark:border-white/[0.06]" />

        {/* Host Server Row */}
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-[#0F1115] dark:text-white leading-tight">
              {t('networkSettings.hostServerTitle')}
            </div>
            <p className="text-xs text-[var(--text-tertiary)] dark:text-zinc-400 mt-0.5 leading-snug font-mono">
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
          {canManageNetworkSettings &&
            (confirmingStop ? (
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  ref={cancelStopButtonRef}
                  type="button"
                  onClick={onCancelStopConfirm}
                  disabled={isStoppingServer}
                  className="px-2.5 py-1.5 rounded-full border border-black/[0.1] dark:border-white/[0.12] bg-black/[0.04] hover:bg-black/[0.08] dark:bg-white/[0.06] dark:hover:bg-white/[0.12] text-[#334155] dark:text-zinc-200 text-xs font-medium transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {t('networkSettings.cancelStop')}
                </button>
                <button
                  type="button"
                  onClick={onConfirmStopServer}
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
                ref={stopServerButtonRef}
                type="button"
                onClick={onStartStopConfirm}
                disabled={isStoppingServer || isRestartingServer}
                className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-red-600/30 bg-red-50 hover:bg-red-100 text-red-700 dark:border-red-500/25 dark:bg-red-500/10 dark:hover:bg-red-500/15 dark:text-red-300 text-xs font-medium transition-colors disabled:opacity-50 cursor-pointer"
              >
                <Power className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('networkSettings.stopServer')}</span>
              </button>
            ))}
        </div>
      </section>

      {/* About & Updates Card */}
      <section
        data-testid="about-updates-card"
        className="ab-card rounded-2xl p-4 border border-black/[0.08] dark:border-white/[0.07] space-y-3"
      >
        <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-tertiary)] dark:text-zinc-400">
          {t('aboutUpdates.title')}
        </h4>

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
              <span className="text-xs text-[var(--text-tertiary)] dark:text-zinc-400">
                {lastCheckedLabel}
              </span>
              <a
                href={releaseNotesUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="about-updates-release-notes"
                className="inline-flex items-center min-h-[24px] text-xs font-medium text-[var(--accent)] dark:text-[#38BDF8] hover:underline"
              >
                {t('aboutUpdates.viewReleaseNotes')}
              </a>
            </div>
          </div>

          <button
            type="button"
            data-testid="about-updates-check-btn"
            onClick={onCheckForUpdates}
            disabled={updateStatusBusy || updateCooldownSeconds > 0 || isApplyingUpdateRestart}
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
          politeness="polite"
          active={updateCooldownSeconds > 0}
          data-testid="about-updates-cooldown"
        >
          {updateCooldownSeconds > 0 && (
            <p className="text-xs text-[#475569] dark:text-zinc-300">
              {t('aboutUpdates.cooldownNotice', { seconds: updateCooldownSeconds })}
            </p>
          )}
        </LiveStatusRegion>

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
              <div className="min-w-0 flex-1 text-xs text-[#92400E] dark:text-amber-200 leading-relaxed">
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
                {isStandaloneUpdate &&
                  (canApplyUpdateRestart ? (
                    <div className="mt-2.5">
                      <button
                        type="button"
                        data-testid="about-updates-restart-btn"
                        onClick={onApplyUpdateRestart}
                        disabled={isApplyingUpdateRestart || isStoppingServer || isRestartingServer}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 min-h-[32px] rounded-full bg-[#92400E] hover:bg-[#78350F] text-white dark:bg-amber-400 dark:hover:bg-amber-300 dark:text-zinc-950 text-xs font-semibold transition-colors disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${isApplyingUpdateRestart ? 'animate-spin' : ''}`}
                          aria-hidden="true"
                        />
                        <span>
                          {isApplyingUpdateRestart
                            ? t('aboutUpdates.restartingToApply')
                            : t('aboutUpdates.restartToApply')}
                        </span>
                      </button>
                    </div>
                  ) : (
                    <p
                      data-testid="about-updates-manual-restart-note"
                      className="mt-1.5 font-medium text-[#78350F] dark:text-amber-300"
                    >
                      {t('aboutUpdates.manualRestartGuidance')}
                    </p>
                  ))}
              </div>
            </div>
          )}
        </LiveStatusRegion>
      </section>

      <LiveStatusRegion
        politeness="assertive"
        active={Boolean(systemError)}
        data-testid="system-settings-error"
      >
        {systemError && (
          <p className="px-1 text-xs font-medium text-red-600 dark:text-red-400">
            {systemError}
          </p>
        )}
      </LiveStatusRegion>
    </m.div>
  );
};
