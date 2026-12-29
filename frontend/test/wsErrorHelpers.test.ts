import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import {
  buildFormattedApiErrorToast,
  buildServerErrorToast,
  getActiveLocale,
} from '../src/hooks/wsErrorHelpers.ts';
import { loadLocaleCatalog, translate } from '../src/i18n/locale.ts';
import { FEATURE_UNAVAILABLE_CODE } from '../src/utils/serverCapabilities.ts';

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function restoreGlobal(
  key: 'window' | 'navigator',
  descriptor: PropertyDescriptor | undefined
) {
  if (descriptor) {
    Object.defineProperty(globalThis, key, descriptor);
  } else {
    delete (globalThis as Record<string, unknown>)[key];
  }
}

function setBrowserGlobals(languagePref?: string, browserLanguages?: readonly string[]) {
  if (languagePref !== undefined) {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        localStorage: {
          getItem: (key: string) =>
            key === 'airbridge_ui_prefs' ? JSON.stringify({ language: languagePref }) : null,
        },
      },
    });
  } else {
    delete (globalThis as Record<string, unknown>).window;
  }

  if (browserLanguages !== undefined) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        languages: browserLanguages,
      },
    });
  } else {
    delete (globalThis as Record<string, unknown>).navigator;
  }
}

describe('wsErrorHelpers', () => {
  before(async () => {
    await Promise.all([
      loadLocaleCatalog('en'),
      loadLocaleCatalog('es'),
      loadLocaleCatalog('ar'),
    ]);
  });

  afterEach(() => {
    restoreGlobal('window', originalWindowDescriptor);
    restoreGlobal('navigator', originalNavigatorDescriptor);
  });

  describe('getActiveLocale', () => {
    it('falls back to en when browser globals are absent', () => {
      setBrowserGlobals(undefined, undefined);
      assert.equal(getActiveLocale(), 'en');
    });

    it('resolves saved language preference over browser languages', () => {
      setBrowserGlobals('es', ['ar-SA']);
      assert.equal(getActiveLocale(), 'es');
    });

    it('resolves browser languages when preference is auto', () => {
      setBrowserGlobals('auto', ['ar-SA', 'en-US']);
      assert.equal(getActiveLocale(), 'ar');
    });
  });

  describe('buildServerErrorToast', () => {
    it('trims non-empty server error strings and attaches fallbackLang for non-English locales', () => {
      const toast = buildServerErrorToast({
        data: { error: '  Incorrect PIN entered  ' },
        fallbackKey: 'ws.incorrectPinShort',
        severity: 'warning',
        locale: 'es',
      });

      assert.deepEqual(toast, {
        message: 'Incorrect PIN entered',
        type: 'warning',
        options: { lang: 'en' },
      });
    });

    it('keeps options with lang undefined for English locale when server error is used', () => {
      const toast = buildServerErrorToast({
        data: { error: 'Rate limit exceeded' },
        fallbackKey: 'ws.approveDeviceFailed',
        locale: 'en',
      });

      assert.deepEqual(toast, {
        message: 'Rate limit exceeded',
        type: 'error',
        options: { lang: undefined },
      });
    });

    it('falls back to localized translation with undefined options when server error is empty or missing', () => {
      for (const data of [null, undefined, {}, { error: '' }, { error: '   ' }, { error: 404 }]) {
        const toast = buildServerErrorToast({
          data,
          fallbackKey: 'ws.clipboardDeleteFailed',
          locale: 'es',
        });

        assert.deepEqual(toast, {
          message: translate('es', 'ws.clipboardDeleteFailed'),
          type: 'error',
          options: undefined,
        });
      }
    });

    it('supports fallbackParams interpolation and preserves warning vs error severity', () => {
      const errorToast = buildServerErrorToast({
        data: {},
        fallbackKey: 'ws.officeSecurityUpdateFailedStatus',
        fallbackParams: { status: 503 },
        locale: 'es',
      });

      assert.equal(
        errorToast.message,
        translate('es', 'ws.officeSecurityUpdateFailedStatus', { status: 503 })
      );
      assert.equal(errorToast.type, 'error');
      assert.equal(errorToast.options, undefined);

      const warningToast = buildServerErrorToast({
        data: { error: '   ' },
        fallbackKey: 'ws.incorrectPinShort',
        severity: 'warning',
        locale: 'ar',
      });

      assert.equal(warningToast.message, translate('ar', 'ws.incorrectPinShort'));
      assert.equal(warningToast.type, 'warning');
      assert.equal(warningToast.options, undefined);
    });
  });

  describe('buildFormattedApiErrorToast', () => {
    it('maps HTTP 501 and FEATURE_UNAVAILABLE to localized errors.featureUnavailable without fallbackLang', () => {
      const from501 = buildFormattedApiErrorToast({
        status: 501,
        data: { error: 'Raw backend message' },
        fallbackKey: 'ws.roomSettingsUpdateFailed',
        locale: 'es',
      });

      assert.deepEqual(from501, {
        message: translate('es', 'errors.featureUnavailable'),
        type: 'error',
        options: undefined,
      });

      const fromCode = buildFormattedApiErrorToast({
        status: 400,
        data: { code: FEATURE_UNAVAILABLE_CODE, error: 'Unsupported feature' },
        fallbackKey: 'ws.saveFolderUpdateFailed',
        locale: 'ar',
      });

      assert.deepEqual(fromCode, {
        message: translate('ar', 'errors.featureUnavailable'),
        type: 'error',
        options: undefined,
      });

      const fromInternalError = buildFormattedApiErrorToast({
        status: 500,
        data: { error: 'Not implemented yet in Go server' },
        fallbackKey: 'ws.qrTicketExpired',
        locale: 'es',
      });

      assert.deepEqual(fromInternalError, {
        message: translate('es', 'errors.featureUnavailable'),
        type: 'error',
        options: undefined,
      });
    });

    it('falls back to localized fallbackKey without fallbackLang when server error is absent', () => {
      const toast = buildFormattedApiErrorToast({
        status: 400,
        data: { error: '   ' },
        fallbackKey: 'ws.qrTicketExpired',
        locale: 'es',
      });

      assert.deepEqual(toast, {
        message: translate('es', 'ws.qrTicketExpired'),
        type: 'error',
        options: undefined,
      });
    });

    it('returns trimmed server error with fallbackLang attached for non-English locales', () => {
      const toast = buildFormattedApiErrorToast({
        status: 400,
        data: { error: '  Destination folder is not writable  ' },
        fallbackKey: 'ws.saveFolderUpdateFailed',
        locale: 'es',
      });

      assert.deepEqual(toast, {
        message: 'Destination folder is not writable',
        type: 'error',
        options: { lang: 'en' },
      });
    });

    it('uses active locale from browser globals when locale option is omitted', () => {
      setBrowserGlobals('es', ['en-US']);
      const toast = buildFormattedApiErrorToast({
        status: 400,
        data: { error: 'Invalid ticket' },
        fallbackKey: 'ws.qrTicketExpired',
      });

      assert.deepEqual(toast, {
        message: 'Invalid ticket',
        type: 'error',
        options: { lang: 'en' },
      });
    });
  });
});
