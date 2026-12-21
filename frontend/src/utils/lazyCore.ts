import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

export interface NavigatorConnectionLike {
  connection?: {
    saveData?: boolean;
  };
}

export function isSaveDataEnabled(nav?: NavigatorConnectionLike | null): boolean {
  const target =
    nav !== undefined
      ? nav
      : typeof navigator !== 'undefined'
        ? (navigator as NavigatorConnectionLike)
        : null;
  return Boolean(target?.connection?.saveData);
}

export interface LazyModuleOptions {
  shouldSkipPrefetch?: () => boolean;
}

export interface LazyModuleEntry<T extends ComponentType<any>> {
  Component: LazyExoticComponent<T>;
  preload: (options?: { force?: boolean }) => Promise<void>;
  isLoaded: () => boolean;
}

export function createLazyComponent<T extends ComponentType<any>>(
  loader: () => Promise<{ default: T }>,
  options?: LazyModuleOptions
): LazyModuleEntry<T> {
  let inFlight: Promise<{ default: T }> | null = null;
  let loaded = false;

  const load = (): Promise<{ default: T }> => {
    if (!inFlight) {
      inFlight = loader().then(
        (mod) => {
          loaded = true;
          return mod;
        },
        (err) => {
          inFlight = null;
          throw err;
        }
      );
    }
    return inFlight;
  };

  const Component = lazy(load);

  const preload = (preloadOptions?: { force?: boolean }): Promise<void> => {
    if (loaded) {
      return Promise.resolve();
    }
    const skip = options?.shouldSkipPrefetch
      ? options.shouldSkipPrefetch()
      : isSaveDataEnabled();
    if (!preloadOptions?.force && skip) {
      return Promise.resolve();
    }
    return load().then(
      () => undefined,
      () => undefined
    );
  };

  return {
    Component,
    preload,
    isLoaded: () => loaded,
  };
}

export interface PrefetchHandlers {
  onMouseEnter: () => void;
  onFocus: () => void;
  onTouchStart: () => void;
}

export function createPrefetchHandlers(preload: () => Promise<void>): PrefetchHandlers {
  const trigger = () => {
    void preload();
  };
  return {
    onMouseEnter: trigger,
    onFocus: trigger,
    onTouchStart: trigger,
  };
}
