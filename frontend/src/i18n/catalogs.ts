import en from './locales/en.json' with { type: 'json' };
import es from './locales/es.json' with { type: 'json' };
import fr from './locales/fr.json' with { type: 'json' };
import de from './locales/de.json' with { type: 'json' };
import zhHans from './locales/zh-Hans.json' with { type: 'json' };
import ja from './locales/ja.json' with { type: 'json' };
import hi from './locales/hi.json' with { type: 'json' };
import ar from './locales/ar.json' with { type: 'json' };
import type { SupportedLocale, TranslationCatalog } from './types.ts';

export const CATALOGS: Record<SupportedLocale, TranslationCatalog> = {
  en,
  es,
  fr,
  de,
  'zh-Hans': zhHans,
  ja,
  hi,
  ar,
};
