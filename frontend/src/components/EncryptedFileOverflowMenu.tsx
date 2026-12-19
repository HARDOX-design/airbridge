import React, { useEffect, useId, useRef, useState } from 'react';
import { Download, MoreVertical } from 'lucide-react';
import { useTranslation } from '../i18n';
import {
  canActivateMenuItem,
  focusMenuItem,
  getMenuItems,
  getMenuKeyAction,
  getTriggerOpenFocusTarget,
  shouldCloseMenuOnFocusOut,
  type MenuFocusTarget,
} from '../utils/encryptedFileOverflowMenu';

export interface EncryptedFileOverflowMenuProps {
  fileName: string;
  disabled?: boolean;
  onDownloadEncrypted: () => void;
  closeSignal?: number;
}

export const EncryptedFileOverflowMenu: React.FC<EncryptedFileOverflowMenuProps> = ({
  fileName,
  disabled = false,
  onDownloadEncrypted,
  closeSignal = 0,
}) => {
  const { t } = useTranslation();
  const [openedAtSignal, setOpenedAtSignal] = useState<number | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusTargetRef = useRef<MenuFocusTarget | null>(null);
  const idPrefix = useId();
  const triggerId = `${idPrefix}-trigger`;
  const menuId = `${idPrefix}-menu`;
  const isOpen = openedAtSignal !== null && openedAtSignal === closeSignal;

  useEffect(() => {
    if (!isOpen) return;

    const target = pendingFocusTargetRef.current ?? 'first';
    pendingFocusTargetRef.current = null;
    focusMenuItem(getMenuItems(menuRef.current), target);

    const handlePointerDown = (event: MouseEvent) => {
      if (event.target instanceof Node && containerRef.current?.contains(event.target)) {
        return;
      }
      setOpenedAtSignal(null);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpenedAtSignal(null);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  const openMenu = (target: MenuFocusTarget) => {
    if (isOpen) {
      focusMenuItem(getMenuItems(menuRef.current), target);
      return;
    }
    pendingFocusTargetRef.current = target;
    setOpenedAtSignal(closeSignal);
  };

  const handleTriggerClick = () => {
    if (isOpen) {
      setOpenedAtSignal(null);
      return;
    }
    openMenu('first');
  };

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const focusTarget = getTriggerOpenFocusTarget(event.key);
    if (!focusTarget) return;
    event.preventDefault();
    event.stopPropagation();
    openMenu(focusTarget);
  };

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = getMenuItems(menuRef.current);
    const activeElement = document.activeElement;
    const currentIndex = items.findIndex((item) => item === activeElement);
    const action = getMenuKeyAction(event.key, currentIndex, items.length);

    if (action.type === 'focus') {
      event.preventDefault();
      event.stopPropagation();
      focusMenuItem(items, action.index);
      return;
    }

    if (action.type === 'close') {
      if (action.preventDefault) {
        event.preventDefault();
      }
      if (action.stopPropagation) {
        event.stopPropagation();
      }
      setOpenedAtSignal(null);
      if (action.restoreFocus) {
        triggerRef.current?.focus();
      }
    }
  };

  const handleContainerBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    if (!isOpen) return;
    if (shouldCloseMenuOnFocusOut(containerRef.current, event.relatedTarget)) {
      setOpenedAtSignal(null);
    }
  };

  const handleDownloadClick = () => {
    if (!canActivateMenuItem(disabled)) return;
    setOpenedAtSignal(null);
    onDownloadEncrypted();
    triggerRef.current?.focus();
  };

  return (
    <div className="relative" ref={containerRef} onBlur={handleContainerBlur}>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
        className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
        style={{ color: 'var(--text-secondary)' }}
        title={t('encryptedMenu.moreActions')}
        aria-label={`${t('encryptedMenu.moreActions')}: ${fileName}`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
      >
        <MoreVertical className="w-4 h-4" />
      </button>
      {isOpen && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-labelledby={triggerId}
          onKeyDown={handleMenuKeyDown}
          className="absolute end-0 mt-1 w-48 rounded-xl shadow-lg py-1 z-30"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
          }}
        >
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            aria-disabled={disabled || undefined}
            onClick={handleDownloadClick}
            className="w-full text-start px-3 py-2 text-xs flex items-center gap-2 transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06] aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
            style={{ color: 'var(--text-primary)' }}
          >
            <Download className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
            <span>{t('encryptedMenu.downloadRaw')}</span>
          </button>
        </div>
      )}
    </div>
  );
};
