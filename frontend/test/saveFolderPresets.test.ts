import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_SAVE_FOLDER_PRESETS,
  matchesSaveFolderPreset,
  normalizeSaveFolderPath,
} from '../src/utils/saveFolderPresets.ts';

describe('saveFolderPresets', () => {
  it('exports the four expected quick save folder presets', () => {
    assert.deepEqual(DEFAULT_SAVE_FOLDER_PRESETS, [
      '~/Downloads/AirBridge',
      '~/Downloads',
      '~/Desktop',
      '~/Documents',
    ]);
  });

  it('matches literal tilde presets and ignores surrounding whitespace and trailing slashes', () => {
    assert.equal(matchesSaveFolderPreset('~/Downloads/AirBridge', '~/Downloads/AirBridge'), true);
    assert.equal(matchesSaveFolderPreset('  ~/Downloads/AirBridge/  ', '~/Downloads/AirBridge'), true);
    assert.equal(matchesSaveFolderPreset('~/Downloads///', '~/Downloads'), true);
    assert.equal(matchesSaveFolderPreset('~\\Desktop\\', '~/Desktop'), true);
    assert.equal(matchesSaveFolderPreset('~/Documents/', '~/Documents'), true);
  });

  it('matches expanded macOS /Users/<name> paths against tilde presets', () => {
    assert.equal(matchesSaveFolderPreset('/Users/alex/Downloads/AirBridge', '~/Downloads/AirBridge'), true);
    assert.equal(matchesSaveFolderPreset('/Users/alex/Downloads/AirBridge/', '~/Downloads/AirBridge'), true);
    assert.equal(matchesSaveFolderPreset('/Users/alex/Downloads', '~/Downloads'), true);
    assert.equal(matchesSaveFolderPreset('/Users/alex/Desktop', '~/Desktop'), true);
    assert.equal(matchesSaveFolderPreset('/Users/alex/Documents', '~/Documents'), true);
    assert.equal(matchesSaveFolderPreset('/Users/alex/Downloads/AirBridge', '~/Downloads'), false);
  });

  it('matches expanded Linux /home/<name> paths against tilde presets', () => {
    assert.equal(matchesSaveFolderPreset('/home/alex/Downloads/AirBridge', '~/Downloads/AirBridge'), true);
    assert.equal(matchesSaveFolderPreset('/home/alex/Downloads/', '~/Downloads'), true);
    assert.equal(matchesSaveFolderPreset('/home/alex/Desktop', '~/Desktop'), true);
    assert.equal(matchesSaveFolderPreset('/home/alex/Documents', '~/Documents'), true);
  });

  it('matches expanded Windows <drive>:\\Users\\<name> paths against tilde presets', () => {
    assert.equal(matchesSaveFolderPreset('C:\\Users\\alex\\Downloads\\AirBridge', '~/Downloads/AirBridge'), true);
    assert.equal(matchesSaveFolderPreset('C:\\Users\\alex\\Downloads\\AirBridge\\', '~/Downloads/AirBridge'), true);
    assert.equal(matchesSaveFolderPreset('D:\\Users\\Alex\\Desktop', '~/Desktop'), true);
    assert.equal(matchesSaveFolderPreset('c:\\users\\alex\\Documents\\', '~/Documents'), true);
  });

  it('does not match custom directories, nested subfolders, or empty paths', () => {
    assert.equal(matchesSaveFolderPreset('/tmp/AirBridge', '~/Downloads/AirBridge'), false);
    assert.equal(matchesSaveFolderPreset('/opt/home/alex/Downloads', '~/Downloads'), false);
    assert.equal(matchesSaveFolderPreset('/Users/alex/Downloads/AirBridge/Subfolder', '~/Downloads/AirBridge'), false);
    assert.equal(matchesSaveFolderPreset('C:\\AirBridge\\Downloads', '~/Downloads'), false);
    assert.equal(matchesSaveFolderPreset('', '~/Downloads'), false);
    assert.equal(matchesSaveFolderPreset('   ', '~/Downloads'), false);
  });

  it('normalizes home directory prefixes and slashes consistently', () => {
    assert.equal(normalizeSaveFolderPath('/Users/alex/'), '~');
    assert.equal(normalizeSaveFolderPath('/home/alex'), '~');
    assert.equal(normalizeSaveFolderPath('C:\\Users\\alex\\'), '~');
    assert.equal(normalizeSaveFolderPath('///'), '/');
    assert.equal(normalizeSaveFolderPath('   '), '');
  });
});
