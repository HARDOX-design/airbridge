import React from 'react';

const SHORTCUT_KEY_BADGE_BASE_CLASSES =
  'hidden sm:inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none';

export interface ShortcutKeyBadgeProps {
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

export const ShortcutKeyBadge: React.FC<ShortcutKeyBadgeProps> = ({
  children,
  className,
  style,
}) => (
  <kbd
    aria-hidden="true"
    lang="en"
    className={
      className ? `${SHORTCUT_KEY_BADGE_BASE_CLASSES} ${className}` : SHORTCUT_KEY_BADGE_BASE_CLASSES
    }
    style={style}
  >
    {children}
  </kbd>
);
