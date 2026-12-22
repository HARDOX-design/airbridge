export type RingTarget = 'mobile' | 'android' | 'ios' | 'mac' | 'all';

export type RingDeviceOs = 'android' | 'ios' | 'mac' | 'browser';

export interface RingMatchInput {
  target?: string | null;
  targetDeviceId?: string | null;
  myDeviceId: string;
  myRingOs: RingDeviceOs;
}

export function resolveRingDeviceOs(flags: {
  isAndroid: boolean;
  isIOS: boolean;
  isMac: boolean;
}): RingDeviceOs {
  if (flags.isAndroid) return 'android';
  if (flags.isIOS) return 'ios';
  if (flags.isMac) return 'mac';
  return 'browser';
}

export function shouldRingCurrentDevice({
  target,
  targetDeviceId,
  myDeviceId,
  myRingOs,
}: RingMatchInput): boolean {
  const normalizedDeviceId =
    typeof targetDeviceId === 'string' ? targetDeviceId.trim() : '';
  if (normalizedDeviceId.length > 0) {
    return Boolean(myDeviceId) && normalizedDeviceId === myDeviceId;
  }

  if (target === 'all') return true;
  if (target === 'mobile') {
    return myRingOs === 'android' || myRingOs === 'ios';
  }
  return target === myRingOs;
}

export function formatRingToastMessage(
  target: RingTarget,
  targetLabel?: string
): string {
  const label = typeof targetLabel === 'string' ? targetLabel.trim() : '';
  if (label) {
    return `Ringing ${label}...`;
  }
  switch (target) {
    case 'mobile':
      return 'Ringing mobile devices...';
    case 'android':
      return 'Ringing Android Device...';
    case 'ios':
      return 'Ringing iOS Device...';
    case 'all':
      return 'Ringing all devices...';
    case 'mac':
    default:
      return 'Ringing Host Device...';
  }
}

export function getConnectedMobilePeers<T extends { id: string; os: string }>(
  devices: T[],
  myDeviceId: string
): T[] {
  return devices.filter(
    (d) => d.id !== myDeviceId && (d.os === 'Android' || d.os === 'iOS')
  );
}
