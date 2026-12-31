import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PWA_INSTALL_DISMISSED_STORAGE_KEY,
  getPwaInstallBannerSubtitleKey,
  getPwaInstallHintKey,
  isIosSafariBrowser,
  isStandaloneDisplayMode,
  persistPwaInstallDismissed,
  readPwaInstallDismissed,
  resolvePwaInstallBannerMode,
  triggerPwaInstallPrompt,
  type BeforeInstallPromptEvent,
} from '../src/utils/pwaInstall.ts';
import {
  formatSharedText,
  readAndClearShareQueryParams,
} from '../src/utils/shareTarget.ts';
import { SUPPORTED_LOCALES, loadLocaleCatalog, translate } from '../src/i18n/locale.ts';
import type { TranslationKey } from '../src/i18n/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.resolve(__dirname, '../public/manifest.webmanifest');
const PWA_BANNER_PATH = path.resolve(__dirname, '../src/components/PwaInstallBanner.tsx');

describe('PWA install eligibility and helpers', () => {
  it('shows native install banner on desktop and Android when beforeinstallprompt is available', () => {
    assert.equal(
      resolvePwaInstallBannerMode({
        hasDeferredPrompt: true,
        isStandalone: false,
        isDismissed: false,
        isIosSafari: false,
      }),
      'native',
    );
    assert.equal(
      getPwaInstallBannerSubtitleKey('native', { isMobile: false }),
      'app.installBannerDesktopSubtitle',
    );
    assert.equal(
      getPwaInstallBannerSubtitleKey('native', { isMobile: true }),
      'app.installBannerSubtitle',
    );
  });

  it('shows iOS Safari Add to Home Screen guide only on iOS Safari when deferred prompt is absent', () => {
    assert.equal(
      resolvePwaInstallBannerMode({
        hasDeferredPrompt: false,
        isStandalone: false,
        isDismissed: false,
        isIosSafari: true,
      }),
      'ios-safari',
    );
    assert.equal(
      getPwaInstallBannerSubtitleKey('ios-safari', { isMobile: true }),
      'app.installBannerIosSubtitle',
    );
    assert.equal(
      resolvePwaInstallBannerMode({
        hasDeferredPrompt: false,
        isStandalone: false,
        isDismissed: false,
        isIosSafari: false,
      }),
      'hidden',
    );
  });

  it('suppresses both native prompt and iOS guide in standalone mode or after dismissal', () => {
    assert.equal(
      resolvePwaInstallBannerMode({
        hasDeferredPrompt: true,
        isStandalone: true,
        isDismissed: false,
        isIosSafari: false,
      }),
      'hidden',
    );
    assert.equal(
      resolvePwaInstallBannerMode({
        hasDeferredPrompt: false,
        isStandalone: true,
        isDismissed: false,
        isIosSafari: true,
      }),
      'hidden',
    );
    assert.equal(
      resolvePwaInstallBannerMode({
        hasDeferredPrompt: true,
        isStandalone: false,
        isDismissed: true,
        isIosSafari: false,
      }),
      'hidden',
    );
    assert.equal(
      resolvePwaInstallBannerMode({
        hasDeferredPrompt: false,
        isStandalone: false,
        isDismissed: true,
        isIosSafari: true,
      }),
      'hidden',
    );
  });

  it('detects standalone display mode via matchMedia or navigator.standalone', () => {
    assert.equal(
      isStandaloneDisplayMode(
        { matchMedia: (query) => ({ matches: query === '(display-mode: standalone)' }) },
        { standalone: false },
      ),
      true,
    );
    assert.equal(
      isStandaloneDisplayMode(
        { matchMedia: () => ({ matches: false }) },
        { standalone: true },
      ),
      true,
    );
    assert.equal(
      isStandaloneDisplayMode(
        { matchMedia: () => ({ matches: false }) },
        { standalone: false },
      ),
      false,
    );
    assert.equal(
      isStandaloneDisplayMode(
        {
          matchMedia: () => {
            throw new Error('matchMedia unavailable');
          },
        },
        {},
      ),
      false,
    );
  });

  it('identifies iOS Safari and excludes third-party iOS browsers and non-iOS platforms', () => {
    const iphoneSafari =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
    const ipadDesktopUa =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
    const iosChrome =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/123.0.6312.52 Mobile/15E148 Safari/604.1';
    const iosFirefox =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/124.0 Mobile/15E148 Safari/605.1.15';
    const iosEdge =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/122.0.2365.66 Mobile/15E148 Safari/605.1.15';
    const iosWebView =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
    const androidChrome =
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Mobile Safari/537.36';

    assert.equal(isIosSafariBrowser({ userAgent: iphoneSafari }), true);
    assert.equal(
      isIosSafariBrowser({ userAgent: ipadDesktopUa, platform: 'MacIntel', maxTouchPoints: 5 }),
      true,
    );
    assert.equal(
      isIosSafariBrowser({ userAgent: ipadDesktopUa, platform: 'MacIntel', maxTouchPoints: 0 }),
      false,
    );
    assert.equal(isIosSafariBrowser({ userAgent: iosChrome }), false);
    assert.equal(isIosSafariBrowser({ userAgent: iosFirefox }), false);
    assert.equal(isIosSafariBrowser({ userAgent: iosEdge }), false);
    assert.equal(isIosSafariBrowser({ userAgent: iosWebView }), false);
    assert.equal(isIosSafariBrowser({ userAgent: androidChrome }), false);
  });

  it('persists dismissal safely and handles private browsing storage errors', () => {
    const store = new Map<string, string>();
    const mockStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };

    assert.equal(readPwaInstallDismissed(mockStorage), false);
    assert.equal(persistPwaInstallDismissed(mockStorage), true);
    assert.equal(store.get(PWA_INSTALL_DISMISSED_STORAGE_KEY), '1');
    assert.equal(readPwaInstallDismissed(mockStorage), true);

    const throwingStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    assert.equal(readPwaInstallDismissed(throwingStorage), false);
    assert.equal(persistPwaInstallDismissed(throwingStorage), false);
  });

  it('selects platform-appropriate fallback install hint keys', () => {
    assert.equal(getPwaInstallHintKey({ isAndroid: false, isIos: false }), 'app.installPwaHint');
    assert.equal(getPwaInstallHintKey({ isAndroid: true, isIos: false }), 'app.installPwaHintAndroid');
    assert.equal(getPwaInstallHintKey({ isAndroid: false, isIos: true }), 'app.installPwaHintIos');
  });

  it('provides localized PWA install strings across all 8 locales', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const installKeys: readonly TranslationKey[] = [
      'app.installBannerTitle',
      'app.installBannerSubtitle',
      'app.installBannerDesktopSubtitle',
      'app.installBannerIosSubtitle',
      'app.installAction',
      'app.installDismissAria',
      'app.installPwaHint',
      'app.installPwaHintAndroid',
      'app.installPwaHintIos',
    ];

    for (const locale of SUPPORTED_LOCALES) {
      for (const key of installKeys) {
        const value = translate(locale, key);
        assert.ok(value.trim().length > 0, `${locale}.${key} must be non-empty`);
        assert.notEqual(value, key, `${locale}.${key} must resolve from locale catalog`);
      }
      assert.notEqual(
        translate(locale, 'app.installPwaHint'),
        translate(locale, 'app.installPwaHintAndroid'),
        `${locale}: desktop fallback hint should be distinct from Android Chrome menu hint`,
      );
    }
  });

  it('configures manifest.webmanifest with focus-existing launch_handler and no orientation lock', () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as Record<string, unknown>;

    assert.deepEqual(manifest.launch_handler, { client_mode: 'focus-existing' });
    assert.equal('orientation' in manifest, false, 'manifest.webmanifest must not lock orientation');
    assert.ok(manifest.share_target && typeof manifest.share_target === 'object');
    assert.equal((manifest.share_target as Record<string, unknown>).action, '/share-target');
  });

  it('parses and immediately clears iOS Shortcut deep-link query params while preserving unrelated params', () => {
    const replaced: string[] = [];
    const mockHistory = {
      replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
        if (url != null) replaced.push(String(url));
      },
    };

    const textState = readAndClearShareQueryParams(
      {
        href: 'http://192.168.1.10:5050/?room=1&share_target=text&share_title=Notes&share_text=Hello&share_url=https%3A%2F%2Fexample.com#clipboard',
      },
      mockHistory,
    );
    assert.deepEqual(textState, {
      shareTarget: 'text',
      shareError: null,
      shareTitle: 'Notes',
      shareText: 'Hello',
      shareUrl: 'https://example.com',
    });
    assert.equal(replaced.length, 1);
    assert.equal(replaced[0], '/?room=1#clipboard');
    assert.equal(
      formatSharedText({
        title: textState.shareTitle ?? undefined,
        text: textState.shareText ?? undefined,
        url: textState.shareUrl ?? undefined,
      }),
      'Notes\nHello\nhttps://example.com',
    );

    const fileState = readAndClearShareQueryParams(
      {
        href: 'http://192.168.1.10:5050/?share_target=files&shortcut_uploaded=3',
      },
      mockHistory,
    );
    assert.deepEqual(fileState, {
      shareTarget: 'files',
      shareError: null,
      shortcutUploadedCount: 3,
    });
    assert.equal(replaced[1], '/');

    // Subsequent read on cleared URL produces empty state and does not touch history again
    const reloadState = readAndClearShareQueryParams(
      { href: `http://192.168.1.10:5050${replaced[1]}` },
      mockHistory,
    );
    assert.equal(reloadState.shareTarget, null);
    assert.equal(reloadState.shortcutUploadedCount, undefined);
    assert.equal(replaced.length, 2);
  });

  it('provides localized iOS Shortcut guide strings across all 8 locales and exposes setup controls in PwaInstallBanner', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const shortcutKeys: readonly TranslationKey[] = [
      'app.iosShortcutSetupAction',
      'app.iosShortcutGuideTitle',
      'app.iosShortcutGuideSubtitle',
      'app.iosShortcutUrlLabel',
      'app.iosShortcutTokenLabel',
      'app.iosShortcutTokenLoading',
      'app.iosShortcutTokenError',
      'app.iosShortcutStep1',
      'app.iosShortcutStep2',
      'app.iosShortcutStep3',
      'app.shortcutUploadedOne',
      'app.shortcutUploadedMany',
    ];

    for (const locale of SUPPORTED_LOCALES) {
      for (const key of shortcutKeys) {
        const value = translate(locale, key, { count: 2 });
        assert.ok(value.trim().length > 0, `${locale}.${key} must be non-empty`);
        assert.notEqual(value, key, `${locale}.${key} must resolve from locale catalog`);
      }
    }

    const bannerSource = fs.readFileSync(PWA_BANNER_PATH, 'utf8');
    assert.ok(bannerSource.includes('data-ios-shortcut-toggle="true"'));
    assert.ok(bannerSource.includes('data-ios-shortcut-guide="true"'));
    assert.ok(bannerSource.includes('onMintShortcutToken'));
    assert.ok(bannerSource.includes('shortcutEndpointUrl'));
  });

  it('clears deferredPrompt on accepted, dismissed, and rejected install prompt outcomes', async () => {
    // 1. Accepted outcome
    let currentPrompt: BeforeInstallPromptEvent | null = {
      prompt: async () => {},
      userChoice: Promise.resolve({ outcome: 'accepted' }),
    } as unknown as BeforeInstallPromptEvent;

    const acceptedOutcome = await triggerPwaInstallPrompt(currentPrompt, () => {
      currentPrompt = null;
    });
    assert.equal(acceptedOutcome, 'accepted');
    assert.equal(currentPrompt, null);

    // 2. Dismissed outcome clears deferredPrompt and hides native banner
    let promptCalls = 0;
    currentPrompt = {
      prompt: async () => {
        promptCalls += 1;
        if (promptCalls > 1) {
          throw new DOMException('Prompt already used', 'InvalidStateError');
        }
      },
      userChoice: Promise.resolve({ outcome: 'dismissed' }),
    } as unknown as BeforeInstallPromptEvent;

    const dismissedOutcome = await triggerPwaInstallPrompt(currentPrompt, () => {
      currentPrompt = null;
    });
    assert.equal(dismissedOutcome, 'dismissed');
    assert.equal(currentPrompt, null);
    assert.equal(
      resolvePwaInstallBannerMode({
        hasDeferredPrompt: Boolean(currentPrompt),
        isStandalone: false,
        isDismissed: false,
        isIosSafari: false,
      }),
      'hidden',
    );

    // Retrying after dismissal sees null deferredPrompt and never invokes spent prompt()
    const retryOutcome = await triggerPwaInstallPrompt(currentPrompt, () => {
      currentPrompt = null;
    });
    assert.equal(retryOutcome, 'unavailable');
    assert.equal(promptCalls, 1);

    // 3. Rejected prompt() clears deferredPrompt without throwing
    currentPrompt = {
      prompt: async () => {
        throw new DOMException('The prompt() method was already called.', 'InvalidStateError');
      },
      userChoice: Promise.resolve({ outcome: 'dismissed' }),
    } as unknown as BeforeInstallPromptEvent;

    const rejectedPromptOutcome = await triggerPwaInstallPrompt(currentPrompt, () => {
      currentPrompt = null;
    });
    assert.equal(rejectedPromptOutcome, 'error');
    assert.equal(currentPrompt, null);

    // 4. Rejected userChoice clears deferredPrompt without throwing
    currentPrompt = {
      prompt: async () => {},
      userChoice: Promise.reject(new Error('Prompt aborted')),
    } as unknown as BeforeInstallPromptEvent;

    const rejectedChoiceOutcome = await triggerPwaInstallPrompt(currentPrompt, () => {
      currentPrompt = null;
    });
    assert.equal(rejectedChoiceOutcome, 'error');
    assert.equal(currentPrompt, null);
  });
});
