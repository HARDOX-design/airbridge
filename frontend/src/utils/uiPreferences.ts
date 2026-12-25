import type { LanguagePreference } from '../i18n/types.ts';

export type TabType = 'files' | 'clipboard' | 'chat' | 'tools';
export type AccentPreset = 'blue' | 'indigo' | 'teal' | 'emerald' | 'violet' | 'amber' | 'rose' | 'slate';
export type ThemeMode = 'dark' | 'light' | 'system';
export type SurfaceStyle = 'default' | 'soft' | 'crisp';
export type CornerRadius = 'sharp' | 'default' | 'rounded';
export type FontFamilyPreset = 'sans' | 'system' | 'mono';
export type LayoutWidth = 'normal' | 'wide';
export type FileViewMode = 'table' | 'grid';
export type ChatBubbleStyle = 'soft' | 'outlined';
export type FontScalePreset = 'small' | 'default' | 'large';
export type ChatDensity = 'comfortable' | 'compact';

export interface UiPreferences {
  accentColor: AccentPreset;
  confettiEnabled: boolean;
  soundEnabled: boolean;
  compactStage: boolean;
  language: LanguagePreference;
  desktopNotificationsEnabled: boolean;
  autoClearCompletedTransfers: boolean;
  themeMode?: ThemeMode;
  surfaceStyle?: SurfaceStyle;
  cornerRadius?: CornerRadius;
  fontFamily?: FontFamilyPreset;
  layoutWidth?: LayoutWidth;
  defaultFileView?: FileViewMode;
  chatBubbleStyle?: ChatBubbleStyle;
  showSenderAvatars?: boolean;
  showKeyboardHints?: boolean;
  compactHeader?: boolean;
  fontScale?: FontScalePreset;
  chatDensity?: ChatDensity;
  showChatTimestamps?: boolean;
  reducedMotion?: boolean;
  sendWithCtrlEnter?: boolean;
}

export const FONT_SCALE_VALUES: Record<FontScalePreset, string> = {
  small: '93.75%',
  default: '',
  large: '106.25%',
};

export const DEFAULT_APPEARANCE_PREFS: Omit<UiPreferences, 'language' | 'desktopNotificationsEnabled'> = {
  accentColor: 'blue',
  confettiEnabled: true,
  soundEnabled: true,
  compactStage: false,
  autoClearCompletedTransfers: false,
  themeMode: 'dark',
  surfaceStyle: 'default',
  cornerRadius: 'default',
  fontFamily: 'sans',
  layoutWidth: 'normal',
  defaultFileView: 'table',
  chatBubbleStyle: 'soft',
  showSenderAvatars: true,
  showKeyboardHints: true,
  compactHeader: false,
  fontScale: 'default',
  chatDensity: 'comfortable',
  showChatTimestamps: true,
  reducedMotion: false,
  sendWithCtrlEnter: false,
};

export const ACCENT_PRESETS: Record<AccentPreset, { label: string; hex: string; darkHex: string; soft: string }> = {
  blue: { label: 'Sky Blue', hex: '#1D4ED8', darkHex: '#60A5FA', soft: 'rgba(59, 130, 246, 0.10)' },
  indigo: { label: 'Indigo', hex: '#4338CA', darkHex: '#818CF8', soft: 'rgba(99, 102, 241, 0.10)' },
  teal: { label: 'Teal', hex: '#0F766E', darkHex: '#2DD4BF', soft: 'rgba(20, 184, 166, 0.10)' },
  emerald: { label: 'Emerald', hex: '#047857', darkHex: '#34D399', soft: 'rgba(16, 185, 129, 0.10)' },
  violet: { label: 'Violet', hex: '#6D28D9', darkHex: '#A78BFA', soft: 'rgba(139, 92, 246, 0.10)' },
  amber: { label: 'Amber', hex: '#92400E', darkHex: '#FBBF24', soft: 'rgba(245, 158, 11, 0.10)' },
  rose: { label: 'Rose', hex: '#BE123C', darkHex: '#FB7185', soft: 'rgba(244, 63, 94, 0.10)' },
  slate: { label: 'Graphite', hex: '#3F3F46', darkHex: '#D4D4D8', soft: 'rgba(113, 113, 122, 0.10)' },
};
