const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { StateStore, normalizeTargetedFileKey } = require('../lib/stateStore');

describe('State Persistence & Atomic Concurrency', () => {
  it('serializes concurrent state writes without corruption', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-state-test-'));
    const store = new StateStore({ appDataDir: tempDir });

    const concurrentPromises = [];
    for (let i = 0; i < 25; i++) {
      store.getState().chatHistory.push({
        id: `msg_${i}`,
        text: `Message ${i}`,
        timestamp: Date.now() + i,
      });
      concurrentPromises.push(store.save());
    }

    await Promise.all(concurrentPromises);

    const savedRaw = fs.readFileSync(store.stateFilePath, 'utf8');
    const parsed = JSON.parse(savedRaw);
    assert.equal(parsed.chatHistory.length, 25);
    assert.equal(parsed.chatHistory[24].id, 'msg_24');

    // Clean up
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('migrates legacy state file from uploads directory', async () => {
    const tempAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-appdata-'));
    const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-uploads-'));

    // Create legacy file
    const legacyState = {
      chatHistory: [{ id: 'legacy_1', text: 'Hello from past' }],
      clipboardHistory: [],
      knownDevices: [],
      officeSecurity: { enabled: true, pin: '7788' },
    };
    fs.writeFileSync(path.join(tempUploads, '.airbridge_state.json'), JSON.stringify(legacyState), 'utf8');

    // Init store with legacyUploadsDir
    const store = new StateStore({
      appDataDir: tempAppData,
      legacyUploadsDir: tempUploads,
    });

    const state = store.getState();
    assert.equal(state.officeSecurity.enabled, true);
    assert.equal(state.officeSecurity.pin, '7788');
    assert.equal(state.chatHistory[0].text, 'Hello from past');

    // Legacy file should be migrated
    assert.equal(fs.existsSync(path.join(tempUploads, '.airbridge_state.json')), false);
    assert.equal(fs.existsSync(store.stateFilePath), true);

    fs.rmSync(tempAppData, { recursive: true, force: true });
    fs.rmSync(tempUploads, { recursive: true, force: true });
  });

  it('generates initial 4-digit Room PINs independently of Math.random()', () => {
    const originalRandom = Math.random;
    Math.random = () => 0.1372; // Would deterministically produce '2234' with Math.random
    const tempDirs = [];
    try {
      const pins = [];
      for (let i = 0; i < 20; i++) {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-pin-test-'));
        tempDirs.push(tempDir);
        const store = new StateStore({ appDataDir: tempDir });
        const pin = store.getState().officeSecurity.pin;
        assert.match(pin, /^[1-9]\d{3}$/);
        const numericPin = Number(pin);
        assert.ok(numericPin >= 1000 && numericPin <= 9999);
        pins.push(pin);
      }

      assert.ok(pins.some((p) => p !== '2234'), 'Initial PINs should not be determined by Math.random()');
      assert.ok(new Set(pins).size > 1, 'Initial PINs should vary across new StateStore instances');
    } finally {
      Math.random = originalRandom;
      for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('normalizes targeted file keys and removes child keys on directory removal', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-targeted-key-test-'));
    try {
      assert.equal(normalizeTargetedFileKey('marker.txt'), 'marker.txt');
      assert.equal(normalizeTargetedFileKey('/sub\\nested//marker.txt'), 'sub/nested/marker.txt');
      assert.equal(normalizeTargetedFileKey('./sub/a/../marker.txt'), 'sub/marker.txt');
      assert.equal(normalizeTargetedFileKey('sub/'), 'sub');
      assert.equal(normalizeTargetedFileKey(''), '');
      assert.equal(normalizeTargetedFileKey('..'), '');
      assert.equal(normalizeTargetedFileKey('../outside.txt'), '');

      const store = new StateStore({ appDataDir: tempDir });
      store.setTargetedFile('marker.txt', { recipientIds: ['dev_a'] });
      store.setTargetedFile('/sub\\marker.txt', { recipientIds: ['dev_b'] });
      store.setTargetedFile('sub/deep/item.txt', { recipientIds: ['dev_b'] });
      store.setTargetedFile('sub2/marker.txt', { recipientIds: ['dev_c'] });

      assert.deepEqual(store.getTargetedFile('marker.txt')?.recipientIds, ['dev_a']);
      assert.deepEqual(store.getTargetedFile('sub/marker.txt')?.recipientIds, ['dev_b']);
      assert.deepEqual(store.getTargetedFile('/sub//marker.txt')?.recipientIds, ['dev_b']);

      await store.save();

      // Reloading from disk preserves normalized keys
      const reloaded = new StateStore({ appDataDir: tempDir });
      assert.deepEqual(reloaded.getTargetedFile('sub/marker.txt')?.recipientIds, ['dev_b']);

      // Removing folder 'sub' clears 'sub/*' without touching root 'marker.txt' or sibling 'sub2/marker.txt'
      assert.equal(reloaded.removeTargetedFile('/sub/'), true);
      assert.equal(reloaded.getTargetedFile('sub/marker.txt'), null);
      assert.equal(reloaded.getTargetedFile('sub/deep/item.txt'), null);
      assert.deepEqual(reloaded.getTargetedFile('marker.txt')?.recipientIds, ['dev_a']);
      assert.deepEqual(reloaded.getTargetedFile('sub2/marker.txt')?.recipientIds, ['dev_c']);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
