import React from 'react';
import { m } from 'framer-motion';
import {
  Download,
  FolderOpen,
  Zap,
  ChevronDown,
  Check,
} from 'lucide-react';
import type { CollisionPolicy, ServerInfo } from '../hooks/useWebSocket';
import { LazyShareLinkModal, createPrefetchHandlers } from '../utils/lazyRegistry';
import { supportsServiceWorkerStream } from '../utils/downloadCapabilities';
import { useTranslation } from '../i18n';

const VAULT_MENU_ROW_CLASS =
  'w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs font-medium text-start transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.05]';
const VAULT_MENU_BETWEEN_CLASS =
  'w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs font-medium text-start transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.05]';

export interface VaultOptionsPopoverProps {
  serverInfo?: ServerInfo | null;
  isWindows: boolean;
  isMobile: boolean;
  isIos: boolean;
  canRevealInFileManager: boolean;
  canUpdateRoomSettings: boolean;
  hasUpdateRoomSettings: boolean;
  autoReceiveDrops: boolean;
  collisionPolicy: CollisionPolicy;
  isUpdatingPolicy: boolean;
  mobileTurboParallel: boolean;
  onClose: () => void;
  onOpenReceiveLink: () => void;
  onOpenInFinder: () => void;
  onToggleAutoReceiveDrops: () => void;
  onCollisionPolicyChange: (policy: CollisionPolicy) => void;
  onToggleMobileTurboParallel: () => void;
  children?: React.ReactNode;
}

export const VaultOptionsPopover: React.FC<VaultOptionsPopoverProps> = ({
  serverInfo,
  isWindows,
  isMobile,
  isIos,
  canRevealInFileManager,
  canUpdateRoomSettings,
  hasUpdateRoomSettings,
  autoReceiveDrops,
  collisionPolicy,
  isUpdatingPolicy,
  mobileTurboParallel,
  onClose,
  onOpenReceiveLink,
  onOpenInFinder,
  onToggleAutoReceiveDrops,
  onCollisionPolicyChange,
  onToggleMobileTurboParallel,
  children,
}) => {
  const { t } = useTranslation();

  return (
    <m.div
      initial={{ opacity: 0, y: 4, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 2, scale: 0.98 }}
      transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
      className="absolute end-0 mt-1.5 w-64 rounded-xl border shadow-xl z-30 overflow-hidden"
      style={{
        background: 'var(--surface)',
        borderColor: 'var(--border)',
      }}
    >
      <div className="p-1 space-y-0.5">
        <button
          type="button"
          onClick={() => {
            onClose();
            onOpenReceiveLink();
          }}
          {...createPrefetchHandlers(LazyShareLinkModal.preload)}
          className={VAULT_MENU_ROW_CLASS}
          style={{ color: 'var(--text-primary)' }}
          title={t('shareLink.receiveTitle')}
        >
          <Download className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} />
          <span>{t('fileTransfer.receiveLink')}</span>
        </button>

        {canRevealInFileManager && (
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenInFinder();
            }}
            className={VAULT_MENU_ROW_CLASS}
            style={{ color: 'var(--text-primary)' }}
            title={
              isWindows || serverInfo?.isWindows
                ? t('fileTransfer.revealInExplorer')
                : t('fileTransfer.revealInFinder')
            }
          >
            <FolderOpen className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} />
            <span>
              {isWindows || serverInfo?.isWindows
                ? t('fileTransfer.explorer')
                : t('fileTransfer.finder')}
            </span>
          </button>
        )}
      </div>

      <div className="border-t p-1 space-y-0.5" style={{ borderColor: 'var(--border)' }}>
        <button
          type="button"
          onClick={onToggleAutoReceiveDrops}
          aria-pressed={autoReceiveDrops}
          className={VAULT_MENU_BETWEEN_CLASS}
          style={{ color: 'var(--text-primary)' }}
          title={t('fileTransfer.autoSaveTitle')}
        >
          <span className="inline-flex items-center gap-2.5 min-w-0">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                autoReceiveDrops ? 'bg-emerald-500' : 'bg-zinc-400'
              }`}
            />
            <span className="truncate">
              {autoReceiveDrops ? t('fileTransfer.autoSaveOn') : t('fileTransfer.autoSaveOff')}
            </span>
          </span>
          {autoReceiveDrops && (
            <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--success)' }} aria-hidden="true" />
          )}
        </button>

        {serverInfo?.isHost && hasUpdateRoomSettings && canUpdateRoomSettings && (
          <label
            data-testid="collision-policy-control"
            className="relative flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs cursor-pointer transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
            style={{ color: 'var(--text-secondary)' }}
            title={t('fileTransfer.collisionPolicyTitle')}
          >
            <span className="shrink-0" style={{ color: 'var(--text-tertiary)' }}>
              {t('fileTransfer.collisionsLabel')}
            </span>
            <span className="relative inline-flex items-center">
              <select
                aria-label={t('fileTransfer.collisionPolicyAria')}
                data-testid="collision-policy-select"
                value={collisionPolicy}
                disabled={isUpdatingPolicy}
                onChange={(e) => onCollisionPolicyChange(e.target.value as CollisionPolicy)}
                className="appearance-none bg-transparent pe-4 rounded-md font-semibold cursor-pointer text-end"
                style={{ color: 'var(--text-primary)' }}
              >
                <option value="auto_suffix">{t('fileTransfer.collisionAutoSuffix')}</option>
                <option value="overwrite">{t('fileTransfer.collisionOverwrite')}</option>
                <option value="skip">{t('fileTransfer.collisionSkip')}</option>
              </select>
              <ChevronDown
                className="pointer-events-none w-3.5 h-3.5 absolute end-0"
                style={{ color: 'var(--text-tertiary)' }}
              />
            </span>
          </label>
        )}

        {isMobile && !isIos && (() => {
          const canSwStream = supportsServiceWorkerStream();
          const modeTooltip = canSwStream
            ? t('fileTransfer.mobileDownloadModeSwTitle')
            : t('fileTransfer.mobileDownloadModeBlobTitle');
          return (
            <button
              type="button"
              onClick={onToggleMobileTurboParallel}
              aria-pressed={mobileTurboParallel}
              className={VAULT_MENU_BETWEEN_CLASS}
              style={{ color: mobileTurboParallel ? 'var(--accent)' : 'var(--text-primary)' }}
              title={modeTooltip}
            >
              <span className="inline-flex items-center gap-2.5">
                <Zap className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {mobileTurboParallel
                    ? t('fileTransfer.fastDownloads')
                    : t('fileTransfer.browserDownload')}
                </span>
              </span>
              {mobileTurboParallel && <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
            </button>
          );
        })()}

        {children}
      </div>
    </m.div>
  );
};
