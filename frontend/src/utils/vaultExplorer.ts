export const VAULT_MOVE_MIME = 'application/x-airbridge-vault-move';

export interface VaultBreadcrumb {
  label: string;
  path: string;
}

export function normalizeVaultDir(raw: string | null | undefined): string {
  if (!raw) return '';
  const cleaned = String(raw)
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
  return cleaned.join('/');
}

export function joinVaultPath(dir: string, leaf: string): string {
  const normDir = normalizeVaultDir(dir);
  const normLeaf = normalizeVaultDir(leaf);
  if (!normDir) return normLeaf;
  if (!normLeaf) return normDir;
  return `${normDir}/${normLeaf}`;
}

export function getParentVaultDir(dir: string): string {
  const norm = normalizeVaultDir(dir);
  if (!norm) return '';
  const idx = norm.lastIndexOf('/');
  return idx === -1 ? '' : norm.slice(0, idx);
}

export function getVaultBreadcrumbs(
  dir: string,
  rootLabel: string
): VaultBreadcrumb[] {
  const norm = normalizeVaultDir(dir);
  const crumbs: VaultBreadcrumb[] = [{ label: rootLabel, path: '' }];
  if (!norm) return crumbs;
  const segments = norm.split('/');
  let acc = '';
  for (const seg of segments) {
    acc = acc ? `${acc}/${seg}` : seg;
    crumbs.push({ label: seg, path: acc });
  }
  return crumbs;
}

export function getVaultItemRelPath(
  item: { name: string; relPath?: string },
  currentDir: string
): string {
  if (typeof item.relPath === 'string' && item.relPath.trim()) {
    return normalizeVaultDir(item.relPath);
  }
  return joinVaultPath(currentDir, item.name);
}

export function encodeVaultPathSegments(relPath: string): string {
  return normalizeVaultDir(relPath)
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
}

export function isSameOrDescendantPath(
  sourceDir: string,
  candidateTargetDir: string
): boolean {
  const src = normalizeVaultDir(sourceDir);
  const target = normalizeVaultDir(candidateTargetDir);
  if (!src || !target) return false;
  return target === src || target.startsWith(`${src}/`);
}

export function prefixUploadRelativePath(
  relativePath: string,
  targetDir: string
): string {
  const normDir = normalizeVaultDir(targetDir);
  const cleanRel = String(relativePath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!normDir) return cleanRel;
  if (!cleanRel) return normDir;
  return `${normDir}/${cleanRel}`;
}

export interface VaultExplorerEventDetail {
  affectedFolders?: string[];
  fullRefresh?: boolean;
  filename?: string;
  filenames?: string[];
  files?: Array<{ name?: string; relativePath?: string }>;
}

export function shouldRefreshDirForVaultEvent(
  detail: VaultExplorerEventDetail | null | undefined,
  currentDir: string
): boolean {
  const normDir = normalizeVaultDir(currentDir);
  if (!normDir) return true;
  if (!detail) return true;
  if (detail.fullRefresh) return true;
  const topFolder = normDir.split('/')[0];
  if (Array.isArray(detail.affectedFolders)) {
    if (detail.affectedFolders.length === 0) return true;
    return detail.affectedFolders.some(
      (folder) => normalizeVaultDir(folder) === topFolder || normalizeVaultDir(folder) === normDir
    );
  }
  if (typeof detail.filename === 'string' && detail.filename) {
    const f = normalizeVaultDir(detail.filename);
    return f === normDir || f.startsWith(`${normDir}/`) || normDir.startsWith(`${f}/`) || f.split('/')[0] === topFolder;
  }
  if (Array.isArray(detail.filenames) && detail.filenames.length > 0) {
    return detail.filenames.some((raw) => {
      const f = normalizeVaultDir(raw);
      return f === normDir || f.startsWith(`${normDir}/`) || normDir.startsWith(`${f}/`) || f.split('/')[0] === topFolder;
    });
  }
  if (Array.isArray(detail.files) && detail.files.length > 0) {
    return detail.files.some((entry) => {
      const f = normalizeVaultDir(entry?.relativePath || entry?.name || '');
      return !f || f === normDir || f.startsWith(`${normDir}/`) || f.split('/')[0] === topFolder;
    });
  }
  return true;
}

