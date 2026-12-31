import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { buildShareEndpointUrl } from '../src/utils/shareUrlHelpers.ts';

describe('buildShareEndpointUrl', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

  beforeEach(() => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: {
          origin: 'http://192.168.1.42:5050',
        },
      },
    });
  });

  afterEach(() => {
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
  });

  it('builds bare URLs for download, encrypted-header, preview, and entries endpoints without query params', () => {
    assert.equal(
      buildShareEndpointUrl('tok-abc', 'download'),
      'http://192.168.1.42:5050/api/share/tok-abc/download'
    );
    assert.equal(
      buildShareEndpointUrl('tok-abc', 'encrypted-header'),
      'http://192.168.1.42:5050/api/share/tok-abc/encrypted-header'
    );
    assert.equal(
      buildShareEndpointUrl('tok-abc', 'preview'),
      'http://192.168.1.42:5050/api/share/tok-abc/preview'
    );
    assert.equal(
      buildShareEndpointUrl('tok-abc', 'entries'),
      'http://192.168.1.42:5050/api/share/tok-abc/entries'
    );
  });

  it('encodes special characters in the share token', () => {
    assert.equal(
      buildShareEndpointUrl('tok/with spaces?and#hash%1', 'download'),
      'http://192.168.1.42:5050/api/share/tok%2Fwith%20spaces%3Fand%23hash%251/download'
    );
  });

  it('attaches access, approval, item, and path query parameters in consistent order', () => {
    assert.equal(
      buildShareEndpointUrl('tok-abc', 'download', {
        accessToken: 'acc-1',
        approvalToken: 'app-2',
        itemIndex: 3,
        subPath: 'docs/report final.pdf',
      }),
      'http://192.168.1.42:5050/api/share/tok-abc/download?access=acc-1&approval=app-2&item=3&path=docs%2Freport+final.pdf'
    );

    assert.equal(
      buildShareEndpointUrl('tok-abc', 'encrypted-header', {
        accessToken: 'acc-1',
        approvalToken: 'app-2',
        itemIndex: 0,
        subPath: 'vault/secret.txt.abenc',
      }),
      'http://192.168.1.42:5050/api/share/tok-abc/encrypted-header?access=acc-1&approval=app-2&item=0&path=vault%2Fsecret.txt.abenc'
    );

    assert.equal(
      buildShareEndpointUrl('tok-abc', 'preview', {
        accessToken: 'acc-1',
        itemIndex: 0,
        subPath: 'photos/beach.png',
      }),
      'http://192.168.1.42:5050/api/share/tok-abc/preview?access=acc-1&item=0&path=photos%2Fbeach.png'
    );

    assert.equal(
      buildShareEndpointUrl('tok-abc', 'entries', {
        accessToken: 'acc-1',
        itemIndex: 1,
        subPath: 'nested/sub',
      }),
      'http://192.168.1.42:5050/api/share/tok-abc/entries?access=acc-1&item=1&path=nested%2Fsub'
    );
  });

  it('omits empty access/approval tokens, null/undefined itemIndex, and empty subPath', () => {
    assert.equal(
      buildShareEndpointUrl('tok-abc', 'download', {
        accessToken: '',
        approvalToken: '',
        itemIndex: null,
        subPath: '',
      }),
      'http://192.168.1.42:5050/api/share/tok-abc/download'
    );

    assert.equal(
      buildShareEndpointUrl('tok-abc', 'entries', {
        accessToken: '',
        itemIndex: undefined,
        subPath: null,
      }),
      'http://192.168.1.42:5050/api/share/tok-abc/entries'
    );
  });

  it('resolves against the current server origin', () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: {
          origin: 'https://share.local:5443',
        },
      },
    });

    assert.equal(
      buildShareEndpointUrl('tok-tls', 'encrypted-header', { itemIndex: 2 }),
      'https://share.local:5443/api/share/tok-tls/encrypted-header?item=2'
    );
  });
});
