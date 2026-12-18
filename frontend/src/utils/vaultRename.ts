import { serverUrl } from './serverUrl.ts';
import { getAuthHeaders } from './device.ts';

export interface VaultRenameResult {
  ok: boolean;
  newName?: string;
  error?: string;
}

export async function renameVaultItem(path: string, newName: string): Promise<VaultRenameResult> {
  try {
    const res = await fetch(serverUrl('/api/files/rename'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path, newName }),
    });
    const data = (await res.json().catch(() => ({}))) as { newName?: unknown; error?: unknown };
    if (res.ok) {
      return {
        ok: true,
        newName: typeof data.newName === 'string' ? data.newName : newName,
      };
    }
    return {
      ok: false,
      error: typeof data.error === 'string' && data.error ? data.error : undefined,
    };
  } catch {
    return { ok: false };
  }
}

export function selectRenameInput(
  input: HTMLInputElement | null,
  name: string,
  isDirectory = false
): void {
  if (!input) return;
  input.focus();
  if (!isDirectory) {
    const dotIdx = name.lastIndexOf('.');
    if (dotIdx > 0) {
      input.setSelectionRange(0, dotIdx);
      return;
    }
  }
  input.select();
}
