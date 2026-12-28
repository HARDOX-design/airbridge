import React, { useLayoutEffect, useRef } from 'react';
import { m, useMotionValue, animate, useReducedMotionConfig } from 'framer-motion';

interface SlidingIndicatorProps {
  activeKey: string | number;
  className?: string;
  style?: React.CSSProperties;
  /** Selector matching the active sibling element inside the positioned parent container. */
  activeSelector?: string;
  /** Visual geometry: full-box pill (default) or bottom-aligned underline. */
  variant?: 'pill' | 'underline';
  /** Underline thickness in pixels when `variant="underline"`. */
  underlineHeight?: number;
  stiffness?: number;
  damping?: number;
  /** Optional key that forces an immediate re-measure/re-snap (for example, language or layout changes). */
  measureKey?: string | number | boolean;
}

/**
 * Container-local sliding active pill driven by offset coordinates rather than
 * Framer Motion `layoutId`, keeping animations immune to page scroll clamping
 * (inside `position: fixed` headers/navs) and vertical sibling layout shifts.
 */
export const SlidingIndicator: React.FC<SlidingIndicatorProps> = ({
  activeKey,
  className = '',
  style,
  activeSelector = '[data-sliding-active="true"]',
  variant = 'pill',
  underlineHeight = 2,
  stiffness = 520,
  damping = 38,
  measureKey,
}) => {
  const indicatorRef = useRef<HTMLDivElement>(null);
  const hasSnappedRef = useRef(false);
  const prevKeyRef = useRef<string | number>(activeKey);
  const shouldReduceMotion = useReducedMotionConfig();

  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const width = useMotionValue(0);
  const height = useMotionValue(0);
  const opacity = useMotionValue(0);

  useLayoutEffect(() => {
    const el = indicatorRef.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;

    const activeStops: Array<{ stop: () => void }> = [];

    const stopAnimations = () => {
      while (activeStops.length > 0) {
        activeStops.pop()?.stop();
      }
    };

    const measureAndApply = (allowSpring: boolean) => {
      const target = parent.querySelector<HTMLElement>(activeSelector);
      if (!target || target.offsetWidth === 0 || target.offsetHeight === 0) {
        stopAnimations();
        opacity.jump(0);
        hasSnappedRef.current = false;
        return;
      }

      const nextX = target.offsetLeft;
      const nextY =
        variant === 'underline'
          ? target.offsetTop + target.offsetHeight - underlineHeight
          : target.offsetTop;
      const nextW = target.offsetWidth;
      const nextH = variant === 'underline' ? underlineHeight : target.offsetHeight;

      stopAnimations();

      if (!allowSpring || !hasSnappedRef.current || shouldReduceMotion) {
        x.jump(nextX);
        y.jump(nextY);
        width.jump(nextW);
        height.jump(nextH);
        opacity.jump(1);
        hasSnappedRef.current = true;
        return;
      }

      const spring = { type: 'spring' as const, stiffness, damping };
      opacity.jump(1);
      activeStops.push(
        animate(x, nextX, spring),
        animate(y, nextY, spring),
        animate(width, nextW, spring),
        animate(height, nextH, spring)
      );
    };

    const keyChanged = prevKeyRef.current !== activeKey;
    prevKeyRef.current = activeKey;
    const initialDir =
      typeof document !== 'undefined' ? document.documentElement.dir : '';
    const initialLang =
      typeof document !== 'undefined' ? document.documentElement.lang : '';
    const initialTarget = parent.querySelector<HTMLElement>(activeSelector);
    const initialTargetX = initialTarget?.offsetLeft ?? 0;
    const initialTargetY = initialTarget?.offsetTop ?? 0;
    const initialTargetW = initialTarget?.offsetWidth ?? 0;
    const initialTargetH = initialTarget?.offsetHeight ?? 0;
    measureAndApply(keyChanged);

    // Re-measure on the next frame only if document dir/lang or target geometry changed after layout effect,
    // so running spring animations on activeKey changes are not immediately canceled.
    let rafId = 0;
    if (typeof requestAnimationFrame !== 'undefined') {
      rafId = requestAnimationFrame(() => {
        const currentTarget = parent.querySelector<HTMLElement>(activeSelector);
        const dirChanged =
          typeof document !== 'undefined' &&
          (document.documentElement.dir !== initialDir ||
            document.documentElement.lang !== initialLang);
        const geometryChanged =
          currentTarget !== null &&
          (currentTarget.offsetLeft !== initialTargetX ||
            currentTarget.offsetTop !== initialTargetY ||
            currentTarget.offsetWidth !== initialTargetW ||
            currentTarget.offsetHeight !== initialTargetH);
        if (dirChanged || geometryChanged) {
          measureAndApply(false);
        }
      });
    }

    // Snap immediately whenever <html dir> or <html lang> flips (ResizeObserver does not fire on direction changes).
    let dirObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      dirObserver = new MutationObserver(() => {
        measureAndApply(false);
      });
      dirObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['dir', 'lang'],
      });
    }

    if (typeof ResizeObserver === 'undefined') {
      return () => {
        if (rafId) cancelAnimationFrame(rafId);
        dirObserver?.disconnect();
        stopAnimations();
      };
    }

    const activeTarget = parent.querySelector<HTMLElement>(activeSelector);
    let lastParentW = parent.clientWidth;
    let lastParentH = parent.clientHeight;
    let lastTargetX = activeTarget?.offsetLeft ?? 0;
    let lastTargetY = activeTarget?.offsetTop ?? 0;
    let lastTargetW = activeTarget?.offsetWidth ?? 0;
    let lastTargetH = activeTarget?.offsetHeight ?? 0;

    const observer = new ResizeObserver(() => {
      const target = parent.querySelector<HTMLElement>(activeSelector);
      const pw = parent.clientWidth;
      const ph = parent.clientHeight;
      const tx = target?.offsetLeft ?? 0;
      const ty = target?.offsetTop ?? 0;
      const tw = target?.offsetWidth ?? 0;
      const th = target?.offsetHeight ?? 0;
      // Ignore ResizeObserver's initial fire (and no-op notifications) so running springs are not canceled.
      if (
        hasSnappedRef.current &&
        pw === lastParentW &&
        ph === lastParentH &&
        tx === lastTargetX &&
        ty === lastTargetY &&
        tw === lastTargetW &&
        th === lastTargetH
      ) {
        return;
      }
      lastParentW = pw;
      lastParentH = ph;
      lastTargetX = tx;
      lastTargetY = ty;
      lastTargetW = tw;
      lastTargetH = th;
      measureAndApply(false);
    });
    observer.observe(parent);
    if (activeTarget) observer.observe(activeTarget);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      dirObserver?.disconnect();
      observer.disconnect();
      stopAnimations();
    };
  }, [activeKey, activeSelector, damping, height, measureKey, opacity, shouldReduceMotion, stiffness, underlineHeight, variant, width, x, y]);

  return (
    <m.div
      ref={indicatorRef}
      aria-hidden="true"
      className={`absolute top-0 left-0 pointer-events-none z-0 ${className}`}
      style={{
        ...style,
        x,
        y,
        width,
        height,
        opacity,
      }}
    />
  );
};
