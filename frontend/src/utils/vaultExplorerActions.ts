import { getAuthHeaders } from './device.ts';
import { serverUrl } from './serverUrl.ts';
import { encodeVaultPathSegments, joinVaultPath, normalizeVaultDir } from './vaultExplorer.ts';
import type { VaultFileItem } from '../hooks/useVaultFiles.ts';

export async function fetchVaultDirectoryListing(
  dir: string,
  signal?: AbortSignal
): Promise<
  | { ok: true; files: VaultFileItem[] }
  | { ok: false; notFound?: boolean; error?: string }
> {
  const normalized = normalizeVaultDir(dir);
  const res = await fetch(
    serverUrl(`/api/files?dir=${encodeURIComponent(normalized)}`),
    {
      headers: getAuthHeaders({ Accept: 'application/json' }),
      signal,
    }
  );
  if (res.status === 404) {
    return { ok: false, notFound: true };
  }
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    return {
      ok: false,
      error:
        typeof errData.error === 'string' && errData.error.trim()
          ? errData.error.trim()
          : undefined,
    };
  }
  const data = (await res.json()) as { files?: VaultFileItem[] };
  return { ok: true, files: Array.isArray(data.files) ? data.files : [] };
}

export async function deleteVaultItemRequest(
  deletePath: string
): Promise<{ ok: boolean; error?: string }> {
  const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
  let res = await fetch(serverUrl('/api/files/delete'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ filename: deletePath, path: deletePath }),
  });
  if (!res.ok) {
    res = await fetch(serverUrl(`/api/files/${encodeVaultPathSegments(deletePath)}`), {
      method: 'DELETE',
      headers,
    });
  }
  if (res.ok) {
    return { ok: true };
  }
  const data = await res.json().catch(() => ({}));
  return {
    ok: false,
    error: typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined,
  };
}

export async function bulkDeleteVaultItemsRequest(
  paths: string[],
  chunkSize: number
): Promise<{
  deletedPaths: string[];
  totalDeleted: number;
  serverError?: string;
  failed: boolean;
}> {
  const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
  const deletedPaths: string[] = [];
  let totalDeleted = 0;

  for (let i = 0; i < paths.length; i += chunkSize) {
    const chunk = paths.slice(i, i + chunkSize);
    const res = await fetch(serverUrl('/api/files/bulk-delete'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ filenames: chunk, paths: chunk }),
    });
    if (res.ok) {
      const data = await res.json();
      const chunkDeleted = Array.isArray(data.deleted) ? data.deleted : chunk;
      deletedPaths.push(...chunkDeleted);
      totalDeleted += typeof data.deletedCount === 'number' ? data.deletedCount : chunkDeleted.length;
    } else {
      const data = await res.json().catch(() => ({}));
      const serverError = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined;
      return { deletedPaths, totalDeleted, serverError, failed: true };
    }
  }

  return { deletedPaths, totalDeleted, failed: false };
}

export async function createVaultFolderRequest(
  dir: string,
  name: string
): Promise<{ ok: boolean; path?: string; name?: string; error?: string }> {
  try {
    const res = await fetch(serverUrl('/api/files/mkdir'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ dir: normalizeVaultDir(dir), name: name.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        error: typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined,
      };
    }
    return {
      ok: true,
      path: typeof data.path === 'string' ? data.path : joinVaultPath(dir, name.trim()),
      name: typeof data.name === 'string' ? data.name : name.trim(),
    };
  } catch {
    return { ok: false };
  }
}

export async function moveVaultItemRequest(
  sourcePath: string,
  targetDir: string
): Promise<{
  ok: boolean;
  oldPath?: string;
  newPath?: string;
  unchanged?: boolean;
  error?: string;
}> {
  try {
    const res = await fetch(serverUrl('/api/files/move'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sourcePath: normalizeVaultDir(sourcePath),
        targetDir: normalizeVaultDir(targetDir),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        error: typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined,
      };
    }
    return {
      ok: true,
      oldPath: typeof data.oldPath === 'string' ? data.oldPath : sourcePath,
      newPath: typeof data.newPath === 'string' ? data.newPath : undefined,
      unchanged: Boolean(data.unchanged),
    };
  } catch {
    return { ok: false };
  }
}

export async function downloadVaultBatchZipRequest(
  paths: string[],
  archiveName: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(serverUrl('/api/download-batch-zip'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ paths }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return {
        ok: false,
        error: typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined,
      };
    }
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = archiveName;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    }
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
