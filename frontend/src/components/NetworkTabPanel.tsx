import React, { useCallback, useId, useRef } from 'react';
import { m } from 'framer-motion';
import { X, RefreshCw, AlertCircle, ExternalLink } from 'lucide-react';
import type { TabPanelProps } from '../hooks/useTabList';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { AccessibleSwitch } from './AccessibleSwitch';
import { LiveStatusRegion } from './LiveStatusRegion';
import { useTranslation } from '../i18n';
import {
  TRANSFER_SPEED_PRESETS_MBS,
  formatRestartSummary,
  type AdapterPreviewResult,
  type InterfaceFilterMode,
  type NetworkRuntimeInfo,
  type TransferSpeedPresetId,
} from '../utils/networkInterfaceFilter';

export interface ManualRedirectFallback {
  targetUrl: string;
  targetOrigin: string;
  fallbackHttpUrl: string;
  httpPort: number;
}

export interface NetworkTabPanelProps {
  tabPanelProps: TabPanelProps;
  shouldReduceMotion: boolean;
  netHttpPort: string;
  netHttpsEnabled: boolean;
  netHttpsPort: string;
  netSpeedPreset: TransferSpeedPresetId;
  netCustomSpeedMBs: string;
  customSpeedInputRef: React.RefObject<HTMLInputElement | null>;
  netFilterMode: InterfaceFilterMode;
  netPatterns: string[];
  netPatternInput: string;
  netActiveRuntime: NetworkRuntimeInfo | null;
  adapterPreview: AdapterPreviewResult;
  showRestartBanner: boolean;
  parsedPendingHttp: number;
  parsedPendingHttps: number;
  networkInputsDisabled: boolean;
  loadingNetwork: boolean;
  refreshingAdapters: boolean;
  netLoadFailed: boolean;
  netError: string;
  manualRedirectFallback?: ManualRedirectFallback | null;
  isRestartingServer: boolean;
  isSavingNetwork: boolean;
  isStoppingServer: boolean;
  onHttpPortChange: (value: string) => void;
  onHttpsEnabledChange: (enabled: boolean) => void;
  onHttpsPortChange: (value: string) => void;
  onSelectSpeedPreset: (preset: TransferSpeedPresetId) => void;
  onCustomSpeedChange: (raw: string) => void;
  onFilterModeChange: (mode: InterfaceFilterMode) => void;
  onPatternInputChange: (value: string) => void;
  onAddPattern: () => void;
  onRemovePattern: (pattern: string) => void;
  onRefreshAdapters: () => void;
  onRetryLoad: () => void;
  onApplyAndRestart: () => void;
}

export const NetworkTabPanel: React.FC<NetworkTabPanelProps> = ({
  tabPanelProps,
  shouldReduceMotion,
  netHttpPort,
  netHttpsEnabled,
  netHttpsPort,
  netSpeedPreset,
  netCustomSpeedMBs,
  customSpeedInputRef,
  netFilterMode,
  netPatterns,
  netPatternInput,
  netActiveRuntime,
  adapterPreview,
  showRestartBanner,
  parsedPendingHttp,
  parsedPendingHttps,
  networkInputsDisabled,
  loadingNetwork,
  refreshingAdapters,
  netLoadFailed,
  netError,
  manualRedirectFallback = null,
  isRestartingServer,
  isSavingNetwork,
  isStoppingServer,
  onHttpPortChange,
  onHttpsEnabledChange,
  onHttpsPortChange,
  onSelectSpeedPreset,
  onCustomSpeedChange,
  onFilterModeChange,
  onPatternInputChange,
  onAddPattern,
  onRemovePattern,
  onRefreshAdapters,
  onRetryLoad,
  onApplyAndRestart,
}) => {
  const { t } = useTranslation();
  const networkErrorId = useId();
  const patternInputRef = useRef<HTMLInputElement | null>(null);
  const chipRemoveRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const { scheduleListRemovalFocus } = useFocusTransition();

  const handleRemovePattern = useCallback(
    (pattern: string) => {
      const orderedPatterns = [...netPatterns];
      onRemovePattern(pattern);
      scheduleListRemovalFocus({
        orderedKeys: orderedPatterns,
        removedKey: pattern,
        getElement: (key) => chipRemoveRefs.current[key],
        fallback: () => patternInputRef.current,
      });
    },
    [netPatterns, onRemovePattern, scheduleListRemovalFocus]
  );

  return (
    <m.div
      key="host-tab-network"
      {...tabPanelProps}
      initial={shouldReduceMotion ? false : { opacity: 0, x: 14 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      className="space-y-3.5"
    >
      {/* Server Ports & HTTPS Card */}
      <section className="ab-card rounded-2xl p-4 border border-black/[0.08] dark:border-white/[0.07] space-y-3">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-tertiary)] dark:text-zinc-400">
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
            onChange={(e) => onHttpPortChange(e.target.value)}
            disabled={networkInputsDisabled}
            aria-invalid={Boolean(netError)}
            aria-describedby={netError ? networkErrorId : undefined}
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
              expandTouchTarget
              onChange={onHttpsEnabledChange}
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <label
              htmlFor="airbridge-https-port"
              className={`text-sm font-medium ${
                netHttpsEnabled
                  ? 'text-[#334155] dark:text-zinc-300'
                  : 'text-[var(--text-tertiary)] dark:text-zinc-500'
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
              onChange={(e) => onHttpsPortChange(e.target.value)}
              disabled={!netHttpsEnabled || networkInputsDisabled}
              aria-invalid={Boolean(netError)}
              aria-describedby={netError ? networkErrorId : undefined}
              className="ab-input w-24 px-3 py-1.5 text-sm font-mono text-end disabled:opacity-50"
            />
          </div>
        </div>
      </section>

      {/* Transfer Speed Limit Card */}
      <section className="ab-card rounded-2xl p-4 border border-black/[0.08] dark:border-white/[0.07] space-y-3.5">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-tertiary)] dark:text-zinc-400">
          {t('networkSettings.transferSpeedLimitTitle')}
        </h4>

        {/* Flexible Wrapping Pill Selector (no grid truncation) */}
        <div
          role="group"
          aria-label={t('networkSettings.transferSpeedLimitLabel')}
          data-testid="transfer-speed-pills"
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
                onClick={() => onSelectSpeedPreset(option.id)}
                className={`min-h-[32px] py-1.5 px-3.5 rounded-full border text-xs whitespace-nowrap transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3] ${
                  active
                    ? 'bg-[#111827] text-white border-[#111827] dark:bg-white dark:text-zinc-950 dark:border-white font-semibold shadow-sm'
                    : 'bg-white/80 dark:bg-zinc-900/80 border-black/[0.12] dark:border-white/[0.14] text-[#334155] hover:text-[#0F1115] hover:bg-black/[0.04] dark:text-zinc-300 dark:hover:text-white dark:hover:bg-white/[0.08] font-medium'
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>

        {/* Inline Custom Limit Row */}
        <div className="flex items-center justify-between gap-3 flex-wrap sm:flex-nowrap">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
            <label
              htmlFor="airbridge-transfer-speed-limit"
              className="text-sm font-medium text-[#0F1115] dark:text-white"
            >
              {t('networkSettings.customSpeedLimit')}
            </label>
            <span className="text-xs text-[#475569] dark:text-zinc-400">
              {t('networkSettings.customSpeedZeroHint')}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <input
              ref={customSpeedInputRef}
              id="airbridge-transfer-speed-limit"
              type="text"
              dir="ltr"
              inputMode="decimal"
              value={netCustomSpeedMBs}
              placeholder={t('networkSettings.speedUnlimited')}
              onChange={(e) => onCustomSpeedChange(e.target.value)}
              disabled={networkInputsDisabled}
              aria-invalid={Boolean(netError)}
              aria-describedby={netError ? networkErrorId : undefined}
              className="ab-input w-28 sm:w-32 px-3 py-1.5 min-h-[24px] text-sm font-mono text-end text-[#0F1115] dark:text-white placeholder:text-xs placeholder:font-sans placeholder:text-[var(--text-tertiary)] dark:placeholder:text-zinc-400 disabled:opacity-50"
            />
            <span className="text-xs font-mono text-[#475569] dark:text-zinc-400 shrink-0">
              MB/s
            </span>
          </div>
        </div>

        {/* After-Saving Helper Text */}
        <p className="text-xs text-[#475569] dark:text-zinc-400 leading-relaxed">
          {t('networkSettings.transferSpeedLimitHint')}
        </p>
      </section>

      {/* Adapter Filtering Card */}
      <section className="ab-card rounded-2xl p-4 border border-black/[0.08] dark:border-white/[0.07] space-y-3">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-tertiary)] dark:text-zinc-400">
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
                onClick={() => onFilterModeChange(mode.id)}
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
            ref={patternInputRef}
            type="text"
            aria-label={t('networkSettings.patternInputLabel')}
            aria-invalid={Boolean(netError)}
            aria-describedby={netError ? networkErrorId : undefined}
            value={netPatternInput}
            onChange={(e) => onPatternInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                onAddPattern();
              }
            }}
            disabled={networkInputsDisabled}
            placeholder={t('networkSettings.patternPlaceholder')}
            className="ab-input flex-1 px-3 py-1.5 text-xs disabled:opacity-50"
          />
          <button
            type="button"
            onClick={onAddPattern}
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
                  ref={(el) => {
                    if (el) {
                      chipRemoveRefs.current[pattern] = el;
                    } else {
                      delete chipRemoveRefs.current[pattern];
                    }
                  }}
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
            <p className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-tertiary)] dark:text-zinc-400">
              {t('networkSettings.livePreview')}
            </p>
            <button
              type="button"
              onClick={onRefreshAdapters}
              disabled={loadingNetwork || refreshingAdapters}
              className="min-h-[24px] px-1.5 text-[11px] font-semibold text-[var(--accent)] dark:text-[#38BDF8] flex items-center gap-1 hover:underline disabled:opacity-50 cursor-pointer"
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
            <p className="text-xs font-mono text-[var(--text-tertiary)] dark:text-zinc-400">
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
              onClick={onApplyAndRestart}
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

      {/* Manual HTTPS Redirect Fallback Card */}
      <LiveStatusRegion
        politeness="polite"
        active={Boolean(manualRedirectFallback)}
        data-testid="network-https-fallback"
      >
        {manualRedirectFallback && (
          <section className="bg-[#FFFBEB] dark:bg-amber-950/25 border border-[#F59E0B]/35 dark:border-amber-500/25 rounded-2xl p-3.5 space-y-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertCircle className="w-4 h-4 text-[#B45309] dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0 space-y-1">
                <h4 className="text-xs font-semibold text-[#92400E] dark:text-amber-400">
                  {t('app.serverRestartingTitle')}
                </h4>
                <p className="text-xs text-[#92400E] dark:text-amber-200/90 leading-relaxed">
                  {t('app.serverRestartingDesc', { url: manualRedirectFallback.targetOrigin })}
                </p>
                <p className="text-xs text-[#92400E] dark:text-amber-200/80 leading-relaxed">
                  {t('app.serverRestartingHttpsFallback')}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href={manualRedirectFallback.targetUrl}
                className="apple-press inline-flex items-center justify-center gap-1.5 min-h-[32px] px-3.5 py-1.5 rounded-full bg-[#111827] hover:bg-[#1F2937] text-white dark:bg-white dark:hover:bg-zinc-200 dark:text-zinc-950 text-xs font-semibold shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
              >
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('app.openNewAddress')}</span>
              </a>
              <a
                href={manualRedirectFallback.fallbackHttpUrl}
                className="apple-press inline-flex items-center justify-center gap-1.5 min-h-[32px] px-3.5 py-1.5 rounded-full border border-black/[0.14] dark:border-white/[0.16] bg-white dark:bg-white/[0.06] hover:bg-black/[0.04] dark:hover:bg-white/[0.12] text-[#0F1115] dark:text-white text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
              >
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('app.openHttpFallback', { port: manualRedirectFallback.httpPort })}</span>
              </a>
            </div>
          </section>
        )}
      </LiveStatusRegion>

      <LiveStatusRegion
        id={networkErrorId}
        politeness="assertive"
        active={Boolean(netError)}
        data-testid="network-settings-error"
      >
        {netError && (
          <div className="flex items-center justify-between gap-2 px-1">
            <p className="text-xs font-medium text-red-600 dark:text-red-400">
              {netError}
            </p>
            {netLoadFailed && (
              <button
                type="button"
                onClick={onRetryLoad}
                disabled={loadingNetwork}
                className="min-h-[24px] px-2 py-0.5 rounded-lg text-xs font-semibold text-[var(--accent)] dark:text-[#38BDF8] hover:underline shrink-0 disabled:opacity-50 cursor-pointer"
              >
                {t('common.retry')}
              </button>
            )}
          </div>
        )}
      </LiveStatusRegion>
    </m.div>
  );
};
