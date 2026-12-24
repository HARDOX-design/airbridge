export type NormalizedOs = 'macOS' | 'Windows' | 'Linux' | 'iOS' | 'Android' | 'Browser';

/** Normalize raw OS / sender labels into a canonical platform identifier. */
export function normalizeOs(os?: string): NormalizedOs {
  const s = (os || '').toLowerCase();
  if (s.includes('win')) return 'Windows';
  if (s.includes('mac') || s.includes('darwin')) return 'macOS';
  if (s.includes('ios') || s.includes('iphone') || s.includes('ipad')) return 'iOS';
  if (s.includes('linux')) return 'Linux';
  if (s.includes('android')) return 'Android';
  return 'Browser';
}

/** Return a clean human-readable label for the local server host OS. */
export function getHostLabel(info?: { os?: string; isWindows?: boolean; isMac?: boolean } | null): string {
  if (info?.isWindows || (info?.os || '').toLowerCase().includes('win')) return 'Windows';
  if (info?.isMac || (info?.os || '').toLowerCase().includes('mac')) return 'Mac';
  if (info?.os) return info.os;
  return 'Host';
}
