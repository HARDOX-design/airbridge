import { useCallback, useEffect, useRef } from 'react';
import {
  focusElement,
  resolveFocusTarget,
  resolveListRemovalTarget,
  type FocusElementOptions,
  type FocusTargetResolver,
} from '../utils/focusManagement.ts';

export interface ScheduleFocusOptions extends FocusElementOptions {
  fallback?: FocusTargetResolver;
}

export interface ListRemovalFocusOptions<K> extends ScheduleFocusOptions {
  orderedKeys: readonly K[];
  removedKey: K;
  getElement: (key: K) => HTMLElement | null | undefined;
}

export interface FocusTransitionScheduler {
  scheduleFocus: (target: FocusTargetResolver, options?: ScheduleFocusOptions) => void;
  scheduleListRemovalFocus: <K>(options: ListRemovalFocusOptions<K>) => void;
  cancel: () => void;
}

export interface FrameSchedulerAdapter {
  requestFrame: (callback: FrameRequestCallback) => number;
  cancelFrame: (id: number) => void;
}

function getDefaultFrameAdapter(): FrameSchedulerAdapter {
  if (
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function' &&
    typeof window.cancelAnimationFrame === 'function'
  ) {
    return {
      requestFrame: (cb) => window.requestAnimationFrame(cb),
      cancelFrame: (id) => window.cancelAnimationFrame(id),
    };
  }
  return {
    requestFrame: (cb) => Number(globalThis.setTimeout(() => cb(Date.now()), 0)),
    cancelFrame: (id) => globalThis.clearTimeout(id),
  };
}

export function createFocusTransitionScheduler(
  adapter: FrameSchedulerAdapter = getDefaultFrameAdapter()
): FocusTransitionScheduler {
  let pendingFrameId: number | null = null;

  const cancel = () => {
    if (pendingFrameId !== null) {
      adapter.cancelFrame(pendingFrameId);
      pendingFrameId = null;
    }
  };

  const scheduleFocus = (target: FocusTargetResolver, options: ScheduleFocusOptions = {}) => {
    cancel();
    pendingFrameId = adapter.requestFrame(() => {
      pendingFrameId = null;
      const primary = resolveFocusTarget(target);
      if (focusElement(primary, options)) {
        return;
      }
      if (options.fallback !== undefined) {
        const fallbackEl = resolveFocusTarget(options.fallback);
        focusElement(fallbackEl, options);
      }
    });
  };

  const scheduleListRemovalFocus = <K>(options: ListRemovalFocusOptions<K>) => {
    scheduleFocus(
      () =>
        resolveListRemovalTarget(
          options.orderedKeys,
          options.removedKey,
          options.getElement,
          options.fallback,
          { requireVisible: options.requireVisible }
        ),
      options
    );
  };

  return {
    scheduleFocus,
    scheduleListRemovalFocus,
    cancel,
  };
}

export interface UseFocusTransitionOptions<T = unknown> extends FocusElementOptions {
  /** State key whose post-mount changes trigger resolveTarget. */
  transitionKey?: T;
  /** Disable state-keyed transitions when false. Defaults to true. */
  enabled?: boolean;
  /** Returns the target element to focus when transitionKey changes. */
  resolveTarget?: (currentKey: T, previousKey: T) => HTMLElement | null | undefined;
  /** Optional fallback element when resolveTarget yields null or an unfocusable node. */
  fallbackTarget?: FocusTargetResolver;
}

export function useFocusTransition<T = unknown>(
  options: UseFocusTransitionOptions<T> = {}
): FocusTransitionScheduler {
  const {
    transitionKey,
    enabled = true,
    resolveTarget,
    fallbackTarget,
    preventScroll = true,
    allowProgrammaticTabIndex = false,
    requireVisible = true,
  } = options;

  const schedulerRef = useRef<FocusTransitionScheduler | null>(null);
  const hasMountedRef = useRef(false);
  const previousKeyRef = useRef<T | undefined>(undefined);
  const resolveTargetRef = useRef(resolveTarget);
  const fallbackTargetRef = useRef(fallbackTarget);

  const getScheduler = useCallback((): FocusTransitionScheduler => {
    if (!schedulerRef.current) {
      schedulerRef.current = createFocusTransitionScheduler();
    }
    return schedulerRef.current;
  }, []);

  useEffect(() => {
    resolveTargetRef.current = resolveTarget;
    fallbackTargetRef.current = fallbackTarget;
  }, [fallbackTarget, resolveTarget]);

  const cancel = useCallback(() => {
    schedulerRef.current?.cancel();
  }, []);

  const scheduleFocus = useCallback(
    (target: FocusTargetResolver, scheduleOptions?: ScheduleFocusOptions) => {
      getScheduler().scheduleFocus(target, scheduleOptions);
    },
    [getScheduler]
  );

  const scheduleListRemovalFocus = useCallback(
    <K,>(removalOptions: ListRemovalFocusOptions<K>) => {
      getScheduler().scheduleListRemovalFocus(removalOptions);
    },
    [getScheduler]
  );

  useEffect(() => {
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      previousKeyRef.current = transitionKey;
      return;
    }

    const previousKey = previousKeyRef.current;
    if (Object.is(previousKey, transitionKey)) {
      return;
    }
    previousKeyRef.current = transitionKey;

    if (!enabled || !resolveTargetRef.current) {
      return;
    }

    const nextKey = transitionKey as T;
    const prevKey = previousKey as T;
    scheduleFocus(() => resolveTargetRef.current?.(nextKey, prevKey), {
      preventScroll,
      allowProgrammaticTabIndex,
      requireVisible,
      fallback: () => resolveFocusTarget(fallbackTargetRef.current),
    });
  }, [
    allowProgrammaticTabIndex,
    enabled,
    preventScroll,
    requireVisible,
    scheduleFocus,
    transitionKey,
  ]);

  useEffect(() => cancel, [cancel]);

  return {
    scheduleFocus,
    scheduleListRemovalFocus,
    cancel,
  };
}
