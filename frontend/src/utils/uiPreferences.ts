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

export const ACCENT_PRESETS: Record<
  AccentPreset,
  { label: string; hex: string; hoverHex: string; darkHex: string; darkHoverHex: string; soft: string }
> = {
  blue: {
    label: 'Sky Blue',
    hex: '#1D4ED8',
    hoverHex: '#1E40AF',
    darkHex: '#60A5FA',
    darkHoverHex: '#93C5FD',
    soft: 'rgba(59, 130, 246, 0.12)',
  },
  indigo: {
    label: 'Indigo',
    hex: '#4338CA',
    hoverHex: '#3730A3',
    darkHex: '#818CF8',
    darkHoverHex: '#A5B4FC',
    soft: 'rgba(99, 102, 241, 0.12)',
  },
  teal: {
    label: 'Teal',
    hex: '#0F766E',
    hoverHex: '#115E59',
    darkHex: '#2DD4BF',
    darkHoverHex: '#5EEAD4',
    soft: 'rgba(20, 184, 166, 0.12)',
  },
  emerald: {
    label: 'Emerald',
    hex: '#047857',
    hoverHex: '#065F46',
    darkHex: '#34D399',
    darkHoverHex: '#6EE7B7',
    soft: 'rgba(16, 185, 129, 0.12)',
  },
  violet: {
    label: 'Violet',
    hex: '#6D28D9',
    hoverHex: '#5B21B6',
    darkHex: '#A78BFA',
    darkHoverHex: '#C4B5FD',
    soft: 'rgba(139, 92, 246, 0.12)',
  },
  amber: {
    label: 'Amber',
    hex: '#92400E',
    hoverHex: '#78350F',
    darkHex: '#FBBF24',
    darkHoverHex: '#FCD34D',
    soft: 'rgba(245, 158, 11, 0.12)',
  },
  rose: {
    label: 'Rose',
    hex: '#BE123C',
    hoverHex: '#9F1239',
    darkHex: '#FB7185',
    darkHoverHex: '#FDA4AF',
    soft: 'rgba(244, 63, 94, 0.12)',
  },
  slate: {
    label: 'Graphite',
    hex: '#3F3F46',
    hoverHex: '#27272A',
    darkHex: '#D4D4D8',
    darkHoverHex: '#E4E4E7',
    soft: 'rgba(113, 113, 122, 0.12)',
  },
};
