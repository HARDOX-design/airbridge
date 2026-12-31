import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  computeVerificationCode,
  formatShortDeviceTag,
  getDirectDropVerificationCode,
  getPairingApprovalCode,
} from '../src/utils/verificationCode.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMPONENTS_DIR = path.resolve(__dirname, '../src/components');

describe('verificationCode helpers', () => {
  it('formats deterministic 4-char uppercase hex tags to distinguish duplicate device names', () => {
    const tagA1 = formatShortDeviceTag('dev_alpha_123');
    const tagA2 = formatShortDeviceTag('dev_alpha_123');
    const tagB = formatShortDeviceTag('dev_beta_456');

    assert.equal(tagA1, tagA2);
    assert.match(tagA1, /^[0-9A-F]{4}$/);
    assert.match(tagB, /^[0-9A-F]{4}$/);
    assert.notEqual(tagA1, tagB);
    assert.equal(formatShortDeviceTag(''), '');
    assert.equal(formatShortDeviceTag(null), '');
  });

  it('derives symmetric 6-digit pairing approval codes from deviceId and TLS fingerprint', () => {
    const code1 = getPairingApprovalCode('peer_iphone_1');
    const code2 = getPairingApprovalCode(' peer_iphone_1 ');
    const codeOther = getPairingApprovalCode('peer_iphone_2');
    const codeTlsA = getPairingApprovalCode('peer_iphone_1', 'AA:BB:CC:DD:11:22');
    const codeTlsANorm = getPairingApprovalCode('peer_iphone_1', 'aabbccdd1122');
    const codeTlsB = getPairingApprovalCode('peer_iphone_1', 'AA:BB:CC:DD:99:88');

    assert.match(code1, /^\d{3} \d{3}$/);
    assert.equal(code1, code2);
    assert.notEqual(code1, codeOther);
    assert.equal(codeTlsA, codeTlsANorm);
    assert.notEqual(codeTlsA, code1);
    assert.notEqual(codeTlsA, codeTlsB);
    assert.equal(getPairingApprovalCode(''), '');
  });

  it('derives identical Direct Drop codes on sender and receiver regardless of device order', () => {
    const senderView = getDirectDropVerificationCode({
      sessionId: 'dd_session_99',
      myDeviceId: 'dev_laptop',
      peerId: 'dev_phone',
      itemLabel: 'holiday.mov',
      totalBytes: 1024 * 1024,
      kind: 'single',
    });
    const receiverView = getDirectDropVerificationCode({
      sessionId: 'dd_session_99',
      myDeviceId: 'dev_phone',
      peerId: 'dev_laptop',
      itemLabel: 'holiday.mov',
      totalBytes: 1024 * 1024,
      kind: 'single',
    });
    assert.match(senderView, /^\d{3} \d{3}$/);
    assert.equal(senderView, receiverView);

    const differentSession = getDirectDropVerificationCode({
      sessionId: 'dd_session_100',
      myDeviceId: 'dev_phone',
      peerId: 'dev_laptop',
      itemLabel: 'holiday.mov',
      totalBytes: 1024 * 1024,
      kind: 'single',
    });
    assert.notEqual(senderView, differentSession);

    const batchCode = getDirectDropVerificationCode({
      sessionId: 'dd_session_99',
      myDeviceId: 'dev_phone',
      peerId: 'dev_laptop',
      itemLabel: 'holiday.mov',
      totalBytes: 1024 * 1024,
      kind: 'batch',
    });
    assert.notEqual(senderView, batchCode);
    assert.equal(
      getDirectDropVerificationCode({
        sessionId: '',
        myDeviceId: 'dev_a',
        peerId: 'dev_b',
        itemLabel: 'x',
        totalBytes: 1,
      }),
      ''
    );
    assert.equal(computeVerificationCode('a', 'b'), computeVerificationCode('a', 'b'));
  });

  it('wires verification codes into approval modals, Direct Drop prompts, and duplicate-name tags', () => {
    const securityPanel = fs.readFileSync(path.join(COMPONENTS_DIR, 'SecurityTabPanel.tsx'), 'utf8');
    const joinPage = fs.readFileSync(path.join(COMPONENTS_DIR, 'JoinRoomPage.tsx'), 'utf8');
    const officeLock = fs.readFileSync(path.join(COMPONENTS_DIR, 'OfficeLockModal.tsx'), 'utf8');
    const directDrop = fs.readFileSync(path.join(COMPONENTS_DIR, 'DirectDropManager.tsx'), 'utf8');
    const directory = fs.readFileSync(path.join(COMPONENTS_DIR, 'RoomDirectoryCard.tsx'), 'utf8');

    assert.ok(securityPanel.includes('pending-approval-sas'));
    assert.ok(joinPage.includes('join-approval-sas'));
    assert.ok(officeLock.includes('office-lock-approval-sas'));
    assert.ok(directDrop.includes('direct-drop-batch-sas'));
    assert.ok(directDrop.includes('direct-drop-single-sas'));
    assert.ok(directory.includes('peer-collision-tag'));
    assert.ok(directory.includes('formatShortDeviceTag'));
  });
});
