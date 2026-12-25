import React from 'react';
import { AlertCircle, Lock, RefreshCw, Wifi } from 'lucide-react';
import { useTranslation } from '../i18n';
import { LiveStatusRegion } from './LiveStatusRegion';
import { SlidingIndicator } from './SlidingIndicator';
import {
  formatNetworkIpOptionLabel,
  type PairingAddressMode,
  type PairingNetworkIp,
  type PairingProtocol,
  type PairingTicketStatus,
} from '../utils/pairing';

export interface IslandThemeClasses {
  softBg: string;
  border: string;
  pillActive: string;
  muted: string;
}

interface PairingQrFrameProps {
  variant: 'modal' | 'stage' | 'island';
  isPending: boolean;
  error: string | null;
  onRetry: () => void | Promise<void>;
  errorTestId: string;
  loadingTestId: string;
  autoRefreshCount?: number;
  autoRefreshTestId?: string;
  islandTheme?: IslandThemeClasses;
  children: React.ReactNode;
}

export const PairingQrFrame: React.FC<PairingQrFrameProps> = ({
  variant,
  isPending,
  error,
  onRetry,
  errorTestId,
  loadingTestId,
  autoRefreshCount = 0,
  autoRefreshTestId,
  islandTheme,
  children,
}) => {
  const { t } = useTranslation();

  if (variant === 'island') {
    const softBg = islandTheme?.softBg ?? '';
    const border = islandTheme?.border ?? '';
    const pillActive = islandTheme?.pillActive ?? '';
    const muted = islandTheme?.muted ?? '';

    return (
      <>
        <LiveStatusRegion
          politeness="assertive"
          active={Boolean(isPending && error)}
          data-testid={errorTestId}
          className={`w-[110px] h-[110px] rounded-xl border shrink-0 flex flex-col items-center justify-center text-center gap-1.5 p-2 ${softBg} ${border}`}
        >
          <AlertCircle className="w-4 h-4 text-ab-statusDanger shrink-0" aria-hidden="true" />
          <span className="text-[10px] font-medium text-ab-statusDanger leading-tight">
            {t('pairing.ticketError')}
          </span>
          <button
            type="button"
            onClick={() => void onRetry()}
            className={`apple-press ab-target-pill gap-1 px-2 text-[10px] font-semibold ${pillActive}`}
          >
            <RefreshCw className="w-2.5 h-2.5" aria-hidden="true" />
            <span>{t('pairing.ticketRetry')}</span>
          </button>
        </LiveStatusRegion>
        <LiveStatusRegion
          politeness="polite"
          active={Boolean(isPending && !error)}
          data-testid={loadingTestId}
          className={`w-[110px] h-[110px] rounded-xl border shrink-0 flex flex-col items-center justify-center text-center gap-1.5 p-2 ${softBg} ${border}`}
        >
          <RefreshCw className="w-4 h-4 text-ab-accent animate-spin" aria-hidden="true" />
          <span className={`text-[10px] leading-tight ${muted}`}>
            {t('pairing.ticketRefreshing')}
          </span>
        </LiveStatusRegion>
        <LiveStatusRegion
          politeness="polite"
          visuallyHidden
          active={autoRefreshCount > 0}
          data-testid={autoRefreshTestId}
        >
          {autoRefreshCount > 0 ? t('pairing.ticketAutoRefreshed') : null}
        </LiveStatusRegion>
        {!isPending && children}
      </>
    );
  }

  const isModal = variant === 'modal';
  const outerBaseClass = isModal
    ? 'flex flex-col items-center justify-center p-3.5 rounded-xl border mx-auto w-fit'
    : 'mx-auto w-fit flex flex-col items-center justify-center p-3 rounded-2xl border shadow-sm';
  const outerSurfaceClass = isPending
    ? 'bg-[#F8FAFC] dark:bg-[#0E1117] border-[#E2E8F0] dark:border-white/[0.08]'
    : 'bg-white border-[#E2E8F0]';
  const innerSizeClass = isModal
    ? 'w-[180px] h-[180px] flex flex-col items-center justify-center text-center gap-2.5 px-3'
    : 'w-[160px] h-[160px] flex flex-col items-center justify-center text-center gap-2 px-2';

  return (
    <div className={`${outerBaseClass} ${outerSurfaceClass}`}>
      <LiveStatusRegion
        politeness="assertive"
        active={Boolean(isPending && error)}
        data-testid={errorTestId}
        className={innerSizeClass}
      >
        <AlertCircle
          className={`${isModal ? 'w-6 h-6' : 'w-5 h-5'} text-ab-statusDanger shrink-0`}
          aria-hidden="true"
        />
        <p
          className={`${isModal ? 'text-xs' : 'text-[11px]'} font-medium text-ab-statusDanger leading-snug`}
        >
          {t('pairing.ticketError')}
        </p>
        <button
          type="button"
          onClick={() => void onRetry()}
          className={
            isModal
              ? 'ab-btn ab-btn-ghost px-3 py-1.5 rounded-lg text-xs inline-flex items-center gap-1.5'
              : 'ab-btn ab-btn-ghost h-7 px-2.5 text-[11px] rounded-full'
          }
        >
          <RefreshCw className="w-3 h-3" aria-hidden="true" />
          <span>{t('pairing.ticketRetry')}</span>
        </button>
      </LiveStatusRegion>
      <LiveStatusRegion
        politeness="polite"
        active={Boolean(isPending && !error)}
        data-testid={loadingTestId}
        className={innerSizeClass}
      >
        <RefreshCw className="w-5 h-5 text-ab-accent animate-spin" aria-hidden="true" />
        <span className={`${isModal ? 'text-xs' : 'text-[11px]'} text-ab-textSecondary`}>
          {t('pairing.ticketLoading')}
        </span>
      </LiveStatusRegion>
      <LiveStatusRegion
        politeness="polite"
        visuallyHidden
        active={autoRefreshCount > 0}
        data-testid={autoRefreshTestId}
      >
        {autoRefreshCount > 0 ? t('pairing.ticketAutoRefreshed') : null}
      </LiveStatusRegion>
      {!isPending && children}
    </div>
  );
};

interface SegmentedToggleOption {
  key: string;
  pressed: boolean;
  onClick: () => void;
  content: React.ReactNode;
  extraClassName?: string;
}

interface SegmentedToggleGroupProps {
  ariaLabel: string;
  variant: 'surface' | 'island';
  islandTheme?: IslandThemeClasses;
  options: [SegmentedToggleOption, SegmentedToggleOption];
}

const SegmentedToggleGroup: React.FC<SegmentedToggleGroupProps> = ({
  ariaLabel,
  variant,
  islandTheme,
  options,
}) => {
  const isIsland = variant === 'island';
  const groupClassName = isIsland
    ? `relative inline-flex items-center gap-0.5 p-0.5 rounded-full border ${islandTheme?.softBg ?? ''} ${islandTheme?.border ?? ''}`
    : 'relative inline-flex items-center gap-0.5 p-0.5 rounded-full bg-[#F1F5F9] dark:bg-white/[0.06] border border-[#E2E8F0] dark:border-white/[0.08]';
  const activeKey = options.find((opt) => opt.pressed)?.key ?? options[0].key;
  const indicatorClass = isIsland ? 'rounded-full bg-[var(--accent)]' : 'rounded-full bg-[var(--accent)] shadow-sm';

  return (
    <div className={groupClassName} role="group" aria-label={ariaLabel}>
      <SlidingIndicator
        activeKey={activeKey}
        className={indicatorClass}
        stiffness={520}
        damping={36}
      />
      {options.map((option) => {
        const stateClassName = isIsland
          ? option.pressed
            ? 'text-[var(--accent-on)]'
            : (islandTheme?.muted ?? '')
          : option.pressed
            ? 'text-[var(--accent-on)]'
            : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white';
        const baseButtonClass = isIsland
          ? 'apple-press relative z-10 ab-target-pill text-[11px] font-semibold transition-colors'
          : 'apple-press relative z-10 px-3 py-1 rounded-full text-[11px] font-semibold transition-colors';

        return (
          <button
            key={option.key}
            type="button"
            onClick={option.onClick}
            aria-pressed={option.pressed}
            data-sliding-active={option.pressed ? 'true' : undefined}
            className={`${option.extraClassName ? `${option.extraClassName} ` : ''}${baseButtonClass} ${stateClassName}`}
          >
            <span className="relative z-10 inline-flex items-center gap-1.5">{option.content}</span>
          </button>
        );
      })}
    </div>
  );
};

interface PairingProtocolToggleProps {
  useHttps: boolean;
  onSelectProtocol: (protocol: PairingProtocol) => void;
  ariaLabel?: string;
  httpsLabel?: string;
  variant?: 'surface' | 'island';
  islandTheme?: IslandThemeClasses;
}

export const PairingProtocolToggle: React.FC<PairingProtocolToggleProps> = ({
  useHttps,
  onSelectProtocol,
  ariaLabel,
  httpsLabel = 'HTTPS (PWA)',
  variant = 'surface',
  islandTheme,
}) => {
  const { t } = useTranslation();
  const isIsland = variant === 'island';
  return (
    <SegmentedToggleGroup
      ariaLabel={ariaLabel ?? t('pairing.protocolAriaLabel')}
      variant={variant}
      islandTheme={islandTheme}
      options={[
        {
          key: 'https',
          pressed: useHttps,
          onClick: () => onSelectProtocol('https'),
          extraClassName: isIsland ? 'gap-1' : 'inline-flex items-center gap-1.5',
          content: (
            <>
              <Lock className={isIsland ? 'w-2.5 h-2.5' : 'w-3 h-3'} />
              <span>{httpsLabel}</span>
            </>
          ),
        },
        {
          key: 'http',
          pressed: !useHttps,
          onClick: () => onSelectProtocol('http'),
          content: 'HTTP',
        },
      ]}
    />
  );
};

interface PairingAddressModeToggleProps {
  useMdns: boolean;
  onSelectAddressMode: (mode: PairingAddressMode) => void;
  ariaLabel?: string;
  variant?: 'surface' | 'island';
  islandTheme?: IslandThemeClasses;
}

export const PairingAddressModeToggle: React.FC<PairingAddressModeToggleProps> = ({
  useMdns,
  onSelectAddressMode,
  ariaLabel,
  variant = 'surface',
  islandTheme,
}) => {
  const { t } = useTranslation();
  return (
    <SegmentedToggleGroup
      ariaLabel={ariaLabel ?? t('pairing.addressModeAriaLabel')}
      variant={variant}
      islandTheme={islandTheme}
      options={[
        {
          key: 'mdns',
          pressed: useMdns,
          onClick: () => onSelectAddressMode('mdns'),
          content: '.local',
        },
        {
          key: 'ip',
          pressed: !useMdns,
          onClick: () => onSelectAddressMode('ip'),
          content: 'IP',
        },
      ]}
    />
  );
};

interface PairingTicketRefreshButtonProps {
  loading: boolean;
  status: PairingTicketStatus;
  label: string;
  onRefresh: () => void | Promise<void>;
  testId: string;
  variant: 'modal' | 'stage' | 'island';
}

export const PairingTicketRefreshButton: React.FC<PairingTicketRefreshButtonProps> = ({
  loading,
  status,
  label,
  onRefresh,
  testId,
  variant,
}) => {
  const { t } = useTranslation();
  const layoutClass =
    variant === 'modal'
      ? 'apple-press inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-[11px] font-medium tabular-nums transition-colors disabled:opacity-60'
      : variant === 'island'
        ? 'ab-focus-inset apple-press inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium tabular-nums border transition-colors disabled:opacity-60'
        : 'apple-press inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium border tabular-nums transition-colors disabled:opacity-60';

  const toneClass =
    status === 'error'
      ? 'bg-rose-500/10 text-ab-statusDanger border-rose-500/25'
      : 'bg-[#2563EB]/10 text-ab-accent border-[#2563EB]/25 hover:bg-[#2563EB]/15';

  return (
    <button
      type="button"
      onClick={() => void onRefresh()}
      disabled={loading}
      data-testid={testId}
      className={`${layoutClass} ${toneClass}`}
      title={t('pairing.ticketTitle')}
    >
      <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
};

interface PairingIpSelectorProps {
  allIps: PairingNetworkIp[];
  activeIp: string;
  onSelectIp: (ip: string) => void;
  variant: 'modal' | 'stage';
  selectId?: string;
}

export const PairingIpSelector: React.FC<PairingIpSelectorProps> = ({
  allIps,
  activeIp,
  onSelectIp,
  variant,
  selectId,
}) => {
  const { t } = useTranslation();

  if (allIps.length <= 1) {
    return null;
  }

  if (variant === 'stage') {
    const id = selectId ?? 'first-run-ip-select';
    return (
      <div
        className="w-full max-w-xs flex items-center gap-2 text-xs"
        style={{ color: 'var(--text-secondary)' }}
      >
        <Wifi className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <label htmlFor={id} className="sr-only">
          {t('pairing.networkIpLabel')}
        </label>
        <select
          id={id}
          value={activeIp}
          onChange={(e) => onSelectIp(e.target.value)}
          className="ab-input h-8 px-2.5 py-1 text-xs font-mono tabular-nums"
        >
          {allIps.map((ip) => (
            <option key={ip.address} value={ip.address}>
              {formatNetworkIpOptionLabel(ip)}
            </option>
          ))}
        </select>
      </div>
    );
  }

  return (
    <div className="mt-3 flex items-center gap-2 text-xs text-[#64748B] dark:text-[#94A3B8]">
      <Wifi className="w-3.5 h-3.5 text-[#64748B] shrink-0" />
      <span className="shrink-0">{t('pairing.networkIpShort')}</span>
      <select
        value={activeIp}
        onChange={(e) => onSelectIp(e.target.value)}
        className="ab-input rounded-xl px-2.5 py-1 text-xs font-mono tabular-nums"
      >
        {allIps.map((ip) => (
          <option key={ip.address} value={ip.address}>
            {formatNetworkIpOptionLabel(ip)}
          </option>
        ))}
      </select>
    </div>
  );
};
