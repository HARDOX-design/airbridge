import type { TranslationKey } from '../i18n/types';
import type { RemoteInputCapability, ServerCapabilities } from './serverCapabilities';

export function getRemoteInputCapabilities(
  capabilities: ServerCapabilities | null | undefined
): RemoteInputCapability | null {
  const raw = capabilities?.remoteInputControl;
  if (raw === false) {
    return { pointer: false, keyboard: false, presenter: false, permissionRequired: false };
  }
  if (raw && typeof raw === 'object') {
    return {
      pointer: Boolean(raw.pointer),
      keyboard: Boolean(raw.keyboard),
      presenter: Boolean(raw.presenter),
      permissionRequired: Boolean(raw.permissionRequired),
      platform: typeof raw.platform === 'string' ? raw.platform : undefined,
      backend: typeof raw.backend === 'string' ? raw.backend : undefined,
    };
  }
  return null;
}

export const MAX_POINTER_DELTA = 120;
export const MAX_SCROLL_DELTA = 40;
export const MAX_KEYBOARD_TEXT_BYTES = 256;
export const POINTER_COALESCE_INTERVAL_MS = 16;

export interface RevokeShortcutKeyEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/**
 * Returns the conflict-free revoke shortcut label for the host platform:
 * Cmd+Option+Shift+R on macOS and Ctrl+Alt+Shift+R on Windows/Linux.
 */
export function getRemoteInputRevokeShortcutLabel(isMac: boolean): string {
  return isMac ? 'Cmd+Option+Shift+R' : 'Ctrl+Alt+Shift+R';
}

/**
 * Matches the conflict-free emergency revoke chord:
 * - macOS: Cmd+Option+Shift+R
 * - Windows/Linux: Ctrl+Alt+Shift+R
 * Checks both `code === 'KeyR'` (handles macOS Option-key remapping such as '‰')
 * and `key.toLowerCase() === 'r'`. Never matches Ctrl+Shift+Escape.
 */
export function isRemoteInputRevokeShortcut(
  e: RevokeShortcutKeyEvent,
  isMac: boolean
): boolean {
  if (!e.shiftKey || !e.altKey) return false;
  const primaryModifier = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!primaryModifier) return false;
  if (e.code === 'KeyR') return true;
  return typeof e.key === 'string' && e.key.toLowerCase() === 'r';
}

export type RemoteInputMode = 'touchpad' | 'keyboard' | 'presenter';

export type MouseActionType =
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'middle_click'
  | 'down'
  | 'up'
  | 'scroll';

export type MouseButtonType = 'left' | 'right' | 'middle';

export type SpecialKey =
  | 'enter'
  | 'backspace'
  | 'tab'
  | 'escape'
  | 'space'
  | 'delete'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'home'
  | 'end'
  | 'pageup'
  | 'pagedown'
  | 'f5'
  | 'b';

export type KeyboardModifier = 'ctrl' | 'alt' | 'shift' | 'meta';

export type PresenterAction = 'next' | 'previous' | 'start' | 'stop' | 'blank';

export interface PointerDeltaPayload {
  dx: number;
  dy: number;
  scrollX?: number;
  scrollY?: number;
}

export interface RemoteInputActivity {
  active: boolean;
  deviceId?: string;
  deviceName?: string;
  kind?: string;
  timestamp: number;
}

export interface InputErrorPayload {
  code?: unknown;
  reason?: unknown;
  message?: unknown;
}

function clampFiniteInt(value: number, maxAbs: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value);
  if (rounded > maxAbs) return maxAbs;
  if (rounded < -maxAbs) return -maxAbs;
  return rounded;
}

export function clampPointerDelta(value: number): number {
  return clampFiniteInt(value, MAX_POINTER_DELTA);
}

export function clampScrollDelta(value: number): number {
  return clampFiniteInt(value, MAX_SCROLL_DELTA);
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

/**
 * Splits a UTF-8 string into chunks each <= maxBytes without splitting code points.
 */
export function splitKeyboardTextChunks(
  text: string,
  maxBytes = MAX_KEYBOARD_TEXT_BYTES
): string[] {
  if (!text) return [];
  const limit = Math.max(4, Math.floor(maxBytes));
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;

  for (const ch of text) {
    const chBytes = utf8ByteLength(ch);
    if (currentBytes + chBytes > limit && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

export function normalizeRemoteInputActivity(
  raw: unknown
): RemoteInputActivity | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const timestamp =
    typeof obj.timestamp === 'number' && Number.isFinite(obj.timestamp)
      ? obj.timestamp
      : Date.now();
  return {
    active: Boolean(obj.active),
    deviceId: typeof obj.deviceId === 'string' ? obj.deviceId : undefined,
    deviceName: typeof obj.deviceName === 'string' ? obj.deviceName : undefined,
    kind: typeof obj.kind === 'string' ? obj.kind : undefined,
    timestamp,
  };
}

export function resolveInputErrorTranslationKey(
  err: InputErrorPayload
): TranslationKey {
  const code =
    typeof err.code === 'string' ? err.code.trim().toUpperCase() : '';
  const reason =
    typeof err.reason === 'string' ? err.reason.trim().toLowerCase() : '';

  if (code === 'PERMISSION_DENIED' || reason === 'disabled_by_host') {
    return 'ws.inputErrorDisabled';
  }
  if (code === 'PERMISSION_REQUIRED' || reason === 'permission_required') {
    return 'ws.inputErrorPermissionRequired';
  }
  if (code === 'RATE_LIMITED' || reason === 'rate_limited') {
    return 'ws.inputErrorRateLimited';
  }
  if (code === 'CAPABILITY_UNAVAILABLE' || reason === 'capability_unavailable') {
    return 'ws.inputErrorUnavailable';
  }
  if (code === 'INVALID_ARGUMENT') {
    return 'ws.inputErrorInvalid';
  }
  return 'ws.inputErrorFailed';
}

export interface CoalescerTimers {
  setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

/**
 * Coalesces high-frequency pointer and scroll deltas over a 16ms (~60 Hz) window
 * so mobile touchmove bursts stream smoothly without saturating the WebSocket.
 */
export class PointerDeltaCoalescer {
  private dx = 0;
  private dy = 0;
  private scrollX = 0;
  private scrollY = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly intervalMs: number;
  private readonly onFlush: (payload: PointerDeltaPayload) => void;
  private readonly setTimeoutFn: (
    cb: () => void,
    ms: number
  ) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;

  constructor(
    onFlush: (payload: PointerDeltaPayload) => void,
    intervalMs = POINTER_COALESCE_INTERVAL_MS,
    timers: CoalescerTimers = {}
  ) {
    this.onFlush = onFlush;
    this.intervalMs = Math.max(1, intervalMs);
    this.setTimeoutFn =
      timers.setTimeoutFn || ((cb, ms) => setTimeout(cb, ms));
    this.clearTimeoutFn =
      timers.clearTimeoutFn || ((id) => clearTimeout(id));
  }

  enqueue(delta: PointerDeltaPayload): void {
    if (Number.isFinite(delta.dx)) this.dx += delta.dx;
    if (Number.isFinite(delta.dy)) this.dy += delta.dy;
    if (delta.scrollX !== undefined && Number.isFinite(delta.scrollX)) {
      this.scrollX += delta.scrollX;
    }
    if (delta.scrollY !== undefined && Number.isFinite(delta.scrollY)) {
      this.scrollY += delta.scrollY;
    }
    if (this.timer === null) {
      this.timer = this.setTimeoutFn(() => {
        this.timer = null;
        this.flush();
      }, this.intervalMs);
    }
  }

  flush(): void {
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    const dx = clampPointerDelta(this.dx);
    const dy = clampPointerDelta(this.dy);
    const scrollX = clampScrollDelta(this.scrollX);
    const scrollY = clampScrollDelta(this.scrollY);
    this.dx = 0;
    this.dy = 0;
    this.scrollX = 0;
    this.scrollY = 0;
    if (dx === 0 && dy === 0 && scrollX === 0 && scrollY === 0) {
      return;
    }
    const payload: PointerDeltaPayload = { dx, dy };
    if (scrollX !== 0) payload.scrollX = scrollX;
    if (scrollY !== 0) payload.scrollY = scrollY;
    this.onFlush(payload);
  }

  reset(): void {
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    this.dx = 0;
    this.dy = 0;
    this.scrollX = 0;
    this.scrollY = 0;
  }
}
