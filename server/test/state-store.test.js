const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  StateStore,
  detectCaseInsensitiveFilesystem,
  normalizeTargetedFileKey,
} = require('../lib/stateStore');

describe('State Persistence & Atomic Concurrency', () => {
  it('serializes concurrent state writes without corruption', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-state-test-'),
    );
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
    const tempAppData = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-appdata-'),
    );
    const tempUploads = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-uploads-'),
    );

    // Create legacy file
    const legacyState = {
      chatHistory: [{ id: 'legacy_1', text: 'Hello from past' }],
      clipboardHistory: [],
      knownDevices: [],
      officeSecurity: { enabled: true, pin: '7788' },
    };
    fs.writeFileSync(
      path.join(tempUploads, '.airbridge_state.json'),
      JSON.stringify(legacyState),
      'utf8',
    );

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
    assert.equal(
      fs.existsSync(path.join(tempUploads, '.airbridge_state.json')),
      false,
    );
    assert.equal(fs.existsSync(store.stateFilePath), true);

    fs.rmSync(tempAppData, { recursive: true, force: true });
    fs.rmSync(tempUploads, { recursive: true, force: true });
  });

  it('replays uncompacted WAL mutations accurately on restart with 0o600 permissions', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-wal-replay-'),
    );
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
      await store.recordChatMessage({
        id: 'm1',
        text: 'First',
        from: 'Mac',
        timestamp: 1,
      });
      await store.recordChatClear();
      await store.recordChatMessage({
        id: 'm2',
        text: 'After clear',
        from: 'Mac',
        timestamp: 2,
      });

      await store.recordClipboardItem({
        id: 'c1',
        text: 'Old clip',
        from: 'Mac',
        timestamp: 3,
      });
      await store.recordClipboardClear();
      await store.recordClipboardItem({
        id: 'c2',
        text: 'New clip',
        from: 'Phone',
        timestamp: 4,
      });

      await store.recordDeviceUpdate({
        id: 'dev_1',
        name: 'Pixel',
        ip: '192.168.1.20',
        os: 'Android',
        lastSeen: 5,
      });
      await store.recordDeviceUpdate({
        id: 'dev_1',
        name: 'Pixel 9',
        ip: '192.168.1.20',
        os: 'Android',
        lastSeen: 6,
      });

      await store.recordTargetedDownload('docs/secret.pdf', 1);
      await store.recordTargetedDownload('docs/secret.pdf', 2);

      // WAL file should exist with 0o600 permissions on POSIX
      assert.equal(fs.existsSync(store.walFilePath), true);
      if (process.platform !== 'win32') {
        const mode = fs.statSync(store.walFilePath).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      // Reload a fresh StateStore without compacting first
      const recovered = new StateStore({
        appDataDir: tempDir,
        compactDebounceMs: 60000,
      });
      const rs = recovered.getState();

      assert.equal(rs.chatHistory.length, 1);
      assert.equal(rs.chatHistory[0].id, 'm2');
      assert.equal(rs.chatHistory[0].text, 'After clear');

      assert.equal(rs.clipboardHistory.length, 1);
      assert.equal(rs.clipboardHistory[0].id, 'c2');
      assert.equal(rs.clipboardHistory[0].text, 'New clip');

      assert.equal(rs.knownDevices.length, 1);
      assert.equal(rs.knownDevices[0].name, 'Pixel 9');

      assert.equal(
        recovered.getTargetedFile('docs/secret.pdf').downloadCount,
        2,
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('recovers preceding valid WAL entries when a truncated trailing JSON line is present', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-wal-crash-'),
    );
    try {
      const store = new StateStore({
        appDataDir: tempDir,
        compactDebounceMs: 60000,
        compactMaxWalEntries: 1000,
      });

      await store.recordChatMessage({
        id: 'ok_1',
        text: 'Committed 1',
        from: 'Host',
        timestamp: 10,
      });
      await store.recordChatMessage({
        id: 'ok_2',
        text: 'Committed 2',
        from: 'Host',
        timestamp: 11,
      });

      // Simulate a crash mid-write by appending a truncated JSON line
      fs.appendFileSync(
        store.walFilePath,
        '{"seq":3,"op":"chat_add","payload":{"id":"broken","text":"cut off',
        'utf8',
      );

      const recovered = new StateStore({
        appDataDir: tempDir,
        compactDebounceMs: 60000,
      });
      const chats = recovered.getState().chatHistory;

      assert.equal(chats.length, 2);
      assert.equal(chats[0].id, 'ok_1');
      assert.equal(chats[1].id, 'ok_2');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves mutations arriving while background snapshot compaction is in progress', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-wal-compact-'),
    );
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

      await store.recordChatMessage({
        id: 'before_1',
        text: 'Before compact',
        from: 'Host',
        timestamp: 100,
      });
      await store.recordChatMessage({
        id: 'before_2',
        text: 'Before compact 2',
        from: 'Host',
        timestamp: 101,
      });

      // Pause the temp-file write during compaction so concurrent mutations arrive mid-snapshot
      let intercepted = false;
      fs.promises.writeFile = async function (targetPath, data, options) {
        if (
          !intercepted &&
          typeof targetPath === 'string' &&
          targetPath.startsWith(tempDir) &&
          targetPath.endsWith('.tmp')
        ) {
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
        store.recordChatMessage({
          id: 'during_1',
          text: 'During compact 1',
          from: 'Peer',
          timestamp: 102,
        }),
        store.recordChatMessage({
          id: 'during_2',
          text: 'During compact 2',
          from: 'Peer',
          timestamp: 103,
        }),
      ]);
      await concurrentWrites;

      // Let the background snapshot finish and unlink the rotated .wal.compacting
      releaseSnapshotWrite();
      await compactionPromise;

      // Restore writeFile before recovery & flush checks
      fs.promises.writeFile = origWriteFile;

      // Even before a second compaction, reloading must recover all 4 messages with zero duplicates
      const recoveredMid = new StateStore({
        appDataDir: tempDir,
        compactDebounceMs: 60000,
      });
      assert.deepEqual(
        recoveredMid.getState().chatHistory.map((m) => m.id),
        ['before_1', 'before_2', 'during_1', 'during_2'],
      );

      // Flush must compact the remaining WAL entries into .airbridge_state.json and remove the WAL
      await store.flush();
      assert.equal(fs.existsSync(store.walFilePath), false);
      assert.equal(fs.existsSync(store.walCompactingPath), false);

      const snapshotParsed = JSON.parse(
        fs.readFileSync(store.stateFilePath, 'utf8'),
      );
      assert.deepEqual(
        snapshotParsed.chatHistory.map((m) => m.id),
        ['before_1', 'before_2', 'during_1', 'during_2'],
      );
    } finally {
      fs.promises.writeFile = origWriteFile;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('compacts automatically after debounce idle period and after reaching max WAL entries', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-wal-debounce-'),
    );
    try {
      const store = new StateStore({
        appDataDir: tempDir,
        compactDebounceMs: 40,
        compactMaxWalEntries: 5,
      });

      await store.recordChatMessage({
        id: 'idle_1',
        text: 'Wait for debounce',
        from: 'Host',
        timestamp: 1,
      });
      assert.equal(fs.existsSync(store.walFilePath), true);

      // Wait for debounce timer to fire and compact
      await new Promise((resolve) => setTimeout(resolve, 120));
      await store.writeQueue;

      assert.equal(fs.existsSync(store.stateFilePath), true);
      assert.equal(fs.existsSync(store.walFilePath), false);
      const afterIdle = JSON.parse(
        fs.readFileSync(store.stateFilePath, 'utf8'),
      );
      assert.deepEqual(
        afterIdle.chatHistory.map((m) => m.id),
        ['idle_1'],
      );

      // Now trigger compaction immediately via compactMaxWalEntries (5 entries)
      store.compactDebounceMs = 60000;
      const burst = [];
      for (let i = 0; i < 5; i++) {
        burst.push(
          store.recordChatMessage({
            id: `cap_${i}`,
            text: `Cap ${i}`,
            from: 'Host',
            timestamp: 10 + i,
          }),
        );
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
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-wal-rotate-'),
    );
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
          payload: {
            id: 'prior_1',
            text: 'From prior compacting WAL',
            from: 'Host',
            timestamp: 1,
          },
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
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-wal-idempotent-'),
    );
    try {
      const walEntries =
        [
          JSON.stringify({
            seq: 1,
            op: 'chat_add',
            payload: {
              id: 'prior_1',
              text: 'From prior compacting WAL',
              from: 'Host',
              timestamp: 1,
            },
            ts: 1,
          }),
          JSON.stringify({
            seq: 2,
            op: 'chat_add',
            payload: {
              id: 'active_2',
              text: 'From active WAL',
              from: 'Peer',
              timestamp: 2,
            },
            ts: 2,
          }),
        ].join('\n') + '\n';

      fs.writeFileSync(
        path.join(tempDir, '.airbridge_state.wal.compacting'),
        walEntries,
        { mode: 0o600 },
      );
      fs.writeFileSync(path.join(tempDir, '.airbridge_state.wal'), walEntries, {
        mode: 0o600,
      });

      const recovered = new StateStore({
        appDataDir: tempDir,
        compactDebounceMs: 60000,
      });
      assert.deepEqual(
        recovered.getState().chatHistory.map((m) => m.id),
        ['prior_1', 'active_2'],
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('generates initial 6-digit Room PINs independently of Math.random()', () => {
    const originalRandom = Math.random;
    Math.random = () => 0.1372; // Would deterministically produce '2234' with Math.random
    const tempDirs = [];
    try {
      const pins = [];
      for (let i = 0; i < 20; i++) {
        const tempDir = fs.mkdtempSync(
          path.join(os.tmpdir(), 'airbridge-pin-test-'),
        );
        tempDirs.push(tempDir);
        const store = new StateStore({ appDataDir: tempDir });
        const pin = store.getState().officeSecurity.pin;
        assert.match(pin, /^[1-9]\d{5}$/);
        const numericPin = Number(pin);
        assert.ok(numericPin >= 100000 && numericPin <= 999999);
        pins.push(pin);
      }

      assert.ok(
        pins.some((p) => p !== '2234'),
        'Initial PINs should not be determined by Math.random()',
      );
      assert.ok(
        new Set(pins).size > 1,
        'Initial PINs should vary across new StateStore instances',
      );
    } finally {
      Math.random = originalRandom;
      for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('normalizes targeted file keys and removes child keys on directory removal', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-targeted-key-test-'),
    );
    try {
      assert.equal(normalizeTargetedFileKey('marker.txt'), 'marker.txt');
      assert.equal(
        normalizeTargetedFileKey('/sub\\nested//marker.txt'),
        'sub/nested/marker.txt',
      );
      assert.equal(
        normalizeTargetedFileKey('./sub/a/../marker.txt'),
        'sub/marker.txt',
      );
      assert.equal(normalizeTargetedFileKey('sub/'), 'sub');
      assert.equal(normalizeTargetedFileKey(''), '');
      assert.equal(normalizeTargetedFileKey('..'), '');
      assert.equal(normalizeTargetedFileKey('../outside.txt'), '');

      const store = new StateStore({ appDataDir: tempDir });
      store.setTargetedFile('marker.txt', { recipientIds: ['dev_a'] });
      store.setTargetedFile('/sub\\marker.txt', { recipientIds: ['dev_b'] });
      store.setTargetedFile('sub/deep/item.txt', { recipientIds: ['dev_b'] });
      store.setTargetedFile('sub2/marker.txt', { recipientIds: ['dev_c'] });

      assert.deepEqual(store.getTargetedFile('marker.txt')?.recipientIds, [
        'dev_a',
      ]);
      assert.deepEqual(store.getTargetedFile('sub/marker.txt')?.recipientIds, [
        'dev_b',
      ]);
      assert.deepEqual(
        store.getTargetedFile('/sub//marker.txt')?.recipientIds,
        ['dev_b'],
      );

      await store.save();

      // Reloading from disk preserves normalized keys
      const reloaded = new StateStore({ appDataDir: tempDir });
      assert.deepEqual(
        reloaded.getTargetedFile('sub/marker.txt')?.recipientIds,
        ['dev_b'],
      );

      // Removing folder 'sub' clears 'sub/*' without touching root 'marker.txt' or sibling 'sub2/marker.txt'
      assert.equal(reloaded.removeTargetedFile('/sub/'), true);
      assert.equal(reloaded.getTargetedFile('sub/marker.txt'), null);
      assert.equal(reloaded.getTargetedFile('sub/deep/item.txt'), null);
      assert.deepEqual(reloaded.getTargetedFile('marker.txt')?.recipientIds, [
        'dev_a',
      ]);
      assert.deepEqual(
        reloaded.getTargetedFile('sub2/marker.txt')?.recipientIds,
        ['dev_c'],
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('normalizes targeted file keys case-insensitively with Unicode NFC folding when enabled', () => {
    // Default (case-sensitive) preserves casing
    assert.equal(normalizeTargetedFileKey('CanaryFile.txt'), 'CanaryFile.txt');
    assert.equal(
      normalizeTargetedFileKey('SecretFolder/CanaryFile.txt', {
        caseInsensitive: false,
      }),
      'SecretFolder/CanaryFile.txt',
    );

    // Case-insensitive mode folds ASCII and Unicode NFD/NFC forms consistently
    assert.equal(
      normalizeTargetedFileKey('CanaryFile.txt', { caseInsensitive: true }),
      'canaryfile.txt',
    );
    assert.equal(
      normalizeTargetedFileKey('/SecretFolder\\CanaryFile.txt', {
        caseInsensitive: true,
      }),
      'secretfolder/canaryfile.txt',
    );
    const nfdName = 'Cafe\u0301/Report.TXT';
    const nfcName = 'caf\u00e9/report.txt';
    assert.equal(
      normalizeTargetedFileKey(nfdName, { caseInsensitive: true }),
      normalizeTargetedFileKey(nfcName, { caseInsensitive: true }),
    );

    // Path traversal rejection still holds when caseInsensitive is true
    assert.equal(
      normalizeTargetedFileKey('../Secret.txt', { caseInsensitive: true }),
      '',
    );
    assert.equal(normalizeTargetedFileKey('..', { caseInsensitive: true }), '');
  });

  it('detects filesystem case sensitivity on a directory and falls back cleanly on missing paths', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-fs-probe-'),
    );
    try {
      const detected = detectCaseInsensitiveFilesystem(tempDir);
      assert.equal(typeof detected, 'boolean');
      // Probe file must be cleaned up
      assert.deepEqual(fs.readdirSync(tempDir), []);

      // Missing directory falls back to platform heuristic
      const missingDir = path.join(tempDir, 'does-not-exist');
      const expectedFallback =
        process.platform === 'darwin' || process.platform === 'win32';
      assert.equal(
        detectCaseInsensitiveFilesystem(missingDir),
        expectedFallback,
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('matches case-variant keys across get, remove, and recordTargetedDownload when caseInsensitive is true', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-ci-store-'),
    );
    try {
      const store = new StateStore({
        appDataDir: tempDir,
        caseInsensitive: true,
        compactDebounceMs: 60000,
        compactMaxWalEntries: 1000,
      });

      store.setTargetedFile('CanaryFile.txt', {
        recipientIds: ['dev_recipient_a'],
        maxDownloads: 2,
        downloadCount: 0,
        expiresAt: Date.now() + 60000,
      });
      store.setTargetedFile('SecretFolder/CanaryFile.txt', {
        recipientIds: ['dev_recipient_a'],
        maxDownloads: 1,
        downloadCount: 0,
        expiresAt: Date.now() + 60000,
      });
      store.setTargetedFile('OtherFolder/Keep.txt', {
        recipientIds: ['dev_recipient_b'],
        maxDownloads: 1,
        downloadCount: 0,
        expiresAt: null,
      });

      // Case-variant lookups hit the same canonical entry
      assert.deepEqual(store.getTargetedFile('canaryfile.txt')?.recipientIds, [
        'dev_recipient_a',
      ]);
      assert.deepEqual(store.getTargetedFile('CANARYFILE.TXT')?.recipientIds, [
        'dev_recipient_a',
      ]);
      assert.deepEqual(
        store.getTargetedFile('secretfolder/CanaryFile.txt')?.recipientIds,
        ['dev_recipient_a'],
      );
      assert.deepEqual(
        store.getTargetedFile('SECRETFOLDER/CANARYFILE.TXT')?.recipientIds,
        ['dev_recipient_a'],
      );

      // recordTargetedDownload with altered casing increments the canonical entry
      await store.recordTargetedDownload('canaryfile.txt');
      assert.equal(store.getTargetedFile('CanaryFile.txt')?.downloadCount, 1);
      await store.recordTargetedDownload('CANARYFILE.TXT');
      assert.equal(store.getTargetedFile('CanaryFile.txt')?.downloadCount, 2);

      // removeTargetedFile('secretfolder') removes SecretFolder/CanaryFile.txt without touching other entries
      assert.equal(store.removeTargetedFile('secretfolder'), true);
      assert.equal(store.getTargetedFile('SecretFolder/CanaryFile.txt'), null);
      assert.equal(store.getTargetedFile('secretfolder/canaryfile.txt'), null);
      assert.deepEqual(store.getTargetedFile('CanaryFile.txt')?.recipientIds, [
        'dev_recipient_a',
      ]);
      assert.deepEqual(
        store.getTargetedFile('otherfolder/keep.txt')?.recipientIds,
        ['dev_recipient_b'],
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves case-sensitive isolation when caseInsensitive is false', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-cs-store-'),
    );
    try {
      const store = new StateStore({
        appDataDir: tempDir,
        caseInsensitive: false,
      });
      store.setTargetedFile('CanaryFile.txt', { recipientIds: ['dev_a'] });
      assert.deepEqual(store.getTargetedFile('CanaryFile.txt')?.recipientIds, [
        'dev_a',
      ]);
      assert.equal(store.getTargetedFile('canaryfile.txt'), null);
      assert.equal(store.removeTargetedFile('canaryfile.txt'), false);
      assert.deepEqual(store.getTargetedFile('CanaryFile.txt')?.recipientIds, [
        'dev_a',
      ]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('migrates legacy mixed-case snapshot and WAL keys on init without losing metadata', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-ci-migrate-'),
    );
    try {
      const futureExpiryA = Date.now() + 120000;
      const futureExpiryB = Date.now() + 60000;
      const snapshot = {
        walSeq: 1,
        chatHistory: [],
        clipboardHistory: [],
        knownDevices: [],
        approvedDevices: [],
        targetedFiles: [
          [
            'CanaryFile.txt',
            {
              recipientIds: ['dev_a'],
              maxDownloads: 3,
              downloadCount: 1,
              expiresAt: futureExpiryA,
            },
          ],
          [
            'SecretFolder/Report.PDF',
            {
              recipientIds: ['dev_a'],
              maxDownloads: 5,
              downloadCount: 0,
              expiresAt: futureExpiryA,
            },
          ],
          [
            'secretfolder/report.pdf',
            {
              recipientIds: ['dev_b'],
              maxDownloads: 2,
              downloadCount: 1,
              expiresAt: futureExpiryB,
            },
          ],
        ],
      };
      fs.writeFileSync(
        path.join(tempDir, '.airbridge_state.json'),
        JSON.stringify(snapshot),
        'utf8',
      );

      // Write a mixed-case WAL entry targeting CanaryFile.txt
      const walLine =
        JSON.stringify({
          seq: 2,
          op: 'targeted_download',
          payload: { key: 'CANARYFILE.TXT' },
          ts: Date.now(),
        }) + '\n';
      fs.writeFileSync(
        path.join(tempDir, '.airbridge_state.wal'),
        walLine,
        'utf8',
      );

      const migrated = new StateStore({
        appDataDir: tempDir,
        caseInsensitive: true,
        compactDebounceMs: 60000,
      });

      // Mixed-case snapshot key + mixed-case WAL entry should fold together cleanly
      const canary = migrated.getTargetedFile('canaryfile.txt');
      assert.ok(canary);
      assert.deepEqual(canary.recipientIds, ['dev_a']);
      assert.equal(canary.maxDownloads, 3);
      assert.equal(canary.downloadCount, 2);
      assert.equal(canary.expiresAt, futureExpiryA);

      // Colliding case-variant snapshot entries should merge without losing recipients, expiry, or counts
      const merged = migrated.getTargetedFile('SecretFolder/Report.PDF');
      assert.ok(merged);
      assert.deepEqual(merged.recipientIds.sort(), ['dev_a', 'dev_b']);
      assert.equal(merged.maxDownloads, 2);
      assert.equal(merged.downloadCount, 1);
      assert.equal(merged.expiresAt, futureExpiryB);
      assert.equal(migrated.targetedFiles.size, 2);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('removes exact keys and nested child prefixes in one scan via removeTargetedFiles and prunes recipients once', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-batch-targeted-'),
    );
    try {
      const store = new StateStore({
        appDataDir: tempDir,
        caseInsensitive: false,
      });
      store.setTargetedFile('docs/a.txt', { recipientIds: ['dev_only_a'] });
      store.setTargetedFile('folder/sub/b.txt', {
        recipientIds: ['dev_folder'],
      });
      store.setTargetedFile('folder/c.txt', { recipientIds: ['dev_shared'] });
      store.setTargetedFile('keep/d.txt', {
        recipientIds: ['dev_shared', 'dev_keep'],
      });
      store.setTargetedFile('folder_sibling/e.txt', {
        recipientIds: ['dev_sibling'],
      });

      store.setKnownDeviceIp('dev_only_a', '10.0.0.1');
      store.setKnownDeviceIp('dev_folder', '10.0.0.2');
      store.setKnownDeviceIp('dev_shared', '10.0.0.3');
      store.setKnownDeviceIp('dev_keep', '10.0.0.4');
      store.setKnownDeviceIp('dev_sibling', '10.0.0.5');

      let pruneCalls = 0;
      const origPrune = store._pruneUnreferencedRecipients.bind(store);
      store._pruneUnreferencedRecipients = (...args) => {
        pruneCalls += 1;
        return origPrune(...args);
      };

      const removed = store.removeTargetedFiles([
        'docs/a.txt',
        'folder',
        'nonexistent.txt',
      ]);
      assert.equal(removed, true);
      assert.equal(
        pruneCalls,
        1,
        'Expected _pruneUnreferencedRecipients to be called once for the whole batch',
      );

      assert.equal(store.getTargetedFile('docs/a.txt'), null);
      assert.equal(store.getTargetedFile('folder/sub/b.txt'), null);
      assert.equal(store.getTargetedFile('folder/c.txt'), null);
      assert.ok(store.getTargetedFile('keep/d.txt'));
      assert.ok(
        store.getTargetedFile('folder_sibling/e.txt'),
        'Sibling prefix must not be deleted',
      );

      // Unreferenced recipients pruned; still-referenced recipients preserved
      assert.equal(store.getKnownDeviceIps().has('dev_only_a'), false);
      assert.equal(store.getKnownDeviceIps().has('dev_folder'), false);
      assert.equal(store.getKnownDeviceIps().has('dev_shared'), true);
      assert.equal(store.getKnownDeviceIps().has('dev_keep'), true);
      assert.equal(store.getKnownDeviceIps().has('dev_sibling'), true);

      // Empty or non-iterable input returns false cleanly
      assert.equal(store.removeTargetedFiles([]), false);
      assert.equal(store.removeTargetedFiles(null), false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('migrates legacy disabled 4-digit office security to an enabled 6-digit PIN', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-office-migrate-'),
    );
    try {
      fs.writeFileSync(
        path.join(tempDir, '.airbridge_state.json'),
        JSON.stringify({
          officeSecurity: {
            enabled: false,
            pin: '2196',
            requireApproval: true,
          },
        }),
        'utf8',
      );
      const store = new StateStore({
        appDataDir: tempDir,
        migrateLegacyOfficeSecurity: true,
      });
      const state = store.getState();
      assert.equal(state.officeSecurity.enabled, true);
      assert.match(state.officeSecurity.pin, /^[1-9]\d{5}$/);
      assert.equal(state.officeSecurity.schemaVersion, 2);
      assert.equal(store.officeSecurityMigrated, true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
