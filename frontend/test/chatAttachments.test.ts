import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_COMPOSER_LINES,
  buildChatAttachmentPaths,
  computeComposerTextareaHeight,
  isImageChatAttachment,
  sanitizeChatAttachments,
} from '../src/utils/chatAttachments.ts';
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
});
