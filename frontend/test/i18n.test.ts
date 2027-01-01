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
  OFFICE_ERROR_KEY_MAP,
  OFFICE_STATUS_KEY_MAP,
  SHARE_ERROR_KEY_MAP,
  translateOfficeError,
  translateOfficeStatus,
  translateShareError,
  getFallbackLang,
  getDeferredEnglishLang,
} from '../src/i18n/locale.ts';
import type { SupportedLocale, TranslationCatalog, TranslationKey } from '../src/i18n/types.ts';
import type { UseTabListOptions } from '../src/hooks/useTabList.ts';
import { formatExternalOpenLinkLabel } from '../src/utils/urlLinks.ts';
import {
  formatShareRequestActionText,
  formatShareRequestAnnouncement,
} from '../src/utils/shareApprovalQueue.ts';
import { getPauseTransitionAnnouncement } from '../src/utils/transferPauseAnnouncement.ts';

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

  it('maps all 26 server security audit event codes across all 8 locales and formats unknown codes cleanly', async () => {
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
      'remote_host_command_executed',
      'remote_host_command_rejected',
      'remote_host_command_rate_limited',
      'remote_host_command_failed',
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

    const modalSrc = [
      'OfficeSecuritySettingsModal.tsx',
      'SecurityTabPanel.tsx',
      'NetworkTabPanel.tsx',
      'SystemAboutTabPanel.tsx',
    ]
      .map((file) => fs.readFileSync(path.join(componentsDir, file), 'utf8'))
      .join('\n');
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

    const headerSrc = ['Header.tsx', 'HeaderCustomizeTab.tsx']
      .map((file) => fs.readFileSync(path.join(componentsDir, file), 'utf8'))
      .join('\n');
    assert.ok(headerSrc.includes("t('header.desktopAlerts')"));
    assert.ok(headerSrc.includes("t('header.autoClearTray')"));
    assert.ok(!headerSrc.includes('border text-left transition-colors'));
    assert.ok(
      /lang=\{locale\}\s+dir=\{dir\}[\s\S]{0,800}t\('header\.languageRtlBadge'\)/.test(headerSrc),
      'Header.tsx RTL badge must restore active page lang={locale} and dir={dir}'
    );
  });

  it('prevents hardcoded English string literals in aria-label attributes across frontend/src', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const srcRoot = path.resolve(testDir, '../src');

    const collectSourceFiles = (dir: string): string[] => {
      const results: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          results.push(...collectSourceFiles(fullPath));
        } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
          results.push(fullPath);
        }
      }
      return results;
    };

    const stripTemplateExpressions = (tpl: string): string => {
      let out = '';
      for (let i = 0; i < tpl.length; i++) {
        if (tpl[i] === '$' && tpl[i + 1] === '{') {
          let depth = 1;
          i += 2;
          while (i < tpl.length && depth > 0) {
            if (tpl[i] === '{') depth++;
            else if (tpl[i] === '}') depth--;
            i++;
          }
          i--;
        } else {
          out += tpl[i];
        }
      }
      return out;
    };

    const extractBracedExpr = (src: string, openBraceIdx: number): string => {
      let depth = 0;
      let quote: string | null = null;
      for (let i = openBraceIdx; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
          if (ch === '\\') {
            i++;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            return src.slice(openBraceIdx + 1, i);
          }
        }
      }
      return '';
    };

    const hasHardcodedTextLiteral = (expr: string): boolean => {
      // Check template literals for hardcoded alphabetic text outside ${...}
      for (let i = 0; i < expr.length; i++) {
        const ch = expr[i];
        if (ch === '`') {
          let j = i + 1;
          let depth = 0;
          while (j < expr.length) {
            if (expr[j] === '\\') {
              j += 2;
              continue;
            }
            if (expr[j] === '$' && expr[j + 1] === '{') {
              depth++;
              j += 2;
              continue;
            }
            if (depth > 0) {
              if (expr[j] === '{') depth++;
              else if (expr[j] === '}') depth--;
              j++;
              continue;
            }
            if (expr[j] === '`') break;
            j++;
          }
          const tplBody = expr.slice(i + 1, j);
          const staticText = stripTemplateExpressions(tplBody);
          if (/[A-Za-z]{2,}/.test(staticText)) {
            return true;
          }
          i = j;
        } else if (ch === '"' || ch === "'") {
          // Allow string literals that are arguments to t(...) calls or equality comparison operands
          const before = expr.slice(Math.max(0, i - 10), i);
          const isTranslationKeyArg = /\bt\(\s*$/.test(before);
          const isComparisonOperand = /[!=]==?\s*$/.test(before);
          let j = i + 1;
          while (j < expr.length) {
            if (expr[j] === '\\') {
              j += 2;
              continue;
            }
            if (expr[j] === ch) break;
            j++;
          }
          const literal = expr.slice(i + 1, j);
          if (!isTranslationKeyArg && !isComparisonOperand && /[A-Za-z]{2,}/.test(literal)) {
            return true;
          }
          i = j;
        }
      }
      return false;
    };

    const violations: string[] = [];

    for (const filePath of collectSourceFiles(srcRoot)) {
      const content = fs.readFileSync(filePath, 'utf8');
      const relPath = path.relative(srcRoot, filePath);

      // 1. Direct JSX string attribute: aria-label="..." or aria-label='...'
      const directAttrRe = /\baria-label\s*=\s*(["'])([^"']*)\1/g;
      let match: RegExpExecArray | null;
      while ((match = directAttrRe.exec(content)) !== null) {
        const line = content.slice(0, match.index).split('\n').length;
        violations.push(`${relPath}:${line} -> aria-label=${match[1]}${match[2]}${match[1]}`);
      }

      // 2. JSX expression attribute: aria-label={...} containing raw English literals
      const exprAttrRe = /\baria-label\s*=\s*\{/g;
      while ((match = exprAttrRe.exec(content)) !== null) {
        const openBraceIdx = match.index + match[0].length - 1;
        const expr = extractBracedExpr(content, openBraceIdx);
        if (hasHardcodedTextLiteral(expr)) {
          const line = content.slice(0, match.index).split('\n').length;
          violations.push(`${relPath}:${line} -> aria-label={${expr.trim().replace(/\s+/g, ' ').slice(0, 80)}}`);
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Found hardcoded aria-label literals in frontend/src:\n${violations.join('\n')}`
    );
  });

  it('ensures ExternalOpenLink and ShareDownloadPage accessible names contain their visible labels across all 8 locales (WCAG SC 2.5.3)', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));
    for (const locale of SUPPORTED_LOCALES) {
      const visibleOpen = translate(locale, 'common.open');
      const hostAria = formatExternalOpenLinkLabel('https://example.com/docs', locale);
      const fallbackAria = formatExternalOpenLinkLabel('', locale);

      assert.ok(
        hostAria.includes(visibleOpen),
        `${locale}: ExternalOpenLink host aria-label "${hostAria}" must contain visible "${visibleOpen}"`
      );
      assert.ok(
        fallbackAria.includes(visibleOpen),
        `${locale}: ExternalOpenLink fallback aria-label "${fallbackAria}" must contain visible "${visibleOpen}"`
      );

      const visibleDownload = translate(locale, 'shareDownload.downloadNow');
      const downloadAria = translate(locale, 'shareDownload.downloadItemAria', { name: 'report.pdf' });

      assert.ok(
        downloadAria.includes(visibleDownload),
        `${locale}: ShareDownloadPage download aria-label "${downloadAria}" must contain visible "${visibleDownload}"`
      );

      const visibleUnlock = translate(locale, 'shareDownload.unlock');
      const unlockAria = translate(locale, 'shareDownload.unlockItemAria', { name: 'report.pdf' });

      assert.ok(
        unlockAria.includes(visibleUnlock),
        `${locale}: ShareDownloadPage unlock aria-label "${unlockAria}" must contain visible "${visibleUnlock}"`
      );
    }
  });

  it('ensures app.hostClipPrivacyButtonAria starts verbatim with visible status text across all 8 locales and ToggleCard binds visible titles (WCAG SC 2.5.3)', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    for (const locale of SUPPORTED_LOCALES) {
      for (const statusKey of ['app.hostClipPrivacyProtected', 'app.hostClipPrivacyOpen'] as const) {
        const visibleStatus = translate(locale, statusKey);
        const buttonAria = translate(locale, 'app.hostClipPrivacyButtonAria', {
          status: visibleStatus,
        });

        assert.ok(
          buttonAria.startsWith(visibleStatus),
          `${locale}: app.hostClipPrivacyButtonAria "${buttonAria}" must start verbatim with visible status "${visibleStatus}"`
        );
        assert.ok(
          !buttonAria.includes(`(${visibleStatus})`) && !buttonAria.includes(`（${visibleStatus}）`),
          `${locale}: app.hostClipPrivacyButtonAria "${buttonAria}" must not wrap visible status in parentheses`
        );
        assert.ok(
          buttonAria.length > visibleStatus.length + 2,
          `${locale}: app.hostClipPrivacyButtonAria "${buttonAria}" must keep descriptive context for mobile when status text is hidden`
        );
      }
    }

    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const toggleCardSrc = fs.readFileSync(
      path.resolve(testDir, '../src/components/ToggleCard.tsx'),
      'utf8'
    );
    assert.ok(toggleCardSrc.includes('useId()'), 'ToggleCard must use useId() for title/description binding');
    assert.ok(toggleCardSrc.includes('aria-labelledby={titleId}'), 'ToggleCard must bind aria-labelledby to visible title');
    assert.ok(toggleCardSrc.includes('aria-describedby={descriptionId}'), 'ToggleCard must bind aria-describedby to description');
    assert.ok(!toggleCardSrc.includes('ariaLabel'), 'ToggleCard must not allow ariaLabel overrides');
    assert.ok(toggleCardSrc.includes('--switch-track-off'), 'ToggleCard must use --switch-track-off token');
    assert.ok(toggleCardSrc.includes('--switch-track-on-success'), 'ToggleCard must use --switch-track-on-success token');
    assert.ok(toggleCardSrc.includes('--switch-track-on-accent'), 'ToggleCard must use --switch-track-on-accent token');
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

  it('enforces TranslationKey in useTabList and localizes shared hook, battery pill, live region, and tooltip copy across all 8 locales', async () => {
    const validTabListOptions: UseTabListOptions<'a' | 'b'> = {
      tabs: ['a', 'b'],
      activeTab: 'a',
      onChange: () => {},
      labelKey: 'fileTransfer.filterTabsAria',
    };
    assert.equal(validTabListOptions.labelKey, 'fileTransfer.filterTabsAria');

    const invalidTabListOptions: UseTabListOptions<'a' | 'b'> = {
      tabs: ['a', 'b'],
      activeTab: 'a',
      onChange: () => {},
      // @ts-expect-error raw string literals must be rejected by labelKey?: TranslationKey
      labelKey: 'Filter shared files',
    };
    assert.ok(invalidTabListOptions);

    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const requiredKeys: readonly TranslationKey[] = [
      'battery.charging',
      'fileTransfer.filterTabsAria',
      'fileTransfer.hostSaveFolderTitle',
      'fileTransfer.collisionPolicyTitle',
      'fileTransfer.autoSaveTitle',
      'fileTransfer.selectItem',
      'fileTransfer.deselectItem',
      'fileTransfer.activeShareLinkTitle',
      'fileTransfer.shareViaLinkTitle',
      'troubleshooter.hostOsAria',
      'troubleshooter.copyUrlTitle',
      'app.liveClipToggleTitle',
      'app.copyLatestClipboardTitle',
      'officeSecurity.approveAccessTitle',
    ];

    for (const locale of SUPPORTED_LOCALES) {
      for (const key of requiredKeys) {
        const value = translate(locale, key);
        assert.ok(value.trim().length > 0, `${locale}.${key} must be non-empty`);
        assert.notEqual(value, key, `${locale}.${key} must resolve to localized copy`);
      }

      assert.ok(
        translate(locale, 'fileTransfer.hostSaveFolderTitle', { folder: '~/Downloads' }).includes('~/Downloads'),
        `${locale}: hostSaveFolderTitle must interpolate {folder}`
      );
      assert.ok(
        translate(locale, 'app.copyLatestClipboardTitle', { from: 'Pixel' }).includes('Pixel'),
        `${locale}: copyLatestClipboardTitle must interpolate {from}`
      );
      assert.ok(
        translate(locale, 'troubleshooter.copyUrlTitle', { url: 'http://192.168.1.5:5050' }).includes(
          'http://192.168.1.5:5050'
        ),
        `${locale}: copyUrlTitle must interpolate {url}`
      );
    }

    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const useTabListSrc = fs.readFileSync(path.resolve(testDir, '../src/hooks/useTabList.ts'), 'utf8');
    assert.ok(useTabListSrc.includes('labelKey?: TranslationKey'));
    assert.ok(useTabListSrc.includes('useTranslation()'));
    assert.ok(useTabListSrc.includes('t(labelKey)'));

    const iconsSrc = fs.readFileSync(path.resolve(testDir, '../src/components/M3Icons.tsx'), 'utf8');
    assert.ok(iconsSrc.includes("t('battery.charging')"));
    assert.ok(!iconsSrc.includes('<span className="sr-only"> (charging)</span>'));
  });

  it('translates all office and share error/status codes across all 8 locales with fallback lang tagging', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const sampleParams = {
      waitSeconds: 42,
      maxLength: 64,
      currentCount: 20,
      maxParticipants: 20,
    };

    for (const locale of SUPPORTED_LOCALES) {
      for (const code of Object.keys(OFFICE_ERROR_KEY_MAP)) {
        const res = translateOfficeError(locale, code, sampleParams, 'Fallback English');
        assert.equal(res.isFallback, false, `${locale} office error ${code} must not be fallback`);
        assert.ok(res.text.trim().length > 0, `${locale} office error ${code} must be non-empty`);
        assert.notEqual(res.text, OFFICE_ERROR_KEY_MAP[code]);
      }

      for (const code of Object.keys(OFFICE_STATUS_KEY_MAP)) {
        const res = translateOfficeStatus(locale, code, 'Fallback English');
        assert.equal(res.isFallback, false, `${locale} office status ${code} must not be fallback`);
        assert.ok(res.text.trim().length > 0, `${locale} office status ${code} must be non-empty`);
        assert.notEqual(res.text, OFFICE_STATUS_KEY_MAP[code]);
      }

      for (const code of Object.keys(SHARE_ERROR_KEY_MAP)) {
        const res = translateShareError(locale, code, sampleParams, 'Fallback English');
        assert.equal(res.isFallback, false, `${locale} share error ${code} must not be fallback`);
        assert.ok(res.text.trim().length > 0, `${locale} share error ${code} must be non-empty`);
        assert.notEqual(res.text, SHARE_ERROR_KEY_MAP[code]);
      }

      // Interpolation verification
      assert.ok(
        translateOfficeError(locale, 'OFFICE_PIN_LOCKED', { waitSeconds: 42 }).text.includes('42'),
        `${locale}: OFFICE_PIN_LOCKED must interpolate waitSeconds`
      );
      assert.ok(
        translateOfficeError(locale, 'OFFICE_ROOM_FULL', { currentCount: 15, maxParticipants: 20 }).text.includes('15') &&
          translateOfficeError(locale, 'OFFICE_ROOM_FULL', { currentCount: 15, maxParticipants: 20 }).text.includes('20'),
        `${locale}: OFFICE_ROOM_FULL must interpolate currentCount and maxParticipants`
      );
      assert.ok(
        translateShareError(locale, 'SHARE_PIN_LOCKED', { waitSeconds: 30 }).text.includes('30'),
        `${locale}: SHARE_PIN_LOCKED must interpolate waitSeconds`
      );

      // Unknown errorCode with English fallback string
      const unknownFallback = translateOfficeError(locale, 'UNKNOWN_CODE', undefined, 'Raw server message');
      assert.equal(unknownFallback.text, 'Raw server message');
      assert.equal(unknownFallback.isFallback, true);
      assert.equal(
        getFallbackLang(locale, unknownFallback.isFallback),
        locale === 'en' ? undefined : 'en'
      );

      // Unknown errorCode without fallback string falls back to localized defaultKey
      const defaultLocalized = translateOfficeError(locale, 'UNKNOWN_CODE', undefined, '');
      assert.equal(defaultLocalized.isFallback, false);
      assert.equal(getFallbackLang(locale, defaultLocalized.isFallback), undefined);
      assert.ok(defaultLocalized.text.trim().length > 0);
    }

    // Verify LiveStatusRegion supports optional lang prop
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const liveRegionSrc = fs.readFileSync(
      path.resolve(testDir, '../src/components/LiveStatusRegion.tsx'),
      'utf8'
    );
    assert.ok(liveRegionSrc.includes('lang?: string'));
    assert.ok(liveRegionSrc.includes('lang={lang}'));
  });

  it('localizes all Tier 1 live regions and controls across all 8 locales and tags Tier 2 deferred English with H58', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const tier1Keys: TranslationKey[] = [
      'app.roomCapacityReached',
      'app.roomCapacityReachedFallback',
      'app.connectionRequestAnnouncement',
      'app.shareRequestDownloadAction',
      'app.shareRequestUploadAction',
      'app.shareRequestUploadWithSummaryAction',
      'app.shareRequestAnnouncement',
      'app.connectionRequestTitle',
      'app.connectionRequestVerifiedPin',
      'app.approve',
      'app.deny',
      'app.shareRequestTitle',
      'app.installBannerTitle',
      'app.installBannerSubtitle',
      'app.installAction',
      'fileTransfer.filterAll',
      'fileTransfer.filterFolders',
      'fileTransfer.filterMedia',
      'fileTransfer.filterDocs',
      'fileTransfer.deleteFolderTitle',
      'fileTransfer.deleteFileTitle',
      'fileTransfer.deleteFolderMessage',
      'fileTransfer.deleteFileMessage',
      'fileTransfer.deleteFolderConfirm',
      'fileTransfer.deleteFileConfirm',
      'fileTransfer.deleteBulkTitleSingle',
      'fileTransfer.deleteBulkTitlePlural',
      'fileTransfer.deleteBulkMessage',
      'fileTransfer.deleteBulkItemName',
      'fileTransfer.deleting',
      'fileTransfer.deleteBulkConfirm',
      'fileTransfer.unlockAndSaveTitle',
      'fileTransfer.changeHostSaveFolderTitle',
      'vaultItem.decryptAndSave',
      'vaultItem.decryptAndSaveTitle',
      'header.sendingFiles',
      'header.loadingPairingQr',
      'header.clipboardImageAlt',
      'header.clipboardImageLabel',
    ];

    const sampleParams = {
      currentCount: 10,
      maxParticipants: 10,
      detail: 'Retry',
      name: 'Alice iPhone',
      ip: '192.168.1.42',
      summary: '3 files',
      device: 'Guest Phone',
      action: 'requested to download report.pdf',
      count: 3,
      folder: 'ProjectDocs',
      query: 'budget',
      filename: 'clip.png',
    };

    const sampleShareEntry = {
      link: {
        id: 'link-1',
        token: 'tok',
        sharePath: '/s/tok',
        mode: 'send' as const,
        path: 'Q4-Report.pdf',
        items: [],
        isBundle: false,
        dropFolder: null,
        name: 'Q4-Report.pdf',
        isDirectory: false,
        size: 1024,
        fileCount: null,
        createdAt: 1000,
        expiresAt: 20000,
        expiresIn: '1h',
        requirePin: false,
        pin: null,
        singleUse: false,
        autoAccept: false,
        downloadCount: 0,
        uploadCount: 0,
        pendingRequests: [],
        revoked: false,
      },
      request: {
        id: 'req-1',
        deviceLabel: 'Guest Laptop',
        action: 'download' as const,
        itemIndex: null,
        summary: '',
        status: 'pending',
        createdAt: 1000,
        expiresAt: 60000,
      },
    };

    for (const locale of SUPPORTED_LOCALES) {
      // H58 helper: omit lang in English, emit lang="en" in all 7 non-English locales
      assert.equal(
        getDeferredEnglishLang(locale),
        locale === 'en' ? undefined : 'en',
        `getDeferredEnglishLang(${locale}) must ${locale === 'en' ? 'omit lang' : 'return "en"'}`
      );

      for (const key of tier1Keys) {
        const rendered = translate(locale, key, sampleParams);
        assert.ok(rendered.trim().length > 0, `${locale}.${key} must be non-empty`);
        assert.notEqual(rendered, key, `${locale}.${key} must resolve from catalog`);
        assert.ok(!/\{[a-zA-Z0-9_]+\}/.test(rendered), `${locale}.${key} has unresolved placeholder: ${rendered}`);
      }

      // Verify shareApprovalQueue localization integration
      const tForLocale = (key: TranslationKey, params?: Record<string, string | number>) =>
        translate(locale, key, params);
      const actionText = formatShareRequestActionText(sampleShareEntry, tForLocale);
      const announcement = formatShareRequestAnnouncement(sampleShareEntry, tForLocale);
      assert.ok(actionText.includes('Q4-Report.pdf'), `${locale}: share action must include link name`);
      assert.ok(announcement.includes('Guest Laptop'), `${locale}: share announcement must include device`);
      if (locale !== 'en') {
        assert.notEqual(
          translate(locale, 'fileTransfer.filterAll', { count: 4 }),
          translate('en', 'fileTransfer.filterAll', { count: 4 }),
          `${locale}: filterAll should be localized`
        );
        assert.notEqual(
          translate(locale, 'vaultItem.decryptAndSave'),
          translate('en', 'vaultItem.decryptAndSave'),
          `${locale}: decryptAndSave should be localized`
        );
      }
    }

    // Verify LiveAnnouncer, Header toast container, DeferredEnglishText, and all 9 components
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const readSrc = (rel: string) => fs.readFileSync(path.resolve(testDir, rel), 'utf8');

    const liveAnnouncerSrc = readSrc('../src/components/LiveAnnouncer.tsx');
    assert.ok(liveAnnouncerSrc.includes('lang={politeEntry.lang}'));
    assert.ok(liveAnnouncerSrc.includes('lang={assertiveEntry.lang}'));

    const headerSrc = readSrc('../src/components/Header.tsx');
    assert.ok(headerSrc.includes("t('header.sendingFiles')"));
    assert.ok(headerSrc.includes("t('header.loadingPairingQr')"));
    assert.ok(headerSrc.includes('H58_DEFERRED_EN'));

    const dockedToastPillSrc = readSrc('../src/components/DockedToastPill.tsx');
    assert.ok(dockedToastPillSrc.includes('lang={toast.lang}'));

    const deferredHelperSrc = readSrc('../src/components/DeferredEnglishText.tsx');
    assert.ok(deferredHelperSrc.includes('getDeferredEnglishLang(locale)'));
    assert.ok(deferredHelperSrc.includes('H58_DEFERRED_EN'));

    const roomSrc = readSrc('../src/RoomDashboardApp.tsx');
    assert.ok(roomSrc.includes("t('app.roomCapacityReached'"));
    assert.ok(roomSrc.includes("t('app.connectionRequestAnnouncement'"));
    assert.ok(roomSrc.includes('announce(toast.message, politeness, toast.lang)'));
    assert.ok(roomSrc.includes('getFallbackLang'));
    assert.ok(!roomSrc.includes('DeferredEnglishText'));
    assert.ok(!roomSrc.includes('H58_DEFERRED_EN'));

    const fileTransferSrc = readSrc('../src/components/FileTransfer.tsx');
    assert.ok(fileTransferSrc.includes("t('fileTransfer.filterAll'"));
    assert.ok(fileTransferSrc.includes("t('fileTransfer.deleteFolderTitle')"));
    assert.ok(fileTransferSrc.includes('getFallbackLang'));
    assert.ok(!fileTransferSrc.includes('DeferredEnglishText'));

    const vaultActionSrc = readSrc('../src/components/VaultItemActionBar.tsx');
    assert.ok(vaultActionSrc.includes("t('vaultItem.decryptAndSave')"));
    assert.ok(vaultActionSrc.includes("t('vaultItem.decryptAndSaveTitle')"));

    assert.ok(readSrc('../src/components/PeerChat.tsx').includes('getDeferredEnglishLang'));
    assert.ok(readSrc('../src/components/FilePreviewModal.tsx').includes('codeErrorLang'));
    assert.ok(readSrc('../src/components/MediaPreviewSurface.tsx').includes('DeferredEnglishText'));
    assert.ok(readSrc('../src/components/ShareDownloadPage.tsx').includes('DeferredEnglishText'));
  });

  it('localizes Direct Drop, radar Instant send, and Room Directory auto-accept copy across all 8 locales', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((loc) => loadLocaleCatalog(loc)));

    const localizedKeys: TranslationKey[] = [
      'directDrop.lanDevice',
      'directDrop.etaSecondsLeft',
      'directDrop.etaMinutesSecondsLeft',
      'directDrop.etaMinutesLeft',
      'directDrop.bytesLeft',
      'directDrop.startingStream',
      'directDrop.modeLiveRelayNoDisk',
      'directDrop.modeDirectDropNoDisk',
      'directDrop.modeDirectLanP2p',
      'directDrop.modeLiveRelayNative',
      'directDrop.modeComplete',
      'directDrop.modeFailed',
      'directDrop.modeConnecting',
      'directDrop.wantsToSend',
      'directDrop.receivingFrom',
      'directDrop.sendingTo',
      'directDrop.alwaysAcceptFrom',
      'directDrop.progressLabel',
      'directDrop.defaultFile',
      'directDrop.progressComplete',
      'directDrop.stopAutoAccepting',
      'directDrop.wsDisconnected',
      'directDrop.relayOfferFailed',
      'directDrop.missingRelayPipeId',
      'directDrop.relayStreamFailed',
      'directDrop.relayNetworkError',
      'directDrop.sentFilesRelay',
      'directDrop.sentFileRelay',
      'directDrop.transferFailed',
      'directDrop.p2pChannelClosed',
      'directDrop.sentFilesP2p',
      'directDrop.sentFileP2p',
      'directDrop.receivedFileP2p',
      'directDrop.peerOffline',
      'directDrop.inviteTimeout',
      'directDrop.transferInterrupted',
      'directDrop.autoAcceptingToast',
      'directDrop.downloadingToDevice',
      'directDrop.receiverDeclined',
      'directDrop.peerDeclined',
      'directDrop.alwaysAcceptingToast',
      'directDrop.autoAcceptOffToast',
      'directDrop.statusReady',
      'directDrop.statusQueued',
      'directDrop.statusSending',
      'directDrop.statusReceiving',
      'directDrop.statusDone',
      'directDrop.statusFailed',
      'directDrop.statusSkipped',
      'directDrop.composerHeading',
      'directDrop.wantsToSendFolder',
      'directDrop.wantsToSendFileOne',
      'directDrop.wantsToSendFileMany',
      'directDrop.batchSubtitleIncoming',
      'directDrop.batchSubtitleFailed',
      'directDrop.batchSubtitleComplete',
      'directDrop.batchSubtitleP2p',
      'directDrop.batchSubtitleRelay',
      'directDrop.batchSubtitleWaitingOne',
      'directDrop.batchSubtitleWaitingMany',
      'directDrop.batchSubtitleConnecting',
      'directDrop.acceptSelected',
      'directDrop.retryFailed',
      'troubleshooter.hostClipboardLabel',
      'troubleshooter.hostClipboardReady',
      'troubleshooter.hostClipboardPartialTextOnly',
      'troubleshooter.hostClipboardPartial',
      'troubleshooter.hostClipboardHeadless',
      'troubleshooter.hostClipboardUnavailable',
      'troubleshooter.hostClipboardDisplay',
      'troubleshooter.hostClipboardTools',
      'radar.dropReadError',
      'radar.instantSendTitle',
      'radar.instantSendOn',
      'radar.stageFirst',
      'radar.uploadedSummary',
      'radar.uploadedInDuration',
      'roomDirectory.autoAcceptBadge',
      'roomDirectory.autoAcceptBadgeTitle',
      'roomDirectory.menuAutoAcceptDirectDrops',
      'roomDirectory.autoAcceptEnabledToast',
      'roomDirectory.autoAcceptDisabledToast',
    ];

    const sampleParams = {
      peerName: 'MacBook Pro',
      filename: 'report.pdf',
      count: 3,
      selected: 2,
      total: 4,
      done: 2,
      failed: 1,
      percent: 50,
      displayServer: 'x11',
      tools: 'xclip, xsel',
      status: 503,
      duration: '1.2s',
      seconds: 12,
      minutes: 2,
      size: '4.5 MB',
      label: 'report.pdf',
    };

    for (const locale of SUPPORTED_LOCALES) {
      for (const key of localizedKeys) {
        const rendered = translate(locale, key, sampleParams);
        assert.ok(rendered.trim().length > 0, `${locale}.${key} must be non-empty`);
        assert.notEqual(rendered, key, `${locale}.${key} must resolve from catalog`);
        assert.ok(
          !/\{[a-zA-Z0-9_]+\}/.test(rendered),
          `${locale}.${key} has unresolved placeholder: ${rendered}`
        );
      }

      if (locale !== 'en') {
        assert.notEqual(
          translate(locale, 'directDrop.wantsToSend', sampleParams),
          translate('en', 'directDrop.wantsToSend', sampleParams),
          `${locale}: directDrop.wantsToSend must be localized`
        );
        assert.notEqual(
          translate(locale, 'directDrop.composerHeading', sampleParams),
          translate('en', 'directDrop.composerHeading', sampleParams),
          `${locale}: directDrop.composerHeading must be localized`
        );
        assert.notEqual(
          translate(locale, 'directDrop.acceptSelected', sampleParams),
          translate('en', 'directDrop.acceptSelected', sampleParams),
          `${locale}: directDrop.acceptSelected must be localized`
        );
        assert.notEqual(
          translate(locale, 'troubleshooter.hostClipboardLabel'),
          translate('en', 'troubleshooter.hostClipboardLabel'),
          `${locale}: troubleshooter.hostClipboardLabel must be localized`
        );
        assert.notEqual(
          translate(locale, 'troubleshooter.hostClipboardReady'),
          translate('en', 'troubleshooter.hostClipboardReady'),
          `${locale}: troubleshooter.hostClipboardReady must be localized`
        );
        assert.notEqual(
          translate(locale, 'radar.instantSendOn'),
          translate('en', 'radar.instantSendOn'),
          `${locale}: radar.instantSendOn must be localized`
        );
        assert.notEqual(
          translate(locale, 'radar.stageFirst'),
          translate('en', 'radar.stageFirst'),
          `${locale}: radar.stageFirst must be localized`
        );
        assert.notEqual(
          translate(locale, 'roomDirectory.menuAutoAcceptDirectDrops'),
          translate('en', 'roomDirectory.menuAutoAcceptDirectDrops'),
          `${locale}: roomDirectory.menuAutoAcceptDirectDrops must be localized`
        );
        assert.notEqual(
          translate(locale, 'roomDirectory.autoAcceptEnabledToast', sampleParams),
          translate('en', 'roomDirectory.autoAcceptEnabledToast', sampleParams),
          `${locale}: roomDirectory.autoAcceptEnabledToast must be localized`
        );
      }
    }

    // Verify RTL direction for Arabic
    assert.equal(getLocaleDirection('ar'), 'rtl');

    // Verify target components wire up t(...), reused common keys, and H58 fallback lang tagging
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const readSrc = (rel: string) => fs.readFileSync(path.resolve(testDir, rel), 'utf8');

    const directDropSrc = readSrc('../src/components/DirectDropManager.tsx');
    assert.ok(directDropSrc.includes("t('common.close')"));
    assert.ok(directDropSrc.includes("t('common.accept')"));
    assert.ok(directDropSrc.includes("t('common.cancel')"));
    assert.ok(directDropSrc.includes("t('common.done')"));
    assert.ok(directDropSrc.includes("t('directDrop.wantsToSend'"));
    assert.ok(directDropSrc.includes("t('directDrop.composerHeading'"));
    assert.ok(directDropSrc.includes("t('directDrop.statusReady')"));
    assert.ok(directDropSrc.includes("t('directDrop.acceptSelected'"));
    assert.ok(directDropSrc.includes("t('directDrop.retryFailed'"));
    assert.ok(directDropSrc.includes('getDeferredEnglishLang(locale)'));
    assert.ok(directDropSrc.includes('lang={state.errorLang}'));

    const troubleshooterSrc = readSrc('../src/components/NetworkTroubleshooterModal.tsx');
    assert.ok(troubleshooterSrc.includes("t('troubleshooter.hostClipboardLabel')"));
    assert.ok(troubleshooterSrc.includes("t('troubleshooter.hostClipboardReady')"));
    assert.ok(troubleshooterSrc.includes("t('troubleshooter.hostClipboardPartialTextOnly')"));
    assert.ok(troubleshooterSrc.includes("t('troubleshooter.hostClipboardPartial')"));
    assert.ok(troubleshooterSrc.includes("t('troubleshooter.hostClipboardHeadless')"));
    assert.ok(troubleshooterSrc.includes("t('troubleshooter.hostClipboardUnavailable'"));
    assert.ok(troubleshooterSrc.includes("t('troubleshooter.hostClipboardDisplay'"));
    assert.ok(troubleshooterSrc.includes("t('troubleshooter.hostClipboardTools'"));
    assert.ok(troubleshooterSrc.includes('lang={getFallbackLang(locale, true)}'));

    const radarSrc = readSrc('../src/components/AirDropRadar.tsx');
    assert.ok(radarSrc.includes("t('radar.instantSendTitle')"));
    assert.ok(radarSrc.includes("t('radar.instantSendOn')"));
    assert.ok(radarSrc.includes("t('radar.stageFirst')"));
    assert.ok(radarSrc.includes("t('radar.uploadedSummary'"));
    assert.ok(radarSrc.includes("t('radar.uploadedInDuration'"));
    assert.ok(radarSrc.includes("t('radar.dropReadError')"));
    assert.ok(radarSrc.includes('lang: getDeferredEnglishLang(locale)'));

    const roomDirSrc = readSrc('../src/components/RoomDirectoryCard.tsx');
    assert.ok(roomDirSrc.includes("t('roomDirectory.autoAcceptBadge')"));
    assert.ok(roomDirSrc.includes("t('roomDirectory.autoAcceptBadgeTitle')"));
    assert.ok(roomDirSrc.includes("t('roomDirectory.menuAutoAcceptDirectDrops')"));
    assert.ok(roomDirSrc.includes("t('roomDirectory.autoAcceptEnabledToast'"));
    assert.ok(roomDirSrc.includes("t('roomDirectory.autoAcceptDisabledToast'"));
  });

  it('guards localized components and showToast calls against untagged hardcoded English regressions', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const componentsDir = path.resolve(testDir, '../src/components');
    const enCatalogKeys = new Set(
      Object.keys(
        JSON.parse(
          fs.readFileSync(path.resolve(testDir, '../src/i18n/locales/en.json'), 'utf8')
        ) as Record<string, string>
      )
    );

    const TECHNICAL_TOKENS = new Set([
      'HTTP', 'HTTPS', 'ZIP', 'PIN', 'QR', 'IP', 'LAN', 'Wi-Fi', 'AirBridge',
      'MB/s', 'KB/s', 'GB/s', 'MB', 'KB', 'GB', 'OK', 'TLS', 'SHA-256',
      'mDNS', 'URL', 'PWA', 'RTL', 'LTR', 'OLED', 'CPU', 'RAM', 'OS', 'ID',
      'Esc', 'Tab', 'Enter', 'Ctrl', 'Cmd', 'Alt', 'Shift', 'Ctrl+K',
      'abenc', 'local', 'http', 'https',
    ]);

    const hasEnglishWords = (text: string): boolean => {
      const cleaned = text.replace(/\s+/g, ' ').trim();
      if (!cleaned || TECHNICAL_TOKENS.has(cleaned)) return false;
      const words = cleaned.match(/[A-Za-z]{2,}/g);
      if (!words) return false;
      return words.some((w) => !TECHNICAL_TOKENS.has(w));
    };

    const stripTemplateExprs = (tpl: string): string => {
      let out = '';
      for (let i = 0; i < tpl.length; i++) {
        if (tpl[i] === '\\') {
          i++;
          continue;
        }
        if (tpl[i] === '$' && tpl[i + 1] === '{') {
          let depth = 1;
          i += 2;
          while (i < tpl.length && depth > 0) {
            if (tpl[i] === '{') depth++;
            else if (tpl[i] === '}') depth--;
            i++;
          }
          i--;
        } else {
          out += tpl[i];
        }
      }
      return out;
    };

    const extractBalanced = (
      src: string,
      openIdx: number,
      openCh: string,
      closeCh: string
    ): { content: string; endIdx: number } => {
      let depth = 0;
      let quote: string | null = null;
      for (let i = openIdx; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
          if (ch === '\\') {
            i++;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch;
        } else if (ch === openCh) {
          depth++;
        } else if (ch === closeCh) {
          depth--;
          if (depth === 0) {
            return { content: src.slice(openIdx + 1, i), endIdx: i };
          }
        }
      }
      return { content: '', endIdx: openIdx };
    };

    const splitTopLevelArgs = (argsStr: string): string[] => {
      const args: string[] = [];
      let start = 0;
      let depth = 0;
      let quote: string | null = null;
      for (let i = 0; i < argsStr.length; i++) {
        const ch = argsStr[i];
        if (quote) {
          if (ch === '\\') {
            i++;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') quote = ch;
        else if (ch === '(' || ch === '{' || ch === '[') depth++;
        else if (ch === ')' || ch === '}' || ch === ']') depth--;
        else if (ch === ',' && depth === 0) {
          args.push(argsStr.slice(start, i).trim());
          start = i + 1;
        }
      }
      const tail = argsStr.slice(start).trim();
      if (tail) args.push(tail);
      return args;
    };

    const exprHasUntaggedEnglishLiteral = (expr: string): boolean => {
      for (let i = 0; i < expr.length; i++) {
        const ch = expr[i];
        if (ch === '`') {
          let j = i + 1;
          let depth = 0;
          while (j < expr.length) {
            if (expr[j] === '\\') {
              j += 2;
              continue;
            }
            if (expr[j] === '$' && expr[j + 1] === '{') {
              depth++;
              j += 2;
              continue;
            }
            if (depth > 0) {
              if (expr[j] === '{') depth++;
              else if (expr[j] === '}') depth--;
              j++;
              continue;
            }
            if (expr[j] === '`') break;
            j++;
          }
          const staticText = stripTemplateExprs(expr.slice(i + 1, j));
          if (hasEnglishWords(staticText)) return true;
          i = j;
        } else if (ch === '"' || ch === "'") {
          const before = expr.slice(Math.max(0, i - 24), i);
          const isTranslationKey = /\bt(?:Ref\.current)?\(\s*$/.test(before);
          const isComparison = /[!=]==?\s*$/.test(before);
          const isNonUiMethodArg =
            /\.(?:includes|startsWith|endsWith|indexOf|split|replace|match|getAttribute)\(\s*$/.test(
              before
            );
          const isObjectProp = /:\s*$/.test(before) && /\{[^}]*$/.test(before);
          let j = i + 1;
          while (j < expr.length) {
            if (expr[j] === '\\') {
              j += 2;
              continue;
            }
            if (expr[j] === ch) break;
            j++;
          }
          const literal = expr.slice(i + 1, j);
          const isKnownTranslationKey =
            enCatalogKeys.has(literal) && /\b(?:t(?:Ref\.current)?|translate)\s*\(/.test(expr);
          if (
            !isTranslationKey &&
            !isKnownTranslationKey &&
            !isComparison &&
            !isNonUiMethodArg &&
            !isObjectProp &&
            hasEnglishWords(literal)
          ) {
            return true;
          }
          i = j;
        }
      }
      return false;
    };

    const scanUntaggedEnglish = (
      content: string,
      options: {
        checkJsx: boolean;
        checkToast: boolean;
        requireToastSeverity?: boolean;
        forbidDeferredEnglish?: boolean;
      }
    ): string[] => {
      const issues: string[] = [];
      const lineAt = (idx: number) => content.slice(0, idx).split('\n').length;

      if (options.forbidDeferredEnglish) {
        for (const forbidden of [
          { re: /\bDeferredEnglishText\b/g, label: 'DeferredEnglishText' },
          { re: /\bshowDeferredToast\b/g, label: 'showDeferredToast' },
          { re: /\bH58_DEFERRED_EN\b/g, label: 'H58_DEFERRED_EN' },
        ]) {
          let fm: RegExpExecArray | null;
          while ((fm = forbidden.re.exec(content)) !== null) {
            issues.push(`L${lineAt(fm.index)} forbidden ${forbidden.label}`);
          }
        }
      }

      const noComments = content
        .replace(/\/\*[\s\S]*?\*\//g, (s) => s.replace(/[^\n]/g, ' '))
        .replace(/\/\/[^\n]*/g, (s) => ' '.repeat(s.length));

      if (options.checkToast) {
        const toastRe = /\bshowToast(?:Ref\.current)?\??\.\s*\(|\bshowToast(?:Ref\.current)?\s*\(/g;
        let m: RegExpExecArray | null;
        while ((m = toastRe.exec(noComments)) !== null) {
          const openIdx = m.index + m[0].length - 1;
          const { content: argsStr } = extractBalanced(noComments, openIdx, '(', ')');
          const args = splitTopLevelArgs(argsStr);
          if (args.length === 0) continue;
          const firstArg = args[0];
          const secondArg = (args[1] || '').trim();
          const thirdArg = args[2] || '';
          const hasLangTag = /\blang\s*:|getDeferredEnglishLang|getFallbackLang/.test(thirdArg);
          if (!hasLangTag && exprHasUntaggedEnglishLiteral(firstArg)) {
            issues.push(`L${lineAt(m.index)} showToast: ${firstArg.replace(/\s+/g, ' ').slice(0, 70)}`);
          }
          if (options.requireToastSeverity && (!secondArg || secondArg === 'undefined')) {
            issues.push(
              `L${lineAt(m.index)} showToast missing explicit severity: ${firstArg.replace(/\s+/g, ' ').slice(0, 70)}`
            );
          }
        }
      }

      if (options.checkJsx) {
        const stripped = noComments
          .replace(/<DeferredEnglishText\b[\s\S]*?<\/DeferredEnglishText>/g, (s) =>
            s.replace(/[^\n]/g, ' ')
          )
          .replace(
            /<([A-Za-z][A-Za-z0-9]*)[^>]*\blang\s*=\s*(?:"en"|'en'|\{[^}]*(?:getDeferredEnglishLang|getFallbackLang)[^}]*\})[^>]*>[\s\S]*?<\/\1>/g,
            (s) => s.replace(/[^\n]/g, ' ')
          );

        const attrLiteralRe = /(?<![.\w-])(title|label|aria-label)\s*=\s*(["'])([^"']+)\2/g;
        let m: RegExpExecArray | null;
        while ((m = attrLiteralRe.exec(stripped)) !== null) {
          const beforeAttr = stripped.slice(Math.max(0, m.index - 16), m.index);
          if (/\b(?:const|let|var)\s+$/.test(beforeAttr)) continue;
          if (hasEnglishWords(m[3])) {
            issues.push(`L${lineAt(m.index)} ${m[1]}: ${JSON.stringify(m[3].slice(0, 60))}`);
          }
        }

        const attrExprRe = /(?<![.\w-])(title|label|aria-label)\s*=\s*\{/g;
        while ((m = attrExprRe.exec(stripped)) !== null) {
          const beforeAttr = stripped.slice(Math.max(0, m.index - 16), m.index);
          if (/\b(?:const|let|var)\s+$/.test(beforeAttr)) continue;
          const openBraceIdx = m.index + m[0].length - 1;
          const { content: expr } = extractBalanced(stripped, openBraceIdx, '{', '}');
          if (exprHasUntaggedEnglishLiteral(expr)) {
            issues.push(`L${lineAt(m.index)} ${m[1]}: ${expr.replace(/\s+/g, ' ').slice(0, 70)}`);
          }
        }

        // Scan JSX leaf element children (plain text, expressions, and mixed text-and-expression nodes)
        for (let i = 0; i < stripped.length; i++) {
          if (stripped[i] !== '>') continue;
          if (i > 0 && (stripped[i - 1] === '=' || stripped[i - 1] === '/')) continue;
          if (/<\/[A-Za-z][A-Za-z0-9.]*\s*>$/.test(stripped.slice(Math.max(0, i - 40), i + 1))) continue;

          const textChunks: Array<{ text: string; idx: number }> = [];
          const exprChunks: Array<{ expr: string; idx: number }> = [];
          let pos = i + 1;
          let chunkStart = pos;
          let validLeaf = false;

          while (pos < stripped.length) {
            const ch = stripped[pos];
            if (ch === ';' || ch === '}') break;
            if (ch === '{') {
              if (pos > chunkStart) {
                textChunks.push({ text: stripped.slice(chunkStart, pos), idx: chunkStart });
              }
              const { content: expr, endIdx } = extractBalanced(stripped, pos, '{', '}');
              if (endIdx <= pos || /<[A-Za-z]/.test(expr)) break;
              exprChunks.push({ expr, idx: pos });
              pos = endIdx + 1;
              chunkStart = pos;
              continue;
            }
            if (ch === '<') {
              if (/^<\/[A-Za-z][A-Za-z0-9.]*\s*>/.test(stripped.slice(pos, pos + 40))) {
                if (pos > chunkStart) {
                  textChunks.push({ text: stripped.slice(chunkStart, pos), idx: chunkStart });
                }
                validLeaf = true;
              }
              break;
            }
            pos++;
          }

          if (!validLeaf) continue;

          const isMixed = exprChunks.length > 0;
          for (const chunk of textChunks) {
            if (hasEnglishWords(chunk.text)) {
              const kind = isMixed ? 'JSXMixedText' : 'JSXText';
              issues.push(`L${lineAt(chunk.idx)} ${kind}: ${JSON.stringify(chunk.text.trim().slice(0, 60))}`);
            }
          }
          for (const chunk of exprChunks) {
            if (exprHasUntaggedEnglishLiteral(chunk.expr)) {
              issues.push(`L${lineAt(chunk.idx)} JSXExpr: ${chunk.expr.replace(/\s+/g, ' ').slice(0, 70)}`);
            }
          }
        }
      }

      return issues;
    };

    // Self-tests proving the guard catches regressions and permits t(...) and H58 markers
    assert.ok(
      scanUntaggedEnglish('return <span>Instant send ON</span>;', { checkJsx: true, checkToast: true }).length > 0,
      'Guard must flag untagged hardcoded JSX text'
    );
    assert.ok(
      scanUntaggedEnglish("return <span>{ok ? 'Instant send ON' : 'Stage first'}</span>;", { checkJsx: true, checkToast: true }).length > 0,
      'Guard must flag untagged hardcoded JSX expression text'
    );
    assert.ok(
      scanUntaggedEnglish('return <button title="Auto accept" />;', { checkJsx: true, checkToast: true }).length > 0,
      'Guard must flag untagged hardcoded title attribute'
    );
    assert.ok(
      scanUntaggedEnglish('return <h3>Send to {peerName}</h3>;', { checkJsx: true, checkToast: true }).length > 0,
      'Guard must flag mixed JSX text-and-expression nodes (leading text)'
    );
    assert.ok(
      scanUntaggedEnglish('return <span>Accept selected ({count} · {size})</span>;', {
        checkJsx: true,
        checkToast: true,
      }).length > 0,
      'Guard must flag mixed JSX text-and-expression nodes (button label)'
    );
    assert.ok(
      scanUntaggedEnglish('return <span>{count} files</span>;', { checkJsx: true, checkToast: true }).length > 0,
      'Guard must flag mixed JSX text-and-expression nodes (trailing text)'
    );
    assert.ok(
      scanUntaggedEnglish('return <ProgressBar label="Transfer progress" />;', {
        checkJsx: true,
        checkToast: true,
      }).length > 0,
      'Guard must flag untagged hardcoded label string prop'
    );
    assert.ok(
      scanUntaggedEnglish('return <ProgressBar label={`Transfer progress for ${row.name}`} />;', {
        checkJsx: true,
        checkToast: true,
      }).length > 0,
      'Guard must flag untagged hardcoded label template prop'
    );
    assert.ok(
      scanUntaggedEnglish('return <button aria-label="Close modal" />;', {
        checkJsx: true,
        checkToast: true,
      }).length > 0,
      'Guard must flag untagged hardcoded aria-label string prop'
    );
    assert.ok(
      scanUntaggedEnglish('return <button aria-label={`Close ${name}`} />;', {
        checkJsx: true,
        checkToast: true,
      }).length > 0,
      'Guard must flag untagged hardcoded aria-label template prop'
    );
    assert.deepEqual(
      scanUntaggedEnglish(
        "return <ProgressBar label={t('directDrop.progressLabel', { filename: row.name })} aria-label={t('common.close')} />;",
        { checkJsx: true, checkToast: true }
      ),
      [],
      'Guard must allow localized label and aria-label props'
    );
    assert.ok(
      scanUntaggedEnglish("showToast('Direct transfer failed', 'error');", { checkJsx: true, checkToast: true }).length > 0,
      'Guard must flag untagged hardcoded showToast literal'
    );
    assert.deepEqual(
      scanUntaggedEnglish(
        "return <span title={t('radar.instantSendTitle')}>{t('radar.instantSendOn')}</span>;",
        { checkJsx: true, checkToast: true }
      ),
      [],
      'Guard must allow localized t(...) calls'
    );
    assert.deepEqual(
      scanUntaggedEnglish(
        "return <DeferredEnglishText>Deferred English copy</DeferredEnglishText>;",
        { checkJsx: true, checkToast: true }
      ),
      [],
      'Guard must allow DeferredEnglishText H58 wrappers'
    );
    assert.deepEqual(
      scanUntaggedEnglish(
        "showToast(error.message, 'error', { lang: getDeferredEnglishLang(locale) });",
        { checkJsx: true, checkToast: true, requireToastSeverity: true }
      ),
      [],
      'Guard must allow showToast calls tagged with getDeferredEnglishLang(locale) and explicit severity'
    );
    assert.ok(
      scanUntaggedEnglish("showToast(t('ws.chatHistoryCleared'));", {
        checkJsx: false,
        checkToast: true,
        requireToastSeverity: true,
      }).length > 0,
      'Guard must flag showToast calls missing explicit severity when requireToastSeverity is enabled'
    );
    assert.ok(
      scanUntaggedEnglish(
        'return <DeferredEnglishText>Deferred copy</DeferredEnglishText>;',
        { checkJsx: true, checkToast: true, forbidDeferredEnglish: true }
      ).length > 0,
      'Guard must flag DeferredEnglishText when forbidDeferredEnglish is enabled'
    );
    assert.ok(
      scanUntaggedEnglish("showDeferredToast('Saved', 'success');", {
        checkJsx: false,
        checkToast: true,
        forbidDeferredEnglish: true,
      }).length > 0,
      'Guard must flag showDeferredToast when forbidDeferredEnglish is enabled'
    );
    assert.ok(
      scanUntaggedEnglish('// H58_DEFERRED_EN bypass\nshowToast(t("a.b"), "info");', {
        checkJsx: false,
        checkToast: true,
        forbidDeferredEnglish: true,
      }).length > 0,
      'Guard must flag H58_DEFERRED_EN markers when forbidDeferredEnglish is enabled'
    );

    // 1. Strict zero-tolerance check on localized components and core operational files
    const srcDir = path.resolve(componentsDir, '..');
    const strictlyLocalizedFiles: Array<{
      relPath: string;
      checkJsx: boolean;
      checkToast: boolean;
      requireToastSeverity?: boolean;
      forbidDeferredEnglish?: boolean;
    }> = [
      { relPath: 'components/DirectDropManager.tsx', checkJsx: true, checkToast: true },
      { relPath: 'components/AirDropRadar.tsx', checkJsx: true, checkToast: true },
      { relPath: 'components/RoomDirectoryCard.tsx', checkJsx: true, checkToast: true },
      {
        relPath: 'hooks/useWebSocket.ts',
        checkJsx: false,
        checkToast: true,
        requireToastSeverity: true,
        forbidDeferredEnglish: true,
      },
      {
        relPath: 'RoomDashboardApp.tsx',
        checkJsx: true,
        checkToast: true,
        requireToastSeverity: true,
        forbidDeferredEnglish: true,
      },
      {
        relPath: 'components/FileTransfer.tsx',
        checkJsx: true,
        checkToast: true,
        requireToastSeverity: true,
        forbidDeferredEnglish: true,
      },
      {
        relPath: 'components/DeviceRemoteTools.tsx',
        checkJsx: true,
        checkToast: true,
        requireToastSeverity: true,
        forbidDeferredEnglish: true,
      },
      {
        relPath: 'components/UniversalClipboard.tsx',
        checkJsx: true,
        checkToast: true,
        requireToastSeverity: true,
        forbidDeferredEnglish: true,
      },
    ];
    const strictViolations: string[] = [];
    for (const target of strictlyLocalizedFiles) {
      const content = fs.readFileSync(path.join(srcDir, target.relPath), 'utf8');
      for (const issue of scanUntaggedEnglish(content, target)) {
        strictViolations.push(`${target.relPath}:${issue}`);
      }
    }
    assert.deepEqual(
      strictViolations,
      [],
      `Found i18n guard violations in strictly localized files:\n${strictViolations.join('\n')}`
    );

    // 1b. Regression guard on NetworkTroubleshooterModal.tsx Host Clipboard diagnostics card
    const troubleshooterContent = fs.readFileSync(
      path.join(srcDir, 'components/NetworkTroubleshooterModal.tsx'),
      'utf8'
    );
    const hostClipboardMemoMatch = troubleshooterContent.match(
      /const hostClipboardCheck = useMemo[\s\S]*?\}, \[[^\]]*\]\);/
    );
    assert.ok(hostClipboardMemoMatch, 'Expected hostClipboardCheck useMemo block in NetworkTroubleshooterModal.tsx');
    const hostClipboardLiteralIssues: string[] = [];
    for (const field of ['label', 'summary', 'detail']) {
      const fieldRe = new RegExp(`\\b${field}\\s*:\\s*(?:'([^']+)'|"([^"]+)"|\`([^\`]+)\`)`, 'g');
      let fm: RegExpExecArray | null;
      while ((fm = fieldRe.exec(hostClipboardMemoMatch[0])) !== null) {
        const raw = fm[1] ?? fm[2] ?? stripTemplateExprs(fm[3] ?? '');
        if (hasEnglishWords(raw)) {
          hostClipboardLiteralIssues.push(`hostClipboardCheck.${field}: ${raw}`);
        }
      }
    }
    assert.deepEqual(
      hostClipboardLiteralIssues,
      [],
      `Found hardcoded English in NetworkTroubleshooterModal.tsx hostClipboardCheck:\n${hostClipboardLiteralIssues.join('\n')}`
    );
    const hostClipboardCardStart = troubleshooterContent.indexOf('{hostClipboardCheck && (');
    assert.ok(hostClipboardCardStart >= 0, 'Expected host-clipboard-status-card JSX block in NetworkTroubleshooterModal.tsx');
    const hostClipboardCardBlock = extractBalanced(
      troubleshooterContent,
      hostClipboardCardStart,
      '{',
      '}'
    ).content;
    assert.ok(
      hostClipboardCardBlock.includes('data-testid="host-clipboard-status-card"'),
      'Expected host-clipboard-status-card testid in NetworkTroubleshooterModal.tsx'
    );
    assert.deepEqual(
      scanUntaggedEnglish(hostClipboardCardBlock, { checkJsx: true, checkToast: false }),
      [],
      'Found untagged English in NetworkTroubleshooterModal.tsx Host Clipboard card'
    );
    assert.ok(
      /lang=\{getFallbackLang\(locale,\s*true\)\}/.test(hostClipboardCardBlock),
      'NetworkTroubleshooterModal.tsx hostClipboardCheck.hint must tag lang={getFallbackLang(locale, true)}'
    );

    // 2. Component-wide showToast regression guard across frontend/src/components/
    // Explicit allowlist for pre-existing legacy components (do not expand; localize instead).
    const legacyToastAllowlist = new Set([
      'NetworkTroubleshooterModal.tsx',
    ]);
    const toastViolations: string[] = [];
    for (const entry of fs.readdirSync(componentsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.tsx')) continue;
      if (legacyToastAllowlist.has(entry.name)) continue;
      const content = fs.readFileSync(path.join(componentsDir, entry.name), 'utf8');
      if (content.includes('H58_DEFERRED_EN')) continue;
      for (const issue of scanUntaggedEnglish(content, { checkJsx: false, checkToast: true })) {
        toastViolations.push(`${entry.name}:${issue}`);
      }
    }
    assert.deepEqual(
      toastViolations,
      [],
      `Found untagged hardcoded English in showToast calls:\n${toastViolations.join('\n')}`
    );
  });

  it('localizes IncomingTransferModal conflict checking, conflict badge, and ready status across all 8 locales', async () => {
    const keys: TranslationKey[] = [
      'incomingTransfer.checkingConflicts',
      'incomingTransfer.conflictBadge',
      'incomingTransfer.readyStatus',
    ];
    const loaded = Object.fromEntries(
      await Promise.all(
        SUPPORTED_LOCALES.map(async (locale) => [locale, await loadLocaleCatalog(locale)] as const)
      )
    ) as Record<SupportedLocale, TranslationCatalog>;

    for (const locale of SUPPORTED_LOCALES) {
      for (const key of keys) {
        const value = loaded[locale][key];
        assert.equal(typeof value, 'string', `${locale}.${key} must be a string`);
        assert.ok(value.trim().length > 0, `${locale}.${key} must be non-empty`);
        if (locale !== 'en') {
          assert.notEqual(
            value,
            loaded.en[key],
            `${locale}.${key} must be localized rather than hardcoded English "${loaded.en[key]}"`
          );
        }
      }
    }

    const modalSource = fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/components/IncomingTransferModal.tsx'),
      'utf8'
    );
    assert.ok(
      !modalSource.includes('Checking conflicts...'),
      'IncomingTransferModal.tsx must not hardcode "Checking conflicts..."'
    );
    assert.ok(
      !/\n\s*Conflict\s*\n/.test(modalSource),
      'IncomingTransferModal.tsx must not hardcode visible "Conflict" badge text'
    );
    assert.ok(
      !/\n\s*Ready\s*\n/.test(modalSource),
      'IncomingTransferModal.tsx must not hardcode visible "Ready" status text'
    );
  });

  it('interpolates ShareFolderBrowser and ShareDownloadPage folder aria-labels cleanly and satisfies Label in Name across all 8 locales (WCAG SC 2.5.3 & 4.1.2)', async () => {
    const loaded = Object.fromEntries(
      await Promise.all(
        SUPPORTED_LOCALES.map(async (locale) => [locale, await loadLocaleCatalog(locale)] as const)
      )
    ) as Record<SupportedLocale, TranslationCatalog>;

    for (const locale of SUPPORTED_LOCALES) {
      const catalog = loaded[locale];
      for (const [key, value] of Object.entries(catalog)) {
        assert.equal(
          /\{\{[^}]+\}\}/.test(value),
          false,
          `${locale}.${key} must not use double-brace placeholders: "${value}"`
        );
      }

      const browseAria = translate(locale, 'shareDownload.browseFolderAria', { name: 'Photos' });
      const openAria = translate(locale, 'shareDownload.openFolderAria', { name: 'Photos' });
      const hideAria = translate(locale, 'shareDownload.hideFolderAria', { name: 'Photos' });
      const downloadZipAria = translate(locale, 'shareDownload.downloadZipItemAria', { name: 'Photos' });

      for (const [labelKey, rendered] of [
        ['shareDownload.browseFolderAria', browseAria],
        ['shareDownload.openFolderAria', openAria],
        ['shareDownload.hideFolderAria', hideAria],
        ['shareDownload.downloadZipItemAria', downloadZipAria],
      ] as const) {
        assert.ok(rendered.includes('Photos'), `${locale}.${labelKey} must interpolate folder name: "${rendered}"`);
        assert.equal(
          /[{}]/.test(rendered),
          false,
          `${locale}.${labelKey} must not contain literal braces: "${rendered}"`
        );
      }

      const visibleBrowse = translate(locale, 'shareDownload.browseFolder');
      assert.ok(
        browseAria.toLowerCase().includes(visibleBrowse.toLowerCase()),
        `${locale}: shareDownload.browseFolderAria "${browseAria}" must contain visible "${visibleBrowse}"`
      );

      const visibleHide = translate(locale, 'shareDownload.hideFolder');
      assert.ok(
        hideAria.startsWith(visibleHide),
        `${locale}: shareDownload.hideFolderAria "${hideAria}" must start with visible "${visibleHide}"`
      );

      const visibleDownloadZip = translate(locale, 'fileTransfer.downloadZip');
      assert.ok(
        downloadZipAria.startsWith(visibleDownloadZip),
        `${locale}: shareDownload.downloadZipItemAria "${downloadZipAria}" must start with visible "${visibleDownloadZip}"`
      );
    }
  });

  it('localizes TransferTray pause transition announcements across all 8 locales without hardcoded English', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const label = 'project-archive.zip';
    const activePrev = { 'job-1': { status: 'active' as const } };
    const manualPausedPrev = {
      'job-1': { status: 'paused' as const, pausedReason: 'manual' as const },
    };

    const enT = (key: TranslationKey, params?: Record<string, string | number>) =>
      translate('en', key, params);

    // Preserve exact English announcements and deduplication behavior
    assert.equal(
      getPauseTransitionAnnouncement(
        activePrev,
        [{ id: 'job-1', label, status: 'paused', pausedReason: 'manual' }],
        enT
      ),
      'project-archive.zip paused'
    );
    assert.equal(
      getPauseTransitionAnnouncement(
        manualPausedPrev,
        [{ id: 'job-1', label, status: 'paused', pausedReason: 'manual' }],
        enT
      ),
      null
    );
    assert.equal(
      getPauseTransitionAnnouncement(
        manualPausedPrev,
        [{ id: 'job-1', label, status: 'paused', pausedReason: 'offline' }],
        enT
      ),
      'project-archive.zip paused (offline)'
    );
    assert.equal(
      getPauseTransitionAnnouncement(
        activePrev,
        [{ id: 'job-1', label, status: 'paused', pausedReason: 'background' }],
        enT
      ),
      'project-archive.zip paused (screen locked)'
    );

    // Verify localized pause announcements across all non-English locales
    for (const locale of SUPPORTED_LOCALES) {
      if (locale === 'en') continue;
      const t = (key: TranslationKey, params?: Record<string, string | number>) =>
        translate(locale, key, params);

      const manual = getPauseTransitionAnnouncement(
        activePrev,
        [{ id: 'job-1', label, status: 'paused', pausedReason: 'manual' }],
        t
      );
      const offline = getPauseTransitionAnnouncement(
        manualPausedPrev,
        [{ id: 'job-1', label, status: 'paused', pausedReason: 'offline' }],
        t
      );
      const background = getPauseTransitionAnnouncement(
        activePrev,
        [{ id: 'job-1', label, status: 'paused', pausedReason: 'background' }],
        t
      );

      assert.equal(manual, translate(locale, 'transferTray.announcePaused', { label }));
      assert.equal(offline, translate(locale, 'transferTray.announcePausedOffline', { label }));
      assert.equal(background, translate(locale, 'transferTray.announcePausedBackground', { label }));

      assert.ok(manual?.includes(label), `${locale}: manual pause announcement must include label`);
      assert.ok(offline?.includes(label), `${locale}: offline pause announcement must include label`);
      assert.ok(background?.includes(label), `${locale}: background pause announcement must include label`);

      assert.notEqual(manual, 'project-archive.zip paused', `${locale}: manual pause must be localized`);
      assert.notEqual(offline, 'project-archive.zip paused (offline)', `${locale}: offline pause must be localized`);
      assert.notEqual(
        background,
        'project-archive.zip paused (screen locked)',
        `${locale}: background pause must be localized`
      );
    }

    // Spot-check natural phrasing in representative locales (ja, ar, de, es)
    for (const [locale, expected] of [
      [
        'ja',
        {
          manual: 'project-archive.zip を一時停止しました',
          offline: 'project-archive.zip を一時停止しました（オフライン）',
          background: 'project-archive.zip を一時停止しました（画面ロック）',
        },
      ],
      [
        'ar',
        {
          manual: 'تم إيقاف project-archive.zip مؤقتاً',
          offline: 'تم إيقاف project-archive.zip مؤقتاً (دون اتصال)',
          background: 'تم إيقاف project-archive.zip مؤقتاً (الشاشة مقفلة)',
        },
      ],
      [
        'de',
        {
          manual: 'project-archive.zip pausiert',
          offline: 'project-archive.zip pausiert (offline)',
          background: 'project-archive.zip pausiert (Bildschirm gesperrt)',
        },
      ],
      [
        'es',
        {
          manual: 'project-archive.zip en pausa',
          offline: 'project-archive.zip en pausa (sin conexión)',
          background: 'project-archive.zip en pausa (pantalla bloqueada)',
        },
      ],
    ] as const) {
      const t = (key: TranslationKey, params?: Record<string, string | number>) =>
        translate(locale, key, params);
      assert.equal(
        getPauseTransitionAnnouncement(
          activePrev,
          [{ id: 'job-1', label, status: 'paused', pausedReason: 'manual' }],
          t
        ),
        expected.manual
      );
      assert.equal(
        getPauseTransitionAnnouncement(
          manualPausedPrev,
          [{ id: 'job-1', label, status: 'paused', pausedReason: 'offline' }],
          t
        ),
        expected.offline
      );
      assert.equal(
        getPauseTransitionAnnouncement(
          activePrev,
          [{ id: 'job-1', label, status: 'paused', pausedReason: 'background' }],
          t
        ),
        expected.background
      );
    }

    const traySource = fs.readFileSync(
      path.resolve(testDir, '../src/components/TransferTray.tsx'),
      'utf8'
    );
    assert.ok(traySource.includes('getPauseTransitionAnnouncement(prevPauseSnapshot, jobs, t)'));
    assert.ok(
      !traySource.includes('${job.label} paused'),
      'TransferTray.tsx must not hardcode "${job.label} paused" announcement text'
    );
    assert.ok(
      !traySource.includes('(screen locked)'),
      'TransferTray.tsx must not hardcode "(screen locked)" announcement text'
    );
    assert.ok(
      !traySource.includes("' (offline)'"),
      'TransferTray.tsx must not hardcode " (offline)" announcement text'
    );
  });

  it('localizes IncomingTransferModal batch quick actions and bulk conflict controls across all 8 locales', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const batchActionKeys: readonly TranslationKey[] = [
      'incomingTransfer.quickActions',
      'incomingTransfer.quickActionsTabsAria',
      'incomingTransfer.batchModeCounter',
      'incomingTransfer.batchModeRandom',
      'incomingTransfer.counterPrefix',
      'incomingTransfer.counterPrefixPlaceholder',
      'incomingTransfer.counterPrefixInvalid',
      'incomingTransfer.counterZeroPad',
      'incomingTransfer.counterSortAlphabetically',
      'incomingTransfer.randomRenameDescription',
      'incomingTransfer.applyBatchRename',
      'incomingTransfer.resetAllRenames',
      'incomingTransfer.applyToAllConflicts',
    ];

    for (const locale of SUPPORTED_LOCALES) {
      for (const key of batchActionKeys) {
        const value = translate(locale, key);
        assert.ok(value.trim().length > 0, `${locale}.${key} must be non-empty`);
        assert.notEqual(value, key, `${locale}.${key} must resolve to localized copy`);
      }
    }

    assert.equal(translate('es', 'incomingTransfer.quickActions'), 'Acciones rápidas');
    assert.equal(translate('fr', 'incomingTransfer.resetAllRenames'), 'Tout réinitialiser');
    assert.equal(translate('de', 'incomingTransfer.batchModeCounter'), 'Zähler');
    assert.equal(translate('ja', 'incomingTransfer.batchModeRandom'), 'ランダム');
    assert.equal(translate('ar', 'incomingTransfer.applyToAllConflicts'), 'تطبيق على جميع التعارضات');
  });
});
