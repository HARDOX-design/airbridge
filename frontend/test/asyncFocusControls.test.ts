import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(__dirname, '../src');

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(srcRoot, relPath), 'utf8');
}

describe('ARIA menu & aria-busy focus-preservation contracts', () => {
  it('SendUrlToDeviceButton adopts useMenuButton with tabIndex=-1 menuitems and focus restoration', () => {
    const src = readSrc('components/SendUrlToDeviceButton.tsx');
    assert.match(src, /useMenuButton\(\{\s*omitAriaLabelledBy:\s*true,\s*closeOnTab:\s*true,\s*closeOnBlur:\s*true,?\s*\}\)/s);
    assert.match(src, /role="menuitem"[\s\S]*?tabIndex=\{-1\}/);
    assert.match(src, /close\(\{\s*restoreFocus:\s*true\s*\}\)/);
    assert.equal(src.includes("addEventListener('mousedown'"), false, 'must not duplicate mousedown listener');
    assert.equal(src.includes("addEventListener('keydown'"), false, 'must not duplicate keydown listener');
  });

  it('ToggleCard exposes busy prop with aria-disabled/aria-busy and suppresses interaction when busy', () => {
    const src = readSrc('components/ToggleCard.tsx');
    assert.match(src, /busy\?:\s*boolean/);
    assert.match(src, /getAsyncActionControlState\(disabled,\s*busy\)/);
    assert.match(src, /disabled=\{controlState\.disabled\}/);
    assert.match(src, /aria-disabled=\{controlState\['aria-disabled'\]\}/);
    assert.match(src, /aria-busy=\{controlState\['aria-busy'\]\}/);
    assert.match(src, /if\s*\(controlState\.isInteractive\)\s*onChange\(\)/);
  });

  it('SecurityTabPanel uses busy for Host Clipboard Privacy ToggleCards and keeps disabled={!isHost} for host-only switches', () => {
    const src = readSrc('components/SecurityTabPanel.tsx');
    const clipboardSectionMatch = src.match(/host-clipboard-privacy-section[\s\S]*?<\/section>/);
    assert.ok(clipboardSectionMatch, 'Expected host-clipboard-privacy-section in SecurityTabPanel.tsx');
    const clipboardSection = clipboardSectionMatch[0];

    const disabledMatches = clipboardSection.match(/disabled=\{!onUpdateHostClipboardPolicy\}/g) || [];
    const busyMatches = clipboardSection.match(/busy=\{isUpdatingHostClipboardPolicy\}/g) || [];
    assert.equal(disabledMatches.length, 2, 'Both Host Clipboard Privacy ToggleCards must pass disabled={!onUpdateHostClipboardPolicy}');
    assert.equal(busyMatches.length, 2, 'Both Host Clipboard Privacy ToggleCards must pass busy={isUpdatingHostClipboardPolicy}');
    assert.equal(
      clipboardSection.includes('disabled={!onUpdateHostClipboardPolicy || isUpdatingHostClipboardPolicy}'),
      false,
      'Host Clipboard Privacy ToggleCards must not bind native disabled to isUpdatingHostClipboardPolicy'
    );

    assert.match(src, /disabled=\{!isHost\}/, 'Permanently non-interactive host-only ToggleCards must keep disabled={!isHost}');
  });

  it('RoomDashboardApp Host Live Clipboard Sync switch uses aria-disabled/aria-busy without native disabled', () => {
    const src = readSrc('RoomDashboardApp.tsx');
    const stripMatch = src.match(/\{\/\*\s*Live Bidirectional Clipboard Strip\s*\*\/\}[\s\S]*?onClick=\{toggleAutoClipSync\}[\s\S]*?<\/button>/);
    assert.ok(stripMatch, 'Expected Live Bidirectional Clipboard Strip switch in RoomDashboardApp.tsx');
    const stripButton = stripMatch[0];

    assert.equal(/\sdisabled=\{/.test(stripButton), false, 'Live Clipboard Sync switch must not set native disabled during async update');
    assert.match(stripButton, /aria-disabled=\{Boolean\(serverInfo\?\.isHost && isUpdatingHostClipboardPolicy\) \|\| undefined\}/);
    assert.match(stripButton, /aria-busy=\{Boolean\(serverInfo\?\.isHost && isUpdatingHostClipboardPolicy\) \|\| undefined\}/);
    assert.match(src, /const toggleAutoClipSync = \(\) => \{\s*if \(serverInfo\?\.isHost\) \{\s*if \(isUpdatingHostClipboardPolicy\) return;/s);
  });

  it('DeviceRemoteTools Ring Device keeps native disabled for offline/no-peers, uses aria-disabled/aria-busy while ringing, guards re-entry, and clears timeout on unmount', () => {
    const src = readSrc('components/DeviceRemoteTools.tsx');
    assert.match(src, /getAsyncActionControlState\(\s*!isConnected \|\| !hasMobilePeers,\s*isRingingLocal\s*\)/s);
    assert.match(src, /const triggerRingPhone = \(\) => \{\s*if \(!ringButtonState\.isInteractive \|\| ringCooldownTimerRef\.current !== null\) return;/s);
    assert.match(src, /clearTimeout\(ringCooldownTimerRef\.current\)/);
    assert.match(src, /disabled=\{ringButtonState\.disabled\}/);
    assert.match(src, /aria-disabled=\{ringButtonState\['aria-disabled'\]\}/);
    assert.match(src, /aria-busy=\{ringButtonState\['aria-busy'\]\}/);
  });

  it('AccessibleSwitch uses semantic switch-track tokens, supports tone and busy via getAsyncActionControlState, and exports SwitchTrack', () => {
    const src = readSrc('components/AccessibleSwitch.tsx');
    const trackSrc = readSrc('components/InteractiveSurface.tsx');
    assert.match(trackSrc, /export type SwitchTone = 'success' \| 'accent'/);
    assert.match(trackSrc, /export const SwitchTrack:/);
    assert.match(trackSrc, /translate-x-3 rtl:-translate-x-3/);
    assert.match(src, /export\s*\{\s*SwitchTrack,\s*type SwitchTone,\s*type SwitchTrackProps\s*\}/);
    assert.match(src, /bg-\[var\(--switch-track-on-success\)\]/);
    assert.match(src, /bg-\[var\(--switch-track-on-accent\)\]/);
    assert.match(src, /bg-\[var\(--switch-track-off\)\]/);
    assert.match(src, /busy\?:\s*boolean/);
    assert.match(src, /tone\?:\s*SwitchTone/);
    assert.match(src, /getAsyncActionControlState\(disabled,\s*busy\)/);
    assert.match(src, /disabled=\{controlState\.disabled\}/);
    assert.match(src, /aria-disabled=\{controlState\['aria-disabled'\]\}/);
    assert.match(src, /aria-busy=\{controlState\['aria-busy'\]\}/);
    assert.match(src, /if\s*\(controlState\.isInteractive\)\s*\{\s*onChange\(!checked\);/s);

    for (const fileSrc of [src, trackSrc]) {
      assert.equal(fileSrc.includes('bg-emerald-500'), false, 'Switch component must not hardcode bg-emerald-500');
      assert.equal(fileSrc.includes('bg-zinc-300'), false, 'Switch component must not hardcode bg-zinc-300');
      assert.equal(fileSrc.includes('bg-zinc-700'), false, 'Switch component must not hardcode bg-zinc-700');
      assert.equal(fileSrc.includes('bg-black/20'), false, 'Switch component must not hardcode bg-black/20');
    }
  });

  it('Header room permission switches use SwitchTrack and getAsyncActionControlState while keeping permanent disabled for non-host', () => {
    const src = readSrc('components/Header.tsx');
    assert.match(src, /import\s*\{[^}]*SwitchTrack[^}]*\}\s*from\s*'\.\/(?:InteractiveSurface|AccessibleSwitch)'/);
    assert.match(src, /getAsyncActionControlState\(\s*!isHost \|\| !canUpdateRoomSettings,\s*savingRoom\s*\)/s);
    assert.match(src, /disabled=\{roomPermissionControlState\.disabled\}/);
    assert.match(src, /aria-disabled=\{roomPermissionControlState\['aria-disabled'\]\}/);
    assert.match(src, /aria-busy=\{roomPermissionControlState\['aria-busy'\]\}/);
    assert.match(src, /<SwitchTrack checked=\{perm\.val\} \/>/);
    assert.equal(
      src.includes('disabled={!isHost || !canUpdateRoomSettings || savingRoom}'),
      false,
      'Header room permission switches must not bind native disabled to savingRoom'
    );
    const permSectionMatch = src.match(/header\.perm\.uploads[\s\S]*?<\/div>\s*<\/m\.div>/);
    assert.ok(permSectionMatch, 'Expected room permission switch grid in Header.tsx');
    assert.equal(
      /bg-emerald-500(?!\/)/.test(permSectionMatch[0]),
      false,
      'Header room permission switch tracks must not hardcode bg-emerald-500'
    );
  });

  it('ShareLinkModal switches pass busy={isBusy} instead of disabled={isBusy}', () => {
    const src = readSrc('components/ShareLinkModal.tsx');
    const switches = src.match(/<AccessibleSwitch[\s\S]*?\/>/g) || [];
    assert.equal(switches.length, 3, 'Expected 3 AccessibleSwitch instances in ShareLinkModal.tsx');
    for (const sw of switches) {
      assert.match(sw, /busy=\{isBusy\}/, 'ShareLinkModal AccessibleSwitch must pass busy={isBusy}');
      assert.equal(/\sdisabled=\{isBusy\}/.test(sw), false, 'ShareLinkModal AccessibleSwitch must not pass disabled={isBusy}');
      assert.equal(sw.includes('bg-emerald-500'), false);
      assert.equal(sw.includes('bg-zinc-300'), false);
      assert.equal(sw.includes('bg-zinc-700'), false);
      assert.equal(sw.includes('bg-black/20'), false);
    }
  });

  it('NetworkTabPanel and SystemAboutTabPanel remove low-contrast inactiveColor overrides and separate busy from disabled', () => {
    const netSrc = readSrc('components/NetworkTabPanel.tsx');
    const netSwitch = netSrc.match(/<AccessibleSwitch[\s\S]*?\/>/);
    assert.ok(netSwitch, 'Expected AccessibleSwitch in NetworkTabPanel.tsx');
    assert.equal(netSwitch[0].includes('inactiveColor='), false, 'NetworkTabPanel must not override inactiveColor');
    assert.equal(netSwitch[0].includes('bg-black/20'), false);
    assert.equal(netSwitch[0].includes('bg-zinc-700'), false);

    const sysSrc = readSrc('components/SystemAboutTabPanel.tsx');
    const sysSwitch = sysSrc.match(/<AccessibleSwitch[\s\S]*?\/>/);
    assert.ok(sysSwitch, 'Expected AccessibleSwitch in SystemAboutTabPanel.tsx');
    assert.equal(sysSwitch[0].includes('inactiveColor='), false, 'SystemAboutTabPanel must not override inactiveColor');
    assert.match(sysSwitch[0], /disabled=\{!autostartSupported\}/);
    assert.match(sysSwitch[0], /busy=\{autostartLoading \|\| isTogglingAutostart\}/);
    assert.equal(
      sysSwitch[0].includes('disabled={autostartLoading || isTogglingAutostart || !autostartSupported}'),
      false,
      'SystemAboutTabPanel must not bind native disabled to autostartLoading or isTogglingAutostart'
    );
  });

  it('RemoteToolPermissionRow encapsulates SwitchTrack, visible state aria-labelledby, and getAsyncActionControlState', () => {
    const src = readSrc('components/RemoteToolPermissionRow.tsx');
    assert.match(src, /import\s*\{[^}]*SwitchTrack[^}]*\}\s*from\s*'\.\/InteractiveSurface'/);
    assert.match(src, /INTERACTIVE_FOCUS_RING_CLASS/);
    assert.match(src, /getAsyncActionControlState\(disabled,\s*busy\)/);
    assert.match(src, /role="switch"/);
    assert.match(src, /aria-labelledby=\{`\$\{stateId\} \$\{titleId\}`\}/);
    assert.match(src, /aria-describedby=\{descriptionId\}/);
    assert.match(src, /disabled=\{controlState\.disabled\}/);
    assert.match(src, /aria-disabled=\{controlState\['aria-disabled'\]\}/);
    assert.match(src, /aria-busy=\{controlState\['aria-busy'\]\}/);
    assert.match(src, /if\s*\(controlState\.isInteractive\)\s*\{\s*void onToggle\(\);\s*\}/s);
    assert.match(src, /<span id=\{stateId\}>/);
    assert.match(src, /<SwitchTrack checked=\{checked\} tone=\{tone\} \/>/);
    assert.equal(src.includes('aria-label='), false, 'RemoteToolPermissionRow must not override visible text with aria-label');
    assert.equal(src.includes('bg-emerald-500'), false, 'RemoteToolPermissionRow must not hardcode bg-emerald-500');
    assert.equal(src.includes('bg-zinc-500/70'), false, 'RemoteToolPermissionRow must not hardcode bg-zinc-500/70');
  });

  it('AsyncActionButton uses getAsyncActionControlState with aria-disabled/aria-busy and gates onClick on isInteractive', () => {
    const src = readSrc('components/AsyncActionButton.tsx');
    assert.match(src, /INTERACTIVE_FOCUS_RING_CLASS/);
    assert.match(src, /getAsyncActionControlState\(disabled,\s*busy\)/);
    assert.match(src, /disabled=\{controlState\.disabled\}/);
    assert.match(src, /aria-disabled=\{controlState\['aria-disabled'\]\}/);
    assert.match(src, /aria-busy=\{controlState\['aria-busy'\]\}/);
    assert.match(src, /if\s*\(controlState\.isInteractive\)\s*\{\s*void onClick\(\);\s*\}/s);
  });

  it('RemoteMediaCard, RemoteInputCard, and RemoteHostCommandsCard adopt RemoteToolPermissionRow and compliant preset switches', () => {
    const remoteCardSpecs = [
      {
        file: 'components/RemoteMediaCard.tsx',
        testId: 'remote-media-host-toggle',
      },
      {
        file: 'components/RemoteInputCard.tsx',
        testId: 'remote-input-host-toggle',
      },
      {
        file: 'components/RemoteHostCommandsCard.tsx',
        testId: 'remote-host-commands-host-toggle',
      },
    ];

    for (const { file, testId } of remoteCardSpecs) {
      const src = readSrc(file);
      assert.match(
        src,
        /import\s*\{\s*RemoteToolPermissionRow\s*\}\s*from\s*'\.\/RemoteToolPermissionRow'/,
        `${file} must import RemoteToolPermissionRow`
      );
      const rowMatch = src.match(
        new RegExp(`<RemoteToolPermissionRow[\\s\\S]*?data-testid="${testId}"[\\s\\S]*?/>`)
      );
      assert.ok(rowMatch, `${file} must render RemoteToolPermissionRow with data-testid="${testId}"`);
      assert.match(rowMatch[0], /titleId=\{cardTitleId\}/, `${file} must pass titleId={cardTitleId}`);
      assert.match(rowMatch[0], /descriptionId=\{cardDescId\}/, `${file} must pass descriptionId={cardDescId}`);
      assert.match(rowMatch[0], /busy=\{togglingSetting\}/, `${file} must pass busy={togglingSetting}`);

      assert.equal(src.includes('bg-emerald-500'), false, `${file} must not hardcode bg-emerald-500`);
      assert.equal(src.includes('bg-zinc-500/70'), false, `${file} must not hardcode bg-zinc-500/70`);
      assert.equal(
        /disabled=\{[^}]*\btogglingSetting\b[^}]*\}/.test(src),
        false,
        `${file} must not bind togglingSetting to native disabled`
      );

      const inlineSwitches = src.match(/<button[\s\S]*?role="switch"[\s\S]*?>/g) || [];
      for (const sw of inlineSwitches) {
        assert.equal(
          /\baria-label=/.test(sw),
          false,
          `${file} role="switch" must not override visible text with aria-label`
        );
      }
    }

    const hostCmdSrc = readSrc('components/RemoteHostCommandsCard.tsx');
    assert.match(hostCmdSrc, /import\s*\{[^}]*SwitchTrack[^}]*\}\s*from\s*'\.\/InteractiveSurface'/);
    assert.match(
      hostCmdSrc,
      /getAsyncActionControlState\(\s*!supported \|\| !canUpdateRoomSettings \|\| !onUpdateRoomSettings,\s*togglingSetting\s*\)/s
    );
    const presetToggleMatch = hostCmdSrc.match(
      /<button[\s\S]*?data-testid=\{`remote-host-command-toggle-\$\{meta\.id\}`\}[\s\S]*?<\/button>/
    );
    assert.ok(presetToggleMatch, 'Expected preset switch markup in RemoteHostCommandsCard.tsx');
    const presetMarkup = presetToggleMatch[0];
    assert.match(presetMarkup, /aria-labelledby=\{`\$\{presetLabelId\} \$\{presetStatusId\}`\}/);
    assert.match(presetMarkup, /disabled=\{presetControlState\.disabled\}/);
    assert.match(presetMarkup, /aria-disabled=\{presetControlState\['aria-disabled'\]\}/);
    assert.match(presetMarkup, /aria-busy=\{presetControlState\['aria-busy'\]\}/);
    assert.match(presetMarkup, /if\s*\(presetControlState\.isInteractive\)/);
    assert.match(presetMarkup, /<SwitchTrack checked=\{supported && enabled\} \/>/);
  });

  it('NetworkTroubleshooterModal renders Windows Firewall action buttons via AsyncActionButton without native busy disabled', () => {
    const src = readSrc('components/NetworkTroubleshooterModal.tsx');
    assert.match(src, /import\s*\{\s*AsyncActionButton\s*\}\s*from\s*'\.\/AsyncActionButton'/);
    assert.equal(
      src.includes('disabled={isApplyingFirewall}'),
      false,
      'NetworkTroubleshooterModal must not bind isApplyingFirewall to native disabled'
    );
    assert.equal(
      src.includes('disabled={isOpeningFirewall}'),
      false,
      'NetworkTroubleshooterModal must not bind isOpeningFirewall to native disabled'
    );

    const asyncButtons = src.match(/<AsyncActionButton[\s\S]*?\n\s*\/>/g) || [];
    assert.equal(asyncButtons.length, 2, 'Expected 2 AsyncActionButton instances for Windows Firewall actions');
    assert.ok(
      asyncButtons.some((btn) => btn.includes('busy={isApplyingFirewall}') && btn.includes('onClick={handleApplyFirewallRules}')),
      'Expected Apply Firewall Rules AsyncActionButton'
    );
    assert.ok(
      asyncButtons.some((btn) => btn.includes('busy={isOpeningFirewall}') && btn.includes('onClick={handleOpenFirewallSettings}')),
      'Expected Open Firewall Settings AsyncActionButton'
    );
  });
});
