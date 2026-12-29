import { copyToClipboard } from './clipboard';
import { requestHostAction } from './hostActions';
import { isCapabilitySupported, type ServerCapabilities } from './serverCapabilities';
import { formatUrlPreview, normalizeHandoffUrl, validateStrictHandoffUrl } from './urlLinks';
import { translate } from '../i18n/locale';
import type { SupportedLocale } from '../i18n/types';
import type { ConnectedDevice, ShowToastOptions } from '../hooks/useWebSocket';

type ShowToastFn = (
  msg: string,
  type?: 'info' | 'success' | 'error' | 'warning',
  options?: ShowToastOptions
) => void;

export interface IncomingOpenUrlContext {
  data: Record<string, unknown>;
  myDeviceId: string;
  devices: ConnectedDevice[];
  getActiveLocale: () => SupportedLocale;
  getServerInfo: () => { isHost?: boolean; capabilities?: ServerCapabilities } | null;
  showToast: ShowToastFn;
}

export function handleIncomingOpenUrlRequest(ctx: IncomingOpenUrlContext): void {
  const { data, myDeviceId, devices, getActiveLocale, getServerInfo, showToast } = ctx;
  const targetId = typeof data.targetDeviceId === 'string' ? data.targetDeviceId.trim() : '';
  if (targetId && myDeviceId && targetId !== myDeviceId) {
    return;
  }
  const validUrl = validateStrictHandoffUrl(typeof data.url === 'string' ? data.url : '');
  if (!validUrl) {
    return;
  }
  const activeLocale = getActiveLocale();
  const senderId = typeof data.fromId === 'string' ? data.fromId.trim() : '';
  const matchedSender = senderId ? devices.find((d) => d.id === senderId) : undefined;
  const senderName =
    (typeof data.fromName === 'string' && data.fromName.trim()) ||
    (typeof data.from === 'string' && data.from.trim()) ||
    matchedSender?.name ||
    translate(activeLocale, 'common.unknownDevice');

  showToast(translate(activeLocale, 'ws.urlReceivedFrom', { sender: senderName }), 'info', {
    detail: formatUrlPreview(validUrl),
    detailTitle: validUrl,
    durationMs: 15000,
    actions: [
      {
        label: translate(activeLocale, 'ws.openLink'),
        variant: 'primary',
        testId: 'url-handoff-open-btn',
        onClick: () => {
          const currentInfo = getServerInfo();
          const canUseHostEndpoint =
            Boolean(currentInfo?.isHost) &&
            isCapabilitySupported(currentInfo?.capabilities, 'openUrl');
          if (canUseHostEndpoint) {
            const localeForOpen = getActiveLocale();
            void requestHostAction(
              '/api/open-url',
              { url: validUrl },
              {
                forbiddenError: translate(localeForOpen, 'ws.urlOpenFailed'),
                fallbackError: translate(localeForOpen, 'tools.openUrlFailed'),
                networkError: translate(localeForOpen, 'tools.openUrlError'),
                unavailableError: translate(localeForOpen, 'errors.featureUnavailable'),
              }
            ).then((res) => {
              if (!res.ok) {
                const opened = window.open(validUrl, '_blank', 'noopener,noreferrer');
                if (!opened) {
                  showToast(translate(getActiveLocale(), 'ws.urlOpenFailed'), 'error');
                }
              }
            });
            return;
          }
          const opened = window.open(validUrl, '_blank', 'noopener,noreferrer');
          if (!opened) {
            showToast(translate(getActiveLocale(), 'ws.urlOpenFailed'), 'error');
          }
        },
      },
      {
        label: translate(activeLocale, 'common.copy'),
        variant: 'secondary',
        testId: 'url-handoff-copy-btn',
        onClick: () => {
          void copyToClipboard(validUrl).then((ok) => {
            if (ok) {
              showToast(translate(getActiveLocale(), 'clipboard.copied'), 'success');
            } else {
              showToast(translate(getActiveLocale(), 'pairing.linkCopyFailed'), 'error');
            }
          });
        },
      },
    ],
  });
}

export function handleOpenUrlSent(
  data: Record<string, unknown>,
  pendingTargets: Map<string, string>,
  devices: ConnectedDevice[],
  activeLocale: SupportedLocale,
  showToast: ShowToastFn
): void {
  const targetId = typeof data.targetDeviceId === 'string' ? data.targetDeviceId.trim() : '';
  const rememberedLabel = targetId ? pendingTargets.get(targetId) : undefined;
  if (targetId) {
    pendingTargets.delete(targetId);
  }
  const matchedTarget = targetId ? devices.find((d) => d.id === targetId) : undefined;
  const targetName =
    rememberedLabel ||
    matchedTarget?.roomAlias ||
    matchedTarget?.name ||
    translate(activeLocale, 'common.unknownDevice');
  showToast(translate(activeLocale, 'ws.urlSentToDevice', { device: targetName }), 'success');
}

export function handleOpenUrlError(
  data: Record<string, unknown>,
  pendingTargets: Map<string, string>,
  activeLocale: SupportedLocale,
  showToast: ShowToastFn
): void {
  const targetId = typeof data.targetDeviceId === 'string' ? data.targetDeviceId.trim() : '';
  if (targetId) {
    pendingTargets.delete(targetId);
  }
  const reason = typeof data.reason === 'string' ? data.reason : '';
  let key:
    | 'ws.urlErrorTargetOffline'
    | 'ws.urlErrorTooLong'
    | 'ws.urlErrorRateLimited'
    | 'ws.urlErrorInvalidTarget'
    | 'ws.urlErrorInvalidUrl';
  switch (reason) {
    case 'target_offline':
      key = 'ws.urlErrorTargetOffline';
      break;
    case 'url_too_long':
      key = 'ws.urlErrorTooLong';
      break;
    case 'rate_limited':
      key = 'ws.urlErrorRateLimited';
      break;
    case 'invalid_target':
      key = 'ws.urlErrorInvalidTarget';
      break;
    case 'invalid_url':
    default:
      key = 'ws.urlErrorInvalidUrl';
      break;
  }
  showToast(translate(activeLocale, key), 'error');
}

export function prepareOutboundUrlHandoff(
  targetDeviceId: string,
  rawUrl: string
): { ok: true; targetDeviceId: string; url: string } | { ok: false; errorKey: 'ws.urlErrorInvalidTarget' | 'ws.urlErrorInvalidUrl' } {
  const cleanTargetId = typeof targetDeviceId === 'string' ? targetDeviceId.trim() : '';
  if (!cleanTargetId) {
    return { ok: false, errorKey: 'ws.urlErrorInvalidTarget' };
  }
  const normalizedUrl = normalizeHandoffUrl(rawUrl);
  if (!normalizedUrl) {
    return { ok: false, errorKey: 'ws.urlErrorInvalidUrl' };
  }
  return { ok: true, targetDeviceId: cleanTargetId, url: normalizedUrl };
}
