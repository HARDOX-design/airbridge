export type DesktopNotificationPermissionState = NotificationPermission | 'unsupported';

export interface DesktopNotificationOptions {
  title: string;
  body?: string;
  tag?: string;
  icon?: string;
  enabled?: boolean;
}

export interface PeerEventIdentity {
  myDeviceId?: string | null;
  senderDeviceId?: string | null;
  isSelfUpload?: boolean;
  myDeviceName?: string | null;
  senderName?: string | null;
}

export function isDesktopNotificationSupported(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      'Notification' in window &&
      typeof window.Notification === 'function'
    );
  } catch {
    return false;
  }
}

export function getDesktopNotificationPermission(): DesktopNotificationPermissionState {
  if (!isDesktopNotificationSupported()) {
    return 'unsupported';
  }
  try {
    const permission = window.Notification.permission;
    if (permission === 'granted' || permission === 'denied' || permission === 'default') {
      return permission;
    }
    return 'unsupported';
  } catch {
    return 'unsupported';
  }
}

export async function requestDesktopNotificationPermission(): Promise<DesktopNotificationPermissionState> {
  if (!isDesktopNotificationSupported()) {
    return 'unsupported';
  }
  try {
    const current = window.Notification.permission;
    if (current === 'granted' || current === 'denied') {
      return current;
    }
    if (typeof window.Notification.requestPermission !== 'function') {
      return 'unsupported';
    }
    const result = await Promise.resolve(window.Notification.requestPermission());
    if (result === 'granted' || result === 'denied' || result === 'default') {
      return result;
    }
    return 'unsupported';
  } catch {
    return 'unsupported';
  }
}

export function shouldNotifyPeerEvent(identity: PeerEventIdentity): boolean {
  if (identity.isSelfUpload) {
    return false;
  }
  const myId = typeof identity.myDeviceId === 'string' ? identity.myDeviceId.trim() : '';
  const senderId = typeof identity.senderDeviceId === 'string' ? identity.senderDeviceId.trim() : '';
  if (senderId) {
    return !myId || senderId !== myId;
  }
  const myName = typeof identity.myDeviceName === 'string' ? identity.myDeviceName.trim().toLowerCase() : '';
  const senderName = typeof identity.senderName === 'string' ? identity.senderName.trim().toLowerCase() : '';
  if (senderName && myName) {
    return senderName !== myName;
  }
  return true;
}

export function notifyIfHidden(options: DesktopNotificationOptions): Notification | null {
  if (options.enabled === false) {
    return null;
  }
  if (!isDesktopNotificationSupported()) {
    return null;
  }
  try {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      return null;
    }
    if (window.Notification.permission !== 'granted') {
      return null;
    }
    const notificationInit: NotificationOptions = {};
    if (typeof options.body === 'string' && options.body.length > 0) {
      notificationInit.body = options.body;
    }
    if (typeof options.tag === 'string' && options.tag.length > 0) {
      notificationInit.tag = options.tag;
    }
    if (typeof options.icon === 'string' && options.icon.length > 0) {
      notificationInit.icon = options.icon;
    }
    const notification = new window.Notification(options.title, notificationInit);
    notification.onclick = () => {
      try {
        window.focus();
      } catch {}
      try {
        notification.close();
      } catch {}
    };
    return notification;
  } catch {
    return null;
  }
}
