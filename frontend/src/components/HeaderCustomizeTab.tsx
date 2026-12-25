import React, { useState } from 'react';
import { m } from 'framer-motion';
import { Check, Globe, RotateCcw } from 'lucide-react';
import { useTranslation, LOCALE_METADATA, getLocaleMetadata } from '../i18n';
import { useTabList } from '../hooks/useTabList';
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
  onToggleTheme: () => void;
  onShowToast?: (message: string, type?: ToastInfo['type']) => void;
  islandCard: string;
  islandMuted: string;
  islandText: string;
  islandPillActive: string;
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

function SettingRow({
  label,
  borderClass,
  textClass,
  children,
}: {
  label: string;
  borderClass: string;
  textClass: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex items-center justify-between gap-3 py-2.5 px-3 border-b last:border-b-0 ${borderClass}`}>
      <span className={`text-[12px] font-medium truncate ${textClass}`}>{label}</span>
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
}) {
  return (
    <fieldset
      className={`inline-flex items-center gap-0.5 p-0.5 rounded-full border m-0 min-w-0 ${islandSoftBg} ${islandBorder}`}
    >
      <legend className="sr-only">{legend}</legend>
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <label
            key={opt.value}
            className={`relative cursor-pointer apple-press inline-flex items-center px-2 py-0.5 rounded-full text-[11px] whitespace-nowrap transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
              active
                ? isDark
                  ? 'bg-white text-[#0B0B0E] font-semibold'
                  : 'bg-[#111827] text-white font-semibold'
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
            <span>{opt.label}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

function SwitchRow({
  label,
  checked,
  onToggle,
  isDark,
  borderClass,
  textClass,
  statusLabel,
  mutedClass,
}: {
  label: string;
  checked: boolean;
  onToggle: () => void;
  isDark: boolean;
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
      className={`apple-press w-full flex items-center justify-between gap-3 py-2.5 px-3 border-b last:border-b-0 text-start transition-colors ${
        isDark ? 'hover:bg-white/[0.035]' : 'hover:bg-black/[0.025]'
      } ${borderClass}`}
    >
      <span className={`text-[12px] font-medium truncate ${textClass}`}>{label}</span>
      <span className="inline-flex items-center gap-2 shrink-0">
        {statusLabel && <span className={`text-[10px] font-mono ${mutedClass}`}>{statusLabel}</span>}
        <span
          className={`w-7 h-4 rounded-full p-0.5 flex items-center transition-colors ${
            checked
              ? isDark
                ? 'bg-white'
                : 'bg-[#111827]'
              : isDark
              ? 'bg-white/15'
              : 'bg-black/15'
          }`}
          aria-hidden="true"
        >
          <span
            className={`w-3 h-3 rounded-full transition-transform duration-150 ${
              checked
                ? isDark
                  ? 'bg-[#0B0B0E] translate-x-3 rtl:-translate-x-3'
                  : 'bg-white translate-x-3 rtl:-translate-x-3'
                : 'bg-white translate-x-0'
            }`}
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
  islandPillActive,
  islandSoftBg,
  islandHoverBg,
  islandBorder,
  tabPanelProps,
}) => {
  const { t, locale, dir } = useTranslation();
  const activeLocaleMeta = getLocaleMetadata(locale);
  const [section, setSection] = useState<CustomizeSection>('general');

  const { getTabListProps, getTabProps, getTabPanelProps } = useTabList<CustomizeSection>({
    tabs: CUSTOMIZE_SECTIONS,
    activeTab: section,
    onChange: setSection,
    labelKey: 'header.displayAndChat',
    panelMode: 'shared',
  });

  const sharedSegProps = { isDark, islandMuted, islandSoftBg, islandBorder };
  const isOutlinedPreview = (uiPrefs.chatBubbleStyle || 'soft') === 'outlined';

  const sectionLabels: Record<CustomizeSection, string> = {
    general: t('header.customTabGeneral'),
    style: t('header.customTabStyle'),
    chat: t('header.customTabChat'),
  };

  return (
    <m.div
      {...(tabPanelProps as Record<string, unknown>)}
      key="island-tab-customize"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.14, ease: 'easeOut' }}
      className="space-y-2.5"
    >
      {/* Compact Accent Row (must remain directly before Language fieldset) */}
      <div className={`rounded-xl border px-3 py-2 flex items-center justify-between gap-3 ${islandCard}`}>
        <span className={`text-[11px] font-medium shrink-0 ${islandText}`}>
          {t('header.accentColor')}
        </span>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {(Object.keys(ACCENT_PRESETS) as AccentPreset[]).map((key) => {
            const preset = ACCENT_PRESETS[key];
            const active = uiPrefs.accentColor === key;
            const accentLabel = t(`accent.${key}`);
            return (
              <m.button
                key={key}
                type="button"
                whileTap={{ scale: 0.9 }}
                onClick={() => onUpdateUiPrefs({ accentColor: key })}
                className="relative w-6 h-6 rounded-full flex items-center justify-center"
                style={{ background: preset.hex }}
                title={accentLabel}
                aria-label={accentLabel}
                aria-pressed={active}
              >
                {active && (
                  <m.span
                    initial={{ scale: 0.78, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    className={`absolute -inset-0.5 rounded-full border-2 pointer-events-none ${
                      isDark ? 'border-white' : 'border-[#111827]'
                    }`}
                    transition={{ type: 'spring', stiffness: 520, damping: 34 }}
                  />
                )}
                {active && <Check className="w-3 h-3 text-white relative z-10" />}
              </m.button>
            );
          })}
        </div>
      </div>

      {/* Compact Language Row */}
      <div className={`rounded-xl border px-3 py-2.5 space-y-2 ${islandCard}`}>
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
        <fieldset className="flex flex-wrap items-center gap-1 border-0 p-0 m-0 min-w-0">
          <legend className="sr-only">{t('header.language')}</legend>
          <label
            className={`relative cursor-pointer apple-press inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
              uiPrefs.language === 'auto'
                ? `${islandPillActive} border-transparent font-semibold`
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
            <span>{t('header.languageAuto')}</span>
          </label>
          {LOCALE_METADATA.map((item) => {
            const active = uiPrefs.language === item.code;
            return (
              <label
                key={item.code}
                className={`relative cursor-pointer apple-press inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
                  active
                    ? `${islandPillActive} border-transparent font-semibold`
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
                <span lang={item.code} dir={item.dir} className="inline-flex items-center gap-1">
                  <span>{item.nativeName}</span>
                  {item.dir === 'rtl' && (
                    <span
                      lang={locale}
                      dir={dir}
                      className={`text-[9px] font-mono uppercase px-1 rounded ${
                        active
                          ? isDark
                            ? 'bg-black/15 text-[#0B0B0E]'
                            : 'bg-white/20 text-white'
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

      {/* Sub-Section Switcher (keeps only one calm list visible at a time) */}
      <div className="flex items-center justify-between gap-2 pt-0.5">
        <div
          {...getTabListProps()}
          className={`inline-flex items-center gap-0.5 p-0.5 rounded-full border ${islandSoftBg} ${islandBorder}`}
        >
          {CUSTOMIZE_SECTIONS.map((key) => {
            const active = section === key;
            return (
              <button
                key={key}
                {...getTabProps(key)}
                className={`ab-focus-inset px-3 py-1 rounded-full text-[11px] transition-colors ${
                  active ? `${islandPillActive} font-semibold` : `${islandMuted} font-medium`
                }`}
              >
                {sectionLabels[key]}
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

      {/* Active Section Card */}
      <div
        {...getTabPanelProps()}
        className={`rounded-xl border overflow-hidden ${islandCard}`}
      >
        {section === 'general' && (
          <>
            <SettingRow label={t('header.dropZone')} borderClass={islandBorder} textClass={islandText}>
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
            <SettingRow label={t('header.defaultVaultView')} borderClass={islandBorder} textClass={islandText}>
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
            <SettingRow label={t('header.layoutWidth')} borderClass={islandBorder} textClass={islandText}>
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
            <SwitchRow
              label={t('header.autoClearTray')}
              checked={uiPrefs.autoClearCompletedTransfers}
              onToggle={() => onUpdateUiPrefs({ autoClearCompletedTransfers: !uiPrefs.autoClearCompletedTransfers })}
              isDark={isDark}
              borderClass={islandBorder}
              textClass={islandText}
              mutedClass={islandMuted}
            />
            <SwitchRow
              label={t('header.confetti')}
              checked={uiPrefs.confettiEnabled}
              onToggle={() => onUpdateUiPrefs({ confettiEnabled: !uiPrefs.confettiEnabled })}
              isDark={isDark}
              borderClass={islandBorder}
              textClass={islandText}
              mutedClass={islandMuted}
            />
            <SwitchRow
              label={t('header.alertVibration')}
              checked={uiPrefs.soundEnabled}
              onToggle={() => onUpdateUiPrefs({ soundEnabled: !uiPrefs.soundEnabled })}
              isDark={isDark}
              borderClass={islandBorder}
              textClass={islandText}
              mutedClass={islandMuted}
            />
            <SwitchRow
              label={t('header.desktopAlerts')}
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
              borderClass={islandBorder}
              textClass={islandText}
              mutedClass={islandMuted}
            />
          </>
        )}

        {section === 'style' && (
          <div role="group" aria-label={t('header.appearanceStyle')}>
            <SettingRow label={t('header.theme')} borderClass={islandBorder} textClass={islandText}>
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
            <SettingRow label={t('header.surfaceStyle')} borderClass={islandBorder} textClass={islandText}>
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
            <SettingRow label={t('header.cornerRadius')} borderClass={islandBorder} textClass={islandText}>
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
            <SettingRow label={t('header.fontStyle')} borderClass={islandBorder} textClass={islandText}>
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
            <SettingRow label={t('header.textSize')} borderClass={islandBorder} textClass={islandText}>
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
            <SwitchRow
              label={t('header.reduceMotion')}
              checked={Boolean(uiPrefs.reducedMotion)}
              onToggle={() => onUpdateUiPrefs({ reducedMotion: !uiPrefs.reducedMotion })}
              isDark={isDark}
              borderClass={islandBorder}
              textClass={islandText}
              mutedClass={islandMuted}
            />
            <SwitchRow
              label={t('header.shortcutHints')}
              checked={uiPrefs.showKeyboardHints !== false}
              onToggle={() => onUpdateUiPrefs({ showKeyboardHints: !(uiPrefs.showKeyboardHints !== false) })}
              isDark={isDark}
              borderClass={islandBorder}
              textClass={islandText}
              mutedClass={islandMuted}
            />
            <SwitchRow
              label={t('header.compactHeader')}
              checked={Boolean(uiPrefs.compactHeader)}
              onToggle={() => onUpdateUiPrefs({ compactHeader: !uiPrefs.compactHeader })}
              isDark={isDark}
              borderClass={islandBorder}
              textClass={islandText}
              mutedClass={islandMuted}
            />
          </div>
        )}

        {section === 'chat' && (
          <>
            <div
              className={`px-3 py-2.5 flex items-center justify-between gap-3 border-b ${islandBorder}`}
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
            <SettingRow label={t('header.chatBubbleStyle')} borderClass={islandBorder} textClass={islandText}>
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
            <SettingRow label={t('header.chatDensity')} borderClass={islandBorder} textClass={islandText}>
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
            <SettingRow label={t('header.sendShortcut')} borderClass={islandBorder} textClass={islandText}>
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
            <SwitchRow
              label={t('header.chatTimestamps')}
              checked={uiPrefs.showChatTimestamps !== false}
              onToggle={() => onUpdateUiPrefs({ showChatTimestamps: !(uiPrefs.showChatTimestamps !== false) })}
              isDark={isDark}
              borderClass={islandBorder}
              textClass={islandText}
              mutedClass={islandMuted}
            />
            <SwitchRow
              label={t('header.chatAvatars')}
              checked={uiPrefs.showSenderAvatars !== false}
              onToggle={() => onUpdateUiPrefs({ showSenderAvatars: !(uiPrefs.showSenderAvatars !== false) })}
              isDark={isDark}
              borderClass={islandBorder}
              textClass={islandText}
              mutedClass={islandMuted}
            />
          </>
        )}
      </div>
    </m.div>
  );
};
