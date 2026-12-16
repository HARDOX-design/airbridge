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

  it('replays uncompacted WAL mutations accurately on restart with 0o600 permissions', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-wal-replay-'));
    try {
      const store = new StateStore({
        appDataDir: tempDir,
        compactDebounceMs: 60000,
        compactMaxWalEntries: 1000,
      });

      // Seed a targeted file in the base snapshot first
      store.setTargetedFile('docs/secret.pdf', {
        recipientIds: ['dev_1'],
        maxDownloads: 3,
        downloadCount: 0,
        expiresAt: null,
      });
      await store.save();

      // Now write mutations strictly through the WAL path (no compaction yet)
      await store.recordChatMessage({ id: 'm1', text: 'First', from: 'Mac', timestamp: 1 });
      await store.recordChatClear();
      await store.recordChatMessage({ id: 'm2', text: 'After clear', from: 'Mac', timestamp: 2 });

      await store.recordClipboardItem({ id: 'c1', text: 'Old clip', from: 'Mac', timestamp: 3 });
      await store.recordClipboardClear();
      await store.recordClipboardItem({ id: 'c2', text: 'New clip', from: 'Phone', timestamp: 4 });

      await store.recordDeviceUpdate({ id: 'dev_1', name: 'Pixel', ip: '192.168.1.20', os: 'Android', lastSeen: 5 });
      await store.recordDeviceUpdate({ id: 'dev_1', name: 'Pixel 9', ip: '192.168.1.20', os: 'Android', lastSeen: 6 });

      await store.recordTargetedDownload('docs/secret.pdf', 1);
      await store.recordTargetedDownload('docs/secret.pdf', 2);

      // WAL file should exist with 0o600 permissions on POSIX
      assert.equal(fs.existsSync(store.walFilePath), true);
      if (process.platform !== 'win32') {
        const mode = fs.statSync(store.walFilePath).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      // Reload a fresh StateStore without compacting first
      const recovered = new StateStore({ appDataDir: tempDir, compactDebounceMs: 60000 });
      const rs = recovered.getState();

      assert.equal(rs.chatHistory.length, 1);
      assert.equal(rs.chatHistory[0].id, 'm2');
      assert.equal(rs.chatHistory[0].text, 'After clear');

      assert.equal(rs.clipboardHistory.length, 1);
      assert.equal(rs.clipboardHistory[0].id, 'c2');
      assert.equal(rs.clipboardHistory[0].text, 'New clip');

      assert.equal(rs.knownDevices.length, 1);
      assert.equal(rs.knownDevices[0].name, 'Pixel 9');

      assert.equal(recovered.getTargetedFile('docs/secret.pdf').downloadCount, 2);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('recovers preceding valid WAL entries when a truncated trailing JSON line is present', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-wal-crash-'));
    try {
      const store = new StateStore({
        appDataDir: tempDir,
        compactDebounceMs: 60000,
        compactMaxWalEntries: 1000,
      });

      await store.recordChatMessage({ id: 'ok_1', text: 'Committed 1', from: 'Host', timestamp: 10 });
      await store.recordChatMessage({ id: 'ok_2', text: 'Committed 2', from: 'Host', timestamp: 11 });

      // Simulate a crash mid-write by appending a truncated JSON line
      fs.appendFileSync(store.walFilePath, '{"seq":3,"op":"chat_add","payload":{"id":"broken","text":"cut off', 'utf8');

      const recovered = new StateStore({ appDataDir: tempDir, compactDebounceMs: 60000 });
      const chats = recovered.getState().chatHistory;

      assert.equal(chats.length, 2);
      assert.equal(chats[0].id, 'ok_1');
      assert.equal(chats[1].id, 'ok_2');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves mutations arriving while background snapshot compaction is in progress', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-wal-compact-'));
    const origWriteFile = fs.promises.writeFile;
    let releaseSnapshotWrite;
    let snapshotWriteStarted;
    const snapshotStartedPromise = new Promise((resolve) => {
      snapshotWriteStarted = resolve;
    });

    try {
      const store = new StateStore({
        appDataDir: tempDir,
        compactDebounceMs: 60000,
        compactMaxWalEntries: 1000,
      });

      await store.recordChatMessage({ id: 'before_1', text: 'Before compact', from: 'Host', timestamp: 100 });
      await store.recordChatMessage({ id: 'before_2', text: 'Before compact 2', from: 'Host', timestamp: 101 });

      // Pause the temp-file write during compaction so concurrent mutations arrive mid-snapshot
      let intercepted = false;
      fs.promises.writeFile = async function (targetPath, data, options) {
        if (!intercepted && typeof targetPath === 'string' && targetPath.startsWith(tempDir) && targetPath.endsWith('.tmp')) {
          intercepted = true;
          snapshotWriteStarted();
          await new Promise((resolve) => {
            releaseSnapshotWrite = resolve;
          });
        }
        return origWriteFile.call(this, targetPath, data, options);
      };

      const compactionPromise = store._runCompaction();
      await snapshotStartedPromise;

      // Append new mutations while the background snapshot write is paused mid-flight
      const concurrentWrites = Promise.all([
        store.recordChatMessage({ id: 'during_1', text: 'During compact 1', from: 'Peer', timestamp: 102 }),
        store.recordChatMessage({ id: 'during_2', text: 'During compact 2', from: 'Peer', timestamp: 103 }),
      ]);
      await concurrentWrites;

      // Let the background snapshot finish and unlink the rotated .wal.compacting
      releaseSnapshotWrite();
      await compactionPromise;

      // Restore writeFile before recovery & flush checks
      fs.promises.writeFile = origWriteFile;

      // Even before a second compaction, reloading must recover all 4 messages with zero duplicates
      const recoveredMid = new StateStore({ appDataDir: tempDir, compactDebounceMs: 60000 });
      assert.deepEqual(
        recoveredMid.getState().chatHistory.map((m) => m.id),
        ['before_1', 'before_2', 'during_1', 'during_2']
      );

      // Flush must compact the remaining WAL entries into .airbridge_state.json and remove the WAL
      await store.flush();
      assert.equal(fs.existsSync(store.walFilePath), false);
      assert.equal(fs.existsSync(store.walCompactingPath), false);

      const snapshotParsed = JSON.parse(fs.readFileSync(store.stateFilePath, 'utf8'));
      assert.deepEqual(
        snapshotParsed.chatHistory.map((m) => m.id),
        ['before_1', 'before_2', 'during_1', 'during_2']
      );
    } finally {
      fs.promises.writeFile = origWriteFile;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('compacts automatically after debounce idle period and after reaching max WAL entries', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-wal-debounce-'));
    try {
      const store = new StateStore({
        appDataDir: tempDir,
        compactDebounceMs: 40,
        compactMaxWalEntries: 5,
      });

      await store.recordChatMessage({ id: 'idle_1', text: 'Wait for debounce', from: 'Host', timestamp: 1 });
      assert.equal(fs.existsSync(store.walFilePath), true);

      // Wait for debounce timer to fire and compact
      await new Promise((resolve) => setTimeout(resolve, 120));
      await store.writeQueue;

      assert.equal(fs.existsSync(store.stateFilePath), true);
      assert.equal(fs.existsSync(store.walFilePath), false);
      const afterIdle = JSON.parse(fs.readFileSync(store.stateFilePath, 'utf8'));
      assert.deepEqual(afterIdle.chatHistory.map((m) => m.id), ['idle_1']);

      // Now trigger compaction immediately via compactMaxWalEntries (5 entries)
      store.compactDebounceMs = 60000;
      const burst = [];
      for (let i = 0; i < 5; i++) {
        burst.push(store.recordChatMessage({ id: `cap_${i}`, text: `Cap ${i}`, from: 'Host', timestamp: 10 + i }));
      }
      await Promise.all(burst);
      await store.writeQueue;

      const afterCap = JSON.parse(fs.readFileSync(store.stateFilePath, 'utf8'));
      assert.equal(afterCap.chatHistory.length, 6);
      assert.equal(afterCap.chatHistory[5].id, 'cap_4');
      assert.equal(fs.existsSync(store.walFilePath), false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('merges active WAL into existing .wal.compacting atomically without overwriting prior entries', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-wal-rotate-'));
    try {
      const store = new StateStore({
        appDataDir: tempDir,
        compactDebounceMs: 60000,
        compactMaxWalEntries: 1000,
      });

      // Seed an existing .wal.compacting left over from a prior interrupted compaction
      const priorEntry =
        JSON.stringify({
          seq: 1,
          op: 'chat_add',
          payload: { id: 'prior_1', text: 'From prior compacting WAL', from: 'Host', timestamp: 1 },
          ts: 1,
        }) + '\n';
      fs.writeFileSync(store.walCompactingPath, priorEntry, { mode: 0o600 });
      store.mutationSeq = 1;

      await store.recordChatMessage({
        id: 'active_2',
        text: 'From active WAL',
        from: 'Peer',
        timestamp: 2,
      });

      // Rotate WAL: must not overwrite prior_1 in .wal.compacting
      await store._rotateWalForCompaction();

      assert.equal(fs.existsSync(store.walFilePath), false);

      const mergedRaw = fs.readFileSync(store.walCompactingPath, 'utf8');
      assert.match(mergedRaw, /prior_1/);
      assert.match(mergedRaw, /active_2/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('replays overlapping sequence numbers across .wal.compacting and .wal idempotently', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-wal-idempotent-'));
    try {
      const walEntries =
        [
          JSON.stringify({
            seq: 1,
            op: 'chat_add',
            payload: { id: 'prior_1', text: 'From prior compacting WAL', from: 'Host', timestamp: 1 },
            ts: 1,
          }),
          JSON.stringify({
            seq: 2,
            op: 'chat_add',
            payload: { id: 'active_2', text: 'From active WAL', from: 'Peer', timestamp: 2 },
            ts: 2,
          }),
        ].join('\n') + '\n';

      fs.writeFileSync(path.join(tempDir, '.airbridge_state.wal.compacting'), walEntries, { mode: 0o600 });
      fs.writeFileSync(path.join(tempDir, '.airbridge_state.wal'), walEntries, { mode: 0o600 });

      const recovered = new StateStore({ appDataDir: tempDir, compactDebounceMs: 60000 });
      assert.deepEqual(
        recovered.getState().chatHistory.map((m) => m.id),
        ['prior_1', 'active_2']
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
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
