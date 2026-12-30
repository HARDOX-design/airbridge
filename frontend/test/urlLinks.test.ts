import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { SUPPORTED_LOCALES, loadLocaleCatalog, translate } from '../src/i18n/locale.ts';
import {
  extractFirstSafeUrl,
  formatExternalOpenLinkLabel,
  formatUrlPreview,
  MAX_HANDOFF_URL_LENGTH,
  normalizeHandoffUrl,
  tokenizeTextWithLinks,
  validateStrictHandoffUrl,
} from '../src/utils/urlLinks.ts';

describe('urlLinks utilities', () => {
  describe('tokenizeTextWithLinks', () => {
    it('returns empty array for empty input and single text segment when no links exist', () => {
      assert.deepEqual(tokenizeTextWithLinks(''), []);
      assert.deepEqual(tokenizeTextWithLinks('Hello AirBridge peer!'), [
        { type: 'text', text: 'Hello AirBridge peer!' },
      ]);
    });

    it('parses single http and https URLs including LAN IP and port', () => {
      assert.deepEqual(tokenizeTextWithLinks('https://example.com/docs?tab=1#top'), [
        {
          type: 'link',
          text: 'https://example.com/docs?tab=1#top',
          href: 'https://example.com/docs?tab=1#top',
        },
      ]);

      assert.deepEqual(tokenizeTextWithLinks('http://192.168.1.42:5050/?ticket=abc'), [
        {
          type: 'link',
          text: 'http://192.168.1.42:5050/?ticket=abc',
          href: 'http://192.168.1.42:5050/?ticket=abc',
        },
      ]);
    });

    it('parses multiple embedded URLs with surrounding plain text', () => {
      assert.deepEqual(
        tokenizeTextWithLinks('Compare https://example.com and http://localhost:5050/chat now'),
        [
          { type: 'text', text: 'Compare ' },
          { type: 'link', text: 'https://example.com', href: 'https://example.com/' },
          { type: 'text', text: ' and ' },
          { type: 'link', text: 'http://localhost:5050/chat', href: 'http://localhost:5050/chat' },
          { type: 'text', text: ' now' },
        ],
      );
    });

    it('normalizes www. and common bare-domain URLs with https://', () => {
      assert.deepEqual(tokenizeTextWithLinks('Visit www.example.org/guide today'), [
        { type: 'text', text: 'Visit ' },
        {
          type: 'link',
          text: 'www.example.org/guide',
          href: 'https://www.example.org/guide',
        },
        { type: 'text', text: ' today' },
      ]);

      assert.deepEqual(tokenizeTextWithLinks('Docs at docs.airbridge.dev/setup:8080 or example.com:8080/api'), [
        { type: 'text', text: 'Docs at ' },
        {
          type: 'link',
          text: 'docs.airbridge.dev/setup:8080',
          href: 'https://docs.airbridge.dev/setup:8080',
        },
        { type: 'text', text: ' or ' },
        {
          type: 'link',
          text: 'example.com:8080/api',
          href: 'https://example.com:8080/api',
        },
      ]);
    });

    it('strips trailing sentence punctuation and unbalanced wrappers while preserving balanced parentheses', () => {
      assert.deepEqual(
        tokenizeTextWithLinks('See (https://en.wikipedia.org/wiki/Air_(band)), and [https://example.com/a].'),
        [
          { type: 'text', text: 'See (' },
          {
            type: 'link',
            text: 'https://en.wikipedia.org/wiki/Air_(band)',
            href: 'https://en.wikipedia.org/wiki/Air_(band)',
          },
          { type: 'text', text: '), and [' },
          {
            type: 'link',
            text: 'https://example.com/a',
            href: 'https://example.com/a',
          },
          { type: 'text', text: '].' },
        ],
      );

      assert.deepEqual(tokenizeTextWithLinks('Check www.example.com! Is it up?'), [
        { type: 'text', text: 'Check ' },
        { type: 'link', text: 'www.example.com', href: 'https://www.example.com/' },
        { type: 'text', text: '! Is it up?' },
      ]);
    });

    it('rejects javascript:, data:, file:, vbscript:, ftp:, mailto:, and email addresses as plain text', () => {
      const unsafeInputs = [
        'javascript:alert(1)',
        'JAVASCRIPT:alert(document.cookie)',
        'javascript://example.com/%0aalert(1)',
        'data:text/html,<script>alert(1)</script>',
        'file:///etc/passwd',
        'vbscript:msgbox(1)',
        'ftp://files.example.com/pub',
        'mailto:user@example.com',
        'Contact user@example.com for help',
        'https://',
        'www.',
      ];

      for (const input of unsafeInputs) {
        assert.deepEqual(tokenizeTextWithLinks(input), [{ type: 'text', text: input }]);
      }
    });
  });

  describe('extractFirstSafeUrl', () => {
    it('returns the first safe URL match with normalized href and display text', () => {
      assert.deepEqual(extractFirstSafeUrl('Try javascript:alert(1) or www.example.com/path, then https://second.org'), {
        text: 'www.example.com/path',
        href: 'https://www.example.com/path',
      });
    });

    it('returns the first URL from multi-URL inputs without scanning to later links', () => {
      assert.deepEqual(
        extractFirstSafeUrl(
          'Primary: https://first.example.com/a?x=1 Secondary: https://second.example.org/b Tertiary: www.third.io',
        ),
        {
          text: 'https://first.example.com/a?x=1',
          href: 'https://first.example.com/a?x=1',
        },
      );
    });

    it('strips wrappers and trailing punctuation while preserving balanced parentheses', () => {
      assert.deepEqual(
        extractFirstSafeUrl('See (https://en.wikipedia.org/wiki/Air_(band)), and [https://example.com/a].'),
        {
          text: 'https://en.wikipedia.org/wiki/Air_(band)',
          href: 'https://en.wikipedia.org/wiki/Air_(band)',
        },
      );

      assert.deepEqual(
        extractFirstSafeUrl('Quoted "<example.com:8080/api>"! Then https://fallback.dev'),
        {
          text: 'example.com:8080/api',
          href: 'https://example.com:8080/api',
        },
      );
    });

    it('skips unsafe schemes, emails, and malformed prefixes before returning a later safe URL', () => {
      assert.deepEqual(
        extractFirstSafeUrl(
          'javascript:alert(1) data:text/html,<b>x</b> file:///etc/passwd mailto:a@b.com user@example.com https:// www. http://192.168.1.42:5050/?ticket=abc',
        ),
        {
          text: 'http://192.168.1.42:5050/?ticket=abc',
          href: 'http://192.168.1.42:5050/?ticket=abc',
        },
      );
    });

    it('matches the first link segment produced by tokenizeTextWithLinks', () => {
      const samples = [
        '',
        'plain text only',
        'javascript:alert(1) ftp://files.example.com/pub',
        'Visit (www.example.org/guide)! Or https://second.example.com',
        'Docs at docs.airbridge.dev/setup:8080 and example.com:8080/api',
      ];

      for (const sample of samples) {
        const firstLink = tokenizeTextWithLinks(sample).find((segment) => segment.type === 'link');
        const expected = firstLink ? { text: firstLink.text, href: firstLink.href } : null;
        assert.deepEqual(extractFirstSafeUrl(sample), expected);
      }
    });

    it('returns null when no safe URL is present', () => {
      assert.equal(extractFirstSafeUrl('javascript:alert(1) data:text/plain,hi file:///tmp/a'), null);
      assert.equal(extractFirstSafeUrl('just plain text'), null);
      assert.equal(extractFirstSafeUrl(''), null);
    });
  });

  describe('formatExternalOpenLinkLabel', () => {
    before(async () => {
      await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));
    });

    it('formats standard HTTP and HTTPS domains without default ports', () => {
      assert.equal(
        formatExternalOpenLinkLabel('https://example.com/docs?tab=1#top'),
        'Open example.com in new tab',
      );
      assert.equal(
        formatExternalOpenLinkLabel('https://example.com:443/path'),
        'Open example.com in new tab',
      );
      assert.equal(
        formatExternalOpenLinkLabel('http://docs.airbridge.dev:80/setup'),
        'Open docs.airbridge.dev in new tab',
      );
    });

    it('strips leading www. prefix while keeping custom ports', () => {
      assert.equal(
        formatExternalOpenLinkLabel('https://www.example.org/guide'),
        'Open example.org in new tab',
      );
      assert.equal(
        formatExternalOpenLinkLabel('https://WWW.Example.COM:8443/api'),
        'Open example.com:8443 in new tab',
      );
    });

    it('keeps LAN IPv4 addresses and localhost with non-default ports', () => {
      assert.equal(
        formatExternalOpenLinkLabel('http://192.168.1.42:5050/?ticket=abc'),
        'Open 192.168.1.42:5050 in new tab',
      );
      assert.equal(
        formatExternalOpenLinkLabel('http://localhost:5050/chat'),
        'Open localhost:5050 in new tab',
      );
      assert.equal(
        formatExternalOpenLinkLabel('http://[::1]:5050/'),
        'Open [::1]:5050 in new tab',
      );
    });

    it('falls back to generic label for invalid, empty, or non-HTTP(S) URLs', () => {
      assert.equal(formatExternalOpenLinkLabel(''), 'Open link in new tab');
      assert.equal(formatExternalOpenLinkLabel('not a valid url'), 'Open link in new tab');
      assert.equal(formatExternalOpenLinkLabel('javascript:alert(1)'), 'Open link in new tab');
      assert.equal(formatExternalOpenLinkLabel('mailto:user@example.com'), 'Open link in new tab');
      assert.equal(formatExternalOpenLinkLabel('ftp://files.example.com/pub'), 'Open link in new tab');
    });

    it('localizes labels across all 8 locales while starting with common.open for SC 2.5.3', () => {
      for (const locale of SUPPORTED_LOCALES) {
        const visibleOpen = translate(locale, 'common.open');
        const hostLabel = formatExternalOpenLinkLabel('https://www.example.com:8443/docs', locale);
        const fallbackLabel = formatExternalOpenLinkLabel('', locale);

        assert.ok(
          hostLabel.startsWith(visibleOpen),
          `${locale}: host label "${hostLabel}" must start with "${visibleOpen}"`,
        );
        assert.equal(
          hostLabel,
          translate(locale, 'externalLink.openHostInNewTab', { destination: 'example.com:8443' }),
          `${locale}: host label "${hostLabel}" must match localized template with destination`,
        );
        assert.ok(
          fallbackLabel.startsWith(visibleOpen),
          `${locale}: fallback label "${fallbackLabel}" must start with "${visibleOpen}"`,
        );
        if (locale !== 'en') {
          assert.notEqual(hostLabel, formatExternalOpenLinkLabel('https://www.example.com:8443/docs', 'en'));
          assert.notEqual(fallbackLabel, formatExternalOpenLinkLabel('', 'en'));
        }
      }
    });
  });

  describe('handoff URL validation and preview', () => {
    it('validates explicit http and https URLs strictly and rejects unsafe schemes or oversized URLs', () => {
      assert.equal(validateStrictHandoffUrl('https://example.com/article?id=1'), 'https://example.com/article?id=1');
      assert.equal(validateStrictHandoffUrl('http://192.168.1.50:5050/'), 'http://192.168.1.50:5050/');
      assert.equal(validateStrictHandoffUrl('example.com'), null);
      assert.equal(validateStrictHandoffUrl('javascript:alert(1)'), null);
      assert.equal(validateStrictHandoffUrl('file:///etc/passwd'), null);
      assert.equal(validateStrictHandoffUrl('data:text/html,<b>hi</b>'), null);
      assert.equal(validateStrictHandoffUrl('https://'), null);
      assert.equal(
        validateStrictHandoffUrl(`https://example.com/${'a'.repeat(MAX_HANDOFF_URL_LENGTH)}`),
        null
      );
    });

    it('normalizes scheme-less host inputs while still blocking non-http schemes', () => {
      assert.equal(normalizeHandoffUrl('example.com/docs'), 'https://example.com/docs');
      assert.equal(normalizeHandoffUrl('localhost:3000/app'), 'https://localhost:3000/app');
      assert.equal(normalizeHandoffUrl('http://example.org/page'), 'http://example.org/page');
      assert.equal(normalizeHandoffUrl('javascript:alert(1)'), null);
      assert.equal(normalizeHandoffUrl('file:///etc/passwd'), null);
      assert.equal(normalizeHandoffUrl('data:text/plain,hello'), null);
      assert.equal(normalizeHandoffUrl('mailto:user@example.com'), null);
      assert.equal(normalizeHandoffUrl('   '), null);
    });

    it('formats concise truncated previews for confirmation toasts', () => {
      assert.equal(formatUrlPreview('https://example.com/'), 'example.com');
      const longUrl = 'https://example.com/very/long/path/to/an/article/with/query?utm_source=airbridge';
      const preview = formatUrlPreview(longUrl, 36);
      assert.ok(preview.length <= 36);
      assert.ok(preview.endsWith('…'));
    });
  });
});
