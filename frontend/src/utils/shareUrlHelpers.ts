import { serverUrl } from './serverUrl.ts';

export type ShareEndpoint = 'download' | 'encrypted-header' | 'preview' | 'entries';

export interface ShareEndpointUrlOptions {
  accessToken?: string;
  approvalToken?: string;
  itemIndex?: number | null;
  subPath?: string | null;
}

export function buildShareEndpointUrl(
  token: string,
  endpoint: ShareEndpoint,
  options: ShareEndpointUrlOptions = {}
): string {
  const params = new URLSearchParams();
  if (options.accessToken) params.set('access', options.accessToken);
  if (options.approvalToken) params.set('approval', options.approvalToken);
  if (options.itemIndex !== undefined && options.itemIndex !== null) {
    params.set('item', String(options.itemIndex));
  }
  if (options.subPath) {
    params.set('path', options.subPath);
  }

  const query = params.toString();
  const base = serverUrl(`/api/share/${encodeURIComponent(token)}/${endpoint}`);
  return query ? `${base}?${query}` : base;
}
