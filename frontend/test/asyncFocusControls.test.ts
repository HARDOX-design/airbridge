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

  it('RemoteMediaCard host switch adopts SwitchTrack, getAsyncActionControlState, and aria-labelledby/describedby without hardcoded track colors', () => {
    const src = readSrc('components/RemoteMediaCard.tsx');
    assert.match(src, /import\s*\{\s*SwitchTrack\s*\}\s*from\s*'\.\/AccessibleSwitch'/);
    assert.match(src, /getAsyncActionControlState\(\s*!isHost \|\| !canUpdateRoomSettings \|\| !onUpdateRoomSettings,\s*togglingSetting\s*\)/s);
    assert.equal(
      src.includes('disabled={togglingSetting}'),
      false,
      'RemoteMediaCard host switch must not bind native disabled directly to togglingSetting'
    );
    assert.equal(
      src.includes("aria-label={t('tools.mediaHostToggleAria')}"),
      false,
      'RemoteMediaCard host switch must not override visible state text with a mismatched aria-label'
    );

    const toggleMatch = src.match(/<button[\s\S]*?data-testid="remote-media-host-toggle"[\s\S]*?<\/button>/);
    assert.ok(toggleMatch, 'Expected remote-media-host-toggle button in RemoteMediaCard.tsx');
    const toggleMarkup = toggleMatch[0];

    assert.match(toggleMarkup, /aria-labelledby=\{`\$\{hostToggleStateId\} \$\{cardTitleId\}`\}/);
    assert.match(toggleMarkup, /aria-describedby=\{cardDescId\}/);
    assert.match(toggleMarkup, /disabled=\{hostToggleControlState\.disabled\}/);
    assert.match(toggleMarkup, /aria-disabled=\{hostToggleControlState\['aria-disabled'\]\}/);
    assert.match(toggleMarkup, /aria-busy=\{hostToggleControlState\['aria-busy'\]\}/);
    assert.match(toggleMarkup, /if\s*\(hostToggleControlState\.isInteractive\)\s*\{\s*void handleToggleHostOptIn\(\);\s*\}/s);
    assert.match(toggleMarkup, /<span id=\{hostToggleStateId\}>/);
    assert.match(toggleMarkup, /<SwitchTrack checked=\{allowRemoteMediaControl\} \/>/);
    assert.equal(src.includes('bg-emerald-500'), false, 'RemoteMediaCard must not hardcode bg-emerald-500');
    assert.equal(src.includes('bg-zinc-500/70'), false, 'RemoteMediaCard must not hardcode bg-zinc-500/70');
  });

  it('RemoteInputCard host switch adopts SwitchTrack, getAsyncActionControlState, and aria-labelledby/describedby without hardcoded track colors', () => {
    const src = readSrc('components/RemoteInputCard.tsx');
    assert.match(src, /import\s*\{[^}]*SwitchTrack[^}]*\}\s*from\s*'\.\/(?:InteractiveSurface|AccessibleSwitch)'/);
    assert.match(src, /getAsyncActionControlState\(\s*!isHost \|\| !canUpdateRoomSettings \|\| !onUpdateRoomSettings,\s*togglingSetting\s*\)/s);
    assert.equal(
      src.includes('disabled={togglingSetting}'),
      false,
      'RemoteInputCard host switch must not bind native disabled directly to togglingSetting'
    );
    assert.equal(
      src.includes("aria-label={t('tools.inputHostToggleAria')}"),
      false,
      'RemoteInputCard host switch must not override visible state text with a mismatched aria-label'
    );

    const toggleMatch = src.match(/<button[\s\S]*?data-testid="remote-input-host-toggle"[\s\S]*?<\/button>/);
    assert.ok(toggleMatch, 'Expected remote-input-host-toggle button in RemoteInputCard.tsx');
    const toggleMarkup = toggleMatch[0];

    assert.match(toggleMarkup, /aria-labelledby=\{`\$\{hostToggleStateId\} \$\{cardTitleId\}`\}/);
    assert.match(toggleMarkup, /aria-describedby=\{cardDescId\}/);
    assert.match(toggleMarkup, /disabled=\{hostToggleControlState\.disabled\}/);
    assert.match(toggleMarkup, /aria-disabled=\{hostToggleControlState\['aria-disabled'\]\}/);
    assert.match(toggleMarkup, /aria-busy=\{hostToggleControlState\['aria-busy'\]\}/);
    assert.match(toggleMarkup, /if\s*\(hostToggleControlState\.isInteractive\)\s*\{\s*void handleToggleHostOptIn\(\);\s*\}/s);
    assert.match(toggleMarkup, /<span id=\{hostToggleStateId\}>/);
    assert.match(toggleMarkup, /<SwitchTrack checked=\{allowRemoteInput\} \/>/);
    assert.equal(src.includes('bg-emerald-500'), false, 'RemoteInputCard must not hardcode bg-emerald-500');
    assert.equal(src.includes('bg-zinc-500/70'), false, 'RemoteInputCard must not hardcode bg-zinc-500/70');
  });

  it('RemoteHostCommandsCard master and preset switches adopt SwitchTrack, getAsyncActionControlState, and aria-labelledby without hardcoded track colors', () => {
    const src = readSrc('components/RemoteHostCommandsCard.tsx');
    assert.match(src, /import\s*\{[^}]*SwitchTrack[^}]*\}\s*from\s*'\.\/(?:InteractiveSurface|AccessibleSwitch)'/);
    assert.match(src, /getAsyncActionControlState\(\s*!isHost \|\| !canUpdateRoomSettings \|\| !onUpdateRoomSettings,\s*togglingSetting\s*\)/s);
    assert.match(src, /getAsyncActionControlState\(\s*!supported \|\| !canUpdateRoomSettings \|\| !onUpdateRoomSettings,\s*togglingSetting\s*\)/s);
    assert.equal(
      src.includes('disabled={togglingSetting}'),
      false,
      'RemoteHostCommandsCard master switch must not bind native disabled directly to togglingSetting'
    );
    assert.equal(
      src.includes("aria-label={t('tools.hostCmdHostToggleAria')}"),
      false,
      'RemoteHostCommandsCard master switch must not override visible state text with a mismatched aria-label'
    );
    assert.equal(
      src.includes("aria-label={t('tools.hostCmdPresetToggleAria'"),
      false,
      'RemoteHostCommandsCard preset switches must not override visible label/state text with aria-label'
    );

    const masterToggleMatch = src.match(/<button[\s\S]*?data-testid="remote-host-commands-host-toggle"[\s\S]*?<\/button>/);
    assert.ok(masterToggleMatch, 'Expected remote-host-commands-host-toggle button in RemoteHostCommandsCard.tsx');
    const masterMarkup = masterToggleMatch[0];
    assert.match(masterMarkup, /aria-labelledby=\{`\$\{hostToggleStateId\} \$\{cardTitleId\}`\}/);
    assert.match(masterMarkup, /aria-describedby=\{cardDescId\}/);
    assert.match(masterMarkup, /disabled=\{hostToggleControlState\.disabled\}/);
    assert.match(masterMarkup, /aria-disabled=\{hostToggleControlState\['aria-disabled'\]\}/);
    assert.match(masterMarkup, /aria-busy=\{hostToggleControlState\['aria-busy'\]\}/);
    assert.match(masterMarkup, /if\s*\(hostToggleControlState\.isInteractive\)\s*\{\s*void handleToggleMaster\(\);\s*\}/s);
    assert.match(masterMarkup, /<span id=\{hostToggleStateId\}>/);
    assert.match(masterMarkup, /<SwitchTrack checked=\{allowRemoteHostCommands\} \/>/);

    const presetToggleMatch = src.match(/<button[\s\S]*?data-testid=\{`remote-host-command-toggle-\$\{meta\.id\}`\}[\s\S]*?<\/button>/);
    assert.ok(presetToggleMatch, 'Expected remote-host-command-toggle preset button in RemoteHostCommandsCard.tsx');
    const presetMarkup = presetToggleMatch[0];
    assert.match(presetMarkup, /aria-labelledby=\{`\$\{presetLabelId\} \$\{presetStateId\}`\}/);
    assert.match(presetMarkup, /disabled=\{presetControlState\.disabled\}/);
    assert.match(presetMarkup, /aria-disabled=\{presetControlState\['aria-disabled'\]\}/);
    assert.match(presetMarkup, /aria-busy=\{presetControlState\['aria-busy'\]\}/);
    assert.match(presetMarkup, /if\s*\(presetControlState\.isInteractive\)\s*\{\s*void handleTogglePreset\(meta\.settingKey\);\s*\}/s);
    assert.match(presetMarkup, /id=\{presetLabelId\}/);
    assert.match(presetMarkup, /id=\{presetStateId\}/);
    assert.match(presetMarkup, /<SwitchTrack checked=\{supported && enabled\} \/>/);

    assert.equal(src.includes('bg-emerald-500'), false, 'RemoteHostCommandsCard must not hardcode bg-emerald-500');
    assert.equal(src.includes('bg-zinc-500/70'), false, 'RemoteHostCommandsCard must not hardcode bg-zinc-500/70');
  });

  it('NetworkTroubleshooterModal Windows Firewall action buttons use getAsyncActionControlState instead of native disabled during async POST requests', () => {
    const src = readSrc('components/NetworkTroubleshooterModal.tsx');
    assert.match(src, /import\s*\{[^}]*getAsyncActionControlState[^}]*\}\s*from\s*'\.\.\/utils\/aria'/);
    assert.match(src, /getAsyncActionControlState\(\s*!canApplyFirewallRule,\s*isApplyingFirewall\s*\)/s);
    assert.match(src, /getAsyncActionControlState\(\s*!canOpenFirewallSettings,\s*isOpeningFirewall\s*\)/s);
    assert.equal(
      src.includes('disabled={isApplyingFirewall}'),
      false,
      'Apply Firewall Rules button must not bind native disabled directly to isApplyingFirewall'
    );
    assert.equal(
      src.includes('disabled={isOpeningFirewall}'),
      false,
      'Open Firewall Settings button must not bind native disabled directly to isOpeningFirewall'
    );

    const applyButtonMatch = src.match(/\{canApplyFirewallRule && \(\s*<button[\s\S]*?<\/button>\s*\)\}/);
    assert.ok(applyButtonMatch, 'Expected canApplyFirewallRule button in NetworkTroubleshooterModal.tsx');
    const applyMarkup = applyButtonMatch[0];
    assert.match(applyMarkup, /disabled=\{applyFirewallControlState\.disabled\}/);
    assert.match(applyMarkup, /aria-disabled=\{applyFirewallControlState\['aria-disabled'\]\}/);
    assert.match(applyMarkup, /aria-busy=\{applyFirewallControlState\['aria-busy'\]\}/);
    assert.match(applyMarkup, /if\s*\(applyFirewallControlState\.isInteractive\)\s*\{\s*void handleApplyFirewallRules\(\);\s*\}/s);

    const openButtonMatch = src.match(/\{canOpenFirewallSettings && \(\s*<button[\s\S]*?<\/button>\s*\)\}/);
    assert.ok(openButtonMatch, 'Expected canOpenFirewallSettings button in NetworkTroubleshooterModal.tsx');
    const openMarkup = openButtonMatch[0];
    assert.match(openMarkup, /disabled=\{openFirewallControlState\.disabled\}/);
    assert.match(openMarkup, /aria-disabled=\{openFirewallControlState\['aria-disabled'\]\}/);
    assert.match(openMarkup, /aria-busy=\{openFirewallControlState\['aria-busy'\]\}/);
    assert.match(openMarkup, /if\s*\(openFirewallControlState\.isInteractive\)\s*\{\s*void handleOpenFirewallSettings\(\);\s*\}/s);
  });
});
