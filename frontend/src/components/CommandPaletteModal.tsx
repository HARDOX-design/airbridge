import React, { useState, useEffect, useMemo, useRef, useId, useCallback } from 'react';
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
  ArrowLeft,
  CornerDownLeft,
  Lock,
  Unlock,
  FolderArchive,
  Eye,
  Smartphone,
} from 'lucide-react';
import type { ConnectedDevice, RingTarget, RoomDirectoryEntry } from '../hooks/useWebSocket';
import type { VaultFileItem } from '../hooks/useVaultFiles';
import type { TabType } from '../utils/uiPreferences';
import {
  AB_MODAL_BACKDROP_TRANSITION,
  AB_MODAL_PANEL_TRANSITION,
} from '../utils/motion';
import type { PeerPreference } from '../utils/peerPreferences';
import { AccessibleModal } from './AccessibleModal';
import type { FocusTargetResolver } from '../utils/focusManagement';
import { LiveStatusRegion } from './LiveStatusRegion';
import { useTranslation } from '../i18n';
import { isEncryptedPayloadFilename } from '../utils/e2ee';
import {
  buildRingPickerPeers,
  getVaultItemActionKinds,
  shouldOpenVaultSubmenu,
  shouldPopPaletteView,
  shouldShowPingHostAction,
  shouldShowRingAllMobile,
  type CommandPaletteView,
} from '../utils/commandPalette';

interface CommandItem {
  id: string;
  label: string;
  subtitle: string;
  category: string;
  badge?: string;
  searchKeywords?: string;
  icon: React.ReactNode;
  nextView?: CommandPaletteView;
  onSelect?: () => void;
}

interface CommandPaletteModalProps {
  isOpen: boolean;
  onClose: () => void;
  fallbackReturnFocusTarget?: FocusTargetResolver;
  theme: 'dark' | 'light';
  isHost: boolean;
  files: VaultFileItem[];
  mobileDevices: ConnectedDevice[];
  roomDirectory?: RoomDirectoryEntry[];
  peerPreferences?: Record<string, PeerPreference>;
  onNavigate: (tab: TabType) => void;
  onToggleTheme: () => void;
  onOpenQR: () => void;
  onOpenSecurity: () => void;
  onRingDevice: (target: RingTarget, targetDeviceId?: string, targetLabel?: string) => void;
  onPingMac: () => void;
  onDownloadFile: (file: VaultFileItem) => void;
  onDecryptFile: (file: VaultFileItem) => void;
  onOpenFolder: (file: VaultFileItem) => void;
  onPreviewFile?: (file: VaultFileItem) => void;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  isOpen,
  onClose,
  fallbackReturnFocusTarget,
  theme,
  isHost,
  files,
  mobileDevices,
  roomDirectory = [],
  peerPreferences = {},
  onNavigate,
  onToggleTheme,
  onOpenQR,
  onOpenSecurity,
  onRingDevice,
  onPingMac,
  onDownloadFile,
  onDecryptFile,
  onOpenFolder,
  onPreviewFile,
}) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [view, setView] = useState<CommandPaletteView>({ kind: 'root' });
  const inputRef = useRef<HTMLInputElement | null>(null);
  const idPrefix = useId();
  const listboxId = `${idPrefix}-listbox`;

  const [prevIsOpen, setPrevIsOpen] = useState(isOpen);
  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen);
    if (isOpen) {
      setQuery('');
      setActiveIndex(0);
      setView({ kind: 'root' });
    }
  }

  const popToRoot = useCallback(() => {
    setView({ kind: 'root' });
    setQuery('');
    setActiveIndex(0);
    inputRef.current?.focus();
  }, []);

  const items = useMemo<CommandItem[]>(() => {
    const navCat = t('commandPalette.groupNav');
    const actCat = t('commandPalette.groupActions');
    const vaultCat = t('fileTransfer.sharedVault');
    const q = query.trim().toLowerCase();

    if (view.kind === 'vault-item') {
      const targetFile = view.file;
      const actionKinds = getVaultItemActionKinds(targetFile);
      const subItems: CommandItem[] = [];

      for (const kind of actionKinds) {
        if (kind === 'decrypt') {
          subItems.push({
            id: `sub-decrypt-${targetFile.name}`,
            label: t('commandPalette.decryptAndSave'),
            subtitle: t('commandPalette.decryptAndSaveDesc'),
            category: vaultCat,
            icon: <Unlock className="w-4 h-4 text-[#10B981]" />,
            onSelect: () => onDecryptFile(targetFile),
          });
        } else if (kind === 'download-raw') {
          subItems.push({
            id: `sub-raw-${targetFile.name}`,
            label: t('commandPalette.downloadRawAbenc'),
            subtitle: t('commandPalette.downloadRawAbencDesc'),
            category: vaultCat,
            icon: <Download className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />,
            onSelect: () => onDownloadFile(targetFile),
          });
        } else if (kind === 'browse-folder') {
          subItems.push({
            id: `sub-browse-${targetFile.name}`,
            label: t('commandPalette.browseFolder'),
            subtitle: t('commandPalette.browseFolderDesc'),
            category: vaultCat,
            icon: <FolderOpen className="w-4 h-4 text-amber-500" />,
            onSelect: () => onOpenFolder(targetFile),
          });
        } else if (kind === 'download-zip') {
          subItems.push({
            id: `sub-zip-${targetFile.name}`,
            label: t('commandPalette.downloadAsZip'),
            subtitle: t('commandPalette.downloadAsZipDesc'),
            category: vaultCat,
            icon: <FolderArchive className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />,
            onSelect: () => onDownloadFile(targetFile),
          });
        } else if (kind === 'download') {
          subItems.push({
            id: `sub-download-${targetFile.name}`,
            label: t('common.download'),
            subtitle: targetFile.name,
            category: vaultCat,
            icon: <Download className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />,
            onSelect: () => onDownloadFile(targetFile),
          });
        } else if (kind === 'preview' && onPreviewFile) {
          subItems.push({
            id: `sub-preview-${targetFile.name}`,
            label: t('commandPalette.previewFile'),
            subtitle: t('commandPalette.previewFileDesc'),
            category: vaultCat,
            icon: <Eye className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />,
            onSelect: () => onPreviewFile(targetFile),
          });
        }
      }

      if (!q) return subItems;
      return subItems.filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          item.subtitle.toLowerCase().includes(q)
      );
    }

    if (view.kind === 'ring-picker') {
      const resolvedMobilePeers = buildRingPickerPeers(
        mobileDevices,
        peerPreferences,
        roomDirectory
      );
      const peerItems: CommandItem[] = resolvedMobilePeers.map(({ device, displayName, rawName }) => ({
        id: `ring-peer-${device.id}`,
        label: displayName,
        subtitle: t('commandPalette.ringDeviceSubtitle'),
        category: t('tools.findPhone'),
        badge: device.os,
        searchKeywords: rawName !== displayName ? rawName : undefined,
        icon: <Smartphone className="w-4 h-4 text-[#10B981]" />,
        onSelect: () =>
          onRingDevice(
            device.os === 'iOS' ? 'ios' : 'android',
            device.id,
            displayName
          ),
      }));

      const allRingItems: CommandItem[] = shouldShowRingAllMobile(mobileDevices)
        ? [
            ...peerItems,
            {
              id: 'ring-all-mobile',
              label: t('commandPalette.ringAllMobile'),
              subtitle: t('commandPalette.ringAllMobileDesc'),
              category: t('tools.findPhone'),
              icon: <Volume2 className="w-4 h-4 text-[#10B981]" />,
              onSelect: () => onRingDevice('mobile'),
            },
          ]
        : peerItems;
      if (!q) return allRingItems;
      return allRingItems.filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          item.subtitle.toLowerCase().includes(q) ||
          (item.badge && item.badge.toLowerCase().includes(q)) ||
          (item.searchKeywords && item.searchKeywords.toLowerCase().includes(q))
      );
    }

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
      ...(isHost
        ? [
            {
              id: 'act-shield',
              label: t('commandPalette.openSecurity'),
              subtitle: t('officeSecurity.title'),
              category: actCat,
              icon: <Shield className="w-4 h-4 text-[#10B981]" />,
              onSelect: onOpenSecurity,
            },
          ]
        : []),
      {
        id: 'act-theme',
        label: t('commandPalette.toggleTheme'),
        subtitle: theme === 'dark' ? t('header.themeLight') : t('header.themeDark'),
        category: actCat,
        icon:
          theme === 'dark' ? (
            <Sun className="w-4 h-4 text-amber-400" />
          ) : (
            <Moon className="w-4 h-4 text-slate-600" />
          ),
        onSelect: onToggleTheme,
      },
      {
        id: 'act-ring',
        label: t('tools.findPhone'),
        subtitle: t('tools.findPhoneDesc'),
        category: actCat,
        icon: <Volume2 className="w-4 h-4 text-[#10B981]" />,
        nextView: { kind: 'ring-picker' },
      },
      ...(shouldShowPingHostAction(isHost)
        ? [
            {
              id: 'act-ping',
              label: t('tools.pingHost'),
              subtitle: t('tools.pingHostDesc'),
              category: actCat,
              icon: <Zap className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />,
              onSelect: onPingMac,
            },
          ]
        : []),
    ];

    const fileCommands: CommandItem[] = files.slice(0, 12).map((f) => {
      const isEncrypted = !f.isDirectory && isEncryptedPayloadFilename(f.name);
      const opensSubmenu = shouldOpenVaultSubmenu(f);
      return {
        id: `file-${f.name}`,
        label: f.name,
        subtitle: opensSubmenu ? t('commandPalette.subactionsHint') : t('common.download'),
        category: vaultCat,
        icon: f.isDirectory ? (
          <FolderArchive className="w-4 h-4 text-amber-500" />
        ) : isEncrypted ? (
          <Lock className="w-4 h-4 text-[#10B981]" />
        ) : (
          <Download className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" />
        ),
        nextView: opensSubmenu ? { kind: 'vault-item', file: f } : undefined,
        onSelect: opensSubmenu ? undefined : () => onDownloadFile(f),
      };
    });

    const all = [...base, ...fileCommands];
    if (!q) return all.slice(0, 10);
    return all.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.subtitle.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q)
    );
  }, [
    files,
    isHost,
    mobileDevices,
    onDecryptFile,
    onDownloadFile,
    onNavigate,
    onOpenFolder,
    onOpenQR,
    onOpenSecurity,
    onPingMac,
    onPreviewFile,
    onRingDevice,
    onToggleTheme,
    peerPreferences,
    query,
    roomDirectory,
    t,
    theme,
    view,
  ]);

  const safeActiveIndex = items.length > 0 ? Math.min(activeIndex, items.length - 1) : 0;

  const activateItem = useCallback(
    (item: CommandItem) => {
      if (item.nextView) {
        setView(item.nextView);
        setQuery('');
        setActiveIndex(0);
        inputRef.current?.focus();
        return;
      }
      item.onSelect?.();
      onClose();
    },
    [onClose]
  );

  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((i) => (items.length ? (i + 1) % items.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
      } else if (e.key === 'Backspace' && shouldPopPaletteView(view, query)) {
        e.preventDefault();
        popToRoot();
      } else if (e.key === 'Enter' && !e.isComposing && items[safeActiveIndex]) {
        const target = e.target;
        const isButtonTarget =
          target instanceof Element && Boolean(target.closest('button, [role="button"]'));
        if (isButtonTarget) return;
        e.preventDefault();
        activateItem(items[safeActiveIndex]);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, items, safeActiveIndex, view, query, popToRoot, activateItem]);

  const hasItems = items.length > 0;
  const activeOptionId =
    hasItems && items[safeActiveIndex]
      ? `${idPrefix}-option-${safeActiveIndex}`
      : undefined;

  const breadcrumbLabel =
    view.kind === 'vault-item'
      ? view.file.name
      : view.kind === 'ring-picker'
        ? t('tools.findPhone')
        : null;

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      fallbackReturnFocusTarget={fallbackReturnFocusTarget}
      role="dialog"
      ariaLabel={t('commandPalette.title')}
      initialFocusRef={inputRef}
      wrapperClassName="fixed inset-0 z-50 flex items-start justify-center pt-[14vh] px-4"
      backdropClassName="!bg-[#090C12]/65 !backdrop-blur-xl"
      className="max-w-lg overflow-hidden"
      panelInitial={{ opacity: 0, scale: 0.96, y: -8 }}
      panelAnimate={{ opacity: 1, scale: 1, y: 0 }}
      panelExit={{ opacity: 0, scale: 0.96, y: -6 }}
      panelTransition={AB_MODAL_PANEL_TRANSITION}
      backdropTransition={AB_MODAL_BACKDROP_TRANSITION}
    >
      {breadcrumbLabel && (
        <div
          data-testid="command-palette-breadcrumb"
          className="flex items-center justify-between gap-2 px-3 py-2 border-b border-black/[0.06] dark:border-white/[0.08] bg-black/[0.02] dark:bg-white/[0.03]"
        >
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={popToRoot}
              aria-label={t('commandPalette.back')}
              data-testid="command-palette-back"
              className="inline-flex items-center gap-1 min-h-[28px] px-2 py-1 rounded-lg text-xs font-medium text-[#334155] dark:text-[#E2E8F0] hover:bg-black/[0.06] dark:hover:bg-white/[0.08] transition-colors shrink-0 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5 rtl:rotate-180" aria-hidden="true" />
              <span>{t('commandPalette.back')}</span>
            </button>
            <span className="text-xs text-ab-textSecondary shrink-0" aria-hidden="true">
              /
            </span>
            <span className="text-xs font-semibold text-[#0F1115] dark:text-white truncate">
              {breadcrumbLabel}
            </span>
          </div>
          <span className="font-mono text-[10px] px-1.5 py-0.5 rounded-md bg-black/[0.05] dark:bg-white/[0.08] text-ab-textSecondary shrink-0">
            ⌫
          </span>
        </div>
      )}

      <div className="flex items-center gap-3 px-4 py-3.5 border-b border-black/[0.06] dark:border-white/[0.08]">
        <Search className="w-4 h-4 text-[#64748B] dark:text-[#94A3B8] shrink-0" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={isOpen && hasItems}
          aria-controls={hasItems ? listboxId : undefined}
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

      {hasItems && (
        <div
          id={listboxId}
          role="listbox"
          aria-label={t('commandPalette.title')}
          className="max-h-80 overflow-y-auto p-2 space-y-1"
        >
          {items.map((item, idx) => {
            const isActive = idx === safeActiveIndex;
            return (
              <button
                key={item.id}
                id={`${idPrefix}-option-${idx}`}
                type="button"
                role="option"
                aria-selected={isActive}
                tabIndex={-1}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => activateItem(item)}
                className={`w-full flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl text-start transition-colors cursor-pointer ${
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
                    <div className="flex items-center gap-2 min-w-0">
                      <p className="text-xs font-semibold truncate">{item.label}</p>
                      {item.badge && (
                        <span
                          className={`font-mono text-[10px] px-1.5 py-0.5 rounded-md shrink-0 ${
                            isActive
                              ? 'bg-white/15 text-white dark:bg-[#0B0D11]/15 dark:text-[#0B0D11]'
                              : 'bg-black/[0.06] text-[#334155] dark:bg-white/[0.1] dark:text-[#E2E8F0]'
                          }`}
                        >
                          {item.badge}
                        </span>
                      )}
                    </div>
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
          })}
        </div>
      )}

      <LiveStatusRegion
        politeness="polite"
        active={!hasItems}
        className="p-2 py-10 text-center text-xs text-ab-textSecondary"
        data-testid="command-palette-empty-state"
      >
        {t('commandPalette.noResults')}
      </LiveStatusRegion>
    </AccessibleModal>
  );
};
