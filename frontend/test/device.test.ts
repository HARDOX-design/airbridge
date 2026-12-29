import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  appendAuthQueryParams,
  getDeviceName,
  getOfficePin,
  MAX_DEVICE_NAME_LENGTH,
  setDeviceName,
  setDownloadToken,
  setOfficePinSession,
} from '../src/utils/device.ts';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('appendAuthQueryParams', () => {
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');

  function setGlobalStorage(name: 'localStorage' | 'sessionStorage', value: unknown) {
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
  }

  beforeEach(() => {
    const ls = createMemoryStorage();
    const ss = createMemoryStorage();
    ls.setItem('airbridge_device_id', 'dev_test123');
    setGlobalStorage('localStorage', ls);
    setGlobalStorage('sessionStorage', ss);
    setDownloadToken('');
    setOfficePinSession('');
  });

  afterEach(() => {
    setDownloadToken('');
    setOfficePinSession('');
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
    if (originalSessionStorage) {
      Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage);
    } else {
      delete (globalThis as Record<string, unknown>).sessionStorage;
    }
  });

  it('appends dlToken and deviceId to a bare URL with ?', () => {
    setDownloadToken('tok_abc123');
    assert.equal(
      appendAuthQueryParams('http://localhost:5050/api/files/photo.png'),
      'http://localhost:5050/api/files/photo.png?dlToken=tok_abc123&deviceId=dev_test123'
    );
  });

  it('appends only deviceId when no download token is cached', () => {
    assert.equal(
      appendAuthQueryParams('/api/files-raw/video.mp4'),
      '/api/files-raw/video.mp4?deviceId=dev_test123'
    );
  });

  it('appends with & when URL already has query parameters', () => {
    setDownloadToken('tok_xyz');
    assert.equal(
      appendAuthQueryParams('http://localhost:5050/api/files/doc.pdf?download=1'),
      'http://localhost:5050/api/files/doc.pdf?download=1&dlToken=tok_xyz&deviceId=dev_test123'
    );
  });

  it('skips dlToken or deviceId when already present in the query string', () => {
    setDownloadToken('tok_new');
    assert.equal(
      appendAuthQueryParams('http://localhost:5050/api/files/doc.pdf?dlToken=tok_existing'),
      'http://localhost:5050/api/files/doc.pdf?dlToken=tok_existing&deviceId=dev_test123'
    );
    assert.equal(
      appendAuthQueryParams('http://localhost:5050/api/files/doc.pdf?deviceId=dev_existing'),
      'http://localhost:5050/api/files/doc.pdf?deviceId=dev_existing&dlToken=tok_new'
    );
    assert.equal(
      appendAuthQueryParams('http://localhost:5050/api/files/doc.pdf?dlToken=tok_existing&deviceId=dev_existing'),
      'http://localhost:5050/api/files/doc.pdf?dlToken=tok_existing&deviceId=dev_existing'
    );
  });

  it('does not confuse similar query parameter names with deviceId or dlToken', () => {
    setDownloadToken('tok_real');
    assert.equal(
      appendAuthQueryParams('/api/files/doc.pdf?mydeviceId=other&olddlToken=stale'),
      '/api/files/doc.pdf?mydeviceId=other&olddlToken=stale&dlToken=tok_real&deviceId=dev_test123'
    );
  });

  it('preserves hash fragments when appending query parameters', () => {
    setDownloadToken('tok_hash');
    assert.equal(
      appendAuthQueryParams('/api/files-raw/manual.pdf#page=3'),
      '/api/files-raw/manual.pdf?dlToken=tok_hash&deviceId=dev_test123#page=3'
    );
  });

  it('URL-encodes special characters in dlToken and deviceId', () => {
    globalThis.localStorage.setItem('airbridge_device_id', 'dev id+1&2=3');
    setDownloadToken('tok+a/b=c&d');
    assert.equal(
      appendAuthQueryParams('/api/files/report.txt'),
      '/api/files/report.txt?dlToken=tok%2Ba%2Fb%3Dc%26d&deviceId=dev%20id%2B1%262%3D3'
    );
  });

  it('keeps fallback deviceId and dlToken when localStorage throws', () => {
    setDownloadToken('tok_safe');
    setGlobalStorage('localStorage', {
      getItem() {
        throw new Error('SecurityError: storage blocked');
      },
      setItem() {
        throw new Error('SecurityError: storage blocked');
      },
      removeItem() {
        throw new Error('SecurityError: storage blocked');
      },
    });

    const result = appendAuthQueryParams('/api/files-raw/image.jpg');
    assert.match(result, /^\/api\/files-raw\/image\.jpg\?dlToken=tok_safe&deviceId=dev_[a-z0-9]+$/);
  });
});

describe('getOfficePin', () => {
  const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');

  afterEach(() => {
    setOfficePinSession('');
    if (originalSessionStorage) {
      Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage);
    } else {
      delete (globalThis as Record<string, unknown>).sessionStorage;
    }
  });

  it('returns empty string safely when sessionStorage throws', () => {
    setOfficePinSession('');
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: {
        getItem() {
          throw new Error('SecurityError');
        },
        setItem() {
          throw new Error('SecurityError');
        },
        removeItem() {
          throw new Error('SecurityError');
        },
      },
      configurable: true,
      writable: true,
    });
    assert.equal(getOfficePin(), '');
  });

  it('returns session PIN set via setOfficePinSession', () => {
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    setOfficePinSession(' 4829 ');
    assert.equal(getOfficePin(), '4829');
  });
});

describe('getDeviceName and setDeviceName', () => {
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  function setGlobal(name: 'localStorage' | 'navigator', value: unknown) {
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
  }

  beforeEach(() => {
    const ls = createMemoryStorage();
    ls.setItem('airbridge_device_id', 'dev_abc987xy12');
    setGlobal('localStorage', ls);
    setGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });
    setDeviceName('');
  });

  afterEach(() => {
    setDeviceName('');
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  it('returns a distinctive <OS>-<shortTag> default alias derived from getDeviceId()', () => {
    assert.equal(getDeviceName(), 'MacBook-XY12');

    setGlobal('navigator', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' });
    assert.equal(getDeviceName(), 'iPhone-XY12');

    setGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' });
    assert.equal(getDeviceName(), 'Android Device-XY12');

    setGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
    assert.equal(getDeviceName(), 'Windows PC-XY12');

    setGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64)' });
    assert.equal(getDeviceName(), 'Linux Device-XY12');

    setGlobal('navigator', { userAgent: 'CustomAgent/1.0' });
    assert.equal(getDeviceName(), 'Colleague Device-XY12');
  });

  it('preserves an existing saved device name in localStorage', () => {
    globalThis.localStorage.setItem('airbridge_device_name', 'Studio Mac');
    assert.equal(getDeviceName(), 'Studio Mac');
  });

  it('trims, caps at 64 characters, and persists names via setDeviceName()', () => {
    const saved = setDeviceName('   Alice Laptop   ');
    assert.equal(saved, 'Alice Laptop');
    assert.equal(globalThis.localStorage.getItem('airbridge_device_name'), 'Alice Laptop');
    assert.equal(getDeviceName(), 'Alice Laptop');

    const longName = `  ${'A'.repeat(80)}  `;
    const capped = setDeviceName(longName);
    assert.equal(capped.length, MAX_DEVICE_NAME_LENGTH);
    assert.equal(capped, 'A'.repeat(64));
    assert.equal(globalThis.localStorage.getItem('airbridge_device_name'), 'A'.repeat(64));
  });

  it('falls back to distinctive default instead of saving an empty string when cleared', () => {
    setDeviceName('Desk Mac');
    assert.equal(globalThis.localStorage.getItem('airbridge_device_name'), 'Desk Mac');

    const resolved = setDeviceName('   ');
    assert.equal(resolved, 'MacBook-XY12');
    assert.equal(globalThis.localStorage.getItem('airbridge_device_name'), null);
    assert.equal(getDeviceName(), 'MacBook-XY12');
  });

  it('keeps the chosen name in an in-memory fallback when localStorage throws', () => {
    setGlobal('localStorage', {
      getItem() {
        throw new Error('SecurityError: storage blocked');
      },
      setItem() {
        throw new Error('SecurityError: storage blocked');
      },
      removeItem() {
        throw new Error('SecurityError: storage blocked');
      },
    });

    const initialDefault = getDeviceName();
    assert.match(initialDefault, /^MacBook-[A-Z0-9]{4}$/);

    const saved = setDeviceName('  Conf Room Display  ');
    assert.equal(saved, 'Conf Room Display');
    assert.equal(getDeviceName(), 'Conf Room Display');

    const cleared = setDeviceName('');
    assert.equal(cleared, initialDefault);
    assert.equal(getDeviceName(), initialDefault);
  });
});
