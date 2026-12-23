import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  filterPendingShareRequests,
  collectPendingShareRequests,
  countPendingShareRequests,
  formatShareRequestActionText,
  formatShareRequestAnnouncement,
  type ShareLinkRecord,
  type PendingShareRequest,
} from '../src/utils/shareApprovalQueue.ts';

function makeRequest(overrides: Partial<PendingShareRequest> = {}): PendingShareRequest {
  return {
    id: 'req-1',
    deviceLabel: 'Pixel 8',
    action: 'download',
    itemIndex: null,
    summary: 'Download request',
    status: 'pending',
    createdAt: 1000,
    expiresAt: 10_000,
    ...overrides,
  };
}

function makeLink(overrides: Partial<ShareLinkRecord> = {}): ShareLinkRecord {
  return {
    id: 'link-1',
    token: 'tok-1',
    sharePath: '/s/tok-1',
    mode: 'send',
    path: 'Q4-Report.pdf',
    items: [],
    isBundle: false,
    dropFolder: null,
    name: 'Q4-Report.pdf',
    isDirectory: false,
    size: 1024,
    fileCount: null,
    createdAt: 500,
    expiresAt: 20_000,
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

describe('Share approval queue helpers', () => {
  it('collects pending requests across active send and receive links sorted oldest-first', () => {
    const reqNewer = makeRequest({
      id: 'req-newer',
      deviceLabel: 'iPhone 15',
      action: 'upload',
      summary: '2 files (14.2 MB)',
      createdAt: 3000,
      expiresAt: 15_000,
    });
    const reqOlder = makeRequest({
      id: 'req-older',
      deviceLabel: 'Pixel 8',
      action: 'download',
      createdAt: 2000,
      expiresAt: 15_000,
    });

    const links = [
      makeLink({
        id: 'receive-link',
        mode: 'receive',
        name: 'Guest Dropbox',
        uploadCount: 1,
        pendingRequests: [reqNewer],
      }),
      makeLink({
        id: 'send-link',
        mode: 'send',
        name: 'Q4-Report.pdf',
        downloadCount: 2,
        pendingRequests: [reqOlder],
      }),
    ];

    const queue = collectPendingShareRequests(links, 5000);
    assert.equal(queue.length, 2);
    assert.equal(queue[0].request.id, 'req-older');
    assert.equal(queue[0].link.id, 'send-link');
    assert.equal(queue[1].request.id, 'req-newer');
    assert.equal(queue[1].link.id, 'receive-link');
    assert.equal(countPendingShareRequests(links, 5000), 2);
  });

  it('filters out revoked links, expired links, expired requests, and non-pending requests', () => {
    const links = [
      makeLink({
        id: 'revoked-link',
        revoked: true,
        pendingRequests: [makeRequest({ id: 'r-revoked', expiresAt: 15_000 })],
      }),
      makeLink({
        id: 'expired-link',
        expiresAt: 4000,
        pendingRequests: [makeRequest({ id: 'r-expired-link', expiresAt: 15_000 })],
      }),
      makeLink({
        id: 'active-link',
        expiresAt: 20_000,
        pendingRequests: [
          makeRequest({ id: 'r-expired-req', expiresAt: 4000 }),
          makeRequest({ id: 'r-approved', status: 'approved', expiresAt: 15_000 }),
          makeRequest({ id: 'r-valid', status: 'pending', expiresAt: 15_000 }),
        ],
      }),
    ];

    const queue = collectPendingShareRequests(links, 5000);
    assert.equal(queue.length, 1);
    assert.equal(queue[0].request.id, 'r-valid');
    assert.equal(countPendingShareRequests(links, 5000), 1);
  });

  it('excludes requests for a link whose ShareLinkModal is currently open', () => {
    const links = [
      makeLink({
        id: 'link-a',
        name: 'Report.pdf',
        pendingRequests: [makeRequest({ id: 'req-a', createdAt: 1000 })],
      }),
      makeLink({
        id: 'link-b',
        mode: 'receive',
        name: 'Guest Dropbox',
        pendingRequests: [makeRequest({ id: 'req-b', action: 'upload', createdAt: 2000 })],
      }),
    ];

    const visible = collectPendingShareRequests(links, 5000, 'link-a');
    assert.equal(visible.length, 1);
    assert.equal(visible[0].link.id, 'link-b');
    assert.equal(visible[0].request.id, 'req-b');
    assert.equal(countPendingShareRequests(links, 5000), 2);
  });

  it('formats banner action text and assertive announcements for download and upload requests', () => {
    const downloadEntry = {
      link: makeLink({ name: 'Q4-Report.pdf' }),
      request: makeRequest({ deviceLabel: 'Pixel 8', action: 'download' }),
    };
    assert.equal(formatShareRequestActionText(downloadEntry), 'requested to download Q4-Report.pdf');
    assert.equal(
      formatShareRequestAnnouncement(downloadEntry),
      'Share request from Pixel 8: requested to download Q4-Report.pdf. Use Accept or Decline in the share request banner.'
    );

    const uploadWithSummary = {
      link: makeLink({ mode: 'receive', name: 'Guest Dropbox' }),
      request: makeRequest({
        deviceLabel: 'iPhone 15',
        action: 'upload',
        summary: '2 files (14.2 MB)',
      }),
    };
    assert.equal(
      formatShareRequestActionText(uploadWithSummary),
      'requested to upload (2 files (14.2 MB)) to Guest Dropbox'
    );

    const uploadGeneric = {
      link: makeLink({ mode: 'receive', name: 'Guest Dropbox' }),
      request: makeRequest({
        deviceLabel: 'iPhone 15',
        action: 'upload',
        summary: 'Upload request',
      }),
    };
    assert.equal(formatShareRequestActionText(uploadGeneric), 'requested to upload to Guest Dropbox');
  });

  it('filters a single link pendingRequests list by status and expiration', () => {
    const requests = [
      makeRequest({ id: 'req-pending', status: 'pending', expiresAt: 15_000 }),
      makeRequest({ id: 'req-no-status', status: '', expiresAt: 15_000 }),
      makeRequest({ id: 'req-expired', status: 'pending', expiresAt: 5000 }),
      makeRequest({ id: 'req-declined', status: 'declined', expiresAt: 15_000 }),
    ];

    const filtered = filterPendingShareRequests(requests, 5000);
    assert.deepEqual(
      filtered.map((item) => item.id),
      ['req-pending', 'req-no-status']
    );
    assert.deepEqual(filterPendingShareRequests(undefined, 5000), []);
    assert.deepEqual(filterPendingShareRequests(null, 5000), []);
  });
});
