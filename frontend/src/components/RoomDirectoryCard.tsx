import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Check,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  ShieldCheck,
  Star,
  UserMinus,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import type { ShowToastOptions } from '../hooks/useWebSocket';
import type { RoomDirectoryEntry } from '../utils/roomDirectory';
import {
  MAX_ROOM_ALIAS_LENGTH,
  ROOM_DIRECTORY_UNDO_WINDOW_MS,
  formatLastSeen,
  markRoomDirectoryOffline,
  partitionRoomDirectory,
  resolveNextRoomAlias,
  sanitizeAliasInput,
} from '../utils/roomDirectory';
import {
  resolvePeerLabel,
  sortPeersWithFavorites,
  type PeerPreference,
} from '../utils/peerPreferences';
import type { PeerIdentityInput } from '../hooks/usePeerPreferences';
import { DeviceOsIcon } from './DeviceOsIcon';
import { InteractiveSurface, INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { CompactButton } from './CompactButton';
import { ModalLoadingShell } from './LoadingShells';
import { LiveStatusRegion } from './LiveStatusRegion';
import { LazyPeerRenamePopover } from '../utils/lazyRegistry';
import { useTranslation } from '../i18n';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { formatShortDeviceTag } from '../utils/verificationCode';
import { useMenuButton } from '../hooks/useMenuButton';
import { useStatusAnnouncement } from '../hooks/useStatusAnnouncement';
import { getFocusableElements } from '../utils/focusManagement';
import {
  DIRECT_PREFS_CHANGED_EVENT,
  loadAutoAcceptPeers,
  setAutoAcceptPeer,
} from '../utils/directPrefs';

const PeerRenamePopover = LazyPeerRenamePopover.Component;

interface DeviceRowMenuProps {
  menuId: string;
  isOpen: boolean;
  onOpenChange: (nextOpen: boolean) => void;
  ariaLabel: string;
  onTriggerRef: (el: HTMLButtonElement | null) => void;
  children: React.ReactNode;
}

const DeviceRowMenu: React.FC<DeviceRowMenuProps> = ({
  menuId,
  isOpen,
  onOpenChange,
  ariaLabel,
  onTriggerRef,
  children,
}) => {
  const { getTriggerProps, getMenuProps } = useMenuButton({
    isOpen,
    onOpenChange,
    menuId,
    omitAriaLabelledBy: true,
  });

  const triggerProps = getTriggerProps({ ref: onTriggerRef });
  const menuProps = getMenuProps();

  return (
    <>
      <button
        {...triggerProps}
        data-room-directory-focus-target="true"
        aria-label={ariaLabel}
        title={ariaLabel}
        className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center border transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
        style={{
          background: isOpen ? 'var(--accent-soft)' : 'var(--surface)',
          borderColor: isOpen ? 'var(--accent)' : 'var(--border)',
          color: isOpen ? 'var(--accent)' : 'var(--text-secondary)',
        }}
      >
        <MoreHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
      </button>

      {isOpen && (
        <div
          {...menuProps}
          aria-label={ariaLabel}
          className="absolute end-3 top-12 z-30 w-56 rounded-xl shadow-lg py-1.5"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
          }}
        >
          {children}
        </div>
      )}
    </>
  );
};

interface DirectoryRowEntry extends RoomDirectoryEntry {
  isServerBacked: boolean;
}

type ActiveEditorState = {
  deviceId: string;
  mode: 'local' | 'shared';
} | null;

export interface RoomDirectoryCardProps {
  entries: RoomDirectoryEntry[];
  isHost: boolean;
  myDeviceId?: string;
  isConnected?: boolean;
  excludeDeviceId?: string;
  selectedTargetIds?: string[];
  hoveredTargetPeerId?: string | null;
  isGlobalDragging?: boolean;
  onToggleTargetDevice?: (deviceId: string) => void;
  onClearTargetDevices?: () => void;
  onMessagePeer?: (deviceId: string) => void;
  onDirectDrop?: (deviceId: string, displayName: string) => void;
  offlineDmDeviceIds?: ReadonlySet<string>;
  onPeerDragOver?: (e: React.DragEvent, deviceId: string) => void;
  onPeerDragLeave?: (e: React.DragEvent, deviceId: string) => void;
  onPeerDrop?: (e: React.DragEvent, deviceId: string) => void;
  onUpdateEntry?: (
    deviceId: string,
    updates: { roomAlias?: string | null; isPinned?: boolean }
  ) => Promise<boolean> | void;
  onRemoveEntry?: (deviceId: string) => Promise<boolean> | void;
  pendingRemovals?: RoomDirectoryEntry[];
  peerPreferences?: Record<string, PeerPreference>;
  onToggleFavoritePeer?: (peer: PeerIdentityInput) => Promise<boolean> | void;
  onRestorePeerPreference?: (snapshot: PeerPreference) => Promise<void> | void;
  onSetPeerNickname?: (peer: PeerIdentityInput, nickname: string | null) => Promise<string | null> | void;
  showToast?: (
    msg: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
  onOpenDiagnostics?: () => void;
  className?: string;
}

export const RoomDirectoryCard: React.FC<RoomDirectoryCardProps> = ({
  entries,
  isHost,
  myDeviceId,
  isConnected = true,
  excludeDeviceId,
  selectedTargetIds = [],
  hoveredTargetPeerId = null,
  isGlobalDragging = false,
  onToggleTargetDevice,
  onClearTargetDevices,
  onMessagePeer,
  onDirectDrop,
  offlineDmDeviceIds,
  onPeerDragOver,
  onPeerDragLeave,
  onPeerDrop,
  onUpdateEntry,
  onRemoveEntry,
  pendingRemovals = [],
  peerPreferences = {},
  onToggleFavoritePeer,
  onRestorePeerPreference,
  onSetPeerNickname,
  showToast,
  onOpenDiagnostics,
  className = '',
}) => {
  const { t, locale } = useTranslation();
  const baseId = useId();
  const [activeEditor, setActiveEditor] = useState<ActiveEditorState>(null);
  const [openMenuDeviceId, setOpenMenuDeviceId] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState('');
  const [aliasError, setAliasError] = useState<string | null>(null);
  const [busyDeviceId, setBusyDeviceId] = useState<string | null>(null);
  const [trustedDirectIds, setTrustedDirectIds] = useState<Set<string>>(
    () => new Set(Object.keys(loadAutoAcceptPeers()))
  );

  useEffect(() => {
    const syncTrusted = () => {
      setTrustedDirectIds(new Set(Object.keys(loadAutoAcceptPeers())));
    };
    window.addEventListener(DIRECT_PREFS_CHANGED_EVENT, syncTrusted);
    return () => window.removeEventListener(DIRECT_PREFS_CHANGED_EVENT, syncTrusted);
  }, []);
  const [prevPendingRemovalIds, setPrevPendingRemovalIds] = useState<string[]>(() =>
    pendingRemovals.map((entry) => entry.deviceId)
  );
  const [pendingRemovalAnnouncement, setPendingRemovalAnnouncement] = useState('');

  const pendingRemovalIdList = pendingRemovals.map((entry) => entry.deviceId);
  const pendingRemovalsChanged =
    pendingRemovalIdList.length !== prevPendingRemovalIds.length ||
    pendingRemovalIdList.some((id, idx) => prevPendingRemovalIds[idx] !== id);

  if (pendingRemovalsChanged) {
    const prevIdSet = new Set(prevPendingRemovalIds);
    const newlyAdded = pendingRemovals.filter((entry) => !prevIdSet.has(entry.deviceId));
    setPrevPendingRemovalIds(pendingRemovalIdList);
    if (newlyAdded.length > 0) {
      const summary = newlyAdded
        .map((entry) => {
          const name = resolvePeerLabel(entry, peerPreferences[entry.deviceId]).displayName;
          return t('roomDirectory.toastRemovedWithUndo', { name });
        })
        .join('. ');
      setPendingRemovalAnnouncement(summary);
    } else if (pendingRemovals.length === 0 && pendingRemovalAnnouncement) {
      setPendingRemovalAnnouncement('');
    }
  }

  const directorySectionRef = useRef<HTMLElement | null>(null);
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const menuTriggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const { scheduleFocus, scheduleListRemovalFocus } = useFocusTransition();

  useStatusAnnouncement(aliasError, 'assertive');
  useStatusAnnouncement(
    !isConnected ? `${t('roomDirectory.offlineBannerTitle')}. ${t('roomDirectory.offlineBannerDesc')}` : null,
    'polite'
  );

  const getRowFocusTarget = useCallback((deviceId: string): HTMLElement | null => {
    const trigger = menuTriggerRefs.current[deviceId];
    if (trigger) return trigger;
    const rowEl = rowRefs.current[deviceId];
    if (!rowEl) return null;
    return getFocusableElements(rowEl)[0] ?? null;
  }, []);

  const restoreTriggerFocus = useCallback(
    (deviceId: string) => {
      scheduleFocus(() => getRowFocusTarget(deviceId), {
        fallback: () => directorySectionRef.current,
        allowProgrammaticTabIndex: true,
      });
    },
    [getRowFocusTarget, scheduleFocus]
  );

  const pendingRemovalIds = new Set(pendingRemovals.map((e) => e.deviceId));
  const normalizedEntries = (isConnected ? entries : markRoomDirectoryOffline(entries)).filter(
    (entry) => !pendingRemovalIds.has(entry.deviceId)
  );
  const serverBackedIds = new Set(normalizedEntries.map((e) => e.deviceId));

  // Merge offline favorites from local peerPreferences if not already in server entries
  // and not currently pending deferred removal from the room directory.
  const mergedEntries: DirectoryRowEntry[] = normalizedEntries.map((entry) => ({
    ...entry,
    isServerBacked: true,
  }));
  for (const pref of Object.values(peerPreferences)) {
    if (
      pref.isFavorite &&
      pref.deviceId !== myDeviceId &&
      !serverBackedIds.has(pref.deviceId) &&
      !pendingRemovalIds.has(pref.deviceId)
    ) {
      mergedEntries.push({
        deviceId: pref.deviceId,
        roomAlias: null,
        isPinned: false,
        lastKnownName: pref.lastKnownName,
        os: pref.lastKnownOs,
        lastSeenAt: pref.lastSeenAt,
        isOnline: false,
        battery: null,
        isServerBacked: false,
      });
    }
  }

  const { pinned: rawPinned, others: rawOthers, onlineCount, offlineCount, totalCount } =
    partitionRoomDirectory(mergedEntries, { excludeDeviceId });

  const pinnedInRoom = rawPinned as DirectoryRowEntry[];
  const myFavorites = sortPeersWithFavorites(
    rawOthers.filter((entry) => Boolean(peerPreferences[entry.deviceId]?.isFavorite)),
    peerPreferences
  ) as DirectoryRowEntry[];
  const otherDevices = sortPeersWithFavorites(
    rawOthers.filter((entry) => !peerPreferences[entry.deviceId]?.isFavorite),
    peerPreferences
  ) as DirectoryRowEntry[];

  const allVisibleEntries = [...pinnedInRoom, ...myFavorites, ...otherDevices];
  const displayNameCounts = new Map<string, number>();
  for (const entry of allVisibleEntries) {
    const labelKey = resolvePeerLabel(entry, peerPreferences[entry.deviceId])
      .displayName.trim()
      .toLowerCase();
    if (labelKey) {
      displayNameCounts.set(labelKey, (displayNameCounts.get(labelKey) ?? 0) + 1);
    }
  }

  const orderedDeviceIds = allVisibleEntries.map(
    (entry) => entry.deviceId
  );

  if (totalCount === 0) {
    if (!pendingRemovalAnnouncement && pendingRemovals.length === 0) {
      return null;
    }
    return (
      <LiveStatusRegion
        politeness="polite"
        visuallyHidden
        active={Boolean(pendingRemovalAnnouncement)}
        data-testid="room-directory-pending-removals-status"
      >
        {pendingRemovalAnnouncement}
      </LiveStatusRegion>
    );
  }

  const handleToggleFavorite = async (entry: DirectoryRowEntry, resolvedName: string) => {
    if (!onToggleFavoritePeer) return;
    const existingPref = peerPreferences[entry.deviceId];
    const isUnfavoritingLocalOnly = !entry.isServerBacked && Boolean(existingPref?.isFavorite);
    const snapshot = isUnfavoritingLocalOnly && existingPref ? { ...existingPref } : null;

    const snapshotIds = [...orderedDeviceIds];
    const removedIdx = snapshotIds.indexOf(entry.deviceId);
    const preferredSurvivingIds = [
      ...snapshotIds.slice(removedIdx + 1),
      ...snapshotIds.slice(0, Math.max(0, removedIdx)).reverse(),
    ];

    await onToggleFavoritePeer({
      deviceId: entry.deviceId,
      name: entry.lastKnownName,
      os: entry.os,
      lastSeenAt: entry.lastSeenAt || Date.now(),
    });

    if (snapshot && onRestorePeerPreference && showToast) {
      showToast(
        t('roomDirectory.toastRemovedFavoriteWithUndo', { name: resolvedName }),
        'info',
        {
          actionLabel: t('common.undo'),
          durationMs: ROOM_DIRECTORY_UNDO_WINDOW_MS,
          onAction: () => {
            void onRestorePeerPreference(snapshot);
          },
          restoreFocusTarget: () => getRowFocusTarget(entry.deviceId),
          dismissFocusTarget: () => {
            for (const id of preferredSurvivingIds) {
              const target = getRowFocusTarget(id);
              if (target) return target;
            }
            return directorySectionRef.current;
          },
        }
      );
    }
  };

  const startSharedEditing = (entry: DirectoryRowEntry) => {
    if (!isConnected || !entry.isServerBacked) return;
    setOpenMenuDeviceId(null);
    setActiveEditor({ deviceId: entry.deviceId, mode: 'shared' });
    setAliasDraft(entry.roomAlias || entry.lastKnownName || '');
    setAliasError(null);
  };

  const startLocalEditing = (entry: DirectoryRowEntry) => {
    // Move focus back to the connected More trigger before mounting PeerRenamePopover's
    // AccessibleModal so closing the modal restores focus to the trigger rather than an
    // unmounted menuitem.
    menuTriggerRefs.current[entry.deviceId]?.focus();
    setOpenMenuDeviceId(null);
    setAliasDraft('');
    setAliasError(null);
    setActiveEditor({ deviceId: entry.deviceId, mode: 'local' });
  };

  const clearEditingState = () => {
    setActiveEditor(null);
    setAliasDraft('');
    setAliasError(null);
  };

  const cancelEditing = () => {
    const targetDeviceId = activeEditor?.deviceId;
    clearEditingState();
    if (targetDeviceId) {
      restoreTriggerFocus(targetDeviceId);
    }
  };

  const submitAlias = async (entry: DirectoryRowEntry) => {
    if (!isConnected || !entry.isServerBacked || !onUpdateEntry || busyDeviceId) return;
    const nextAlias = resolveNextRoomAlias(aliasDraft, entry.lastKnownName);
    setBusyDeviceId(entry.deviceId);
    setAliasError(null);
    try {
      const saved = await onUpdateEntry(entry.deviceId, { roomAlias: nextAlias });
      if (saved === false) {
        setAliasError(t('roomDirectory.aliasSaveFailed'));
        return;
      }
      clearEditingState();
      restoreTriggerFocus(entry.deviceId);
    } catch {
      setAliasError(t('roomDirectory.aliasSaveFailed'));
    } finally {
      setBusyDeviceId(null);
    }
  };

  const handleTogglePin = async (entry: DirectoryRowEntry) => {
    if (!isConnected || !entry.isServerBacked || !onUpdateEntry || busyDeviceId) return;
    setOpenMenuDeviceId(null);
    setBusyDeviceId(entry.deviceId);
    restoreTriggerFocus(entry.deviceId);
    try {
      await onUpdateEntry(entry.deviceId, { isPinned: !entry.isPinned });
    } finally {
      setBusyDeviceId(null);
      restoreTriggerFocus(entry.deviceId);
    }
  };

  const handleRemoveFromFavorites = (entry: DirectoryRowEntry, resolvedName: string) => {
    if (!onToggleFavoritePeer) return;
    const snapshotIds = [...orderedDeviceIds];
    setOpenMenuDeviceId(null);
    if (activeEditor?.deviceId === entry.deviceId) {
      clearEditingState();
    }
    void handleToggleFavorite(entry, resolvedName);
    if (entry.isServerBacked) {
      restoreTriggerFocus(entry.deviceId);
    } else {
      scheduleListRemovalFocus({
        orderedKeys: snapshotIds,
        removedKey: entry.deviceId,
        getElement: getRowFocusTarget,
        fallback: () => directorySectionRef.current,
        allowProgrammaticTabIndex: true,
      });
    }
  };

  const handleRemove = async (entry: DirectoryRowEntry) => {
    if (!isConnected || !entry.isServerBacked || !onRemoveEntry || busyDeviceId) return;
    const snapshotIds = [...orderedDeviceIds];
    setOpenMenuDeviceId(null);
    setBusyDeviceId(entry.deviceId);
    try {
      if (activeEditor?.deviceId === entry.deviceId) {
        clearEditingState();
      }
      await onRemoveEntry(entry.deviceId);
    } finally {
      setBusyDeviceId(null);
      scheduleListRemovalFocus({
        orderedKeys: snapshotIds,
        removedKey: entry.deviceId,
        getElement: getRowFocusTarget,
        fallback: () => directorySectionRef.current,
        allowProgrammaticTabIndex: true,
      });
    }
  };

  const renderDeviceRow = (entry: DirectoryRowEntry) => {
    const isServerBacked = serverBackedIds.has(entry.deviceId) && entry.isServerBacked;
    const pref = peerPreferences[entry.deviceId];
    const isFavorite = Boolean(pref?.isFavorite);
    const isRemotePeer = !myDeviceId || entry.deviceId !== myDeviceId;
    const resolved = resolvePeerLabel(entry, pref);
    const resolvedName = resolved.displayName;
    const isDuplicateName = (displayNameCounts.get(resolvedName.trim().toLowerCase()) ?? 0) > 1;
    const collisionTag = isDuplicateName ? formatShortDeviceTag(entry.deviceId) : '';
    const hasCustomAlias = resolved.isOverridden;
    const isTargeted = entry.isOnline && selectedTargetIds.includes(entry.deviceId);
    const isDropHover = entry.isOnline && hoveredTargetPeerId === entry.deviceId;
    const isEditingShared =
      activeEditor?.deviceId === entry.deviceId && activeEditor.mode === 'shared';
    const isRenamingLocal =
      activeEditor?.deviceId === entry.deviceId && activeEditor.mode === 'local';
    const isMenuOpen = openMenuDeviceId === entry.deviceId;
    const isBusy = busyDeviceId === entry.deviceId;
    const hostActionDisabled = !isConnected || isBusy;
    const canTarget = Boolean(entry.isOnline && onToggleTargetDevice);

    const canEditLocalNickname = Boolean(isRemotePeer && onSetPeerNickname);
    const canRemoveLocalFavorite = Boolean(isRemotePeer && isFavorite && onToggleFavoritePeer);
    const isDirectTrusted = isRemotePeer && trustedDirectIds.has(entry.deviceId);
    const canToggleDirectTrust = Boolean(isRemotePeer && onDirectDrop);
    const hasLocalMenuGroup = canEditLocalNickname || canRemoveLocalFavorite || canToggleDirectTrust;

    const canHostManage = Boolean(isHost && isServerBacked && onUpdateEntry);
    const canHostRemove = Boolean(
      isHost &&
        isServerBacked &&
        onRemoveEntry &&
        (!entry.isOnline || entry.isPinned || Boolean(entry.roomAlias) || hasCustomAlias)
    );
    const hasSharedMenuGroup = canHostManage || canHostRemove;
    const hasMenuActions = hasLocalMenuGroup || hasSharedMenuGroup;

    const menuId = `${baseId}-menu-${entry.deviceId}`;
    const localGroupId = `${baseId}-local-group-${entry.deviceId}`;
    const sharedGroupId = `${baseId}-shared-group-${entry.deviceId}`;

    const statusLine = entry.isOnline
      ? isDropHover
        ? t('roomDirectory.dropToSend')
        : hasCustomAlias
          ? entry.battery
            ? t('roomDirectory.originalWithBattery', {
                name: resolved.rawName,
                battery: entry.battery.level,
              })
            : t('roomDirectory.originalOnline', { name: resolved.rawName })
          : entry.battery
            ? `${entry.os} · ${entry.battery.level}%`
            : t('common.online')
      : hasCustomAlias
        ? `${resolved.rawName} · ${t('roomDirectory.offlineLastSeen', {
            time: formatLastSeen(entry.lastSeenAt, undefined, locale),
          })}`
        : t('roomDirectory.offlineLastSeen', {
            time: formatLastSeen(entry.lastSeenAt, undefined, locale),
          });

    const isGlobalDropTarget = Boolean(isGlobalDragging && entry.isOnline && !isDropHover && !isTargeted);

    const rowBg = isDropHover || isTargeted
      ? 'var(--accent-soft)'
      : entry.isOnline
        ? 'var(--surface-alt)'
        : 'var(--surface)';

    const rowBorder = isDropHover || isTargeted
      ? 'var(--accent)'
      : isGlobalDropTarget
        ? 'color-mix(in srgb, var(--accent) 55%, transparent)'
        : 'var(--border)';

    const rowBorderStyle = !entry.isOnline || isGlobalDropTarget ? 'dashed' : 'solid';

    const mainContent = (
      <div className="flex items-center gap-3 min-w-0 flex-1">
        <div
          className="relative shrink-0 w-9 h-9 rounded-lg flex items-center justify-center"
          style={{
            background: entry.isOnline ? 'var(--accent-soft)' : 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: entry.isOnline ? 'var(--accent)' : 'var(--text-tertiary)',
          }}
        >
          <DeviceOsIcon os={entry.os || entry.lastKnownName} className="w-4 h-4" active={entry.isOnline} />
          <span
            aria-hidden="true"
            className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full ring-2 ${
              entry.isOnline ? 'bg-emerald-500' : 'bg-zinc-500'
            }`}
            style={{ ['--tw-ring-color' as string]: rowBg }}
          />
        </div>
        <div className="min-w-0 flex-1 text-start">
          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
            <p
              className="text-xs font-semibold truncate"
              style={{ color: entry.isOnline ? 'var(--text-primary)' : 'var(--text-secondary)' }}
            >
              {resolvedName}
            </p>
            {collisionTag && (
              <span
                data-testid="peer-collision-tag"
                className="inline-flex items-center px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold shrink-0"
                style={{
                  background: 'var(--surface)',
                  color: 'var(--text-secondary)',
                  border: '1px solid var(--border)',
                }}
                title={t('roomDirectory.duplicateNameTagTitle', { tag: collisionTag })}
              >
                #{collisionTag}
              </span>
            )}
            {entry.isPinned && isServerBacked && (
              <span
                role="img"
                className="inline-flex items-center shrink-0"
                style={{ color: 'var(--accent)' }}
                title={t('roomDirectory.pinnedBadge')}
                aria-label={t('roomDirectory.pinnedBadge')}
              >
                <Pin className="w-3.5 h-3.5" fill="currentColor" aria-hidden="true" />
              </span>
            )}
            {isDirectTrusted && (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0"
                style={{
                  background: 'rgba(16, 185, 129, 0.12)',
                  color: 'var(--status-success-text)',
                  border: '1px solid rgba(16, 185, 129, 0.28)',
                }}
                title={t('roomDirectory.autoAcceptBadgeTitle')}
              >
                <ShieldCheck className="w-3 h-3" aria-hidden="true" />
                <span>{t('roomDirectory.autoAcceptBadge')}</span>
              </span>
            )}
            {!isServerBacked ? (
              <span
                className="px-2 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                style={{
                  background: 'var(--surface)',
                  color: 'var(--text-secondary)',
                  border: '1px solid var(--border)',
                }}
              >
                {t('roomDirectory.savedOnThisDevice')}
              </span>
            ) : !entry.isOnline ? (
              <span
                className="px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0"
                style={{
                  background: 'var(--surface-alt)',
                  color: 'var(--text-tertiary)',
                  border: '1px solid var(--border)',
                }}
              >
                {t('common.offline')}
              </span>
            ) : null}
          </div>
          <p
            className={`text-[11px] truncate ${isDropHover ? 'font-medium' : ''}`}
            style={{
              color: isDropHover
                ? 'var(--accent)'
                : entry.isOnline
                  ? 'var(--text-secondary)'
                  : 'var(--text-tertiary)',
            }}
          >
            {statusLine}
          </p>
        </div>
      </div>
    );

    return (
      <div
        key={entry.deviceId}
        ref={(el) => {
          if (el) {
            rowRefs.current[entry.deviceId] = el;
          } else {
            delete rowRefs.current[entry.deviceId];
          }
        }}
        data-room-directory-device-id={entry.deviceId}
        data-peer-drop-target={entry.isOnline ? entry.deviceId : undefined}
        data-drop-hover={isDropHover ? 'true' : undefined}
        data-global-drop-ready={isGlobalDropTarget ? 'true' : undefined}
        onDragOver={entry.isOnline && onPeerDragOver ? (e) => onPeerDragOver(e, entry.deviceId) : undefined}
        onDragLeave={entry.isOnline && onPeerDragLeave ? (e) => onPeerDragLeave(e, entry.deviceId) : undefined}
        onDrop={entry.isOnline && onPeerDrop ? (e) => onPeerDrop(e, entry.deviceId) : undefined}
        className={`relative flex flex-col gap-2 p-3 rounded-xl transition-colors ${isMenuOpen ? 'z-20' : ''}`}
        style={{
          background: rowBg,
          border: `1px ${rowBorderStyle} ${rowBorder}`,
          boxShadow: isDropHover ? '0 0 0 1px var(--accent)' : undefined,
        }}
      >
        <div className="flex items-center justify-between gap-2.5">
          {canTarget ? (
            <InteractiveSurface
              onClick={() => {
                if ('vibrate' in navigator) navigator.vibrate?.(8);
                onToggleTargetDevice?.(entry.deviceId);
              }}
              aria-pressed={isTargeted}
              title={t('roomDirectory.clickToTarget', { name: resolvedName })}
              className="flex items-center min-w-0 flex-1 rounded-lg text-start"
            >
              {mainContent}
            </InteractiveSurface>
          ) : (
            mainContent
          )}

          <div className="flex items-center gap-1.5 shrink-0">
            {isRemotePeer && onToggleFavoritePeer && (
              <button
                type="button"
                data-room-directory-focus-target={!hasMenuActions ? 'true' : undefined}
                onClick={() => void handleToggleFavorite(entry, resolvedName)}
                aria-pressed={isFavorite}
                title={
                  isFavorite
                    ? t('peerPrefs.unfavoritePeerAria', { name: resolvedName })
                    : t('peerPrefs.favoritePeerAria', { name: resolvedName })
                }
                aria-label={
                  isFavorite
                    ? t('peerPrefs.unfavoritePeerAria', { name: resolvedName })
                    : t('peerPrefs.favoritePeerAria', { name: resolvedName })
                }
                className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center border transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                style={
                  isFavorite
                    ? {
                        background: 'rgba(245, 158, 11, 0.14)',
                        borderColor: 'rgba(245, 158, 11, 0.35)',
                        color: 'var(--status-warning-text)',
                      }
                    : {
                        background: 'var(--surface)',
                        borderColor: 'var(--border)',
                        color: 'var(--text-secondary)',
                      }
                }
              >
                <Star className="w-3.5 h-3.5" fill={isFavorite ? 'currentColor' : 'none'} aria-hidden="true" />
              </button>
            )}

            {onDirectDrop && entry.isOnline && entry.deviceId !== myDeviceId && (
              <button
                type="button"
                onClick={() => onDirectDrop(entry.deviceId, resolvedName)}
                className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center border transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                style={{
                  background: 'var(--accent-soft)',
                  borderColor: 'var(--accent)',
                  color: 'var(--accent)',
                }}
                title={t('roomDirectory.directDropAria', { name: resolvedName })}
                aria-label={t('roomDirectory.directDropAria', { name: resolvedName })}
              >
                <Zap className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}

            {onMessagePeer && (entry.isOnline || offlineDmDeviceIds?.has(entry.deviceId)) && (
              <button
                type="button"
                onClick={() => onMessagePeer(entry.deviceId)}
                className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center border transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-secondary)',
                }}
                title={t('radar.messagePeer', { name: resolvedName })}
                aria-label={t('radar.messagePeer', { name: resolvedName })}
              >
                <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}

            {hasMenuActions && (
              <DeviceRowMenu
                menuId={menuId}
                isOpen={isMenuOpen}
                onOpenChange={(nextOpen) => {
                  setOpenMenuDeviceId((curr) =>
                    nextOpen ? entry.deviceId : curr === entry.deviceId ? null : curr
                  );
                }}
                ariaLabel={t('roomDirectory.moreOptionsAria', { name: resolvedName })}
                onTriggerRef={(el) => {
                  menuTriggerRefs.current[entry.deviceId] = el;
                }}
              >
                {hasLocalMenuGroup && (
                  <div role="group" aria-labelledby={localGroupId}>
                    <div
                      id={localGroupId}
                      className="px-3 py-1 text-[11px] font-semibold"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      {t('roomDirectory.menuLocalGroup')}
                    </div>
                    {canEditLocalNickname && (
                      <button
                        type="button"
                        role="menuitem"
                        aria-haspopup="dialog"
                        onClick={() => startLocalEditing(entry)}
                        className={`w-full text-start px-3 py-1.5 min-h-[32px] text-xs font-medium flex items-center gap-2.5 transition-colors hover:bg-black/5 dark:hover:bg-white/5 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                        style={{ color: 'var(--text-primary)' }}
                      >
                        <Pencil className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />
                        <span>{t('roomDirectory.menuEditPersonalNickname')}</span>
                      </button>
                    )}
                    {onDirectDrop && entry.isOnline && entry.deviceId !== myDeviceId && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setOpenMenuDeviceId(null);
                          onDirectDrop(entry.deviceId, resolvedName);
                        }}
                        className={`w-full text-start px-3 py-1.5 min-h-[32px] text-xs font-medium flex items-center gap-2.5 transition-colors hover:bg-black/5 dark:hover:bg-white/5 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                        style={{ color: 'var(--accent)' }}
                      >
                        <Zap className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        <span>{t('roomDir.sendDirectDropMenu')}</span>
                      </button>
                    )}
                    {canToggleDirectTrust && (
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={isDirectTrusted}
                        onClick={() => {
                          const next = !isDirectTrusted;
                          setAutoAcceptPeer(entry.deviceId, resolvedName, next);
                          setOpenMenuDeviceId(null);
                          restoreTriggerFocus(entry.deviceId);
                          showToast?.(
                            next
                              ? t('roomDirectory.autoAcceptEnabledToast', { peerName: resolvedName })
                              : t('roomDirectory.autoAcceptDisabledToast', { peerName: resolvedName }),
                            'info'
                          );
                        }}
                        className={`w-full text-start px-3 py-1.5 min-h-[32px] text-xs font-medium flex items-center justify-between gap-2 transition-colors hover:bg-black/5 dark:hover:bg-white/5 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                        style={{ color: isDirectTrusted ? 'var(--status-success-text)' : 'var(--text-primary)' }}
                      >
                        <span className="inline-flex items-center gap-2.5 min-w-0">
                          <ShieldCheck className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          <span className="truncate">{t('roomDirectory.menuAutoAcceptDirectDrops')}</span>
                        </span>
                        {isDirectTrusted && <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
                      </button>
                    )}
                    {canRemoveLocalFavorite && onToggleFavoritePeer && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => handleRemoveFromFavorites(entry, resolvedName)}
                        className={`w-full text-start px-3 py-1.5 min-h-[32px] text-xs font-medium flex items-center gap-2.5 transition-colors hover:bg-black/5 dark:hover:bg-white/5 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                        style={{ color: 'var(--text-primary)' }}
                      >
                        <Star className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--status-warning-text)' }} aria-hidden="true" />
                        <span>{t('roomDirectory.menuRemoveFromFavorites')}</span>
                      </button>
                    )}
                  </div>
                )}

                {hasLocalMenuGroup && hasSharedMenuGroup && (
                  <div role="separator" className="my-1.5 border-t" style={{ borderColor: 'var(--border)' }} />
                )}

                {hasSharedMenuGroup && (
                  <div role="group" aria-labelledby={sharedGroupId}>
                    <div
                      id={sharedGroupId}
                      className="px-3 py-1 text-[11px] font-semibold"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      {t('roomDirectory.menuSharedGroup')}
                    </div>
                    {canHostManage && (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          disabled={hostActionDisabled}
                          onClick={() => void handleTogglePin(entry)}
                          className={`w-full text-start px-3 py-1.5 min-h-[32px] text-xs font-medium flex items-center gap-2.5 transition-colors hover:bg-black/5 dark:hover:bg-white/5 disabled:opacity-50 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {entry.isPinned ? (
                            <PinOff className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />
                          ) : (
                            <Pin className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />
                          )}
                          <span>
                            {entry.isPinned
                              ? t('roomDirectory.menuUnpinFromRoom')
                              : t('roomDirectory.menuPinInRoom')}
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          disabled={hostActionDisabled}
                          onClick={() => startSharedEditing(entry)}
                          className={`w-full text-start px-3 py-1.5 min-h-[32px] text-xs font-medium flex items-center gap-2.5 transition-colors hover:bg-black/5 dark:hover:bg-white/5 disabled:opacity-50 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                          style={{ color: 'var(--text-primary)' }}
                        >
                          <Pencil className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />
                          <span>{t('roomDirectory.menuEditSharedAlias')}</span>
                        </button>
                      </>
                    )}
                    {canHostRemove && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={hostActionDisabled}
                        onClick={() => void handleRemove(entry)}
                        className={`w-full text-start px-3 py-1.5 min-h-[32px] text-xs font-medium flex items-center gap-2.5 transition-colors hover:bg-rose-500/10 disabled:opacity-50 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                        style={{ color: 'var(--status-danger-text)' }}
                      >
                        <UserMinus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        <span>{t('roomDirectory.menuRemoveFromRoom')}</span>
                      </button>
                    )}
                  </div>
                )}
              </DeviceRowMenu>
            )}
          </div>
        </div>

        {isRemotePeer && isRenamingLocal && onSetPeerNickname && (
          <React.Suspense
            fallback={
              <ModalLoadingShell
                title={t('peerPrefs.renamePeer')}
                onClose={cancelEditing}
              />
            }
          >
            <PeerRenamePopover
              rawName={resolved.rawName}
              currentNickname={pref?.nickname ?? null}
              onSave={async (nextNickname) => {
                await onSetPeerNickname(
                  {
                    deviceId: entry.deviceId,
                    name: entry.lastKnownName,
                    os: entry.os,
                    lastSeenAt: entry.lastSeenAt || Date.now(),
                  },
                  nextNickname
                );
                setActiveEditor(null);
              }}
              onCancel={cancelEditing}
            />
          </React.Suspense>
        )}

        {isHost && isServerBacked && isEditingShared && (
          <div className="space-y-1.5 pt-1 border-t" style={{ borderColor: 'var(--border)' }}>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitAlias(entry);
              }}
              className="flex items-center gap-1.5"
            >
              <input
                type="text"
                value={aliasDraft}
                onChange={(e) => {
                  setAliasDraft(sanitizeAliasInput(e.target.value));
                  if (aliasError) setAliasError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    cancelEditing();
                  }
                }}
                maxLength={MAX_ROOM_ALIAS_LENGTH}
                placeholder={entry.lastKnownName || t('roomDirectory.title')}
                aria-label={t('roomDirectory.aliasInputLabel', { name: entry.lastKnownName })}
                aria-invalid={Boolean(aliasError)}
                aria-describedby={aliasError ? `${baseId}-alias-error` : undefined}
                autoFocus
                className="ab-input flex-1 min-w-0 h-8 px-2.5 text-xs"
                style={aliasError ? { borderColor: 'var(--danger)' } : undefined}
              />
              <button
                type="submit"
                disabled={hostActionDisabled}
                className="ab-btn ab-btn-primary h-8 px-2.5 text-xs shrink-0"
                aria-label={t('common.save')}
                title={t('common.save')}
              >
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('common.save')}</span>
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={cancelEditing}
                className="ab-btn ab-btn-ghost h-8 px-2 text-xs shrink-0"
                aria-label={t('common.cancel')}
                title={t('common.cancel')}
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </form>
            {aliasError && (
              <p
                id={`${baseId}-alias-error`}
                className="text-[11px] font-medium"
                style={{ color: 'var(--status-danger-text)' }}
              >
                {aliasError}
              </p>
            )}
          </div>
        )}
      </div>
    );
  };

  const sections: Array<{ key: string; title: string; items: DirectoryRowEntry[] }> = [
    { key: 'pinned', title: t('roomDirectory.pinnedSection'), items: pinnedInRoom },
    { key: 'favorites', title: t('roomDirectory.favoritesSection'), items: myFavorites },
    { key: 'others', title: t('roomDirectory.otherSection'), items: otherDevices },
  ].filter((section) => section.items.length > 0);

  return (
    <section
      ref={directorySectionRef}
      aria-label={t('roomDirectory.title')}
      className={`ab-card p-4 sm:p-5 ${className}`}
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
            {t('roomDirectory.title')}
          </h2>
          <span
            className="px-2 py-0.5 rounded-md text-[11px] font-medium"
            style={{
              background: 'var(--surface-alt)',
              border: '1px solid var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            {t('roomDirectory.hostManaged')}
          </span>
          <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            {onlineCount} {t('common.online').toLowerCase()} · {offlineCount} {t('common.offline').toLowerCase()}
          </span>
          {selectedTargetIds.length > 0 && (
            <span
              className="text-[11px] font-mono px-2 py-0.5 rounded-full"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              {t('fileTransfer.selectedCount', { count: selectedTargetIds.length })}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {selectedTargetIds.length > 0 && onClearTargetDevices && (
            <CompactButton
              variant="text"
              expandTouchTarget
              onClick={onClearTargetDevices}
              className="ab-target-min px-1.5 rounded text-xs font-medium underline-offset-2 hover:underline shrink-0"
              style={{ color: 'var(--accent)' }}
            >
              {t('roomDirectory.clearTarget')}
            </CompactButton>
          )}
          <p className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
            {t('roomDirectory.subtitle')}
          </p>
        </div>
      </div>

      {/* Inline Offline Status Banner */}
      {!isConnected && (
        <div
          className="mb-4 px-3.5 py-2.5 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
          }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
              style={{
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                color: 'var(--status-warning-text)',
              }}
            >
              <WifiOff className="w-4 h-4" aria-hidden="true" />
            </div>
            <div className="min-w-0 text-start">
              <p className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                {t('roomDirectory.offlineBannerTitle')}
              </p>
              <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                {t('roomDirectory.offlineBannerDesc')}
              </p>
            </div>
          </div>
          {onOpenDiagnostics && (
            <button
              type="button"
              onClick={onOpenDiagnostics}
              className="ab-btn ab-btn-ghost h-8 px-3 text-xs shrink-0"
            >
              {t('header.diagnostics')}
            </button>
          )}
        </div>
      )}

      <LiveStatusRegion
        politeness="polite"
        visuallyHidden
        active={Boolean(pendingRemovalAnnouncement)}
        data-testid="room-directory-pending-removals-status"
      >
        {pendingRemovalAnnouncement}
      </LiveStatusRegion>

      {/* Device Sections */}
      {sections.map((section, index) => (
        <React.Fragment key={section.key}>
          {index > 0 && (
            <div className="border-t my-4" style={{ borderColor: 'var(--border)' }} />
          )}
          <div>
            <h3
              className="text-[11px] font-semibold tracking-wider uppercase mb-2.5"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {section.title}
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {section.items.map(renderDeviceRow)}
            </div>
          </div>
        </React.Fragment>
      ))}
    </section>
  );
};
