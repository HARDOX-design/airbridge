import React, { useRef, useState } from 'react';
import { m } from 'framer-motion';
import {
  Bell,
  Check,
  Clock,
  CornerDownLeft,
  FolderKanban,
  Globe,
  Keyboard,
  LayoutGrid,
  Maximize2,
  MessageSquare,
  Minimize2,
  Palette,
  PanelTop,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  SunMoon,
  Trash2,
  Type,
  UserCircle2,
  Vibrate,
  Wind,
  X,
  ALargeSmall,
  Contrast,
} from 'lucide-react';
import { useTranslation, LOCALE_METADATA, getLocaleMetadata } from '../i18n';
import { useTabList } from '../hooks/useTabList';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { SlidingIndicator } from './SlidingIndicator';
import { requestDesktopNotificationPermission } from '../utils/desktopNotifications';
import type { ToastInfo } from '../hooks/useWebSocket';
import {
  ACCENT_PRESETS,
  DEFAULT_APPEARANCE_PREFS,
  type AccentPreset,
  type ChatBubbleStyle,
  type ChatDensity,
  type CornerRadius,
  type FileViewMode,
  type FontFamilyPreset,
  type FontScalePreset,
  type LayoutWidth,
  type SurfaceStyle,
  type ThemeMode,
  type UiPreferences,
} from '../utils/uiPreferences';

export interface HeaderCustomizeTabProps {
  idPrefix: string;
  isDark: boolean;
  uiPrefs: UiPreferences;
  onUpdateUiPrefs: (patch: Partial<UiPreferences>) => void;
  onShowToast?: (message: string, type?: ToastInfo['type']) => void;
  islandCard: string;
  islandMuted: string;
  islandText: string;
  islandSoftBg: string;
  islandHoverBg: string;
  islandBorder: string;
  tabPanelProps: React.HTMLAttributes<HTMLDivElement>;
}

type CustomizeSection = 'general' | 'style' | 'chat';

const CUSTOMIZE_SECTIONS: readonly CustomizeSection[] = ['general', 'style', 'chat'];

interface SegmentOption<T extends string> {
  value: T;
  label: string;
}

interface SettingItem {
  id: string;
  section: CustomizeSection;
  label: string;
  keywords: string;
  icon: React.ReactNode;
  row: React.ReactNode;
}

function SettingRow({
  icon,
  label,
  badge,
  borderClass,
  textClass,
  mutedClass,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  badge?: string;
  borderClass: string;
  textClass: string;
  mutedClass: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex items-center justify-between gap-2.5 py-2 px-3 border-b last:border-b-0 ${borderClass}`}>
      <div className="flex items-center gap-2 min-w-0">
        <span className={`shrink-0 opacity-75 ${mutedClass}`} aria-hidden="true">
          {icon}
        </span>
        <span className={`text-[12px] font-medium truncate ${textClass}`}>{label}</span>
        {badge && (
          <span
            className={`hidden sm:inline-flex items-center px-1.5 py-0.5 rounded-full text-[9px] font-mono uppercase tracking-wide shrink-0 border ${borderClass} ${mutedClass}`}
          >
            {badge}
          </span>
        )}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function SegmentedRadio<T extends string>({
  name,
  legend,
  value,
  options,
  onChange,
  isDark,
  islandMuted,
  islandSoftBg,
  islandBorder,
  measureKey,
}: {
  name: string;
  legend: string;
  value: T;
  options: Array<SegmentOption<T>>;
  onChange: (next: T) => void;
  isDark: boolean;
  islandMuted: string;
  islandSoftBg: string;
  islandBorder: string;
  measureKey: string;
}) {
  return (
    <fieldset
      className={`relative inline-flex items-center gap-0.5 p-0.5 rounded-full border m-0 min-w-0 ${islandSoftBg} ${islandBorder}`}
    >
      <legend className="sr-only">{legend}</legend>
      <SlidingIndicator
        activeKey={value}
        measureKey={measureKey}
        className="rounded-full bg-[var(--accent)]"
        stiffness={540}
        damping={38}
      />
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <label
            key={opt.value}
            data-sliding-active={active ? 'true' : undefined}
            className={`relative z-10 cursor-pointer apple-press inline-flex items-center px-2 py-0.5 rounded-full text-[11px] whitespace-nowrap transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
              active
                ? 'text-[var(--accent-on)] font-semibold'
                : `${islandMuted} ${isDark ? 'hover:text-white' : 'hover:text-[#111827]'} font-medium`
            }`}
          >
            <input
              type="radio"
              className="sr-only"
              name={name}
              value={opt.value}
              checked={active}
              onChange={() => onChange(opt.value)}
            />
            <span className="relative z-10">{opt.label}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

function SwitchRow({
  icon,
  label,
  badge,
  checked,
  onToggle,
  isDark,
  dir,
  borderClass,
  textClass,
  statusLabel,
  mutedClass,
}: {
  icon: React.ReactNode;
  label: string;
  badge?: string;
  checked: boolean;
  onToggle: () => void;
  isDark: boolean;
  dir: 'ltr' | 'rtl';
  borderClass: string;
  textClass: string;
  statusLabel?: string;
  mutedClass: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={onToggle}
      className={`apple-press ab-focus-inset w-full flex items-center justify-between gap-2.5 py-2 px-3 border-b last:border-b-0 text-start transition-colors ${
        isDark ? 'hover:bg-white/[0.035]' : 'hover:bg-black/[0.025]'
      } ${borderClass}`}
    >
      <span className="flex items-center gap-2 min-w-0">
        <span className={`shrink-0 opacity-75 ${mutedClass}`} aria-hidden="true">
          {icon}
        </span>
        <span className={`text-[12px] font-medium truncate ${textClass}`}>{label}</span>
        {badge && (
          <span
            className={`hidden sm:inline-flex items-center px-1.5 py-0.5 rounded-full text-[9px] font-mono uppercase tracking-wide shrink-0 border ${borderClass} ${mutedClass}`}
          >
            {badge}
          </span>
        )}
      </span>
      <span className="inline-flex items-center gap-2 shrink-0">
        {statusLabel && <span className={`text-[10px] font-mono ${mutedClass}`}>{statusLabel}</span>}
        <span
          className={`w-7 h-4 rounded-full p-0.5 flex items-center transition-colors ${
            checked ? '' : isDark ? 'bg-[#71717A]' : 'bg-[#6B7280]'
          }`}
          style={checked ? { background: 'var(--accent)' } : undefined}
          aria-hidden="true"
        >
          <m.span
            initial={false}
            animate={{ x: checked ? (dir === 'rtl' ? -12 : 12) : 0 }}
            transition={{ type: 'spring', stiffness: 560, damping: 32 }}
            className="w-3 h-3 rounded-full block"
            style={{ background: checked ? 'var(--accent-on)' : '#FFFFFF' }}
          />
        </span>
      </span>
    </button>
  );
}

export const HeaderCustomizeTab: React.FC<HeaderCustomizeTabProps> = ({
  idPrefix,
  isDark,
  uiPrefs,
  onUpdateUiPrefs,
  onShowToast,
  islandCard,
  islandMuted,
  islandText,
  islandSoftBg,
  islandHoverBg,
  islandBorder,
  tabPanelProps,
}) => {
  const { t, locale, dir } = useTranslation();
  const activeLocaleMeta = getLocaleMetadata(locale);
  const [section, setSection] = useState<CustomizeSection>('general');
  const [query, setQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const { scheduleFocus } = useFocusTransition();

  const handleClearSearch = () => {
    setQuery('');
    scheduleFocus(() => searchInputRef.current);
  };

  const { getTabListProps, getTabProps, getTabPanelProps } = useTabList<CustomizeSection>({
    tabs: CUSTOMIZE_SECTIONS,
    activeTab: section,
    onChange: setSection,
    labelKey: 'header.displayAndChat',
    panelMode: 'shared',
  });

  const segMeasureKey = `${locale}-${dir}-${section}-${query ? 's' : 't'}`;
  const sharedSegProps = { isDark, islandMuted, islandSoftBg, islandBorder, measureKey: segMeasureKey };
  const isOutlinedPreview = (uiPrefs.chatBubbleStyle || 'soft') === 'outlined';
  const activeAccentLabel = t(`accent.${uiPrefs.accentColor || 'blue'}`);

  const sectionMeta: Record<CustomizeSection, { label: string; desc: string; icon: React.ReactNode }> = {
    general: {
      label: t('header.customTabGeneral'),
      desc: t('header.customDescLayout'),
      icon: <LayoutGrid className="w-3 h-3 shrink-0" aria-hidden="true" />,
    },
    style: {
      label: t('header.customTabStyle'),
      desc: t('header.customDescAppearance'),
      icon: <Palette className="w-3 h-3 shrink-0" aria-hidden="true" />,
    },
    chat: {
      label: t('header.customTabChat'),
      desc: t('header.customDescChat'),
      icon: <MessageSquare className="w-3 h-3 shrink-0" aria-hidden="true" />,
    },
  };

  const trimmedQuery = query.trim().toLowerCase();
  const isSearching = trimmedQuery.length > 0;

  const badgeFor = (sec: CustomizeSection) => (isSearching ? sectionMeta[sec].label : undefined);

  const allSettings: SettingItem[] = [
    // Layout & Alerts
    {
      id: 'drop-zone',
      section: 'general',
      label: t('header.dropZone'),
      keywords: 'drop zone upload stage compact spacious size area height',
      icon: <Minimize2 className="w-3.5 h-3.5" />,
      row: (
        <SettingRow
          key="drop-zone"
          icon={<Minimize2 className="w-3.5 h-3.5" />}
          label={t('header.dropZone')}
          badge={badgeFor('general')}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        >
          <SegmentedRadio<'compact' | 'spacious'>
            name={`${idPrefix}-drop-zone`}
            legend={t('header.dropZone')}
            value={uiPrefs.compactStage ? 'compact' : 'spacious'}
            options={[
              { value: 'spacious', label: t('header.dropZoneSpacious') },
              { value: 'compact', label: t('header.dropZoneCompact') },
            ]}
            onChange={(v) => onUpdateUiPrefs({ compactStage: v === 'compact' })}
            {...sharedSegProps}
          />
        </SettingRow>
      ),
    },
    {
      id: 'vault-view',
      section: 'general',
      label: t('header.defaultVaultView'),
      keywords: 'vault files default view list table grid cards layout',
      icon: <FolderKanban className="w-3.5 h-3.5" />,
      row: (
        <SettingRow
          key="vault-view"
          icon={<FolderKanban className="w-3.5 h-3.5" />}
          label={t('header.defaultVaultView')}
          badge={badgeFor('general')}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        >
          <SegmentedRadio<FileViewMode>
            name={`${idPrefix}-default-file-view`}
            legend={t('header.defaultVaultView')}
            value={uiPrefs.defaultFileView || 'table'}
            options={[
              { value: 'table', label: t('header.vaultViewList') },
              { value: 'grid', label: t('header.vaultViewGrid') },
            ]}
            onChange={(val) => onUpdateUiPrefs({ defaultFileView: val })}
            {...sharedSegProps}
          />
        </SettingRow>
      ),
    },
    {
      id: 'layout-width',
      section: 'general',
      label: t('header.layoutWidth'),
      keywords: 'layout width wide normal container screen size full',
      icon: <Maximize2 className="w-3.5 h-3.5" />,
      row: (
        <SettingRow
          key="layout-width"
          icon={<Maximize2 className="w-3.5 h-3.5" />}
          label={t('header.layoutWidth')}
          badge={badgeFor('general')}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        >
          <SegmentedRadio<LayoutWidth>
            name={`${idPrefix}-layout-width`}
            legend={t('header.layoutWidth')}
            value={uiPrefs.layoutWidth || 'normal'}
            options={[
              { value: 'normal', label: t('header.layoutNormal') },
              { value: 'wide', label: t('header.layoutWide') },
            ]}
            onChange={(val) => onUpdateUiPrefs({ layoutWidth: val })}
            {...sharedSegProps}
          />
        </SettingRow>
      ),
    },
    {
      id: 'auto-clear-tray',
      section: 'general',
      label: t('header.autoClearTray'),
      keywords: 'auto clear tray completed transfers history clean',
      icon: <Trash2 className="w-3.5 h-3.5" />,
      row: (
        <SwitchRow
          key="auto-clear-tray"
          icon={<Trash2 className="w-3.5 h-3.5" />}
          label={t('header.autoClearTray')}
          badge={badgeFor('general')}
          checked={uiPrefs.autoClearCompletedTransfers}
          onToggle={() => onUpdateUiPrefs({ autoClearCompletedTransfers: !uiPrefs.autoClearCompletedTransfers })}
          isDark={isDark}
          dir={dir}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        />
      ),
    },
    {
      id: 'confetti',
      section: 'general',
      label: t('header.confetti'),
      keywords: 'confetti celebration animation party transfer done',
      icon: <Sparkles className="w-3.5 h-3.5" />,
      row: (
        <SwitchRow
          key="confetti"
          icon={<Sparkles className="w-3.5 h-3.5" />}
          label={t('header.confetti')}
          badge={badgeFor('general')}
          checked={uiPrefs.confettiEnabled}
          onToggle={() => onUpdateUiPrefs({ confettiEnabled: !uiPrefs.confettiEnabled })}
          isDark={isDark}
          dir={dir}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        />
      ),
    },
    {
      id: 'alert-vibration',
      section: 'general',
      label: t('header.alertVibration'),
      keywords: 'sound alert vibration haptic feedback audio chime bell',
      icon: <Vibrate className="w-3.5 h-3.5" />,
      row: (
        <SwitchRow
          key="alert-vibration"
          icon={<Vibrate className="w-3.5 h-3.5" />}
          label={t('header.alertVibration')}
          badge={badgeFor('general')}
          checked={uiPrefs.soundEnabled}
          onToggle={() => onUpdateUiPrefs({ soundEnabled: !uiPrefs.soundEnabled })}
          isDark={isDark}
          dir={dir}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        />
      ),
    },
    {
      id: 'desktop-alerts',
      section: 'general',
      label: t('header.desktopAlerts'),
      keywords: 'desktop alerts notifications popup browser os permission',
      icon: <Bell className="w-3.5 h-3.5" />,
      row: (
        <SwitchRow
          key="desktop-alerts"
          icon={<Bell className="w-3.5 h-3.5" />}
          label={t('header.desktopAlerts')}
          badge={badgeFor('general')}
          checked={uiPrefs.desktopNotificationsEnabled}
          statusLabel={uiPrefs.desktopNotificationsEnabled ? t('common.on') : t('common.off')}
          onToggle={async () => {
            if (uiPrefs.desktopNotificationsEnabled) {
              onUpdateUiPrefs({ desktopNotificationsEnabled: false });
              return;
            }
            const permission = await requestDesktopNotificationPermission();
            if (permission === 'granted') {
              onUpdateUiPrefs({ desktopNotificationsEnabled: true });
            } else if (permission === 'denied') {
              onUpdateUiPrefs({ desktopNotificationsEnabled: false });
              onShowToast?.(t('header.desktopAlertsBlocked'), 'warning');
            } else if (permission === 'unsupported') {
              onUpdateUiPrefs({ desktopNotificationsEnabled: false });
              onShowToast?.(t('header.desktopAlertsUnsupported'), 'warning');
            } else {
              onUpdateUiPrefs({ desktopNotificationsEnabled: false });
              onShowToast?.(t('header.desktopAlertsDenied'), 'info');
            }
          }}
          isDark={isDark}
          dir={dir}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        />
      ),
    },

    // Appearance & Style
    {
      id: 'theme-mode',
      section: 'style',
      label: t('header.theme'),
      keywords: 'theme light dark system auto color mode appearance',
      icon: <SunMoon className="w-3.5 h-3.5" />,
      row: (
        <SettingRow
          key="theme-mode"
          icon={<SunMoon className="w-3.5 h-3.5" />}
          label={t('header.theme')}
          badge={badgeFor('style')}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        >
          <SegmentedRadio<ThemeMode>
            name={`${idPrefix}-theme-mode`}
            legend={t('header.themeMode')}
            value={uiPrefs.themeMode || (isDark ? 'dark' : 'light')}
            options={[
              { value: 'light', label: t('header.themeLight') },
              { value: 'dark', label: t('header.themeDark') },
              { value: 'system', label: t('header.themeModeSystem') },
            ]}
            onChange={(val) => onUpdateUiPrefs({ themeMode: val })}
            {...sharedSegProps}
          />
        </SettingRow>
      ),
    },
    {
      id: 'surface-style',
      section: 'style',
      label: t('header.surfaceStyle'),
      keywords: 'surface contrast oled crisp soft default background black',
      icon: <Contrast className="w-3.5 h-3.5" />,
      row: (
        <SettingRow
          key="surface-style"
          icon={<Contrast className="w-3.5 h-3.5" />}
          label={t('header.surfaceStyle')}
          badge={badgeFor('style')}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        >
          <SegmentedRadio<SurfaceStyle>
            name={`${idPrefix}-surface-style`}
            legend={t('header.surfaceStyle')}
            value={uiPrefs.surfaceStyle || 'default'}
            options={[
              { value: 'default', label: t('header.surfaceDefault') },
              { value: 'soft', label: t('header.surfaceSoft') },
              { value: 'crisp', label: t('header.surfaceCrisp') },
            ]}
            onChange={(val) => onUpdateUiPrefs({ surfaceStyle: val })}
            {...sharedSegProps}
          />
        </SettingRow>
      ),
    },
    {
      id: 'corner-radius',
      section: 'style',
      label: t('header.cornerRadius'),
      keywords: 'corner radius sharp default rounded pill border box',
      icon: <Square className="w-3.5 h-3.5" />,
      row: (
        <SettingRow
          key="corner-radius"
          icon={<Square className="w-3.5 h-3.5" />}
          label={t('header.cornerRadius')}
          badge={badgeFor('style')}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        >
          <SegmentedRadio<CornerRadius>
            name={`${idPrefix}-corner-radius`}
            legend={t('header.cornerRadius')}
            value={uiPrefs.cornerRadius || 'default'}
            options={[
              { value: 'sharp', label: t('header.radiusSharp') },
              { value: 'default', label: t('header.radiusDefault') },
              { value: 'rounded', label: t('header.radiusRounded') },
            ]}
            onChange={(val) => onUpdateUiPrefs({ cornerRadius: val })}
            {...sharedSegProps}
          />
        </SettingRow>
      ),
    },
    {
      id: 'font-style',
      section: 'style',
      label: t('header.fontStyle'),
      keywords: 'font family satoshi system mono monospace typography typeface',
      icon: <Type className="w-3.5 h-3.5" />,
      row: (
        <SettingRow
          key="font-style"
          icon={<Type className="w-3.5 h-3.5" />}
          label={t('header.fontStyle')}
          badge={badgeFor('style')}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        >
          <SegmentedRadio<FontFamilyPreset>
            name={`${idPrefix}-font-family`}
            legend={t('header.fontStyle')}
            value={uiPrefs.fontFamily || 'sans'}
            options={[
              { value: 'sans', label: t('header.fontSatoshi') },
              { value: 'system', label: t('header.fontSystem') },
              { value: 'mono', label: t('header.fontMono') },
            ]}
            onChange={(val) => onUpdateUiPrefs({ fontFamily: val })}
            {...sharedSegProps}
          />
        </SettingRow>
      ),
    },
    {
      id: 'text-size',
      section: 'style',
      label: t('header.textSize'),
      keywords: 'text size font scale small default large zoom readable',
      icon: <ALargeSmall className="w-3.5 h-3.5" />,
      row: (
        <SettingRow
          key="text-size"
          icon={<ALargeSmall className="w-3.5 h-3.5" />}
          label={t('header.textSize')}
          badge={badgeFor('style')}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        >
          <SegmentedRadio<FontScalePreset>
            name={`${idPrefix}-font-scale`}
            legend={t('header.textSize')}
            value={uiPrefs.fontScale || 'default'}
            options={[
              { value: 'small', label: t('header.textSizeSmall') },
              { value: 'default', label: t('header.textSizeDefault') },
              { value: 'large', label: t('header.textSizeLarge') },
            ]}
            onChange={(val) => onUpdateUiPrefs({ fontScale: val })}
            {...sharedSegProps}
          />
        </SettingRow>
      ),
    },
    {
      id: 'reduce-motion',
      section: 'style',
      label: t('header.reduceMotion'),
      keywords: 'reduce motion animation speed accessibility disable calm',
      icon: <Wind className="w-3.5 h-3.5" />,
      row: (
        <SwitchRow
          key="reduce-motion"
          icon={<Wind className="w-3.5 h-3.5" />}
          label={t('header.reduceMotion')}
          badge={badgeFor('style')}
          checked={Boolean(uiPrefs.reducedMotion)}
          onToggle={() => onUpdateUiPrefs({ reducedMotion: !uiPrefs.reducedMotion })}
          isDark={isDark}
          dir={dir}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        />
      ),
    },
    {
      id: 'shortcut-hints',
      section: 'style',
      label: t('header.shortcutHints'),
      keywords: 'shortcut keyboard hints keybind cmd k palette',
      icon: <Keyboard className="w-3.5 h-3.5" />,
      row: (
        <SwitchRow
          key="shortcut-hints"
          icon={<Keyboard className="w-3.5 h-3.5" />}
          label={t('header.shortcutHints')}
          badge={badgeFor('style')}
          checked={uiPrefs.showKeyboardHints !== false}
          onToggle={() => onUpdateUiPrefs({ showKeyboardHints: !(uiPrefs.showKeyboardHints !== false) })}
          isDark={isDark}
          dir={dir}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        />
      ),
    },
    {
      id: 'compact-header',
      section: 'style',
      label: t('header.compactHeader'),
      keywords: 'compact header nav bar icons only slim top',
      icon: <PanelTop className="w-3.5 h-3.5" />,
      row: (
        <SwitchRow
          key="compact-header"
          icon={<PanelTop className="w-3.5 h-3.5" />}
          label={t('header.compactHeader')}
          badge={badgeFor('style')}
          checked={Boolean(uiPrefs.compactHeader)}
          onToggle={() => onUpdateUiPrefs({ compactHeader: !uiPrefs.compactHeader })}
          isDark={isDark}
          dir={dir}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        />
      ),
    },

    // Chat
    {
      id: 'chat-bubbles',
      section: 'chat',
      label: t('header.chatBubbleStyle'),
      keywords: 'chat bubbles soft outlined border style message look',
      icon: <MessageSquare className="w-3.5 h-3.5" />,
      row: (
        <SettingRow
          key="chat-bubbles"
          icon={<MessageSquare className="w-3.5 h-3.5" />}
          label={t('header.chatBubbleStyle')}
          badge={badgeFor('chat')}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        >
          <SegmentedRadio<ChatBubbleStyle>
            name={`${idPrefix}-chat-bubbles`}
            legend={t('header.chatBubbleStyle')}
            value={uiPrefs.chatBubbleStyle || 'soft'}
            options={[
              { value: 'soft', label: t('header.chatBubbleSoft') },
              { value: 'outlined', label: t('header.chatBubbleOutlined') },
            ]}
            onChange={(val) => onUpdateUiPrefs({ chatBubbleStyle: val })}
            {...sharedSegProps}
          />
        </SettingRow>
      ),
    },
    {
      id: 'chat-density',
      section: 'chat',
      label: t('header.chatDensity'),
      keywords: 'chat density spacing comfortable compact tight room',
      icon: <Minimize2 className="w-3.5 h-3.5" />,
      row: (
        <SettingRow
          key="chat-density"
          icon={<Minimize2 className="w-3.5 h-3.5" />}
          label={t('header.chatDensity')}
          badge={badgeFor('chat')}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        >
          <SegmentedRadio<ChatDensity>
            name={`${idPrefix}-chat-density`}
            legend={t('header.chatDensity')}
            value={uiPrefs.chatDensity || 'comfortable'}
            options={[
              { value: 'comfortable', label: t('header.chatDensityComfortable') },
              { value: 'compact', label: t('header.chatDensityCompact') },
            ]}
            onChange={(val) => onUpdateUiPrefs({ chatDensity: val })}
            {...sharedSegProps}
          />
        </SettingRow>
      ),
    },
    {
      id: 'send-key',
      section: 'chat',
      label: t('header.sendShortcut'),
      keywords: 'send key shortcut enter ctrl cmd newline message',
      icon: <CornerDownLeft className="w-3.5 h-3.5" />,
      row: (
        <SettingRow
          key="send-key"
          icon={<CornerDownLeft className="w-3.5 h-3.5" />}
          label={t('header.sendShortcut')}
          badge={badgeFor('chat')}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        >
          <SegmentedRadio<'enter' | 'mod'>
            name={`${idPrefix}-send-shortcut`}
            legend={t('header.sendShortcut')}
            value={uiPrefs.sendWithCtrlEnter ? 'mod' : 'enter'}
            options={[
              { value: 'enter', label: t('header.sendShortcutEnter') },
              { value: 'mod', label: t('header.sendShortcutModEnter') },
            ]}
            onChange={(v) => onUpdateUiPrefs({ sendWithCtrlEnter: v === 'mod' })}
            {...sharedSegProps}
          />
        </SettingRow>
      ),
    },
    {
      id: 'chat-timestamps',
      section: 'chat',
      label: t('header.chatTimestamps'),
      keywords: 'chat timestamps time clock date message',
      icon: <Clock className="w-3.5 h-3.5" />,
      row: (
        <SwitchRow
          key="chat-timestamps"
          icon={<Clock className="w-3.5 h-3.5" />}
          label={t('header.chatTimestamps')}
          badge={badgeFor('chat')}
          checked={uiPrefs.showChatTimestamps !== false}
          onToggle={() => onUpdateUiPrefs({ showChatTimestamps: !(uiPrefs.showChatTimestamps !== false) })}
          isDark={isDark}
          dir={dir}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        />
      ),
    },
    {
      id: 'chat-avatars',
      section: 'chat',
      label: t('header.chatAvatars'),
      keywords: 'chat avatars icon sender profile photo peer',
      icon: <UserCircle2 className="w-3.5 h-3.5" />,
      row: (
        <SwitchRow
          key="chat-avatars"
          icon={<UserCircle2 className="w-3.5 h-3.5" />}
          label={t('header.chatAvatars')}
          badge={badgeFor('chat')}
          checked={uiPrefs.showSenderAvatars !== false}
          onToggle={() => onUpdateUiPrefs({ showSenderAvatars: !(uiPrefs.showSenderAvatars !== false) })}
          isDark={isDark}
          dir={dir}
          borderClass={islandBorder}
          textClass={islandText}
          mutedClass={islandMuted}
        />
      ),
    },
  ];

  const filteredSettings = isSearching
    ? allSettings.filter((item) => {
        const haystack = `${item.label} ${item.keywords} ${sectionMeta[item.section].label}`.toLowerCase();
        return haystack.includes(trimmedQuery);
      })
    : [];

  const activeSectionSettings = allSettings.filter((item) => item.section === section);

  return (
    <m.div
      {...(tabPanelProps as Record<string, unknown>)}
      key="island-tab-customize"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.14, ease: 'easeOut' }}
      className="space-y-2"
    >
      {/* Compact Accent Row (must remain directly before Language fieldset) */}
      <div className={`rounded-xl border px-3 py-2 flex items-center justify-between gap-3 ${islandCard}`}>
        <div className="flex items-center gap-2 min-w-0">
          <span
            id={`${idPrefix}-accent-color-label`}
            className={`text-[11px] font-medium shrink-0 ${islandText}`}
          >
            {t('header.accentColor')}
          </span>
          <span className={`text-[10px] font-mono truncate hidden sm:inline ${islandMuted}`}>
            {activeAccentLabel}
          </span>
        </div>
        <div
          role="group"
          aria-labelledby={`${idPrefix}-accent-color-label`}
          className="flex flex-wrap items-center justify-end gap-2"
        >
          {(Object.keys(ACCENT_PRESETS) as AccentPreset[]).map((key) => {
            const preset = ACCENT_PRESETS[key];
            const active = uiPrefs.accentColor === key;
            const accentLabel = t(`accent.${key}`);
            return (
              <m.button
                key={key}
                type="button"
                whileTap={{ scale: 0.88 }}
                onClick={() => onUpdateUiPrefs({ accentColor: key })}
                className="relative w-6 h-6 rounded-full flex items-center justify-center"
                style={{ background: isDark ? preset.darkHex : preset.hex }}
                title={accentLabel}
                aria-label={accentLabel}
                aria-pressed={active}
              >
                {active && (
                  <m.span
                    initial={{ scale: 0.72, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    className={`absolute -inset-0.5 rounded-full border-2 pointer-events-none ${
                      isDark ? 'border-white' : 'border-[#111827]'
                    }`}
                    transition={{ type: 'spring', stiffness: 520, damping: 32 }}
                  />
                )}
                {active && (
                  <Check
                    className="w-3 h-3 relative z-10"
                    style={{ color: isDark ? '#0B0B0E' : '#FFFFFF' }}
                    aria-hidden="true"
                  />
                )}
              </m.button>
            );
          })}
        </div>
      </div>

      {/* Compact Language Row */}
      <div className={`rounded-xl border px-3 py-2 space-y-1.5 ${islandCard}`}>
        <div className="flex items-center justify-between gap-2">
          <span className={`text-[11px] font-medium flex items-center gap-1.5 ${islandText}`}>
            <Globe className="w-3 h-3 shrink-0 opacity-75" aria-hidden="true" />
            <span>{t('header.language')}</span>
          </span>
          <span className={`text-[10px] font-mono truncate ${islandMuted}`}>
            {uiPrefs.language === 'auto'
              ? `${t('header.languageAuto')} · ${activeLocaleMeta.nativeName}`
              : activeLocaleMeta.nativeName}
          </span>
        </div>
        <fieldset className="relative flex flex-wrap items-center gap-1 border-0 p-0 m-0 min-w-0">
          <legend className="sr-only">{t('header.language')}</legend>
          <SlidingIndicator
            activeKey={uiPrefs.language}
            measureKey={`${locale}-${dir}`}
            className="rounded-full bg-[var(--accent)]"
            stiffness={520}
            damping={36}
          />
          <label
            data-sliding-active={uiPrefs.language === 'auto' ? 'true' : undefined}
            className={`relative z-10 cursor-pointer apple-press inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
              uiPrefs.language === 'auto'
                ? 'border-transparent text-[var(--accent-on)] font-semibold'
                : `${islandSoftBg} ${islandHoverBg} ${islandBorder} ${islandText}`
            }`}
          >
            <input
              type="radio"
              className="sr-only peer"
              name={`${idPrefix}-language`}
              value="auto"
              checked={uiPrefs.language === 'auto'}
              onChange={() => onUpdateUiPrefs({ language: 'auto' })}
            />
            <span className="relative z-10">{t('header.languageAuto')}</span>
          </label>
          {LOCALE_METADATA.map((item) => {
            const active = uiPrefs.language === item.code;
            return (
              <label
                key={item.code}
                data-sliding-active={active ? 'true' : undefined}
                className={`relative z-10 cursor-pointer apple-press inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
                  active
                    ? 'border-transparent text-[var(--accent-on)] font-semibold'
                    : `${islandSoftBg} ${islandHoverBg} ${islandBorder} ${islandText}`
                }`}
              >
                <input
                  type="radio"
                  className="sr-only peer"
                  name={`${idPrefix}-language`}
                  value={item.code}
                  checked={active}
                  onChange={() => onUpdateUiPrefs({ language: item.code })}
                />
                <span lang={item.code} dir={item.dir} className="relative z-10 inline-flex items-center gap-1">
                  <span>{item.nativeName}</span>
                  {item.dir === 'rtl' && (
                    <span
                      lang={locale}
                      dir={dir}
                      className={`text-[9px] font-mono uppercase px-1 rounded ${
                        active
                          ? 'bg-black/15 text-[var(--accent-on)]'
                          : isDark
                          ? 'bg-white/10 text-zinc-300'
                          : 'bg-black/[0.08] text-gray-700'
                      }`}
                    >
                      {t('header.languageRtlBadge')}
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </fieldset>
      </div>

      {/* Live Search Box + Clear */}
      <div className="relative flex items-center">
        <Search
          className={`w-3.5 h-3.5 absolute start-3 pointer-events-none ${islandMuted}`}
          aria-hidden="true"
        />
        <input
          ref={searchInputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('header.searchSettings')}
          aria-label={t('header.searchSettings')}
          className={`w-full h-8 ps-8 pe-8 rounded-xl border text-[12px] transition-colors focus-visible:border-[var(--focus-ring)] ${
            isDark
              ? 'bg-white/[0.04] border-[#7E7E8A] text-white placeholder-zinc-400'
              : 'bg-black/[0.025] border-[#6B7280] text-[#111827] placeholder-[#59606D]'
          }`}
        />
        {query && (
          <button
            type="button"
            onClick={handleClearSearch}
            aria-label={t('header.clearSearch')}
            className={`apple-press ab-target-min absolute end-1 w-6 h-6 rounded-lg flex items-center justify-center ${islandHoverBg} ${islandMuted}`}
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="customize-search-status"
      >
        {isSearching
          ? filteredSettings.length > 0
            ? t('fileTransfer.itemsCount', { count: filteredSettings.length })
            : t('header.noSettingsFound')
          : ''}
      </div>

      {/* Clear Section Switcher + Reset */}
      {!isSearching && (
        <div className="flex items-center justify-between gap-2">
          <div
            {...getTabListProps()}
            className={`relative inline-flex items-center gap-0.5 p-0.5 rounded-full border ${islandSoftBg} ${islandBorder}`}
          >
            <SlidingIndicator
              activeKey={section}
              measureKey={`${locale}-${dir}`}
              className="rounded-full bg-[var(--accent)]"
              stiffness={520}
              damping={36}
            />
            {CUSTOMIZE_SECTIONS.map((key) => {
              const active = section === key;
              return (
                <button
                  key={key}
                  {...getTabProps(key)}
                  data-sliding-active={active ? 'true' : undefined}
                  className={`apple-press ab-focus-inset relative z-10 inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1 rounded-full text-[11px] transition-colors ${
                    active ? 'text-[var(--accent-on)] font-semibold' : `${islandMuted} font-medium`
                  }`}
                >
                  {sectionMeta[key].icon}
                  <span>{sectionMeta[key].label}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => {
              onUpdateUiPrefs(DEFAULT_APPEARANCE_PREFS);
              onShowToast?.(t('header.resetAppearanceDone'), 'info');
            }}
            className={`apple-press ab-target-min inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium transition-colors ${islandHoverBg} ${islandMuted}`}
            title={t('header.resetAppearance')}
          >
            <RotateCcw className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">{t('header.resetAppearance')}</span>
          </button>
        </div>
      )}

      {/* Active Section Card or Live Search Results */}
      {isSearching ? (
        <m.div
          key="customize-search-results"
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.14, ease: 'easeOut' }}
          className={`rounded-xl border overflow-hidden ${islandCard}`}
        >
          {filteredSettings.length > 0 ? (
            filteredSettings.map((item) => item.row)
          ) : (
            <div className="py-6 px-4 text-center space-y-2">
              <p className={`text-[12px] font-medium ${islandMuted}`}>
                {t('header.noSettingsFound')}
              </p>
              <button
                type="button"
                onClick={handleClearSearch}
                className="apple-press ab-btn ab-btn-primary h-7 px-3 text-[11px]"
              >
                {t('header.clearSearch')}
              </button>
            </div>
          )}
        </m.div>
      ) : (
        <m.div
          {...getTabPanelProps()}
          key={`customize-section-${section}`}
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.14, ease: 'easeOut' }}
          className={`rounded-xl border overflow-hidden ${islandCard}`}
        >
          {/* Compact section hint so users immediately know what lives here */}
          <div className={`px-3 py-1.5 border-b flex items-center justify-between gap-2 ${islandBorder}`}>
            <span className={`text-[11px] truncate ${islandMuted}`}>
              {sectionMeta[section].desc}
            </span>
            <span className={`text-[10px] font-mono shrink-0 ${islandMuted}`}>
              {activeSectionSettings.length}
            </span>
          </div>

          {section === 'style' ? (
            <div role="group" aria-label={t('header.appearanceStyle')}>
              {activeSectionSettings.map((item) => item.row)}
            </div>
          ) : section === 'chat' ? (
            <>
              <div
                className={`px-3 py-2 flex items-center justify-between gap-3 border-b ${islandBorder}`}
                aria-hidden="true"
              >
                <span className={`text-[11px] font-medium ${islandMuted}`}>
                  {t('header.livePreview')}
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <span
                    className="px-2.5 py-1 rounded-2xl rounded-es-sm text-[11px]"
                    style={{
                      background: isOutlinedPreview ? 'transparent' : 'var(--surface)',
                      border: `1px solid ${isOutlinedPreview ? 'var(--border-hover)' : 'var(--border)'}`,
                      color: 'var(--text-primary)',
                    }}
                  >
                    {t('chat.starterHello')}
                  </span>
                  <span
                    className="px-2.5 py-1 rounded-2xl rounded-ee-sm text-[11px]"
                    style={{
                      background: isOutlinedPreview ? 'transparent' : 'var(--surface-alt)',
                      border: '1px solid var(--border-hover)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    OK
                  </span>
                </div>
              </div>
              {activeSectionSettings.map((item) => item.row)}
            </>
          ) : (
            activeSectionSettings.map((item) => item.row)
          )}
        </m.div>
      )}
    </m.div>
  );
};
