import { translate } from '../i18n/locale.ts';
import type { SupportedLocale } from '../i18n/types.ts';

export type TextSegment =
  | { type: 'text'; text: string }
  | { type: 'link'; text: string; href: string };

export interface SafeUrlMatch {
  text: string;
  href: string;
}

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

const BARE_DOMAIN_TLDS = new Set([
  'com',
  'org',
  'net',
  'io',
  'dev',
  'app',
  'edu',
  'gov',
  'co',
  'ai',
]);

const LEADING_WRAPPERS = new Set(['(', '[', '{', '<', '"', "'"]);
const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', '"', "'"]);
const MATCHED_CLOSERS: Record<string, string> = {
  ')': '(',
  ']': '[',
  '}': '{',
  '>': '<',
};

const DOMAIN_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const PORT_PREFIX_RE = /^\d{1,5}(?:[/?#]|$)/;

function countChar(value: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === ch) count += 1;
  }
  return count;
}

function splitTokenWrappers(token: string): { prefix: string; core: string; suffix: string } {
  let start = 0;
  while (start < token.length && LEADING_WRAPPERS.has(token[start])) {
    start += 1;
  }

  let end = token.length;
  while (end > start) {
    const last = token[end - 1];
    if (TRAILING_PUNCTUATION.has(last)) {
      end -= 1;
      continue;
    }
    const opener = MATCHED_CLOSERS[last];
    if (opener) {
      const current = token.slice(start, end);
      if (countChar(current, last) > countChar(current, opener)) {
        end -= 1;
        continue;
      }
    }
    break;
  }

  return {
    prefix: token.slice(0, start),
    core: token.slice(start, end),
    suffix: token.slice(end),
  };
}

function isValidBareHostname(hostname: string): boolean {
  const labels = hostname.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return false;
  }
  const tld = labels[labels.length - 1].toLowerCase();
  return BARE_DOMAIN_TLDS.has(tld);
}

function validateSafeUrl(candidate: string): string | null {
  if (!candidate) return null;

  const lower = candidate.toLowerCase();
  let normalized: string;

  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    normalized = candidate;
  } else if (lower.startsWith('www.')) {
    normalized = `https://${candidate}`;
  } else {
    // Reject explicit non-HTTP schemes such as javascript:, data:, file:, ftp:, mailto:.
    const schemeMatch = SCHEME_PREFIX_RE.exec(candidate);
    if (schemeMatch) {
      const beforeColon = candidate.slice(0, schemeMatch[0].length - 1);
      const afterColon = candidate.slice(schemeMatch[0].length);
      // Allow bare domains with an explicit port (e.g. example.com:8080/path).
      if (!isValidBareHostname(beforeColon) || !PORT_PREFIX_RE.test(afterColon)) {
        return null;
      }
    }

    const authorityEnd = candidate.search(/[/?#]/);
    const authority = authorityEnd === -1 ? candidate : candidate.slice(0, authorityEnd);
    // Do not linkify email addresses (e.g. user@example.com) or credentials in bare domains.
    if (authority.includes('@')) return null;

    const colonIndex = authority.indexOf(':');
    const hostPart = colonIndex === -1 ? authority : authority.slice(0, colonIndex);
    if (!isValidBareHostname(hostPart)) return null;

    normalized = `https://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return null;
  }

  if (!parsed.hostname) {
    return null;
  }

  if (lower.startsWith('www.')) {
    const labels = parsed.hostname.split('.');
    if (labels.length < 2 || labels.some((label) => label.length === 0)) {
      return null;
    }
  }

  return parsed.href;
}

function appendText(segments: TextSegment[], text: string): void {
  if (!text) return;
  const last = segments[segments.length - 1];
  if (last && last.type === 'text') {
    last.text += text;
  } else {
    segments.push({ type: 'text', text });
  }
}

export function tokenizeTextWithLinks(text: string): TextSegment[] {
  if (!text) return [];

  const segments: TextSegment[] = [];
  const tokenRe = /\S+/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      appendText(segments, text.slice(lastIndex, match.index));
    }

    const token = match[0];
    const { prefix, core, suffix } = splitTokenWrappers(token);
    const href = validateSafeUrl(core);

    if (href) {
      appendText(segments, prefix);
      segments.push({ type: 'link', text: core, href });
      appendText(segments, suffix);
    } else {
      appendText(segments, token);
    }

    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    appendText(segments, text.slice(lastIndex));
  }

  return segments;
}

export function extractFirstSafeUrl(text: string): SafeUrlMatch | null {
  if (!text) return null;

  const tokenRe = /\S+/g;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(text)) !== null) {
    const { core } = splitTokenWrappers(match[0]);
    const href = validateSafeUrl(core);
    if (href) {
      return { text: core, href };
    }
  }

  return null;
}

export function formatExternalOpenLinkLabel(
  href: string,
  locale: SupportedLocale = 'en'
): string {
  if (!href) return translate(locale, 'externalLink.openLinkInNewTab');

  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return translate(locale, 'externalLink.openLinkInNewTab');
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) {
    return translate(locale, 'externalLink.openLinkInNewTab');
  }

  const hostname = parsed.hostname.replace(/^www\.(?=.+)/i, '');
  const destination = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  return translate(locale, 'externalLink.openHostInNewTab', { destination });
}

export const MAX_HANDOFF_URL_LENGTH = 2048;

/**
 * Validates an incoming or explicit http/https URL strictly (no auto-prefixing).
 * Returns the canonical URL string or null if invalid, oversized, or non-HTTP(S).
 */
export function validateStrictHandoffUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_HANDOFF_URL_LENGTH) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return null;
  }

  if (!parsed.hostname || !parsed.hostname.trim()) {
    return null;
  }

  return parsed.href;
}

/**
 * Normalizes user-entered URLs for outbound handoff:
 * - Explicit http:// or https:// URLs are validated strictly.
 * - Explicit non-HTTP(S) schemes (javascript:, file:, data:, mailto:, etc.) are rejected.
 * - Scheme-less host/domain inputs (e.g. "example.com/path" or "localhost:3000") are prefixed with https://.
 */
export function normalizeHandoffUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_HANDOFF_URL_LENGTH) return null;

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    return validateStrictHandoffUrl(trimmed);
  }

  // Reject explicit non-HTTP schemes unless it's a host:port like example.com:8080/path
  const schemeMatch = SCHEME_PREFIX_RE.exec(trimmed);
  if (schemeMatch) {
    const afterColon = trimmed.slice(schemeMatch[0].length);
    if (!PORT_PREFIX_RE.test(afterColon)) {
      return null;
    }
  }

  return validateStrictHandoffUrl(`https://${trimmed}`);
}

/**
 * Produces a concise, readable URL preview for confirmation toasts.
 */
export function formatUrlPreview(href: string, maxLength = 56): string {
  const display = href.replace(/^https?:\/\//i, '').replace(/\/$/, '');
  if (display.length <= maxLength) {
    return display;
  }
  return `${display.slice(0, Math.max(12, maxLength - 1))}…`;
}
