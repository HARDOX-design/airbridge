export const DEFAULT_SAVE_FOLDER_PRESETS = [
  '~/Downloads/AirBridge',
  '~/Downloads',
  '~/Desktop',
  '~/Documents',
] as const;

const HOME_PREFIX_PATTERN = /^(?:\/(?:Users|home)\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(?=\/|$)/i;

export function normalizeSaveFolderPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const forwardSlashed = trimmed.replace(/\\/g, '/');
  const withoutTrailingSlash = forwardSlashed.replace(/\/+$/, '');
  if (!withoutTrailingSlash) return '/';
  return withoutTrailingSlash.replace(HOME_PREFIX_PATTERN, '~');
}

export function matchesSaveFolderPreset(currentPath: string, presetPath: string): boolean {
  const normalizedCurrent = normalizeSaveFolderPath(currentPath);
  const normalizedPreset = normalizeSaveFolderPath(presetPath);
  if (!normalizedCurrent || !normalizedPreset) return false;
  return normalizedCurrent === normalizedPreset;
}
