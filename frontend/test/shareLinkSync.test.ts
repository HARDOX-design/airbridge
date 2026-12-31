import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ShareLinkRecord } from '../src/hooks/useShareLinks.ts';
import {
  DEFAULT_CUSTOM_DOWNLOAD_LIMIT,
  MAX_CUSTOM_DOWNLOAD_LIMIT,
  SHARE_LINK_FALLBACK_POLL_MS,
  SHARE_LINK_UPDATED_EVENT,
  areShareLinkRecordsEqual,
  buildShareDecryptCacheKey,
  buildShareQrUrl,
  canPreviewSharedItem,
  countEncryptedShareTargets,
  createShareLinkSyncController,
  didShareLinkMaxDownloadsApply,
  extractAndStripSharePinFromUrl,
  hasEncryptedShareLinkTarget,
  mergeShareLinkRecord,
  parseCustomDownloadLimit,
  resolveInactiveShareMeta,
  resolveShareErrorMode,
  resolveShareLinkMaxDownloads,
  resolveShareLinkOrigin,
  resolveShareOrigin,
  shouldPollShareLink,
  shouldRefreshShareLinkForEvent,
  shouldWarnEncryptedBundleDownloadLimit,
} from '../src/utils/shareLinkSync.ts';

function makeShareLink(overrides: Partial<ShareLinkRecord> = {}): ShareLinkRecord {
  return {
    id: 'link-1',
    token: 'tok-abc',
    sharePath: '/s/tok-abc',
    mode: 'send',
    path: 'report.pdf',
    items: [
      {
        index: 0,
        relPath: 'report.pdf',
        name: 'report.pdf',
        isDirectory: false,
        size: 1024,
        fileCount: null,
      },
    ],
    isBundle: false,
    dropFolder: null,
    name: 'report.pdf',
    isDirectory: false,
    size: 1024,
    fileCount: null,
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_003_600_000,
    expiresIn: '1h',
    requirePin: false,
    pin: null,
    singleUse: false,
    autoAccept: false,
    downloadCount: 0,
    uploadCount: 0,
    pendingRequests: [],
    revoked: false,
    ...overrides,
  };
}

class FakeDocumentTarget extends EventTarget {
  hidden = false;
}

describe('shareLinkSync', () => {
  describe('shouldRefreshShareLinkForEvent', () => {
    it('returns false when there is no active link', () => {
      assert.equal(shouldRefreshShareLinkForEvent({ id: 'link-1' }, null), false);
      assert.equal(shouldRefreshShareLinkForEvent(undefined, ''), false);
    });

    it('matches when detail.id equals activeLinkId', () => {
      assert.equal(shouldRefreshShareLinkForEvent({ id: 'link-1', action: 'request' }, 'link-1'), true);
    });

    it('ignores events targeting a different link ID', () => {
      assert.equal(shouldRefreshShareLinkForEvent({ id: 'link-2', action: 'request' }, 'link-1'), false);
    });

    it('falls back to true when detail or detail.id is absent', () => {
      assert.equal(shouldRefreshShareLinkForEvent(undefined, 'link-1'), true);
      assert.equal(shouldRefreshShareLinkForEvent(null, 'link-1'), true);
      assert.equal(shouldRefreshShareLinkForEvent({}, 'link-1'), true);
      assert.equal(shouldRefreshShareLinkForEvent({ id: '' }, 'link-1'), true);
      assert.equal(shouldRefreshShareLinkForEvent({ action: 'updated' }, 'link-1'), true);
    });
  });

  describe('shouldPollShareLink', () => {
    it('enables polling only when activeLinkId exists, autoAccept is false, and tab is visible', () => {
      assert.equal(
        shouldPollShareLink({ activeLinkId: 'link-1', autoAccept: false, isDocumentHidden: false }),
        true
      );
      assert.equal(
        shouldPollShareLink({ activeLinkId: 'link-1', autoAccept: true, isDocumentHidden: false }),
        false
      );
      assert.equal(
        shouldPollShareLink({ activeLinkId: 'link-1', autoAccept: false, isDocumentHidden: true }),
        false
      );
      assert.equal(
        shouldPollShareLink({ activeLinkId: null, autoAccept: false, isDocumentHidden: false }),
        false
      );
    });
  });

  describe('areShareLinkRecordsEqual & mergeShareLinkRecord', () => {
    it('preserves previous state reference when incoming payload is identical', () => {
      const prev = makeShareLink();
      const identical = makeShareLink();
      assert.equal(areShareLinkRecordsEqual(prev, identical), true);
      assert.equal(mergeShareLinkRecord(prev, identical), prev);
    });

    it('returns new record when pendingRequests or counters change', () => {
      const prev = makeShareLink();
      const updated = makeShareLink({
        downloadCount: 1,
        pendingRequests: [
          {
            id: 'req-1',
            deviceLabel: 'iPhone',
            action: 'download',
            itemIndex: 0,
            summary: 'report.pdf',
            status: 'pending',
            createdAt: 1_700_000_010_000,
            expiresAt: 1_700_000_130_000,
          },
        ],
      });
      assert.equal(areShareLinkRecordsEqual(prev, updated), false);
      assert.equal(mergeShareLinkRecord(prev, updated), updated);
    });
  });

  describe('createShareLinkSyncController', () => {
    it('refreshes on matching WebSocket events and ignores unrelated link IDs', async () => {
      const windowTarget = new EventTarget();
      const docTarget = new FakeDocumentTarget();
      const fetchedIds: string[] = [];
      let currentLink = makeShareLink({ autoAccept: true });
      let stateUpdates = 0;

      const controller = createShareLinkSyncController({
        activeLinkId: 'link-1',
        autoAccept: true,
        eventTarget: windowTarget,
        documentTarget: docTarget,
        fetchLink: async (linkId) => {
          fetchedIds.push(linkId);
          return makeShareLink({ autoAccept: true, downloadCount: fetchedIds.length });
        },
        onLink: (fresh) => {
          const merged = mergeShareLinkRecord(currentLink, fresh);
          if (merged !== currentLink) {
            currentLink = merged;
            stateUpdates += 1;
          }
        },
      });

      windowTarget.dispatchEvent(
        new CustomEvent(SHARE_LINK_UPDATED_EVENT, { detail: { id: 'other-link' } })
      );
      await Promise.resolve();
      assert.deepEqual(fetchedIds, []);

      windowTarget.dispatchEvent(
        new CustomEvent(SHARE_LINK_UPDATED_EVENT, { detail: { id: 'link-1' } })
      );
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(fetchedIds, ['link-1']);
      assert.equal(stateUpdates, 1);

      windowTarget.dispatchEvent(new CustomEvent(SHARE_LINK_UPDATED_EVENT, { detail: {} }));
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(fetchedIds, ['link-1', 'link-1']);
      assert.equal(stateUpdates, 2);

      controller.dispose();
    });

    it('deduplicates overlapping fetches and queues one trailing refresh for mid-flight events', async () => {
      const windowTarget = new EventTarget();
      const docTarget = new FakeDocumentTarget();
      let inFlight = 0;
      let maxConcurrent = 0;
      let totalCalls = 0;
      const resolvers: Array<(record: ShareLinkRecord) => void> = [];

      const controller = createShareLinkSyncController({
        activeLinkId: 'link-1',
        autoAccept: false,
        eventTarget: windowTarget,
        documentTarget: docTarget,
        fetchLink: async () => {
          totalCalls += 1;
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          try {
            return await new Promise<ShareLinkRecord>((resolve) => {
              resolvers.push(resolve);
            });
          } finally {
            inFlight -= 1;
          }
        },
        onLink: () => {},
      });

      // Dispatch 3 WebSocket events while the first fetch is still pending
      windowTarget.dispatchEvent(
        new CustomEvent(SHARE_LINK_UPDATED_EVENT, { detail: { id: 'link-1' } })
      );
      windowTarget.dispatchEvent(
        new CustomEvent(SHARE_LINK_UPDATED_EVENT, { detail: { id: 'link-1' } })
      );
      windowTarget.dispatchEvent(
        new CustomEvent(SHARE_LINK_UPDATED_EVENT, { detail: { id: 'link-1' } })
      );

      assert.equal(totalCalls, 1);
      assert.equal(maxConcurrent, 1);

      // Complete the first fetch -> should trigger exactly one trailing refresh
      resolvers.shift()?.(makeShareLink({ downloadCount: 1 }));
      await new Promise((r) => setTimeout(r, 0));

      assert.equal(totalCalls, 2);
      assert.equal(maxConcurrent, 1);

      resolvers.shift()?.(makeShareLink({ downloadCount: 2 }));
      await new Promise((r) => setTimeout(r, 0));

      // No further fetches queued
      assert.equal(totalCalls, 2);
      controller.dispose();
    });

    it('aborts in-flight fetch on dispose and does not apply stale updates', async () => {
      const windowTarget = new EventTarget();
      const docTarget = new FakeDocumentTarget();
      let aborted = false;
      let onLinkCalls = 0;

      const controller = createShareLinkSyncController({
        activeLinkId: 'link-1',
        autoAccept: true,
        eventTarget: windowTarget,
        documentTarget: docTarget,
        fetchLink: async (_linkId, signal) => {
          return await new Promise<ShareLinkRecord | null>((resolve) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              resolve(makeShareLink({ downloadCount: 99 }));
            });
          });
        },
        onLink: () => {
          onLinkCalls += 1;
        },
      });

      const pending = controller.refresh();
      controller.dispose();
      await pending;

      assert.equal(aborted, true);
      assert.equal(onLinkCalls, 0);
    });

    it('pauses fallback polling when hidden and triggers a catch-up refresh on visibilitychange', async (t) => {
      t.mock.timers.enable({ apis: ['setInterval'] });
      const windowTarget = new EventTarget();
      const docTarget = new FakeDocumentTarget();
      let fetchCount = 0;

      const controller = createShareLinkSyncController({
        activeLinkId: 'link-1',
        autoAccept: false,
        eventTarget: windowTarget,
        documentTarget: docTarget,
        fetchLink: async () => {
          fetchCount += 1;
          return makeShareLink();
        },
        onLink: () => {},
      });

      // Tab becomes hidden -> fallback polling stops
      docTarget.hidden = true;
      docTarget.dispatchEvent(new Event('visibilitychange'));
      t.mock.timers.tick(SHARE_LINK_FALLBACK_POLL_MS * 3);
      await Promise.resolve();
      assert.equal(fetchCount, 0);

      // Tab becomes visible -> triggers 1 immediate catch-up refresh and resumes 15s interval
      docTarget.hidden = false;
      docTarget.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      assert.equal(fetchCount, 1);

      t.mock.timers.tick(SHARE_LINK_FALLBACK_POLL_MS);
      await Promise.resolve();
      assert.equal(fetchCount, 2);

      controller.dispose();
    });

    it('reduces 6-second idle requests to 0 for autoAccept links and caps concurrency at 1 under 2,200 ms latency', async (t) => {
      t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });

      // Baseline (old unguarded 1,500 ms setInterval) over 6,000 ms idle window
      let legacyIdleRequests = 0;
      const legacyTimer = setInterval(() => {
        legacyIdleRequests += 1;
      }, 1500);
      t.mock.timers.tick(6000);
      clearInterval(legacyTimer);
      assert.equal(legacyIdleRequests, 4);

      // New guarded sync for idle autoAccept link over 6,000 ms
      const windowTarget = new EventTarget();
      const docTarget = new FakeDocumentTarget();
      let autoAcceptIdleRequests = 0;

      const autoAcceptController = createShareLinkSyncController({
        activeLinkId: 'link-auto',
        autoAccept: true,
        eventTarget: windowTarget,
        documentTarget: docTarget,
        fetchLink: async () => {
          autoAcceptIdleRequests += 1;
          return makeShareLink({ id: 'link-auto', autoAccept: true });
        },
        onLink: () => {},
      });

      t.mock.timers.tick(6000);
      assert.equal(autoAcceptIdleRequests, 0);
      autoAcceptController.dispose();

      // Slow 2,200 ms latency under repeated triggers: at most 1 in-flight request at a time
      let activeRequests = 0;
      let maxConcurrentRequests = 0;
      const slowController = createShareLinkSyncController({
        activeLinkId: 'link-slow',
        autoAccept: false,
        pollIntervalMs: 1500,
        eventTarget: windowTarget,
        documentTarget: docTarget,
        fetchLink: async (_id, signal) => {
          activeRequests += 1;
          maxConcurrentRequests = Math.max(maxConcurrentRequests, activeRequests);
          try {
            await new Promise<void>((resolve) => {
              const timeout = setTimeout(resolve, 2200);
              signal.addEventListener('abort', () => {
                clearTimeout(timeout);
                resolve();
              });
            });
            return makeShareLink({ id: 'link-slow' });
          } finally {
            activeRequests -= 1;
          }
        },
        onLink: () => {},
      });

      // Advance 6,000 ms while each request takes 2,200 ms (old unguarded interval had 2 overlapping)
      for (let elapsed = 0; elapsed < 6000; elapsed += 500) {
        t.mock.timers.tick(500);
        await Promise.resolve();
      }

      assert.equal(maxConcurrentRequests, 1);
      slowController.dispose();
    });
  });

  describe('buildShareQrUrl', () => {
    it('appends ?pin= when PIN protection and embedding are active while keeping plain shareUrl PIN-free', () => {
      const shareUrl = 'http://192.168.1.42:5050/s/tok-abc';
      const qrUrl = buildShareQrUrl(shareUrl, {
        requirePin: true,
        pin: '8546',
        embedPin: true,
      });
      assert.equal(qrUrl, 'http://192.168.1.42:5050/s/tok-abc?pin=8546');
      assert.equal(shareUrl, 'http://192.168.1.42:5050/s/tok-abc');
      assert.equal(shareUrl.includes('pin='), false);
    });

    it('omits ?pin= when embedPin is false, requirePin is false, or pin is empty', () => {
      const shareUrl = 'http://192.168.1.42:5050/s/tok-abc';
      assert.equal(
        buildShareQrUrl(shareUrl, { requirePin: true, pin: '8546', embedPin: false }),
        shareUrl
      );
      assert.equal(
        buildShareQrUrl(shareUrl, { requirePin: false, pin: '8546', embedPin: true }),
        shareUrl
      );
      assert.equal(
        buildShareQrUrl(shareUrl, { requirePin: true, pin: null, embedPin: true }),
        shareUrl
      );
      assert.equal(
        buildShareQrUrl('', { requirePin: true, pin: '8546', embedPin: true }),
        ''
      );
    });

    it('preserves existing query parameters and hash fragments', () => {
      assert.equal(
        buildShareQrUrl('http://192.168.1.42:5050/s/tok-abc?foo=1#top', {
          requirePin: true,
          pin: '1234',
          embedPin: true,
        }),
        'http://192.168.1.42:5050/s/tok-abc?foo=1&pin=1234#top'
      );
    });
  });

  describe('extractAndStripSharePinFromUrl', () => {
    it('extracts ?pin= and strips only pin from full URLs and relative paths', () => {
      assert.deepEqual(
        extractAndStripSharePinFromUrl('http://192.168.1.42:5050/s/tok-abc?pin=8546'),
        { pin: '8546', cleanPath: '/s/tok-abc' }
      );
      assert.deepEqual(
        extractAndStripSharePinFromUrl('http://192.168.1.42:5050/s/tok-abc?foo=1&pin=8546&bar=2#sec'),
        { pin: '8546', cleanPath: '/s/tok-abc?foo=1&bar=2#sec' }
      );
      assert.deepEqual(extractAndStripSharePinFromUrl('/s/tok-abc?pin=0420'), {
        pin: '0420',
        cleanPath: '/s/tok-abc',
      });
    });

    it('returns null pin and clean path when ?pin= is absent or empty', () => {
      assert.deepEqual(extractAndStripSharePinFromUrl('http://192.168.1.42:5050/s/tok-abc'), {
        pin: null,
        cleanPath: '/s/tok-abc',
      });
      assert.deepEqual(extractAndStripSharePinFromUrl('http://192.168.1.42:5050/s/tok-abc?pin=  '), {
        pin: null,
        cleanPath: '/s/tok-abc',
      });
    });
  });

  describe('canPreviewSharedItem', () => {
    const baseEligible = {
      mode: 'send' as const,
      verified: true,
      autoAccept: true,
      singleUse: false,
      isDirectory: false,
      name: 'photo.png',
    };

    it('allows verified, auto-accepted, unlimited-download, non-encrypted previewable files', () => {
      assert.equal(canPreviewSharedItem(baseEligible), true);
      assert.equal(canPreviewSharedItem({ ...baseEligible, maxDownloads: null }), true);
      assert.equal(canPreviewSharedItem({ ...baseEligible, name: 'clip.mp4' }), true);
      assert.equal(canPreviewSharedItem({ ...baseEligible, name: 'track.mp3' }), true);
      assert.equal(canPreviewSharedItem({ ...baseEligible, name: 'report.pdf' }), true);
      assert.equal(canPreviewSharedItem({ ...baseEligible, name: 'notes.md' }), true);
    });

    it('blocks unverified, approval-gated, single-use, download-capped, receive-mode, directory, encrypted, and unsupported files', () => {
      assert.equal(canPreviewSharedItem({ ...baseEligible, verified: false }), false);
      assert.equal(canPreviewSharedItem({ ...baseEligible, autoAccept: false }), false);
      assert.equal(canPreviewSharedItem({ ...baseEligible, singleUse: true }), false);
      assert.equal(canPreviewSharedItem({ ...baseEligible, maxDownloads: 1 }), false);
      assert.equal(canPreviewSharedItem({ ...baseEligible, maxDownloads: 2 }), false);
      assert.equal(canPreviewSharedItem({ ...baseEligible, maxDownloads: 3 }), false);
      assert.equal(canPreviewSharedItem({ ...baseEligible, mode: 'receive' }), false);
      assert.equal(canPreviewSharedItem({ ...baseEligible, isDirectory: true }), false);
      assert.equal(canPreviewSharedItem({ ...baseEligible, name: 'photo.png.abenc' }), false);
      assert.equal(canPreviewSharedItem({ ...baseEligible, name: 'archive.zip' }), false);
      assert.equal(canPreviewSharedItem({ ...baseEligible, name: 'page.html' }), false);
    });
  });

  describe('parseCustomDownloadLimit', () => {
    it('accepts whole integers between 1 and MAX_CUSTOM_DOWNLOAD_LIMIT', () => {
      assert.equal(DEFAULT_CUSTOM_DOWNLOAD_LIMIT, 10);
      assert.equal(MAX_CUSTOM_DOWNLOAD_LIMIT, 1000);
      assert.deepEqual(parseCustomDownloadLimit('1'), { valid: true, value: 1 });
      assert.deepEqual(parseCustomDownloadLimit('10'), { valid: true, value: 10 });
      assert.deepEqual(parseCustomDownloadLimit(' 25 '), { valid: true, value: 25 });
      assert.deepEqual(parseCustomDownloadLimit('1000'), { valid: true, value: 1000 });
    });

    it('rejects empty, non-integer, negative, zero, and out-of-range values', () => {
      for (const raw of ['', '   ', '0', '-1', '1001', '99999', '10.5', '1e2', '+10', 'abc']) {
        assert.deepEqual(
          parseCustomDownloadLimit(raw),
          { valid: false, value: null },
          `Expected "${raw}" to be invalid`
        );
      }
    });
  });

  describe('resolveShareErrorMode', () => {
    it('prefers explicit mode, falls back to active meta mode, and infers receive from backend copy', () => {
      assert.equal(resolveShareErrorMode('receive', 'send', 'anything'), 'receive');
      assert.equal(resolveShareErrorMode('send', 'receive', 'receive link'), 'send');
      assert.equal(resolveShareErrorMode(undefined, 'receive', 'This share link has expired'), 'receive');
      assert.equal(resolveShareErrorMode(undefined, 'send', 'This share link has expired'), 'send');
      assert.equal(
        resolveShareErrorMode(undefined, null, 'This receive link has reached its upload limit'),
        'receive'
      );
      assert.equal(
        resolveShareErrorMode(undefined, null, 'This single-use receive link has already been used'),
        'receive'
      );
      assert.equal(
        resolveShareErrorMode(undefined, null, 'This share link has reached its download limit'),
        undefined
      );
    });
  });

  describe('countEncryptedShareTargets & shouldWarnEncryptedBundleDownloadLimit', () => {
    it('counts only non-directory .abenc files in a share selection', () => {
      assert.equal(countEncryptedShareTargets([]), 0);
      assert.equal(countEncryptedShareTargets(null), 0);
      assert.equal(
        countEncryptedShareTargets([
          { name: 'Q4_Financials.pdf.abenc', isDirectory: false },
          { name: 'Design_Specs.pdf.ABENC' },
          { name: 'Release_Notes.md', isDirectory: false },
          { name: 'folder.abenc', isDirectory: true },
        ]),
        2
      );
    });

    it('warns when a multi-file encrypted bundle has single-use limit 1 or a cap below encrypted count', () => {
      assert.equal(
        shouldWarnEncryptedBundleDownloadLimit({ itemCount: 3, encryptedCount: 2, maxDownloads: 1 }),
        true
      );
      assert.equal(
        shouldWarnEncryptedBundleDownloadLimit({ itemCount: 2, encryptedCount: 1, maxDownloads: 1 }),
        true
      );
      assert.equal(
        shouldWarnEncryptedBundleDownloadLimit({ itemCount: 4, encryptedCount: 4, maxDownloads: 3 }),
        true
      );
      assert.equal(
        shouldWarnEncryptedBundleDownloadLimit({ itemCount: 3, encryptedCount: 2, maxDownloads: 2 }),
        false
      );
      assert.equal(
        shouldWarnEncryptedBundleDownloadLimit({ itemCount: 3, encryptedCount: 2, maxDownloads: null }),
        false
      );
      assert.equal(
        shouldWarnEncryptedBundleDownloadLimit({ itemCount: 1, encryptedCount: 1, maxDownloads: 1 }),
        false
      );
      assert.equal(
        shouldWarnEncryptedBundleDownloadLimit({ itemCount: 3, encryptedCount: 0, maxDownloads: 1 }),
        false
      );
    });

    it('builds item-indexed and subPath-scoped share decrypt cache keys', () => {
      assert.equal(buildShareDecryptCacheKey('tok-bundle', null), 'tok-bundle');
      assert.equal(buildShareDecryptCacheKey('tok-bundle', 0), 'tok-bundle:item:0');
      assert.equal(buildShareDecryptCacheKey('tok-bundle', 2), 'tok-bundle:item:2');
      assert.equal(
        buildShareDecryptCacheKey('tok-folder', null, 'sub/secret.pdf.abenc'),
        'tok-folder:path:sub/secret.pdf.abenc'
      );
      assert.equal(
        buildShareDecryptCacheKey('tok-bundle', 1, 'sub/secret.pdf.abenc'),
        'tok-bundle:item:1:path:sub/secret.pdf.abenc'
      );
    });
  });

  describe('hasEncryptedShareLinkTarget, resolveShareOrigin & resolveShareLinkOrigin', () => {
    const dualStackServer = {
      primaryIp: '192.168.1.42',
      port: 5050,
      httpsPort: 5443,
    };

    const httpOnlyServer = {
      primaryIp: '192.168.1.42',
      port: 5050,
      httpsPort: null,
    };

    it('detects encrypted .abenc targets for single files, legacy empty items, and bundles', () => {
      const singleEncrypted = makeShareLink({
        name: 'secret.pdf.abenc',
        path: 'secret.pdf.abenc',
        items: [
          {
            index: 0,
            relPath: 'secret.pdf.abenc',
            name: 'secret.pdf.abenc',
            isDirectory: false,
            size: 512,
            fileCount: null,
          },
        ],
      });
      assert.equal(hasEncryptedShareLinkTarget(singleEncrypted), true);

      const legacySingleEncrypted = makeShareLink({
        name: 'legacy.zip.ABENC',
        path: 'legacy.zip.ABENC',
        isDirectory: false,
        items: [],
      });
      assert.equal(hasEncryptedShareLinkTarget(legacySingleEncrypted), true);

      const encryptedBundle = makeShareLink({
        isBundle: true,
        name: '2 files',
        items: [
          {
            index: 0,
            relPath: 'readme.txt',
            name: 'readme.txt',
            isDirectory: false,
            size: 100,
            fileCount: null,
          },
          {
            index: 1,
            relPath: 'vault.pdf.abenc',
            name: 'vault.pdf.abenc',
            isDirectory: false,
            size: 2048,
            fileCount: null,
          },
        ],
      });
      assert.equal(hasEncryptedShareLinkTarget(encryptedBundle), true);

      const unencrypted = makeShareLink();
      assert.equal(hasEncryptedShareLinkTarget(unencrypted), false);

      const encryptedNamedDir = makeShareLink({
        name: 'folder.abenc',
        isDirectory: true,
        items: [],
      });
      assert.equal(hasEncryptedShareLinkTarget(encryptedNamedDir), false);

      const receiveLink = makeShareLink({
        mode: 'receive',
        name: 'drop.abenc',
        items: [
          {
            index: 0,
            relPath: 'drop.abenc',
            name: 'drop.abenc',
            isDirectory: false,
            size: 512,
            fileCount: null,
          },
        ],
      });
      assert.equal(hasEncryptedShareLinkTarget(receiveLink), false);
      assert.equal(hasEncryptedShareLinkTarget(null), false);
      assert.equal(hasEncryptedShareLinkTarget(undefined), false);
    });

    it('resolves https:// origin for encrypted send links when httpsPort is available and http:// otherwise', () => {
      const singleEncrypted = makeShareLink({
        name: 'secret.pdf.abenc',
        items: [
          {
            index: 0,
            relPath: 'secret.pdf.abenc',
            name: 'secret.pdf.abenc',
            isDirectory: false,
            size: 512,
            fileCount: null,
          },
        ],
      });
      const encryptedBundle = makeShareLink({
        isBundle: true,
        items: [
          {
            index: 0,
            relPath: 'notes.txt',
            name: 'notes.txt',
            isDirectory: false,
            size: 64,
            fileCount: null,
          },
          {
            index: 1,
            relPath: 'keys.txt.abenc',
            name: 'keys.txt.abenc',
            isDirectory: false,
            size: 128,
            fileCount: null,
          },
        ],
      });
      const unencrypted = makeShareLink();
      const receiveLink = makeShareLink({ mode: 'receive', name: 'Guest Drop', items: [] });

      assert.equal(
        resolveShareLinkOrigin(singleEncrypted, dualStackServer),
        'https://192.168.1.42:5443'
      );
      assert.equal(
        resolveShareLinkOrigin(encryptedBundle, dualStackServer),
        'https://192.168.1.42:5443'
      );
      assert.equal(
        resolveShareLinkOrigin(unencrypted, dualStackServer),
        'http://192.168.1.42:5050'
      );
      assert.equal(
        resolveShareLinkOrigin(receiveLink, dualStackServer),
        'http://192.168.1.42:5050'
      );
      assert.equal(
        resolveShareLinkOrigin(singleEncrypted, httpOnlyServer),
        'http://192.168.1.42:5050'
      );
    });

    it('supports explicit preferHttps toggle and falls back to serverOrigin() when serverInfo is null', () => {
      assert.equal(resolveShareOrigin(dualStackServer, true), 'https://192.168.1.42:5443');
      assert.equal(resolveShareOrigin(dualStackServer, false), 'http://192.168.1.42:5050');
      assert.equal(resolveShareOrigin(httpOnlyServer, true), 'http://192.168.1.42:5050');

      const originalWindow = globalThis.window;
      try {
        // Without window, returns empty string safely
        // @ts-expect-error testing non-browser fallback
        delete globalThis.window;
        assert.equal(resolveShareOrigin(null, true), '');
        assert.equal(resolveShareOrigin(undefined, false), '');

        // With window, falls back to window.location.origin via serverOrigin()
        globalThis.window = {
          location: { origin: 'https://lan.example:5443' },
        } as unknown as Window & typeof globalThis;
        assert.equal(resolveShareOrigin(null, true), 'https://lan.example:5443');
        assert.equal(resolveShareLinkOrigin(makeShareLink(), undefined), 'https://lan.example:5443');
      } finally {
        if (originalWindow === undefined) {
          // @ts-expect-error restoring undefined window
          delete globalThis.window;
        } else {
          globalThis.window = originalWindow;
        }
      }
    });
  });

  describe('resolveShareLinkMaxDownloads & didShareLinkMaxDownloadsApply', () => {
    it('normalizes positive limits, singleUse fallback, and unlimited null', () => {
      assert.equal(resolveShareLinkMaxDownloads({ maxDownloads: 5, singleUse: false }), 5);
      assert.equal(resolveShareLinkMaxDownloads({ maxDownloads: 1, singleUse: true }), 1);
      assert.equal(resolveShareLinkMaxDownloads({ maxDownloads: null, singleUse: true }), 1);
      assert.equal(resolveShareLinkMaxDownloads({ maxDownloads: null, singleUse: false }), null);
      assert.equal(resolveShareLinkMaxDownloads({ maxDownloads: 0, singleUse: false }), null);
    });

    it('detects when a server ignores a requested limit reset or change', () => {
      assert.equal(
        didShareLinkMaxDownloadsApply(null, { maxDownloads: null, singleUse: false }),
        true
      );
      assert.equal(
        didShareLinkMaxDownloadsApply(null, { maxDownloads: 5, singleUse: false }),
        false
      );
      assert.equal(
        didShareLinkMaxDownloadsApply(null, { maxDownloads: null, singleUse: true }),
        false
      );
      assert.equal(
        didShareLinkMaxDownloadsApply(3, { maxDownloads: 3, singleUse: false }),
        true
      );
      assert.equal(
        didShareLinkMaxDownloadsApply(1, { maxDownloads: 1, singleUse: true }),
        true
      );
      assert.equal(
        didShareLinkMaxDownloadsApply(3, { maxDownloads: 5, singleUse: false }),
        false
      );
    });
  });

  describe('resolveInactiveShareMeta', () => {
    it('returns null for active or unflagged meta payloads', () => {
      assert.equal(resolveInactiveShareMeta(null), null);
      assert.equal(resolveInactiveShareMeta(undefined), null);
      assert.equal(resolveInactiveShareMeta({ mode: 'send' }), null);
      assert.equal(
        resolveInactiveShareMeta({
          mode: 'receive',
          revoked: false,
          expired: false,
          exhausted: false,
        }),
        null
      );
    });

    it('maps revoked, expired, and exhausted flags with precedence and mode-aware error codes', () => {
      assert.deepEqual(
        resolveInactiveShareMeta({
          mode: 'send',
          revoked: true,
          expired: true,
          exhausted: true,
        }),
        { status: 'revoked', errorCode: 'SHARE_REVOKED', mode: 'send' }
      );
      assert.deepEqual(
        resolveInactiveShareMeta({
          mode: 'receive',
          expired: true,
          exhausted: true,
        }),
        { status: 'expired', errorCode: 'SHARE_EXPIRED', mode: 'receive' }
      );
      assert.deepEqual(
        resolveInactiveShareMeta({
          mode: 'send',
          exhausted: true,
          singleUse: true,
        }),
        { status: 'exhausted', errorCode: 'SHARE_DOWNLOAD_EXHAUSTED_SINGLE_USE', mode: 'send' }
      );
      assert.deepEqual(
        resolveInactiveShareMeta({
          mode: 'send',
          exhausted: true,
          singleUse: false,
        }),
        { status: 'exhausted', errorCode: 'SHARE_DOWNLOAD_EXHAUSTED_LIMIT', mode: 'send' }
      );
      assert.deepEqual(
        resolveInactiveShareMeta({
          mode: 'receive',
          exhausted: true,
          singleUse: true,
        }),
        { status: 'exhausted', errorCode: 'SHARE_UPLOAD_EXHAUSTED_SINGLE_USE', mode: 'receive' }
      );
      assert.deepEqual(
        resolveInactiveShareMeta({
          mode: 'receive',
          exhausted: true,
          singleUse: false,
        }),
        { status: 'exhausted', errorCode: 'SHARE_UPLOAD_EXHAUSTED_LIMIT', mode: 'receive' }
      );
    });
  });
});
