import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SUPPORTED_LOCALES,
  LOCALE_METADATA,
  getLocaleDirection,
  interpolate,
  isLocaleCatalogLoaded,
  loadLocaleCatalog,
  matchBrowserLocale,
  matchLocaleTag,
  normalizeLanguagePreference,
  resolveLocale,
  translate,
  formatDurationLocalized,
  translatePreflightError,
  SECURITY_AUDIT_EVENT_KEY_MAP,
  translateSecurityAuditEventType,
} from '../src/i18n/locale.ts';
import type { SupportedLocale, TranslationCatalog, TranslationKey } from '../src/i18n/types.ts';

describe('i18n core locale resolution & typed catalogs', () => {
  it('ships all 8 core locales with matching metadata', () => {
    assert.deepEqual(
      [...SUPPORTED_LOCALES],
      ['en', 'es', 'fr', 'de', 'zh-Hans', 'ja', 'hi', 'ar']
    );
    assert.equal(LOCALE_METADATA.length, SUPPORTED_LOCALES.length);
  });

  it('auto-detects supported locales from navigator.languages with BCP-47 base fallback', () => {
    assert.equal(matchBrowserLocale(['es-MX', 'en-US']), 'es');
    assert.equal(matchBrowserLocale(['fr-CA']), 'fr');
    assert.equal(matchBrowserLocale(['de-AT']), 'de');
    assert.equal(matchBrowserLocale(['zh-CN']), 'zh-Hans');
    assert.equal(matchBrowserLocale(['zh-SG']), 'zh-Hans');
    assert.equal(matchBrowserLocale(['zh-Hans-CN']), 'zh-Hans');
    assert.equal(matchBrowserLocale(['ja-JP']), 'ja');
    assert.equal(matchBrowserLocale(['hi-IN']), 'hi');
    assert.equal(matchBrowserLocale(['ar-SA']), 'ar');
    assert.equal(matchBrowserLocale(['pt-BR', 'it-IT']), 'en');
    assert.equal(matchBrowserLocale(['ko-KR', 'es-ES']), 'es');
    assert.equal(matchBrowserLocale([]), 'en');
    assert.equal(matchLocaleTag('zh_CN'), 'zh-Hans');
  });

  it('resolves explicit preference or falls back to browser languages when set to auto', () => {
    assert.equal(resolveLocale('auto', ['ja-JP']), 'ja');
    assert.equal(resolveLocale('fr', ['ja-JP']), 'fr');
    assert.equal(resolveLocale('ar', ['en-US']), 'ar');
    assert.equal(normalizeLanguagePreference('auto'), 'auto');
    assert.equal(normalizeLanguagePreference('zh-hans'), 'zh-Hans');
    assert.equal(normalizeLanguagePreference('invalid-xx'), 'auto');
  });

  it('returns rtl direction for Arabic and ltr for all other core locales', () => {
    assert.equal(getLocaleDirection('ar'), 'rtl');
    for (const locale of SUPPORTED_LOCALES) {
      if (locale !== 'ar') {
        assert.equal(getLocaleDirection(locale), 'ltr');
      }
    }
  });

  it('falls back safely when catalogs are not yet loaded and caches catalogs on loadLocaleCatalog', async () => {
    assert.equal(isLocaleCatalogLoaded('ja'), false);
    assert.equal(translate('ja', 'header.language'), 'header.language');

    const enCatalog = await loadLocaleCatalog('en');
    assert.equal(isLocaleCatalogLoaded('en'), true);
    assert.equal(translate('ja', 'header.language'), enCatalog['header.language']);

    const jaCatalog = await loadLocaleCatalog('ja');
    assert.equal(isLocaleCatalogLoaded('ja'), true);
    assert.equal(translate('ja', 'header.language'), jaCatalog['header.language']);
  });

  it('ensures every locale catalog has all English keys, non-empty strings, and matching placeholders', async () => {
    const loaded = Object.fromEntries(
      await Promise.all(
        SUPPORTED_LOCALES.map(async (locale) => [locale, await loadLocaleCatalog(locale)] as const)
      )
    ) as Record<SupportedLocale, TranslationCatalog>;

    const enKeys = Object.keys(loaded.en) as TranslationKey[];
    assert.ok(enKeys.length > 100);

    const extractTokens = (str: string) =>
      [...str.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();

    for (const locale of SUPPORTED_LOCALES) {
      const catalog = loaded[locale];
      const localeKeys = Object.keys(catalog);
      assert.equal(
        localeKeys.length,
        enKeys.length,
        `Locale ${locale} key count mismatch (${localeKeys.length} vs ${enKeys.length})`
      );

      for (const key of enKeys) {
        const val = catalog[key];
        assert.equal(typeof val, 'string', `${locale}.${key} must be a string`);
        assert.ok(val.trim().length > 0, `${locale}.${key} must be non-empty`);
        assert.deepEqual(
          extractTokens(val),
          extractTokens(loaded.en[key]),
          `Placeholder mismatch for ${locale}.${key}`
        );
      }
    }
  });

  it('interpolates parameters and formats durations via Intl', async () => {
    await Promise.all([
      loadLocaleCatalog('en'),
      loadLocaleCatalog('es'),
      loadLocaleCatalog('ar'),
      loadLocaleCatalog('ja'),
    ]);
    assert.equal(interpolate('Hello {name}, {count} files', { name: 'Ana', count: 3 }), 'Hello Ana, 3 files');
    assert.equal(translate('es', 'header.language'), 'Idioma');
    assert.equal(translate('ar', 'header.language'), 'اللغة');
    assert.equal(translate('ja', 'pairing.roomPin', { pin: '1234' }), 'ルーム PIN: 1234');
    assert.ok(formatDurationLocalized('en', 45).length > 0);
    assert.ok(formatDurationLocalized('es', 125).length > 0);
  });

  it('maps server preflight error codes to localized messages', async () => {
    const [esCatalog, arCatalog] = await Promise.all([
      loadLocaleCatalog('es'),
      loadLocaleCatalog('ar'),
      loadLocaleCatalog('ja'),
    ]);
    assert.equal(
      translatePreflightError('es', 'PREFLIGHT_RENAME_EMPTY'),
      esCatalog['preflight.error.PREFLIGHT_RENAME_EMPTY']
    );
    assert.equal(
      translatePreflightError('ar', 'PREFLIGHT_TRANSFER_DECLINED'),
      arCatalog['preflight.error.PREFLIGHT_TRANSFER_DECLINED']
    );
    assert.equal(
      translatePreflightError('ja', 'UNKNOWN_CODE', 'Custom fallback'),
      'Custom fallback'
    );
  });

  it('maps all 22 server security audit event codes across all 8 locales and formats unknown codes cleanly', async () => {
    const expectedCodes = [
      'origin_rejected',
      'sec_fetch_blocked',
      'ws_rate_limited',
      'pin_failed',
      'ip_locked',
      'ticket_redeemed_pending',
      'ticket_redeemed',
      'ticket_rejected',
      'device_approved',
      'device_denied',
      'office_security_updated',
      'device_kicked',
      'share_link_rate_limited',
      'share_link_quota_exceeded',
      'share_link_capacity_reached',
      'share_link_created',
      'share_link_updated',
      'share_link_revoked',
      'symlink_blocked',
      'host_stage_denied',
      'network_settings_updated',
      'ws_device_reg_rate_limited',
    ] as const;

    assert.equal(Object.keys(SECURITY_AUDIT_EVENT_KEY_MAP).length, expectedCodes.length);
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    for (const code of expectedCodes) {
      assert.ok(code in SECURITY_AUDIT_EVENT_KEY_MAP, `Missing mapping for ${code}`);
      for (const locale of SUPPORTED_LOCALES) {
        const label = translateSecurityAuditEventType(locale, code);
        assert.ok(label.trim().length > 0, `Empty label for ${locale}.${code}`);
        assert.notEqual(label, code, `${locale}.${code} should not print raw snake_case code`);
      }
    }

    assert.equal(
      translateSecurityAuditEventType('en', 'custom_firewall_rule_triggered'),
      'Custom Firewall Rule Triggered'
    );
    assert.equal(translateSecurityAuditEventType('es', '  new_event_code  '), 'New Event Code');
    assert.equal(translateSecurityAuditEventType('ar', ''), 'Unknown Event');
    assert.equal(translateSecurityAuditEventType('ja', null), 'Unknown Event');
  });

  it('provides distinct semantic keys for previously miswired labels across all locales', async () => {
    for (const locale of SUPPORTED_LOCALES) {
      const catalog = await loadLocaleCatalog(locale);
      assert.ok(
        catalog['officeSecurity.noAuditEvents'].trim().length > 0,
        `${locale}: audit log empty state must be defined`
      );
      assert.notEqual(
        catalog['officeSecurity.saveFolderDesc'],
        catalog['incomingTransfer.destinationPlaceholder'],
        `${locale}: save folder helper must not reuse destinationPlaceholder`
      );
      assert.notEqual(
        catalog['transferTray.queued'],
        catalog['transferTray.active'],
        `${locale}: queued badge must not reuse active`
      );
    }
    assert.equal(translate('ar', 'hostSettings.title'), 'إعدادات المضيف');
    assert.equal(translate('de', 'hostSettings.title'), 'Host-Einstellungen');
    assert.equal(translate('ar', 'transferTray.queued'), 'في الانتظار');
    assert.equal(translate('de', 'transferTray.queued'), 'In Warteschlange');
  });

  it('keeps locale catalogs dynamically imported and preloads the active locale before mounting', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const catalogsSrc = fs.readFileSync(
      path.resolve(testDir, '../src/i18n/catalogs.ts'),
      'utf8'
    );
    assert.equal(
      /^\s*import\s+(?!type\b)[^;\n]*['"]\.\/locales\/[^'"]+\.json['"]/m.test(catalogsSrc),
      false,
      'catalogs.ts must not statically import any locales/*.json files'
    );
    for (const locale of SUPPORTED_LOCALES) {
      assert.ok(
        catalogsSrc.includes(`import('./locales/${locale}.json'`),
        `catalogs.ts must dynamically import ./locales/${locale}.json`
      );
    }

    const mainSrc = fs.readFileSync(path.resolve(testDir, '../src/main.tsx'), 'utf8');
    const preloadIdx = mainSrc.indexOf('loadLocaleCatalog(');
    const renderIdx = mainSrc.indexOf('createRoot(');
    assert.ok(preloadIdx !== -1, 'main.tsx must call loadLocaleCatalog() during bootstrap');
    assert.ok(renderIdx !== -1, 'main.tsx must call createRoot()');
    assert.ok(
      preloadIdx < renderIdx,
      'main.tsx must preload the active locale catalog before calling createRoot().render()'
    );
  });

  it('uses fixed semantic keys and logical RTL classes in updated components', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const componentsDir = path.resolve(testDir, '../src/components');

    const modalSrc = fs.readFileSync(
      path.join(componentsDir, 'OfficeSecuritySettingsModal.tsx'),
      'utf8'
    );
    assert.ok(modalSrc.includes("t('officeSecurity.noAuditEvents')"));
    assert.ok(modalSrc.includes("t('officeSecurity.saveFolderDesc')"));
    assert.ok(modalSrc.includes('pe-8'));
    assert.ok(!modalSrc.includes('mb-4 pr-8'));
    assert.ok(modalSrc.includes('<AccessibleSwitch'));

    const switchSrc = fs.readFileSync(
      path.join(componentsDir, 'AccessibleSwitch.tsx'),
      'utf8'
    );
    assert.ok(switchSrc.includes('translate-x-5 rtl:-translate-x-5'));

    const traySrc = fs.readFileSync(path.join(componentsDir, 'TransferTray.tsx'), 'utf8');
    assert.ok(traySrc.includes("t('transferTray.queued')"));
    assert.ok(!traySrc.includes("case 'queued':\n      return {\n        label: t('transferTray.active')"));
    assert.ok(traySrc.includes('ps-8'));
    assert.ok(traySrc.includes('ps-5'));
    assert.ok(!traySrc.includes('pl-8'));
    assert.ok(!traySrc.includes('pl-5'));

    const headerSrc = fs.readFileSync(path.join(componentsDir, 'Header.tsx'), 'utf8');
    assert.ok(headerSrc.includes("t('header.desktopAlerts')"));
    assert.ok(headerSrc.includes("t('header.autoClearTray')"));
    assert.ok(!headerSrc.includes('border text-left transition-colors'));
  });

  it('ensures every key in en catalog is statically referenced in frontend/src or explicitly allowlisted', async () => {
    // Dynamic key prefixes resolved via template literals or lookup tables:
    // - accent.*: Header.tsx accent color selector (`accent.${key}`)
    // - preflight.error.*: locale.ts PREFLIGHT_ERROR_KEY_MAP and UNKNOWN fallback
    const DYNAMIC_KEY_PREFIXES = ['accent.', 'preflight.error.'] as const;

    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const srcDir = path.resolve(testDir, '../src');
    const localesDir = path.resolve(srcDir, 'i18n/locales');

    const collectSourceFiles = (dir: string, acc: string[] = []): string[] => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (fullPath === localesDir) continue;
          collectSourceFiles(fullPath, acc);
        } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
          acc.push(fullPath);
        }
      }
      return acc;
    };

    const sourceText = collectSourceFiles(srcDir)
      .map((filePath) => fs.readFileSync(filePath, 'utf8'))
      .join('\n');

    const enCatalog = await loadLocaleCatalog('en');
    const unreferencedKeys = (Object.keys(enCatalog) as TranslationKey[]).filter((key) => {
      if (DYNAMIC_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        return false;
      }
      return !(
        sourceText.includes(`'${key}'`) ||
        sourceText.includes(`"${key}"`) ||
        sourceText.includes(`\`${key}\``)
      );
    });

    assert.deepEqual(
      unreferencedKeys,
      [],
      `Found ${unreferencedKeys.length} unreferenced i18n key(s) in CATALOGS.en: ${unreferencedKeys.join(', ')}`
    );
  });
});
