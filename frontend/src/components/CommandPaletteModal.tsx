import React, { useState, useEffect, useMemo, useRef, useId } from 'react';
import {
  Search,
  FolderOpen,
  Clipboard,
  MessageSquare,
  Wrench,
  QrCode,
  Shield,
  Sun,
  Moon,
  Volume2,
  Zap,
  Download,
  ArrowRight,
  CornerDownLeft,
} from 'lucide-react';
import type { UploadedFileItem } from '../hooks/useWebSocket';
import type { TabType } from '../utils/uiPreferences';
import { AccessibleModal } from './AccessibleModal';
import { useTranslation } from '../i18n';

interface CommandItem {
  id: string;
  label: string;
  subtitle: string;
  category: string;
  icon: React.ReactNode;
  onSelect: () => void;
}

interface CommandPaletteModalProps {
  isOpen: boolean;
  onClose: () => void;
  theme: 'dark' | 'light';
  files: UploadedFileItem[];
  onNavigate: (tab: TabType) => void;
  onToggleTheme: () => void;
  onOpenQR: () => void;
  onOpenSecurity: () => void;
  onRingPhone: () => void;
  onPingMac: () => void;
  onDownloadFile: (file: UploadedFileItem) => void;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  isOpen,
  onClose,
  theme,
  files,
  onNavigate,
  onToggleTheme,
  onOpenQR,
  onOpenSecurity,
  onRingPhone,
  onPingMac,
  onDownloadFile,
}) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const idPrefix = useId();
  const listboxId = `${idPrefix}-listbox`;

  const [prevIsOpen, setPrevIsOpen] = useState(isOpen);
  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen);
    if (isOpen) {
      setQuery('');
      setActiveIndex(0);
    }
  }

  const items = useMemo<CommandItem[]>(() => {
    const navCat = t('commandPalette.groupNav');
    const actCat = t('commandPalette.groupActions');
    const vaultCat = t('fileTransfer.sharedVault');
    const base: CommandItem[] = [
      {
        id: 'nav-files',
        label: t('nav.files'),
        subtitle: t('fileTransfer.sharedVault'),
        category: navCat,
        icon: <FolderOpen className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />,
        onSelect: () => onNavigate('files'),
      },
      {
        id: 'nav-clipboard',
        label: t('clipboard.title'),
        subtitle: t('clipboard.subtitle'),
        category: navCat,
        icon: <Clipboard className="w-4 h-4 text-[#10B981]" />,
        onSelect: () => onNavigate('clipboard'),
      },
      {
        id: 'nav-chat',
        label: t('chat.title'),
        subtitle: t('chat.subtitle'),
        category: navCat,
        icon: <MessageSquare className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />,
        onSelect: () => onNavigate('chat'),
      },
      {
        id: 'nav-tools',
        label: t('tools.title'),
        subtitle: t('tools.subtitle'),
        category: navCat,
        icon: <Wrench className="w-4 h-4 text-[#64748B] dark:text-[#94A3B8]" />,
        onSelect: () => onNavigate('tools'),
      },
      {
        id: 'act-qr',
        label: t('commandPalette.openQr'),
        subtitle: t('header.pairTitle'),
        category: actCat,
        icon: <QrCode className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />,
        onSelect: onOpenQR,
      },
      {
        id: 'act-shield',
        label: t('commandPalette.openSecurity'),
        subtitle: t('officeSecurity.title'),
        category: actCat,
        icon: <Shield className="w-4 h-4 text-[#10B981]" />,
        onSelect: onOpenSecurity,
      },
      {
        id: 'act-theme',
        label: t('commandPalette.toggleTheme'),
        subtitle: theme === 'dark' ? t('header.themeLight') : t('header.themeDark'),
        category: actCat,
        icon: theme === 'dark' ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-slate-600" />,
        onSelect: onToggleTheme,
      },
      {
        id: 'act-ring',
        label: t('tools.findPhone'),
        subtitle: t('tools.findPhoneDesc'),
        category: actCat,
        icon: <Volume2 className="w-4 h-4 text-[#10B981]" />,
        onSelect: onRingPhone,
      },
      {
        id: 'act-ping',
        label: t('tools.pingHost'),
        subtitle: t('tools.pingHostDesc'),
        category: actCat,
        icon: <Zap className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />,
        onSelect: onPingMac,
      },
    ];

    const fileCommands: CommandItem[] = files.slice(0, 12).map((f) => ({
      id: `file-${f.name}`,
      label: f.name,
      subtitle: t('common.download'),
      category: vaultCat,
      icon: <Download className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />,
      onSelect: () => onDownloadFile(f),
    }));

    const all = [...base, ...fileCommands];
    const q = query.trim().toLowerCase();
    if (!q) return all.slice(0, 10);
    return all.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.subtitle.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q)
    );
  }, [files, query, theme, onNavigate, onOpenQR, onOpenSecurity, onToggleTheme, onRingPhone, onPingMac, onDownloadFile, t]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((i) => (items.length ? (i + 1) % items.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
      } else if (e.key === 'Enter' && items[activeIndex]) {
        e.preventDefault();
        items[activeIndex].onSelect();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, items, activeIndex, onClose]);

  const activeOptionId = items.length > 0 && items[activeIndex] ? `${idPrefix}-option-${activeIndex}` : undefined;

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabel={t('commandPalette.title')}
      initialFocusRef={inputRef}
      wrapperClassName="fixed inset-0 z-50 flex items-start justify-center pt-[14vh] px-4"
      backdropClassName="!bg-[#090C12]/65 !backdrop-blur-xl"
      className="max-w-lg overflow-hidden"
      panelInitial={{ opacity: 0, scale: 0.96, y: -8 }}
      panelAnimate={{ opacity: 1, scale: 1, y: 0 }}
      panelExit={{ opacity: 0, scale: 0.96, y: -6 }}
      panelTransition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
      backdropTransition={{ duration: 0.14 }}
    >
            <div className="flex items-center gap-3 px-4 py-3.5 border-b border-black/[0.06] dark:border-white/[0.08]">
              <Search className="w-4 h-4 text-[#64748B] dark:text-[#94A3B8] shrink-0" />
              <input
                ref={inputRef}
                type="text"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={isOpen}
                aria-controls={listboxId}
                aria-activedescendant={activeOptionId}
                aria-label={t('commandPalette.placeholder')}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActiveIndex(0);
                }}
                placeholder={t('commandPalette.placeholder')}
                className="flex-1 bg-transparent rounded-md px-1.5 py-0.5 text-sm text-[#0F1115] dark:text-white placeholder-[#64748B] dark:placeholder-[#94A3B8]"
              />
              <span className="font-mono text-[10px] px-2 py-0.5 rounded-lg bg-black/[0.05] dark:bg-white/[0.08] text-ab-textSecondary">
                ESC
              </span>
            </div>

            <div
              id={listboxId}
              role="listbox"
              aria-label={t('commandPalette.title')}
              className="max-h-80 overflow-y-auto p-2 space-y-1"
            >
              {items.length === 0 ? (
                <div className="py-10 text-center text-xs text-ab-textSecondary">
                  {t('commandPalette.noResults')}
                </div>
              ) : (
                items.map((item, idx) => {
                  const isActive = idx === activeIndex;
                  return (
                    <button
                      key={item.id}
                      id={`${idPrefix}-option-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      tabIndex={-1}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => {
                        item.onSelect();
                        onClose();
                      }}
                      className={`w-full flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl text-start transition-colors ${
                        isActive
                          ? 'bg-[#111827] text-white dark:bg-[#F8FAFC] dark:text-[#0B0D11]'
                          : 'hover:bg-[#F1F5F9] dark:hover:bg-white/[0.05] text-[#0F172A] dark:text-white'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div
                          className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                            isActive ? 'bg-white/15 dark:bg-[#0B0D11]/10' : 'bg-[#F1F5F9] dark:bg-white/[0.07]'
                          }`}
                        >
                          {item.icon}
                        </div>
                        <div className="min-w-0">
                          <p className="text-xs font-semibold truncate">{item.label}</p>
                          <p
                            className={`text-[10px] truncate ${
                              isActive ? 'text-white/75 dark:text-[#0B0D11]/75' : 'text-ab-textSecondary'
                            }`}
                          >
                            {item.category} • {item.subtitle}
                          </p>
                        </div>
                      </div>
                      {isActive ? (
                        <CornerDownLeft className="w-3.5 h-3.5 shrink-0 opacity-80" />
                      ) : (
                        <ArrowRight className="w-3.5 h-3.5 shrink-0 opacity-30 rtl:rotate-180" />
                      )}
                    </button>
                  );
                })
              )}
            </div>
    </AccessibleModal>
  );
};
