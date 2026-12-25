import React from 'react';
import { m } from 'framer-motion';
import { Check, Globe, RotateCcw } from 'lucide-react';
import { useTranslation, LOCALE_METADATA, getLocaleMetadata } from '../i18n';
import { requestDesktopNotificationPermission } from '../utils/desktopNotifications';
import type { ToastInfo } from '../hooks/useWebSocket';
import {
  ACCENT_PRESETS,
  DEFAULT_APPEARANCE_PREFS,
  type AccentPreset,
  type ChatDensity,
  type FontScalePreset,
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

export const HeaderCustomizeTab: React.FC<HeaderCustomizeTabProps> = ({
  idPrefix,
  isDark,
  uiPrefs,
  onUpdateUiPrefs,
  onToggleTheme,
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

  return (
    <m.div
      {...(tabPanelProps as Record<string, unknown>)}
      key="island-tab-customize"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.14, ease: 'easeOut' }}
      className="space-y-3"
    >
      <div className={`rounded-2xl border p-3.5 space-y-2.5 ${islandCard}`}>
        <div className="flex items-center justify-between">
          <span className={`text-[10px] font-mono uppercase tracking-wider ${islandMuted}`}>
            {t('header.accentColor')}
          </span>
          <span className={`text-[11px] font-mono ${islandMuted}`}>
            {t(`accent.${uiPrefs.accentColor}`)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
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
                className="relative w-8 h-8 rounded-full flex items-center justify-center"
                style={{ background: preset.hex }}
                title={accentLabel}
                aria-label={accentLabel}
                aria-pressed={active}
              >
                {active && (
                  <m.span
                    initial={{ scale: 0.78, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    className={`absolute -inset-1 rounded-full border-2 pointer-events-none ${
                      isDark ? 'border-white' : 'border-[#111827]'
                    }`}
                    transition={{ type: 'spring', stiffness: 520, damping: 34 }}
                  />
                )}
                {active && <Check className="w-3.5 h-3.5 text-white relative z-10" />}
              </m.button>
            );
          })}
        </div>
      </div>

      {/* Language Selector Card */}
      <div className={`rounded-2xl border p-3.5 space-y-2.5 ${islandCard}`}>
        <div className="flex items-center justify-between gap-2">
          <span className={`text-[10px] font-mono uppercase tracking-wider flex items-center gap-1.5 ${islandMuted}`}>
            <Globe className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span>{t('header.language')}</span>
          </span>
          <span className={`text-[11px] font-mono truncate ${islandMuted}`}>
            {uiPrefs.language === 'auto'
              ? `${t('header.languageAuto')} · ${activeLocaleMeta.nativeName}`
              : activeLocaleMeta.nativeName}
          </span>
        </div>
        <fieldset className="flex flex-wrap items-center gap-1.5 border-0 p-0 m-0 min-w-0">
          <legend className="sr-only">{t('header.language')}</legend>
          <label
            className={`relative cursor-pointer apple-press inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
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
                className={`relative cursor-pointer apple-press inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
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
                <span lang={item.code} dir={item.dir} className="inline-flex items-center gap-1.5">
                  <span>{item.nativeName}</span>
                  {item.dir === 'rtl' && (
                    <span
                      lang={locale}
                      dir={dir}
                      className={`text-[9px] font-mono uppercase px-1 py-0.25 rounded ${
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

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        <m.button
          type="button"
          whileTap={{ scale: 0.97 }}
          onClick={onToggleTheme}
          className={`p-2.5 rounded-xl border text-start transition-colors ${islandCard} ${islandHoverBg}`}
        >
          <span className="text-[11px] font-semibold block">{t('header.theme')}</span>
          <span className={`text-[10px] font-mono ${islandMuted}`}>
            {isDark ? t('header.themeDark') : t('header.themeLight')}
          </span>
        </m.button>

        {(
          [
            {
              key: 'confettiEnabled',
              label: t('header.confetti'),
              onLabel: t('common.on'),
              offLabel: t('common.off'),
              val: uiPrefs.confettiEnabled,
            },
            {
              key: 'soundEnabled',
              label: t('header.alertVibration'),
              onLabel: t('common.on'),
              offLabel: t('common.off'),
              val: uiPrefs.soundEnabled,
            },
            {
              key: 'compactStage',
              label: t('header.dropZone'),
              onLabel: t('header.dropZoneCompact'),
              offLabel: t('header.dropZoneSpacious'),
              val: uiPrefs.compactStage,
            },
            {
              key: 'autoClearCompletedTransfers',
              label: t('header.autoClearTray'),
              onLabel: t('common.on'),
              offLabel: t('common.off'),
              val: uiPrefs.autoClearCompletedTransfers,
            },
            {
              key: 'reducedMotion',
              label: t('header.reduceMotion'),
              onLabel: t('common.on'),
              offLabel: t('common.off'),
              val: Boolean(uiPrefs.reducedMotion),
            },
            {
              key: 'showChatTimestamps',
              label: t('header.chatTimestamps'),
              onLabel: t('common.on'),
              offLabel: t('common.off'),
              val: uiPrefs.showChatTimestamps !== false,
            },
            {
              key: 'sendWithCtrlEnter',
              label: t('header.sendShortcut'),
              onLabel: t('header.sendShortcutModEnter'),
              offLabel: t('header.sendShortcutEnter'),
              val: Boolean(uiPrefs.sendWithCtrlEnter),
            },
          ] as const
        ).map((pref) => (
          <m.button
            key={pref.key}
            type="button"
            role="switch"
            aria-checked={pref.val}
            whileTap={{ scale: 0.97 }}
            onClick={() => onUpdateUiPrefs({ [pref.key]: !pref.val })}
            className={`p-2.5 rounded-xl border text-start transition-colors ${
              pref.val
                ? isDark
                  ? 'bg-white/[0.08] border-white/20'
                  : 'bg-black/[0.06] border-black/15'
                : `${islandCard} ${islandMuted}`
            }`}
          >
            <span className="text-[11px] font-semibold block">{pref.label}</span>
            <span className={`text-[10px] font-mono ${pref.val ? islandMuted : ''}`}>
              {pref.val ? pref.onLabel : pref.offLabel}
            </span>
          </m.button>
        ))}

        <m.button
          type="button"
          role="switch"
          aria-checked={uiPrefs.desktopNotificationsEnabled}
          whileTap={{ scale: 0.97 }}
          onClick={async () => {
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
          className={`p-2.5 rounded-xl border text-start transition-colors ${
            uiPrefs.desktopNotificationsEnabled
              ? isDark
                ? 'bg-white/[0.08] border-white/20'
                : 'bg-black/[0.06] border-black/15'
              : `${islandCard} ${islandMuted}`
          }`}
        >
          <span className="text-[11px] font-semibold block">{t('header.desktopAlerts')}</span>
          <span className={`text-[10px] font-mono ${uiPrefs.desktopNotificationsEnabled ? islandMuted : ''}`}>
            {uiPrefs.desktopNotificationsEnabled ? t('common.on') : t('common.off')}
          </span>
        </m.button>
      </div>

      {/* Display & Chat Preferences Card */}
      <div className={`rounded-2xl border p-3.5 space-y-3 ${islandCard}`}>
        <div className="flex items-center justify-between gap-2">
          <span className={`text-[10px] font-mono uppercase tracking-wider ${islandMuted}`}>
            {t('header.displayAndChat')}
          </span>
          <button
            type="button"
            onClick={() => {
              onUpdateUiPrefs(DEFAULT_APPEARANCE_PREFS);
              onShowToast?.(t('header.resetAppearanceDone'), 'info');
            }}
            className={`apple-press ab-target-min inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-medium border transition-colors ${islandSoftBg} ${islandHoverBg} ${islandBorder} ${islandMuted}`}
          >
            <RotateCcw className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span>{t('header.resetAppearance')}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <fieldset className="space-y-1.5 border-0 p-0 m-0 min-w-0">
            <legend className={`text-[11px] font-semibold mb-1.5 ${islandText}`}>
              {t('header.textSize')}
            </legend>
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { value: 'small', label: t('header.textSizeSmall') },
                  { value: 'default', label: t('header.textSizeDefault') },
                  { value: 'large', label: t('header.textSizeLarge') },
                ] as Array<{ value: FontScalePreset; label: string }>
              ).map((opt) => {
                const active = (uiPrefs.fontScale || 'default') === opt.value;
                return (
                  <label
                    key={opt.value}
                    className={`relative cursor-pointer apple-press inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
                      active
                        ? `${islandPillActive} border-transparent font-semibold`
                        : `${islandSoftBg} ${islandHoverBg} ${islandBorder} ${islandText}`
                    }`}
                  >
                    <input
                      type="radio"
                      className="sr-only peer"
                      name={`${idPrefix}-font-scale`}
                      value={opt.value}
                      checked={active}
                      onChange={() => onUpdateUiPrefs({ fontScale: opt.value })}
                    />
                    <span>{opt.label}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <fieldset className="space-y-1.5 border-0 p-0 m-0 min-w-0">
            <legend className={`text-[11px] font-semibold mb-1.5 ${islandText}`}>
              {t('header.chatDensity')}
            </legend>
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { value: 'comfortable', label: t('header.chatDensityComfortable') },
                  { value: 'compact', label: t('header.chatDensityCompact') },
                ] as Array<{ value: ChatDensity; label: string }>
              ).map((opt) => {
                const active = (uiPrefs.chatDensity || 'comfortable') === opt.value;
                return (
                  <label
                    key={opt.value}
                    className={`relative cursor-pointer apple-press inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
                      active
                        ? `${islandPillActive} border-transparent font-semibold`
                        : `${islandSoftBg} ${islandHoverBg} ${islandBorder} ${islandText}`
                    }`}
                  >
                    <input
                      type="radio"
                      className="sr-only peer"
                      name={`${idPrefix}-chat-density`}
                      value={opt.value}
                      checked={active}
                      onChange={() => onUpdateUiPrefs({ chatDensity: opt.value })}
                    />
                    <span>{opt.label}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        </div>
      </div>
    </m.div>
  );
};
