import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  getDesktopNotificationPermission,
  isDesktopNotificationSupported,
  notifyIfHidden,
  requestDesktopNotificationPermission,
  shouldNotifyPeerEvent,
} from '../src/utils/desktopNotifications.ts';

interface RecordedNotification {
  title: string;
  options: NotificationOptions | undefined;
  onclick: ((ev: Event) => unknown) | null;
  closed: boolean;
  close: () => void;
}

describe('desktopNotifications', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');

  function restoreGlobals() {
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
    if (originalDocument) {
      Object.defineProperty(globalThis, 'document', originalDocument);
    } else {
      delete (globalThis as Record<string, unknown>).document;
    }
  }

  function installBrowserMocks(opts: {
    visibilityState?: DocumentVisibilityState;
    permission?: NotificationPermission;
    requestPermissionResult?: NotificationPermission;
    throwOnConstruct?: boolean;
    throwOnRequest?: boolean;
    omitNotification?: boolean;
  } = {}) {
    const created: RecordedNotification[] = [];
    let focusCalls = 0;
    let requestCalls = 0;

    const mockDoc = {
      visibilityState: opts.visibilityState ?? 'hidden',
    };

    const mockWindow: Record<string, unknown> = {
      focus: () => {
        focusCalls += 1;
      },
    };

    if (!opts.omitNotification) {
      class MockNotification {
        static permission: NotificationPermission = opts.permission ?? 'granted';
        static requestPermission(): Promise<NotificationPermission> {
          requestCalls += 1;
          if (opts.throwOnRequest) {
            throw new Error('Blocked on insecure origin');
          }
          const next = opts.requestPermissionResult ?? 'granted';
          MockNotification.permission = next;
          return Promise.resolve(next);
        }

        title: string;
        options: NotificationOptions | undefined;
        onclick: ((ev: Event) => unknown) | null = null;
        closed = false;

        constructor(title: string, options?: NotificationOptions) {
          if (opts.throwOnConstruct) {
            throw new Error('Notification constructor blocked');
          }
          this.title = title;
          this.options = options;
          created.push(this);
        }

        close() {
          this.closed = true;
        }
      }

      mockWindow.Notification = MockNotification;
    }

    Object.defineProperty(globalThis, 'window', {
      value: mockWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: mockDoc,
      configurable: true,
      writable: true,
    });

    return {
      created,
      getFocusCalls: () => focusCalls,
      getRequestCalls: () => requestCalls,
      setVisibility: (state: DocumentVisibilityState) => {
        mockDoc.visibilityState = state;
      },
    };
  }

  afterEach(() => {
    restoreGlobals();
  });

  describe('notifyIfHidden', () => {
    it('dispatches a notification with tag when hidden and permission is granted', () => {
      const env = installBrowserMocks({ visibilityState: 'hidden', permission: 'granted' });

      const result = notifyIfHidden({
        enabled: true,
        title: 'Incoming transfer from Pixel 9',
        body: '2 files waiting for review',
        tag: 'airbridge-transfer-review-sess-1',
      });

      assert.ok(result);
      assert.equal(env.created.length, 1);
      assert.equal(env.created[0].title, 'Incoming transfer from Pixel 9');
      assert.equal(env.created[0].options?.body, '2 files waiting for review');
      assert.equal(env.created[0].options?.tag, 'airbridge-transfer-review-sess-1');
    });

    it('does not dispatch when the tab is visible', () => {
      const env = installBrowserMocks({ visibilityState: 'visible', permission: 'granted' });

      const result = notifyIfHidden({
        enabled: true,
        title: 'Files received',
        body: '1 file received',
        tag: 'airbridge-files',
      });

      assert.equal(result, null);
      assert.equal(env.created.length, 0);
    });

    it('does not dispatch when disabled by user preference', () => {
      const env = installBrowserMocks({ visibilityState: 'hidden', permission: 'granted' });

      const result = notifyIfHidden({
        enabled: false,
        title: 'Files received',
        body: '1 file received',
      });

      assert.equal(result, null);
      assert.equal(env.created.length, 0);
    });

    it('does not dispatch when permission is denied or default', () => {
      const deniedEnv = installBrowserMocks({ visibilityState: 'hidden', permission: 'denied' });
      assert.equal(notifyIfHidden({ enabled: true, title: 'Blocked' }), null);
      assert.equal(deniedEnv.created.length, 0);

      const defaultEnv = installBrowserMocks({ visibilityState: 'hidden', permission: 'default' });
      assert.equal(notifyIfHidden({ enabled: true, title: 'Not granted' }), null);
      assert.equal(defaultEnv.created.length, 0);
    });

    it('focuses the window and closes the notification when clicked', () => {
      const env = installBrowserMocks({ visibilityState: 'hidden', permission: 'granted' });

      const notification = notifyIfHidden({
        enabled: true,
        title: 'New message from Alex',
        body: 'Ready to sync?',
        tag: 'airbridge-chat-alex',
      });

      assert.ok(notification);
      assert.equal(env.getFocusCalls(), 0);
      assert.equal(env.created[0].closed, false);

      env.created[0].onclick?.({} as Event);

      assert.equal(env.getFocusCalls(), 1);
      assert.equal(env.created[0].closed, true);
    });

    it('returns null safely when Notification API is unsupported or throws', () => {
      installBrowserMocks({ visibilityState: 'hidden', omitNotification: true });
      assert.equal(isDesktopNotificationSupported(), false);
      assert.equal(getDesktopNotificationPermission(), 'unsupported');
      assert.equal(notifyIfHidden({ enabled: true, title: 'No API' }), null);

      const throwingEnv = installBrowserMocks({
        visibilityState: 'hidden',
        permission: 'granted',
        throwOnConstruct: true,
      });
      assert.equal(notifyIfHidden({ enabled: true, title: 'Throws' }), null);
      assert.equal(throwingEnv.created.length, 0);
    });
  });

  describe('requestDesktopNotificationPermission', () => {
    it('returns unsupported when Notification API is unavailable', async () => {
      installBrowserMocks({ omitNotification: true });
      const result = await requestDesktopNotificationPermission();
      assert.equal(result, 'unsupported');
    });

    it('returns granted immediately without re-prompting when already granted', async () => {
      const env = installBrowserMocks({ permission: 'granted' });
      const result = await requestDesktopNotificationPermission();
      assert.equal(result, 'granted');
      assert.equal(env.getRequestCalls(), 0);
    });

    it('returns denied immediately without re-prompting when already denied', async () => {
      const env = installBrowserMocks({ permission: 'denied' });
      const result = await requestDesktopNotificationPermission();
      assert.equal(result, 'denied');
      assert.equal(env.getRequestCalls(), 0);
    });

    it('requests permission from default state and returns the browser decision', async () => {
      const env = installBrowserMocks({ permission: 'default', requestPermissionResult: 'granted' });
      const result = await requestDesktopNotificationPermission();
      assert.equal(result, 'granted');
      assert.equal(env.getRequestCalls(), 1);
      assert.equal(getDesktopNotificationPermission(), 'granted');
    });

    it('returns unsupported safely if requestPermission throws on a restricted origin', async () => {
      installBrowserMocks({ permission: 'default', throwOnRequest: true });
      const result = await requestDesktopNotificationPermission();
      assert.equal(result, 'unsupported');
    });
  });

  describe('shouldNotifyPeerEvent', () => {
    it('suppresses self uploads and self device IDs', () => {
      assert.equal(
        shouldNotifyPeerEvent({ isSelfUpload: true, myDeviceId: 'dev-1', senderDeviceId: 'dev-2' }),
        false
      );
      assert.equal(
        shouldNotifyPeerEvent({ myDeviceId: 'dev-1', senderDeviceId: 'dev-1' }),
        false
      );
      assert.equal(
        shouldNotifyPeerEvent({ myDeviceName: 'MacBook Pro', senderName: 'macbook pro' }),
        false
      );
    });

    it('allows notifications for events from other peers', () => {
      assert.equal(
        shouldNotifyPeerEvent({ myDeviceId: 'dev-1', senderDeviceId: 'dev-2' }),
        true
      );
      assert.equal(
        shouldNotifyPeerEvent({ myDeviceName: 'MacBook Pro', senderName: 'Pixel 9' }),
        true
      );
      assert.equal(shouldNotifyPeerEvent({ myDeviceId: 'dev-1', senderDeviceId: null }), true);
    });
  });
});
