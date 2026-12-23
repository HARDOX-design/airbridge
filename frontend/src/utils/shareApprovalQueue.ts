export interface PendingShareRequest {
  id: string;
  deviceLabel: string;
  action: 'download' | 'upload';
  itemIndex: number | null;
  summary: string;
  status: string;
  createdAt: number;
  expiresAt: number;
}

export interface ShareLinkRecord {
  id: string;
  token: string;
  sharePath: string;
  mode: 'send' | 'receive';
  path: string;
  items: Array<{
    index: number;
    relPath: string;
    name: string;
    isDirectory: boolean;
    size: number;
    fileCount: number | null;
  }>;
  isBundle: boolean;
  dropFolder: string | null;
  name: string;
  isDirectory: boolean;
  size: number;
  fileCount: number | null;
  createdAt: number;
  expiresAt: number;
  expiresIn: string;
  requirePin: boolean;
  pin: string | null;
  maxDownloads?: number | null;
  singleUse: boolean;
  autoAccept: boolean;
  downloadCount: number;
  uploadCount: number;
  pendingRequests: PendingShareRequest[];
  revoked: boolean;
}

export interface QueuedShareRequest {
  link: ShareLinkRecord;
  request: PendingShareRequest;
}

export interface ShareRequestDecisionResult {
  ok: boolean;
  link?: ShareLinkRecord;
  error?: string;
}

export function filterPendingShareRequests(
  pendingRequests: PendingShareRequest[] | null | undefined,
  nowMs?: number
): PendingShareRequest[] {
  if (!Array.isArray(pendingRequests) || pendingRequests.length === 0) return [];
  return pendingRequests.filter((request) => {
    if (request.status && request.status !== 'pending') return false;
    if (typeof nowMs === 'number' && request.expiresAt <= nowMs) return false;
    return true;
  });
}

export function collectPendingShareRequests(
  links: ShareLinkRecord[],
  nowMs?: number,
  excludeLinkId?: string | null
): QueuedShareRequest[] {
  const queue: QueuedShareRequest[] = [];
  for (const link of links) {
    if (link.revoked) continue;
    if (typeof nowMs === 'number' && link.expiresAt <= nowMs) continue;
    if (excludeLinkId && link.id === excludeLinkId) continue;
    const pending = filterPendingShareRequests(link.pendingRequests, nowMs);
    for (const request of pending) {
      queue.push({ link, request });
    }
  }
  queue.sort((a, b) => a.request.createdAt - b.request.createdAt);
  return queue;
}

export function countPendingShareRequests(links: ShareLinkRecord[], nowMs?: number): number {
  return collectPendingShareRequests(links, nowMs).length;
}

export function formatShareRequestActionText(entry: QueuedShareRequest): string {
  const { link, request } = entry;
  if (request.action === 'upload') {
    const summary = request.summary?.trim();
    if (summary && summary.toLowerCase() !== 'upload request') {
      return `requested to upload (${summary}) to ${link.name}`;
    }
    return `requested to upload to ${link.name}`;
  }
  return `requested to download ${link.name}`;
}

export function formatShareRequestAnnouncement(entry: QueuedShareRequest): string {
  const actionText = formatShareRequestActionText(entry);
  return `Share request from ${entry.request.deviceLabel}: ${actionText}. Use Accept or Decline in the share request banner.`;
}
