import type { LanguagePreference } from '../i18n/types.ts';

export type TabType = 'files' | 'clipboard' | 'chat' | 'tools';
export type AccentPreset = 'blue' | 'emerald' | 'violet' | 'amber' | 'rose';

export interface UiPreferences {
  accentColor: AccentPreset;
  confettiEnabled: boolean;
  soundEnabled: boolean;
  compactStage: boolean;
  language: LanguagePreference;
  desktopNotificationsEnabled: boolean;
  autoClearCompletedTransfers: boolean;
}

export const ACCENT_PRESETS: Record<AccentPreset, { label: string; hex: string; darkHex: string; soft: string }> = {
  blue: { label: 'Sky Blue', hex: '#1D4ED8', darkHex: '#60A5FA', soft: 'rgba(59, 130, 246, 0.10)' },
  emerald: { label: 'Emerald', hex: '#047857', darkHex: '#34D399', soft: 'rgba(16, 185, 129, 0.10)' },
  violet: { label: 'Violet', hex: '#6D28D9', darkHex: '#A78BFA', soft: 'rgba(139, 92, 246, 0.10)' },
  amber: { label: 'Amber', hex: '#92400E', darkHex: '#FBBF24', soft: 'rgba(245, 158, 11, 0.10)' },
  rose: { label: 'Rose', hex: '#BE123C', darkHex: '#FB7185', soft: 'rgba(244, 63, 94, 0.10)' },
};
