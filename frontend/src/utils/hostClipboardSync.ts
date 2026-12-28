export interface HostClipboardSyncState {
  paused: boolean;
  excludePasswords: boolean;
}

export type HostClipboardSyncUpdateResult =
  | { ok: true; policy: HostClipboardSyncState }
  | { ok: false; error: string };

export async function patchHostClipboardSyncPolicy(
  patch: Partial<HostClipboardSyncState>,
  {
    fetchImpl = fetch,
    headers = {},
  }: {
    fetchImpl?: typeof fetch;
    headers?: Record<string, string>;
  } = {},
): Promise<HostClipboardSyncUpdateResult> {
  try {
    const res = await fetchImpl('/api/clipboard/host-sync', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(patch),
    });

    let payload: Record<string, unknown> | null = null;
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      payload = null;
    }

    if (!res.ok) {
      const errorMessage =
        payload && typeof payload.error === 'string' && payload.error.trim()
          ? payload.error.trim()
          : 'Failed to update host clipboard sync';
      return { ok: false, error: errorMessage };
    }

    const nested =
      payload &&
      payload.hostClipboardSync &&
      typeof payload.hostClipboardSync === 'object'
        ? (payload.hostClipboardSync as Record<string, unknown>)
        : payload;

    const paused =
      nested && typeof nested.paused === 'boolean'
        ? nested.paused
        : Boolean(patch.paused);
    const excludePasswords =
      nested && typeof nested.excludePasswords === 'boolean'
        ? nested.excludePasswords
        : patch.excludePasswords !== false;

    return {
      ok: true,
      policy: {
        paused,
        excludePasswords,
      },
    };
  } catch (err) {
    const errorMessage =
      err instanceof Error && err.message
        ? err.message
        : 'Failed to update host clipboard sync';
    return { ok: false, error: errorMessage };
  }
}
