import { useCallback, useId, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import type { TranslationKey } from '../i18n/types.ts';
import { useTranslation } from '../i18n/useTranslation.ts';

export type TabPanelMode = 'per-tab' | 'shared';

export interface UseTabListOptions<T extends string> {
  tabs: readonly T[];
  activeTab: T;
  onChange: (nextTab: T) => void;
  labelKey?: TranslationKey;
  labelledBy?: string;
  panelMode?: TabPanelMode;
}

export interface TabListProps {
  role: 'tablist';
  'aria-label'?: string;
  'aria-labelledby'?: string;
}

export interface TabProps {
  ref: (el: HTMLButtonElement | null) => void;
  id: string;
  type: 'button';
  role: 'tab';
  'aria-selected': boolean;
  'aria-controls': string;
  tabIndex: 0 | -1;
  onClick: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
}

export interface TabPanelProps {
  id: string;
  role: 'tabpanel';
  'aria-labelledby': string;
}

export interface UseTabListResult<T extends string> {
  getTabListProps: () => TabListProps;
  getTabProps: (tabId: T) => TabProps;
  getTabPanelProps: (tabId?: T) => TabPanelProps;
  getTabId: (tabId: T) => string;
  getPanelId: (tabId?: T) => string;
}

export function useTabList<T extends string>({
  tabs,
  activeTab,
  onChange,
  labelKey,
  labelledBy,
  panelMode = 'per-tab',
}: UseTabListOptions<T>): UseTabListResult<T> {
  const { t } = useTranslation();
  const baseId = useId();
  const tabRefs = useRef<Map<T, HTMLButtonElement>>(new Map());

  const resolvedActiveTab: T | undefined = tabs.includes(activeTab)
    ? activeTab
    : tabs[0];

  const getTabId = useCallback(
    (tabId: T): string => `${baseId}-tab-${tabId}`,
    [baseId]
  );

  const getPanelId = useCallback(
    (tabId?: T): string => {
      if (panelMode === 'shared') {
        return `${baseId}-panel`;
      }
      const targetTab = tabId ?? resolvedActiveTab ?? activeTab;
      return `${baseId}-panel-${targetTab}`;
    },
    [activeTab, baseId, panelMode, resolvedActiveTab]
  );

  const getTabListProps = useCallback((): TabListProps => {
    const props: TabListProps = { role: 'tablist' };
    if (labelKey) props['aria-label'] = t(labelKey);
    if (labelledBy) props['aria-labelledby'] = labelledBy;
    return props;
  }, [labelKey, labelledBy, t]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLButtonElement>, currentTabId: T) => {
      if (tabs.length === 0) return;
      const currentIndex = tabs.indexOf(currentTabId);
      if (currentIndex === -1) return;

      let nextIndex: number | null = null;
      if (e.key === 'ArrowRight') {
        nextIndex = (currentIndex + 1) % tabs.length;
      } else if (e.key === 'ArrowLeft') {
        nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
      } else if (e.key === 'Home') {
        nextIndex = 0;
      } else if (e.key === 'End') {
        nextIndex = tabs.length - 1;
      }

      if (nextIndex !== null) {
        e.preventDefault();
        const nextTab = tabs[nextIndex];
        onChange(nextTab);
        tabRefs.current.get(nextTab)?.focus();
      }
    },
    [onChange, tabs]
  );

  const getTabProps = useCallback(
    (tabId: T): TabProps => {
      const isSelected = resolvedActiveTab === tabId;
      return {
        ref: (el: HTMLButtonElement | null) => {
          if (el) {
            tabRefs.current.set(tabId, el);
          } else {
            tabRefs.current.delete(tabId);
          }
        },
        id: getTabId(tabId),
        type: 'button',
        role: 'tab',
        'aria-selected': isSelected,
        'aria-controls': getPanelId(tabId),
        tabIndex: isSelected ? 0 : -1,
        onClick: () => onChange(tabId),
        onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => handleKeyDown(e, tabId),
      };
    },
    [getPanelId, getTabId, handleKeyDown, onChange, resolvedActiveTab]
  );

  const getTabPanelProps = useCallback(
    (tabId?: T): TabPanelProps => {
      const targetTab = panelMode === 'shared'
        ? (resolvedActiveTab ?? activeTab)
        : (tabId ?? resolvedActiveTab ?? activeTab);
      return {
        id: getPanelId(targetTab),
        role: 'tabpanel',
        'aria-labelledby': getTabId(targetTab),
      };
    },
    [activeTab, getPanelId, getTabId, panelMode, resolvedActiveTab]
  );

  return {
    getTabListProps,
    getTabProps,
    getTabPanelProps,
    getTabId,
    getPanelId,
  };
}
