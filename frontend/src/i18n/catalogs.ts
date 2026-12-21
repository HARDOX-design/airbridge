import type { SupportedLocale, TranslationCatalog } from './types.ts';

interface CatalogModule {
  default: TranslationCatalog;
}

const CATALOG_LOADERS: Record<SupportedLocale, () => Promise<CatalogModule>> = {
  en: () => import('./locales/en.json'),
  es: () => import('./locales/es.json'),
  fr: () => import('./locales/fr.json'),
  de: () => import('./locales/de.json'),
  'zh-Hans': () => import('./locales/zh-Hans.json'),
  ja: () => import('./locales/ja.json'),
  hi: () => import('./locales/hi.json'),
  ar: () => import('./locales/ar.json'),
};

export async function importLocaleCatalog(locale: SupportedLocale): Promise<TranslationCatalog> {
  try {
    const mod = await CATALOG_LOADERS[locale]();
    return mod.default;
  } catch (error) {
    // Node.js native ESM (used by `node --test`) requires a JSON import attribute
    // when importing `.json` files directly without Vite's module transform.
    if (
      import.meta.url.startsWith('file:') &&
      (error as { code?: string } | null)?.code === 'ERR_IMPORT_ATTRIBUTE_MISSING'
    ) {
      const baseDir = import.meta.url.slice(0, import.meta.url.lastIndexOf('/') + 1);
      const mod = (await import(/* @vite-ignore */ `${baseDir}locales/${locale}.json`, {
        with: { type: 'json' },
      })) as CatalogModule;
      return mod.default;
    }
    throw error;
  }
}
