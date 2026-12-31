import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EMPTY_CHANNEL_DRAFT,
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_COMPOSER_LINES,
  buildChatAttachmentPaths,
  collectInFlightStagedFileIds,
  computeComposerTextareaHeight,
  hasChannelDraftContent,
  isImageChatAttachment,
  partitionStagedAttachmentLimit,
  reconcileChannelDraftAfterUpload,
  sanitizeChatAttachments,
  type ChannelChatDraft,
  type ChatAttachmentUploadProgress,
} from '../src/utils/chatAttachments.ts';
import {
  uploadChatAttachmentsWithPreflight,
  type ChatUploadXhrLike,
} from '../src/utils/chatAttachmentUpload.ts';
import { sanitizeChatMessages } from '../src/utils/historyStore.ts';

describe('chatAttachments utilities', () => {
  it('sanitizes valid attachments, reconstructs canonical paths, and rejects traversal or hidden files', () => {
    const cleaned = sanitizeChatAttachments([
      {
        name: 'Q4-Design-Specs.pdf',
        relativePath: 'Q4-Design-Specs.pdf',
        path: 'javascript:alert(1)',
        size: 2457600,
        mimetype: 'application/pdf',
        uploadedAt: 1700000000000,
      },
      {
        name: 'checkout flow.png',
        relativePath: 'screens/checkout flow.png',
        path: '/evil/path',
        size: 430080,
        mimetype: 'image/png',
      },
      { name: 'passwd', relativePath: '../etc/passwd', path: '/api/files/passwd', size: 12 },
      { name: '.env', relativePath: '.env', path: '/api/files/.env', size: 12 },
      { name: 'config', relativePath: '.git/config', path: '/api/files/config', size: 12 },
      null,
      {},
    ]);

    assert.equal(cleaned.length, 2);
    assert.deepEqual(cleaned[0], {
      name: 'Q4-Design-Specs.pdf',
      relativePath: 'Q4-Design-Specs.pdf',
      path: '/api/files/Q4-Design-Specs.pdf',
      size: 2457600,
      mimetype: 'application/pdf',
      uploadedAt: 1700000000000,
    });
    assert.equal(cleaned[1].path, '/api/files/screens/checkout%20flow.png');
    assert.equal(cleaned[1].relativePath, 'screens/checkout flow.png');
  });

  it('caps sanitized attachments at MAX_CHAT_ATTACHMENTS', () => {
    const input = Array.from({ length: MAX_CHAT_ATTACHMENTS + 5 }, (_, i) => ({
      name: `file-${i}.txt`,
      relativePath: `file-${i}.txt`,
      path: `/api/files/file-${i}.txt`,
      size: 100 + i,
    }));
    const cleaned = sanitizeChatAttachments(input);
    assert.equal(cleaned.length, MAX_CHAT_ATTACHMENTS);
  });

  it('classifies raster images as inline images and excludes SVG and documents', () => {
    assert.equal(isImageChatAttachment({ name: 'shot.png', mimetype: 'image/png' }), true);
    assert.equal(isImageChatAttachment({ name: 'photo.JPG' }), true);
    assert.equal(isImageChatAttachment({ name: 'diagram.webp', mimetype: 'image/webp' }), true);
    assert.equal(isImageChatAttachment({ name: 'vector.svg', mimetype: 'image/svg+xml' }), false);
    assert.equal(isImageChatAttachment({ name: 'Q4-Design-Specs.pdf', mimetype: 'application/pdf' }), false);
  });

  it('builds canonical thumbnail, raw preview, and download paths', () => {
    const paths = buildChatAttachmentPaths({
      name: 'my shot.png',
      relativePath: 'my shot.png',
      path: '/api/files/my%20shot.png',
      size: 420000,
      uploadedAt: 123456,
    });
    assert.equal(paths.downloadPath, '/api/files/my%20shot.png');
    assert.equal(paths.rawPreviewPath, '/api/files-raw/my%20shot.png');
    assert.equal(paths.thumbnailPath, '/api/thumbnails/my%20shot.png?w=480&v=123456');
  });

  it('clamps composer textarea height at 5 lines before enabling internal scroll', () => {
    const oneLine = computeComposerTextareaHeight(40, 20, 20, MAX_CHAT_COMPOSER_LINES);
    assert.deepEqual(oneLine, { height: 40, shouldScroll: false });

    const threeLines = computeComposerTextareaHeight(80, 20, 20, MAX_CHAT_COMPOSER_LINES);
    assert.deepEqual(threeLines, { height: 80, shouldScroll: false });

    const eightLines = computeComposerTextareaHeight(180, 20, 20, MAX_CHAT_COMPOSER_LINES);
    assert.deepEqual(eightLines, { height: 120, shouldScroll: true });
  });

  it('preserves sanitized attachments across historyStore.sanitizeChatMessages hydration', () => {
    const hydrated = sanitizeChatMessages([
      {
        id: 'msg_1',
        text: 'Line 1\nLine 2',
        from: 'MacBook',
        fromId: 'dev_1',
        targetId: 'dev_2',
        targetName: 'iPhone 15 Pro',
        timestamp: 1000,
        attachments: [
          {
            name: 'checkout-flow.png',
            relativePath: 'checkout-flow.png',
            path: '/api/files/checkout-flow.png',
            size: 420000,
            mimetype: 'image/png',
          },
          {
            name: '.env',
            relativePath: '.env',
            path: '/api/files/.env',
            size: 10,
          },
        ],
      },
    ]);

    assert.equal(hydrated.length, 1);
    assert.equal(hydrated[0].text, 'Line 1\nLine 2');
    assert.equal(hydrated[0].attachments?.length, 1);
    assert.equal(hydrated[0].attachments?.[0].name, 'checkout-flow.png');
  });

  it('detects per-channel draft content from text, staged files, or pending uploaded attachments', () => {
    assert.equal(hasChannelDraftContent(undefined), false);
    assert.equal(hasChannelDraftContent(EMPTY_CHANNEL_DRAFT), false);
    assert.equal(
      hasChannelDraftContent({ text: '   \n  ', stagedFiles: [], pendingUploadedAttachments: [] }),
      false
    );
    assert.equal(
      hasChannelDraftContent({ text: 'Hello', stagedFiles: [], pendingUploadedAttachments: [] }),
      true
    );
    assert.equal(
      hasChannelDraftContent({
        text: '',
        stagedFiles: [
          {
            id: 's1',
            file: new File(['abc'], 'note.txt', { type: 'text/plain' }),
            isImage: false,
          },
        ],
        pendingUploadedAttachments: [],
      }),
      true
    );
    assert.equal(
      hasChannelDraftContent({
        text: '',
        stagedFiles: [],
        pendingUploadedAttachments: [
          {
            name: 'note.txt',
            relativePath: 'note.txt',
            path: '/api/files/note.txt',
            size: 3,
          },
        ],
      }),
      true
    );
  });

  it('partitions staged attachment counts cleanly against MAX_CHAT_ATTACHMENTS', () => {
    assert.deepEqual(partitionStagedAttachmentLimit(0, 25), { acceptedCount: 20, skippedCount: 5 });
    assert.deepEqual(partitionStagedAttachmentLimit(15, 10), { acceptedCount: 5, skippedCount: 5 });
    assert.deepEqual(partitionStagedAttachmentLimit(20, 3), { acceptedCount: 0, skippedCount: 3 });
    assert.deepEqual(partitionStagedAttachmentLimit(2, 4), { acceptedCount: 4, skippedCount: 0 });
  });

  it('runs /api/upload-preflight, forwards transferToken, streams XHR progress, and returns sanitized attachments', async () => {
    const fileA = new File(['a'.repeat(1000)], 'diagram.png', { type: 'image/png' });
    const fileB = new File(['b'.repeat(2000)], 'demo.mp4', { type: 'video/mp4' });
    const fetchCalls: Array<{ url: string; method?: string; body?: string }> = [];
    const xhrHeaders: Record<string, string> = {};
    const progressEvents: ChatAttachmentUploadProgress[] = [];

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      fetchCalls.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined });
      return new Response(JSON.stringify({ status: 'approved', transferToken: 'tok-123' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const createMockXhr = (): ChatUploadXhrLike => {
      const xhr: ChatUploadXhrLike = {
        upload: { onprogress: null },
        onload: null,
        onabort: null,
        onerror: null,
        ontimeout: null,
        status: 200,
        responseText: JSON.stringify({
          files: [
            { name: 'diagram.png', relativePath: 'diagram.png', path: '/api/files/diagram.png', size: 1000, mimetype: 'image/png' },
            { name: 'demo.mp4', relativePath: 'demo.mp4', path: '/api/files/demo.mp4', size: 2000, mimetype: 'video/mp4' },
          ],
        }),
        open() {},
        setRequestHeader(name, value) {
          xhrHeaders[name] = value;
        },
        send() {
          queueMicrotask(() => {
            xhr.upload.onprogress?.({ lengthComputable: true, loaded: 1500, total: 3000 });
            xhr.onload?.();
          });
        },
        abort() {
          xhr.onabort?.();
        },
      };
      return xhr;
    };

    const result = await uploadChatAttachmentsWithPreflight({
      items: [
        { file: fileA, relativePath: 'diagram.png' },
        { file: fileB, relativePath: 'demo.mp4' },
      ],
      sender: 'MacBook Pro',
      recipients: ['peer-1'],
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      uploadUrl: '/api/upload',
      getAuthHeaders: (extra) => ({ 'X-Airbridge-Host-Token': 'secret', ...(extra ?? {}) }),
      onProgress: (progress) => progressEvents.push(progress),
      fetchImpl: mockFetch,
      createXhr: createMockXhr,
    });

    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/upload-preflight');
    assert.equal(xhrHeaders['X-Airbridge-Host-Token'], 'secret');
    assert.equal(xhrHeaders['X-Airbridge-Preflight-Token'], 'tok-123');
    assert.equal(result.status, 'uploaded');
    if (result.status === 'uploaded') {
      assert.equal(result.attachments.length, 2);
      assert.equal(result.attachments[0].name, 'diagram.png');
    }
    assert.ok(progressEvents.some((p) => p.phase === 'preflight'));
    assert.ok(progressEvents.some((p) => p.phase === 'uploading' && p.percent === 50 && p.loadedBytes === 1500));
    assert.ok(progressEvents.some((p) => p.phase === 'uploading' && p.percent === 100));
  });

  it('stops before XHR when preflight rejects due to disk space or host denial', async () => {
    let xhrCreated = false;
    const mockFetch = (async () =>
      new Response(JSON.stringify({ error: 'Insufficient disk space on host storage', errorCode: 'PREFLIGHT_LOW_DISK' }), {
        status: 507,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const result = await uploadChatAttachmentsWithPreflight({
      items: [{ file: new File(['hello'], 'big.bin'), relativePath: 'big.bin' }],
      sender: 'iPhone',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      uploadUrl: '/api/upload',
      getAuthHeaders: (extra) => extra ?? {},
      fetchImpl: mockFetch,
      createXhr: () => {
        xhrCreated = true;
        throw new Error('XHR should not be opened after failed preflight');
      },
    });

    assert.equal(xhrCreated, false);
    assert.equal(result.status, 'failed');
    if (result.status === 'failed') {
      assert.match(result.error, /Insufficient disk space/);
    }
  });

  it('aborts an active XHR upload cleanly when AbortSignal fires', async () => {
    const controller = new AbortController();
    let xhrAborted = false;

    const mockFetch = (async () =>
      new Response(JSON.stringify({ status: 'approved' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const createMockXhr = (): ChatUploadXhrLike => {
      const xhr: ChatUploadXhrLike = {
        upload: { onprogress: null },
        onload: null,
        onabort: null,
        onerror: null,
        ontimeout: null,
        status: 0,
        responseText: '',
        open() {},
        setRequestHeader() {},
        send() {
          queueMicrotask(() => {
            xhr.upload.onprogress?.({ lengthComputable: true, loaded: 500, total: 1000 });
            controller.abort();
          });
        },
        abort() {
          xhrAborted = true;
          xhr.onabort?.();
        },
      };
      return xhr;
    };

    const result = await uploadChatAttachmentsWithPreflight({
      items: [{ file: new File(['x'.repeat(1000)], 'video.mp4'), relativePath: 'video.mp4' }],
      sender: 'MacBook Pro',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      uploadUrl: '/api/upload',
      getAuthHeaders: (extra) => extra ?? {},
      signal: controller.signal,
      fetchImpl: mockFetch,
      createXhr: createMockXhr,
    });

    assert.equal(xhrAborted, true);
    assert.deepEqual(result, { status: 'cancelled' });
  });

  it('appends mtimes aligned with activeItems before files parts and passes null for invalid lastModified', async () => {
    const validMtimeA = 1652872953000;
    const validMtimeC = 1610165106000;
    const fileA = new File(['alpha'], 'a.png', { type: 'image/png', lastModified: validMtimeA });
    const fileSkipped = new File(['skip'], 'skipped.png', { type: 'image/png', lastModified: 1700000000000 });
    const fileBad = new File(['bad'], 'bad.txt', { type: 'text/plain' });
    Object.defineProperty(fileBad, 'lastModified', { value: -100, configurable: true });
    const fileNaN = new File(['nan'], 'nan.txt', { type: 'text/plain' });
    Object.defineProperty(fileNaN, 'lastModified', { value: Number.NaN, configurable: true });
    const fileC = new File(['gamma'], 'c.pdf', { type: 'application/pdf', lastModified: validMtimeC });

    let capturedFormData: FormData | null = null;

    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/status')) {
        return new Response(
          JSON.stringify({
            status: 'approved',
            conflictActions: { 'skipped.png': 'skip' },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response(
        JSON.stringify({
          status: 'pending',
          sessionId: 'sess-mtime',
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }) as typeof fetch;

    const createMockXhr = (): ChatUploadXhrLike => {
      const xhr: ChatUploadXhrLike = {
        upload: { onprogress: null },
        onload: null,
        onabort: null,
        onerror: null,
        ontimeout: null,
        status: 200,
        responseText: JSON.stringify({
          files: [
            { name: 'a.png', relativePath: 'a.png', path: '/api/files/a.png', size: 5 },
            { name: 'bad.txt', relativePath: 'bad.txt', path: '/api/files/bad.txt', size: 3 },
            { name: 'nan.txt', relativePath: 'nan.txt', path: '/api/files/nan.txt', size: 3 },
            { name: 'c.pdf', relativePath: 'c.pdf', path: '/api/files/c.pdf', size: 5 },
          ],
        }),
        open() {},
        setRequestHeader() {},
        send(body) {
          capturedFormData = body instanceof FormData ? body : null;
          queueMicrotask(() => {
            xhr.onload?.();
          });
        },
        abort() {
          xhr.onabort?.();
        },
      };
      return xhr;
    };

    const result = await uploadChatAttachmentsWithPreflight({
      items: [
        { file: fileA, relativePath: 'a.png' },
        { file: fileSkipped, relativePath: 'skipped.png' },
        { file: fileBad, relativePath: 'bad.txt' },
        { file: fileNaN, relativePath: 'nan.txt' },
        { file: fileC, relativePath: 'c.pdf' },
      ],
      sender: 'MacBook Pro',
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}/status?waitMs=5000`,
      uploadUrl: '/api/upload',
      getAuthHeaders: (extra) => extra ?? {},
      fetchImpl: mockFetch,
      createXhr: createMockXhr,
    });

    assert.equal(result.status, 'uploaded');
    assert.ok(capturedFormData, 'FormData should be sent via XHR');
    const keys = Array.from((capturedFormData as FormData).keys());
    const mtimesIdx = keys.indexOf('mtimes');
    const firstFileIdx = keys.indexOf('files');
    assert.ok(mtimesIdx >= 0, 'mtimes field must be present');
    assert.ok(firstFileIdx > mtimesIdx, 'mtimes must be appended before files parts');

    const paths = JSON.parse(String((capturedFormData as FormData).get('paths') || '[]')) as string[];
    const mtimes = JSON.parse(String((capturedFormData as FormData).get('mtimes') || '[]')) as Array<number | null>;
    assert.deepEqual(paths, ['a.png', 'bad.txt', 'nan.txt', 'c.pdf']);
    assert.deepEqual(mtimes, [validMtimeA, null, null, validMtimeC]);
  });

  it('collects in-flight staged file IDs scoped to the target channel across active and queued batches', () => {
    const ids = collectInFlightStagedFileIds(
      'chan-a',
      { channelId: 'chan-a', stagedFileIds: ['f1', 'f2'] },
      [
        { channelId: 'chan-b', stagedFileIds: ['f3'] },
        { channelId: 'chan-a', stagedFileIds: ['f4'] },
      ]
    );
    assert.deepEqual([...ids].sort(), ['f1', 'f2', 'f4']);

    const chanBIds = collectInFlightStagedFileIds(
      'chan-b',
      { channelId: 'chan-a', stagedFileIds: ['f1'] },
      [{ channelId: 'chan-b', stagedFileIds: ['f3'] }]
    );
    assert.deepEqual([...chanBIds], ['f3']);
  });

  it('reconciles channel draft by file ID on sent upload without wiping newly staged files or edited text', () => {
    const f1 = { id: 'f1', file: new File(['1'], 'first.png'), isImage: true, previewUrl: 'blob:1' };
    const f2 = { id: 'f2', file: new File(['2'], 'second.png'), isImage: true, previewUrl: 'blob:2' };
    const prev: Record<string, ChannelChatDraft> = {
      'chan-a': {
        text: 'typed while uploading',
        stagedFiles: [f1, f2],
        pendingUploadedAttachments: [],
      },
    };

    const result = reconcileChannelDraftAfterUpload(prev, {
      channelId: 'chan-a',
      uploadedStagedFileIds: ['f1'],
      snapshotRawText: 'original caption',
      snapshotPendingAttachments: [],
      uploadedAttachments: [
        { name: 'first.png', relativePath: 'first.png', path: '/api/files/first.png', size: 1 },
      ],
      sent: true,
    });

    assert.deepEqual(result.removedStagedFiles.map((item) => item.id), ['f1']);
    assert.equal(result.drafts['chan-a']?.text, 'typed while uploading');
    assert.deepEqual(result.drafts['chan-a']?.stagedFiles.map((item) => item.id), ['f2']);
  });

  it('clears channel draft entry completely when unchanged text and all staged files finish sending', () => {
    const f1 = { id: 'f1', file: new File(['1'], 'only.txt'), isImage: false };
    const prev: Record<string, ChannelChatDraft> = {
      'chan-a': {
        text: 'caption',
        stagedFiles: [f1],
        pendingUploadedAttachments: [],
      },
    };

    const result = reconcileChannelDraftAfterUpload(prev, {
      channelId: 'chan-a',
      uploadedStagedFileIds: ['f1'],
      snapshotRawText: 'caption',
      snapshotPendingAttachments: [],
      uploadedAttachments: [
        { name: 'only.txt', relativePath: 'only.txt', path: '/api/files/only.txt', size: 1 },
      ],
      sent: true,
    });

    assert.deepEqual(result.removedStagedFiles.map((item) => item.id), ['f1']);
    assert.equal('chan-a' in result.drafts, false);
  });

  it('retains newly staged files and preserves uploaded attachments for recovery when send fails', () => {
    const f1 = { id: 'f1', file: new File(['1'], 'one.txt'), isImage: false };
    const f2 = { id: 'f2', file: new File(['2'], 'two.txt'), isImage: false };
    const existingPending = {
      name: 'prev.txt',
      relativePath: 'prev.txt',
      path: '/api/files/prev.txt',
      size: 4,
    };
    const newlyUploaded = {
      name: 'one.txt',
      relativePath: 'one.txt',
      path: '/api/files/one.txt',
      size: 1,
    };
    const prev: Record<string, ChannelChatDraft> = {
      'chan-a': {
        text: 'caption',
        stagedFiles: [f1, f2],
        pendingUploadedAttachments: [existingPending],
      },
    };

    const result = reconcileChannelDraftAfterUpload(prev, {
      channelId: 'chan-a',
      uploadedStagedFileIds: ['f1'],
      snapshotRawText: 'caption',
      snapshotPendingAttachments: [existingPending],
      uploadedAttachments: [newlyUploaded],
      sent: false,
    });

    assert.deepEqual(result.removedStagedFiles.map((item) => item.id), ['f1']);
    assert.equal(result.drafts['chan-a']?.text, 'caption');
    assert.deepEqual(result.drafts['chan-a']?.stagedFiles.map((item) => item.id), ['f2']);
    assert.deepEqual(result.drafts['chan-a']?.pendingUploadedAttachments, [
      existingPending,
      newlyUploaded,
    ]);
  });
});
