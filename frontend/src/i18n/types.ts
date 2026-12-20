import type en from './locales/en.json';

export type SupportedLocale = 'en' | 'es' | 'fr' | 'de' | 'zh-Hans' | 'ja' | 'hi' | 'ar';

export type LanguagePreference = 'auto' | SupportedLocale;

export type TextDirection = 'ltr' | 'rtl';

export type TranslationKey = keyof typeof en;

export type TranslationCatalog = Record<TranslationKey, string>;

export type TranslationParams = Record<string, string | number>;

export interface LocaleMetadata {
  code: SupportedLocale;
  nativeName: string;
  englishName: string;
  dir: TextDirection;
}

export interface PluralForms {
  zero?: string;
  one: string;
  two?: string;
  few?: string;
  many?: string;
  other: string;
}
