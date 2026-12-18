import React from 'react';
import {
  M3MacBookIcon,
  M3PhoneIcon,
  M3WindowsPcIcon,
  M3IosPhoneIcon,
  M3LinuxIcon,
} from './M3Icons';

import { normalizeOs } from '../utils/deviceOs';
export type { NormalizedOs } from '../utils/deviceOs';

interface DeviceOsIconProps {
  os?: string;
  className?: string;
  active?: boolean;
}

/** Unified OS-aware hardware glyph renderer across macOS, Windows, Linux, iOS, and Android. */
export const DeviceOsIcon: React.FC<DeviceOsIconProps> = ({
  os,
  className = 'w-5 h-5',
  active = true,
}) => {
  const normalized = normalizeOs(os);
  if (normalized === 'Windows') {
    return <M3WindowsPcIcon className={className} active={active} />;
  }
  if (normalized === 'macOS') {
    return <M3MacBookIcon className={className} active={active} />;
  }
  if (normalized === 'iOS') {
    return <M3IosPhoneIcon className={className} active={active} />;
  }
  if (normalized === 'Linux') {
    return <M3LinuxIcon className={`${className} text-[#F59E0B]`} />;
  }
  return <M3PhoneIcon className={className} active={active} />;
};
