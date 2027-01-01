import { getFallbackLang, translate, translateOfficeError } from '../i18n/locale';
import { buildServerErrorToast, getActiveLocale } from '../hooks/wsErrorHelpers';
import {
  setDeviceAuthToken,
  setDeviceId,
  setDeviceName as persistDeviceName,
  setDownloadToken,
  setOfficePinSession,
  setSessionAuthToken,
} from './device';
import { serverUrl } from './serverUrl';

export interface OfficeAuthApiResponse {
  success: boolean;
  deviceId?: string;
  deviceToken?: string;
  token?: string;
  downloadToken?: string;
  pendingApproval?: boolean;
  message?: string;
  error?: string;
  errorCode?: string;
  waitSeconds?: number;
  currentCount?: number;
  maxParticipants?: number;
  maxLength?: number;
}

export type OfficeAuthRequestOutcome =
  | {
      ok: true;
      data: OfficeAuthApiResponse;
      resolvedDeviceId: string;
      assignedDeviceId: string;
      resolvedDeviceName?: string;
      cleanPin?: string;
    }
  | {
      ok: false;
      toastMessage: string;
      returnMessage?: string;
      isFallback: boolean;
      lang?: string;
      severity: 'warning' | 'error';
      resolvedDeviceName?: string;
    };

export async function submitOfficeAuthRequest(params: {
  mode: 'pin' | 'code';
  credential: string;
  deviceId: string;
  deviceName: string;
  customDeviceName?: string;
}): Promise<OfficeAuthRequestOutcome> {
  const resolvedDeviceName =
    params.customDeviceName !== undefined
      ? persistDeviceName(params.customDeviceName)
      : undefined;
  const devName = resolvedDeviceName ?? params.deviceName;
  const isPin = params.mode === 'pin';
  const cleanPin = isPin ? params.credential.trim() : undefined;
  const cleanCode = isPin ? '' : params.credential.replace(/[^0-9]/g, '').trim();
  const locale = getActiveLocale();

  try {
    const res = await fetch(
      serverUrl(isPin ? '/api/office/verify-pin' : '/api/office/redeem-code'),
      {
        method: 'POST',
        ...(isPin ? {} : { credentials: 'same-origin' as const }),
        headers: {
          'Content-Type': 'application/json',
          ...(params.deviceId ? { 'x-airbridge-device-id': params.deviceId } : {}),
        },
        body: JSON.stringify(
          isPin
            ? {
                pin: cleanPin,
                deviceId: params.deviceId,
                deviceName: devName,
                name: devName,
              }
            : {
                code: cleanCode,
                deviceId: params.deviceId || undefined,
                deviceName: devName,
              }
        ),
      }
    );

    const data = (await res.json().catch(() => ({}))) as OfficeAuthApiResponse;

    if (res.ok && data.success) {
      if (cleanPin !== undefined) {
        setOfficePinSession(cleanPin);
      }
      const assignedDeviceId =
        typeof data.deviceId === 'string' && data.deviceId.trim() ? data.deviceId.trim() : '';
      if (assignedDeviceId) setDeviceId(assignedDeviceId);
      if (data.deviceToken) setDeviceAuthToken(data.deviceToken);
      if (data.token) setSessionAuthToken(data.token);
      if (data.downloadToken) setDownloadToken(data.downloadToken, 120000);

      return {
        ok: true,
        data,
        assignedDeviceId,
        resolvedDeviceId: assignedDeviceId || params.deviceId,
        resolvedDeviceName,
        cleanPin,
      };
    }

    if (isPin) {
      const toast = buildServerErrorToast({
        data,
        fallbackKey: 'ws.incorrectPinShort',
        severity: 'warning',
      });
      return {
        ok: false,
        toastMessage: toast.message,
        returnMessage: data.error,
        isFallback: Boolean(toast.options?.lang),
        lang: toast.options?.lang,
        severity: toast.type,
        resolvedDeviceName,
      };
    }

    const resolvedError = translateOfficeError(
      locale,
      typeof data?.errorCode === 'string' ? data.errorCode : undefined,
      {
        waitSeconds: data?.waitSeconds ?? '',
        currentCount: data?.currentCount ?? '',
        maxParticipants: data?.maxParticipants ?? '',
        maxLength: data?.maxLength ?? '',
      },
      typeof data?.error === 'string' ? data.error : undefined,
      'joinRoom.invalidCode'
    );
    return {
      ok: false,
      toastMessage: resolvedError.text,
      returnMessage: resolvedError.text,
      isFallback: resolvedError.isFallback,
      lang: getFallbackLang(locale, resolvedError.isFallback),
      severity: 'warning',
      resolvedDeviceName,
    };
  } catch {
    const msg = translate(
      locale,
      isPin ? 'ws.pinVerificationFailed' : 'joinRoom.networkError'
    );
    return {
      ok: false,
      toastMessage: msg,
      returnMessage: isPin ? 'Connection error' : msg,
      isFallback: false,
      severity: 'error',
      resolvedDeviceName,
    };
  }
}
