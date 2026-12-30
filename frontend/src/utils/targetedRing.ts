import type { RingTarget } from './ringDevice.ts';

export const RING_ALL_MOBILE_VALUE = '__all_mobile__';

export interface RingDeviceCallArgs {
  target: RingTarget;
  targetDeviceId?: string;
  targetLabel?: string;
}

export function isMobileDeviceOs(os?: string | null): boolean {
  return os === 'Android' || os === 'iOS';
}

export function getMobileRingTarget(os?: string | null): 'ios' | 'android' {
  return os === 'iOS' ? 'ios' : 'android';
}

export function resolveSelectedRingTargetId(
  selectedTargetId: string,
  mobilePeers: readonly { device: { id: string } }[]
): string {
  if (mobilePeers.length === 0) {
    return RING_ALL_MOBILE_VALUE;
  }
  if (selectedTargetId === RING_ALL_MOBILE_VALUE) {
    return RING_ALL_MOBILE_VALUE;
  }
  if (
    selectedTargetId &&
    mobilePeers.some((entry) => entry.device.id === selectedTargetId)
  ) {
    return selectedTargetId;
  }
  return mobilePeers[0].device.id;
}

export function buildRingDeviceArgs(
  effectiveTargetId: string,
  mobilePeers: readonly { device: { id: string; os: string }; displayName: string }[]
): RingDeviceCallArgs {
  if (effectiveTargetId === RING_ALL_MOBILE_VALUE) {
    return { target: 'mobile' };
  }
  const peer = mobilePeers.find((entry) => entry.device.id === effectiveTargetId);
  if (!peer) {
    return { target: 'mobile' };
  }
  return {
    target: getMobileRingTarget(peer.device.os),
    targetDeviceId: peer.device.id,
    targetLabel: peer.displayName,
  };
}

export interface PeerChatRingAction {
  disabled: boolean;
  isTargeted: boolean;
  args: RingDeviceCallArgs | null;
}

export interface PeerChatHeaderActions {
  showRing: boolean;
  ring: PeerChatRingAction;
  showPingHost: boolean;
  pingHostDisabled: boolean;
}

export function resolvePeerChatRingAction(params: {
  isBroadcastChannel: boolean;
  hasMobilePeer: boolean;
  selectedChannel?: { id: string; os?: string; isOnline: boolean } | null;
  selectedPeerName: string;
}): PeerChatRingAction {
  const { isBroadcastChannel, hasMobilePeer, selectedChannel, selectedPeerName } = params;
  if (isBroadcastChannel) {
    return {
      disabled: !hasMobilePeer,
      isTargeted: false,
      args: hasMobilePeer ? { target: 'mobile' } : null,
    };
  }
  if (selectedChannel && selectedChannel.isOnline && isMobileDeviceOs(selectedChannel.os)) {
    return {
      disabled: false,
      isTargeted: true,
      args: {
        target: getMobileRingTarget(selectedChannel.os),
        targetDeviceId: selectedChannel.id,
        targetLabel: selectedPeerName,
      },
    };
  }
  return {
    disabled: true,
    isTargeted: false,
    args: null,
  };
}

export function resolvePeerChatHeaderActions(params: {
  isHost: boolean;
  isConnected: boolean;
  isBroadcastChannel: boolean;
  hasMobilePeer: boolean;
  selectedChannel?: { id: string; os?: string; isOnline: boolean } | null;
  selectedPeerName: string;
}): PeerChatHeaderActions {
  const {
    isHost,
    isConnected,
    isBroadcastChannel,
    hasMobilePeer,
    selectedChannel,
    selectedPeerName,
  } = params;
  const baseRing = resolvePeerChatRingAction({
    isBroadcastChannel,
    hasMobilePeer,
    selectedChannel,
    selectedPeerName,
  });
  const ring: PeerChatRingAction = {
    ...baseRing,
    disabled: !isConnected || baseRing.disabled,
    args: isConnected ? baseRing.args : null,
  };
  return {
    showRing: isHost || hasMobilePeer,
    ring,
    showPingHost: !isHost,
    pingHostDisabled: !isConnected,
  };
}
