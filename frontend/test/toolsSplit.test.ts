import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const srcRoot = path.resolve(__dirname, '../src');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
}

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(srcRoot, relPath), 'utf8');
}

describe('Tools Quick Utilities & Host Controls split contracts', () => {
  it('removes RoomDirectoryCard from DeviceRemoteTools while keeping it in AirDropRadar', () => {
    const toolsSrc = readSrc('components/DeviceRemoteTools.tsx');
    const radarSrc = readSrc('components/AirDropRadar.tsx');

    assert.equal(
      toolsSrc.includes('RoomDirectoryCard'),
      false,
      'DeviceRemoteTools must not import or render RoomDirectoryCard'
    );
    assert.match(
      radarSrc,
      /<RoomDirectoryCard\b/,
      'AirDropRadar must continue rendering RoomDirectoryCard'
    );
  });

  it('implements ARIA tablist/tab/tabpanel segmented switcher defaulting to Quick Utilities with active count badge', () => {
    const toolsSrc = readSrc('components/DeviceRemoteTools.tsx');

    assert.match(toolsSrc, /useTabList<ToolsSubView>/);
    assert.match(toolsSrc, /useState<ToolsSubView>\('utilities'\)/);
    assert.match(toolsSrc, /getTabListProps\(\)/);
    assert.match(toolsSrc, /getTabProps\('utilities'\)/);
    assert.match(toolsSrc, /getTabProps\('hostControls'\)/);
    assert.match(toolsSrc, /getTabPanelProps\('utilities'\)/);
    assert.match(toolsSrc, /getTabPanelProps\('hostControls'\)/);
    assert.match(toolsSrc, /data-testid="tools-host-controls-badge"/);
    assert.match(toolsSrc, /grid grid-cols-1 md:grid-cols-2 gap-4/);
  });

  it('renders unified Host Permissions strip and only mounts enabled host control panels inside Host Controls', () => {
    const toolsSrc = readSrc('components/DeviceRemoteTools.tsx');

    assert.match(toolsSrc, /data-testid="host-permissions-bar"/);
    assert.match(toolsSrc, /showRemoteInputPanel = supportsRemoteInput && allowRemoteInput/);
    assert.match(toolsSrc, /showRemoteMediaPanel = supportsRemoteMedia && allowRemoteMediaControl/);
    assert.match(toolsSrc, /showRemoteHostCommandsPanel = supportsRemoteHostCommands && allowRemoteHostCommands/);
    assert.match(toolsSrc, /data-testid=\{`host-permission-toggle-\$\{item\.key\}`\}/);
    assert.match(toolsSrc, /data-testid=\{`host-permission-status-\$\{item\.key\}`\}/);
    assert.match(toolsSrc, /<SwitchTrack checked=\{item\.enabled\} \/>/);
  });

  it('includes allowRemoteHostCommands in Header Room Permissions grid', () => {
    const headerSrc = readSrc('components/Header.tsx');

    assert.match(
      headerSrc,
      /key:\s*'allowRemoteMediaControl'[\s\S]*?key:\s*'allowRemoteInput'[\s\S]*?key:\s*'allowRemoteHostCommands'/,
      'Header Room Permissions grid must include allowRemoteMediaControl, allowRemoteInput, and allowRemoteHostCommands'
    );
  });

  it('exposes all three Remote Host Controls in SecurityTabPanel and wires updates through OfficeSecuritySettingsModal', () => {
    const securitySrc = readSrc('components/SecurityTabPanel.tsx');
    const modalSrc = readSrc('components/OfficeSecuritySettingsModal.tsx');

    assert.match(securitySrc, /data-testid="remote-host-controls-section"/);
    assert.match(securitySrc, /key:\s*'allowRemoteInput'/);
    assert.match(securitySrc, /key:\s*'allowRemoteMediaControl'/);
    assert.match(securitySrc, /key:\s*'allowRemoteHostCommands'/);
    assert.match(securitySrc, /data-testid=\{`security-remote-host-control-status-\$\{item\.key\}`\}/);
    assert.match(modalSrc, /onToggleRemoteHostControl=/);
    assert.match(modalSrc, /onUpdateRoomSettings\(\{\s*\[key\]:\s*nextValue\s*\}\)/);
  });

  it('preserves default false values for all three remote host control flags in server/routes/info.js', () => {
    const infoSrc = readRepoFile('server/routes/info.js');

    assert.match(infoSrc, /allowRemoteMediaControl:\s*false/);
    assert.match(infoSrc, /allowRemoteHostCommands:\s*false/);
    assert.match(infoSrc, /allowRemoteInput:\s*false/);
  });
});
