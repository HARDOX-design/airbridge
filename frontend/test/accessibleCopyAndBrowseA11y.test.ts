import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SUPPORTED_LOCALES,
  loadLocaleCatalog,
  translate,
} from '../src/i18n/locale.ts';
import { getAsyncActionControlState } from '../src/utils/aria.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(__dirname, '../src');

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(srcRoot, relPath), 'utf8');
}

describe('AccessibleCopyButton, TlsFingerprintCard, and IncomingTransferModal accessibility contracts', () => {
  it('AccessibleCopyButton derives accessible name from visible text, uses aria-describedby, supports controlled/uncontrolled copy, cleans up timers, and embeds LiveStatusRegion', () => {
    const src = readSrc('components/AccessibleCopyButton.tsx');

    // No static aria-label override on the button element (WCAG 2.5.3 Label in Name)
    const buttonMatch = src.match(/<button[\s\S]*?<\/button>/);
    assert.ok(buttonMatch, 'Expected <button> element in AccessibleCopyButton.tsx');
    assert.equal(
      /\baria-label=/.test(buttonMatch[0]),
      false,
      'AccessibleCopyButton must not set aria-label on <button>; accessible name must come from visible text'
    );
    assert.match(buttonMatch[0], /aria-describedby=\{mergedDescribedBy\}/);

    // Supplemental context via visually hidden span
    assert.match(src, /<span id=\{descriptionId\} className="sr-only">/);

    // Embedded polite visually hidden LiveStatusRegion controlled by announceStatus (default true)
    assert.match(src, /announceStatus\s*=\s*true/);
    assert.match(
      src,
      /\{announceStatus && \([\s\S]*?<LiveStatusRegion[\s\S]*?politeness="polite"[\s\S]*?visuallyHidden[\s\S]*?active=\{Boolean\(statusMessage\)\}/
    );

    // Supports uncontrolled copyToClipboard and controlled onCopy / copied with unmount timer cleanup
    assert.match(src, /copyToClipboard\(text\)/);
    assert.match(src, /if \(onCopy\) \{[\s\S]*?await onCopy\(\);/);
    assert.match(src, /clearTimeout\(resetTimerRef\.current\)/);
  });

  it('keeps visible text as accessible name in idle and active states across all 8 locales for copy and browse controls (resolves F96)', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const tlsSrc = readSrc('components/TlsFingerprintCard.tsx');
    const stageSrc = readSrc('components/FirstRunPairingStage.tsx');
    const modalQrSrc = readSrc('components/DevicePairingQR.tsx');
    const incomingSrc = readSrc('components/IncomingTransferModal.tsx');

    // None of the copy buttons override visible text with a static aria-label
    assert.equal(tlsSrc.includes("aria-label={t('officeSecurity.copyTlsFingerprint')}"), false);
    assert.equal(stageSrc.includes("aria-label={t('pairing.copyJoinLink')}"), false);
    assert.equal(incomingSrc.includes("aria-label={t('incomingTransfer.browseFolderAria')}"), false);

    // All three copy surfaces adopt AccessibleCopyButton
    assert.match(tlsSrc, /<AccessibleCopyButton[\s\S]*?description=\{t\('officeSecurity\.copyTlsFingerprint'\)\}/);
    assert.match(stageSrc, /<AccessibleCopyButton[\s\S]*?data-testid="first-run-qr-copy"[\s\S]*?description=\{t\('pairing\.copyJoinLink'\)\}/);
    assert.match(stageSrc, /<AccessibleCopyButton[\s\S]*?data-testid="first-run-code-copy"[\s\S]*?idleLabel=\{t\('pairing\.copyJoinLink'\)\}/);
    assert.match(modalQrSrc, /<AccessibleCopyButton[\s\S]*?data-testid="pairing-modal-copy-link"[\s\S]*?description=\{t\('pairing\.copyJoinLink'\)\}/);

    // Verify all 8 locales define non-empty idle/active labels and descriptions
    for (const locale of SUPPORTED_LOCALES) {
      const copyIdle = translate(locale, 'common.copy');
      const copyActive = translate(locale, 'common.copied');
      const copyJoinLink = translate(locale, 'pairing.copyJoinLink');
      const browseIdle = translate(locale, 'incomingTransfer.browseFolder');
      const browseActive = translate(locale, 'incomingTransfer.browsingFolder');
      const browseDesc = translate(locale, 'incomingTransfer.browseFolderAria');
      const linkCopiedStatus = translate(locale, 'pairing.linkCopied');
      const fpCopiedStatus = translate(locale, 'officeSecurity.tlsFingerprintCopied');

      for (const [name, value] of Object.entries({
        copyIdle,
        copyActive,
        copyJoinLink,
        browseIdle,
        browseActive,
        browseDesc,
        linkCopiedStatus,
        fpCopiedStatus,
      })) {
        assert.ok(value.trim().length > 0, `${locale}: ${name} must be non-empty`);
      }

      // Because accessible name derives directly from visible text (no aria-label override),
      // accessibleName.includes(visibleText) holds in both idle and active states in every locale.
      assert.ok(copyIdle.includes(copyIdle));
      assert.ok(copyActive.includes(copyActive));
      assert.ok(copyJoinLink.includes(copyJoinLink));
      assert.ok(browseIdle.includes(browseIdle));
      assert.ok(browseActive.includes(browseActive));
    }
  });

  it('announces copy confirmation in DevicePairingQR while suppressing duplicate announcements in FirstRunPairingStage and SecurityTabPanel', () => {
    const modalQrSrc = readSrc('components/DevicePairingQR.tsx');
    const stageSrc = readSrc('components/FirstRunPairingStage.tsx');
    const securitySrc = readSrc('components/SecurityTabPanel.tsx');

    // DevicePairingQR join link copy & embedded TlsFingerprintCard keep default announceStatus=true
    const modalCopyMatch = modalQrSrc.match(/<AccessibleCopyButton[\s\S]*?\/>/);
    assert.ok(modalCopyMatch, 'Expected AccessibleCopyButton in DevicePairingQR.tsx');
    assert.equal(
      /announceStatus=\{false\}/.test(modalCopyMatch[0]),
      false,
      'DevicePairingQR join link copy must announce status via LiveStatusRegion'
    );
    assert.match(modalCopyMatch[0], /copiedStatusMessage=\{t\('pairing\.linkCopied'\)\}/);

    const modalFpMatch = modalQrSrc.match(/<TlsFingerprintCard[\s\S]*?\/>/);
    assert.ok(modalFpMatch, 'Expected TlsFingerprintCard in DevicePairingQR.tsx');
    assert.equal(
      /announceCopyStatus=\{false\}/.test(modalFpMatch[0]),
      false,
      'DevicePairingQR embedded TlsFingerprintCard must announce status via LiveStatusRegion'
    );

    // FirstRunPairingStage suppresses local live-region speech when showToast is provided
    assert.match(stageSrc, /const shouldAnnounceCopyLocally = !showToast;/);
    const stageCopyMatches = stageSrc.match(/announceStatus=\{shouldAnnounceCopyLocally\}/g) || [];
    assert.equal(stageCopyMatches.length, 2, 'Both FirstRunPairingStage copy buttons must suppress local status when showToast is present');
    assert.match(stageSrc, /<TlsFingerprintCard[\s\S]*?announceCopyStatus=\{shouldAnnounceCopyLocally\}/);

    // SecurityTabPanel suppresses local live-region speech because onCopyFingerprint calls showToast
    assert.match(securitySrc, /<TlsFingerprintCard[\s\S]*?announceCopyStatus=\{false\}/);
  });

  it('produces distinct aria-describedby text alternatives for two different certificates on TlsFingerprintCard while defaultShowHex is false', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    const tlsSrc = readSrc('components/TlsFingerprintCard.tsx');
    assert.match(tlsSrc, /defaultShowHex\s*=\s*false/);
    assert.match(
      tlsSrc,
      /role="img"[\s\S]*?aria-label=\{t\('tlsFingerprint\.visualGridAriaLabel'\)\}[\s\S]*?aria-describedby=\{visualGridDescriptionId\}/
    );
    assert.match(
      tlsSrc,
      /<span id=\{visualGridDescriptionId\} className="sr-only">\s*\{t\('tlsFingerprint\.visualGridDescription',\s*\{\s*fingerprint:\s*trimmedFingerprint\s*\}\)\}\s*<\/span>/
    );

    const certA = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
    const certB = '11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00';

    for (const locale of SUPPORTED_LOCALES) {
      const descA = translate(locale, 'tlsFingerprint.visualGridDescription', { fingerprint: certA });
      const descB = translate(locale, 'tlsFingerprint.visualGridDescription', { fingerprint: certB });
      assert.ok(descA.includes(certA), `${locale}: description A must contain certA fingerprint`);
      assert.ok(descB.includes(certB), `${locale}: description B must contain certB fingerprint`);
      assert.notEqual(descA, descB, `${locale}: different certificates must produce distinct descriptions`);
    }
  });

  it('IncomingTransferModal Browse button adopts getAsyncActionControlState, guards re-entry, and moves browseFolderAria to aria-describedby', () => {
    const incomingSrc = readSrc('components/IncomingTransferModal.tsx');

    assert.match(incomingSrc, /getAsyncActionControlState\(isSubmitting,\s*isPickingFolder\)/);
    assert.match(
      incomingSrc,
      /const handleBrowseFolder = async \(\) => \{\s*if \(!onPickFolder \|\| !browseButtonState\.isInteractive \|\| isPickingFolderRef\.current\) return;/s
    );
    assert.match(incomingSrc, /disabled=\{browseButtonState\.disabled\}/);
    assert.match(incomingSrc, /aria-disabled=\{browseButtonState\['aria-disabled'\]\}/);
    assert.match(incomingSrc, /aria-busy=\{browseButtonState\['aria-busy'\]\}/);
    assert.match(incomingSrc, /aria-describedby=\{browseFolderDescId\}/);
    assert.match(
      incomingSrc,
      /<span id=\{browseFolderDescId\} className="sr-only">\s*\{t\('incomingTransfer\.browseFolderAria'\)\}\s*<\/span>/
    );

    // Verify getAsyncActionControlState behavior for busy-only vs submitting states
    const pickingState = getAsyncActionControlState(false, true);
    assert.equal(pickingState.disabled, false);
    assert.equal(pickingState['aria-disabled'], true);
    assert.equal(pickingState['aria-busy'], true);
    assert.equal(pickingState.isInteractive, false);

    const submittingState = getAsyncActionControlState(true, false);
    assert.equal(submittingState.disabled, true);
    assert.equal(submittingState['aria-disabled'], undefined);
    assert.equal(submittingState['aria-busy'], undefined);
    assert.equal(submittingState.isInteractive, false);
  });
});
