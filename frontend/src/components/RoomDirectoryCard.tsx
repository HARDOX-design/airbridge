import React, { useState } from 'react';
import { Check, MessageSquare, Pencil, Pin, Star, WifiOff, X } from 'lucide-react';
import type { RoomDirectoryEntry } from '../utils/roomDirectory';
import {
  MAX_ROOM_ALIAS_LENGTH,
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
import { PeerRenamePopover } from './PeerRenamePopover';
import { useTranslation } from '../i18n';
import { useStatusAnnouncement } from '../hooks/useStatusAnnouncement';

export interface RoomDirectoryCardProps {
  entries: RoomDirectoryEntry[];
  isHost: boolean;
  myDeviceId?: string;
  isConnected?: boolean;
  excludeDeviceId?: string;
  selectedTargetIds?: string[];
  hoveredTargetPeerId?: string | null;
  onToggleTargetDevice?: (deviceId: string) => void;
  onClearTargetDevices?: () => void;
  onMessagePeer?: (deviceId: string) => void;
  offlineDmDeviceIds?: ReadonlySet<string>;
  onPeerDragOver?: (e: React.DragEvent, deviceId: string) => void;
  onPeerDragLeave?: (e: React.DragEvent, deviceId: string) => void;
  onPeerDrop?: (e: React.DragEvent, deviceId: string) => void;
  onUpdateEntry?: (
    deviceId: string,
    updates: { roomAlias?: string | null; isPinned?: boolean }
  ) => Promise<boolean> | void;
  onRemoveEntry?: (deviceId: string) => Promise<boolean> | void;
  peerPreferences?: Record<string, PeerPreference>;
  onToggleFavoritePeer?: (peer: PeerIdentityInput) => Promise<boolean> | void;
  onSetPeerNickname?: (peer: PeerIdentityInput, nickname: string | null) => Promise<string | null> | void;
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
  onToggleTargetDevice,
  onClearTargetDevices,
  onMessagePeer,
  offlineDmDeviceIds,
  onPeerDragOver,
  onPeerDragLeave,
  onPeerDrop,
  onUpdateEntry,
  onRemoveEntry,
  peerPreferences = {},
  onToggleFavoritePeer,
  onSetPeerNickname,
  onOpenDiagnostics,
  className = '',
}) => {
  const { t, locale } = useTranslation();
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null);
  const [renamingLocalDeviceId, setRenamingLocalDeviceId] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState('');
  const [aliasError, setAliasError] = useState<string | null>(null);
  const [busyDeviceId, setBusyDeviceId] = useState<string | null>(null);

  useStatusAnnouncement(aliasError, 'assertive');
  useStatusAnnouncement(
    !isConnected ? `${t('roomDirectory.offlineBannerTitle')}. ${t('roomDirectory.offlineBannerDesc')}` : null,
    'polite'
  );

  const normalizedEntries = isConnected ? entries : markRoomDirectoryOffline(entries);

  // Merge offline favorites from local peerPreferences if not already in entries
  const existingIds = new Set(normalizedEntries.map((e) => e.deviceId));
  const mergedEntries: RoomDirectoryEntry[] = [...normalizedEntries];
  for (const pref of Object.values(peerPreferences)) {
    if (pref.isFavorite && pref.deviceId !== myDeviceId && !existingIds.has(pref.deviceId)) {
      mergedEntries.push({
        deviceId: pref.deviceId,
        roomAlias: null,
        isPinned: false,
        lastKnownName: pref.lastKnownName,
        os: pref.lastKnownOs,
        lastSeenAt: pref.lastSeenAt,
        isOnline: false,
        battery: null,
      });
    }
  }

  const { pinned: rawPinned, others: rawOthers, onlineCount, offlineCount, totalCount } =
    partitionRoomDirectory(mergedEntries, { excludeDeviceId });

  // Locally favorited peers are promoted into the pinned section and sorted first
  const localFavOthers = rawOthers.filter((entry) => Boolean(peerPreferences[entry.deviceId]?.isFavorite));
  const nonFavOthers = rawOthers.filter((entry) => !peerPreferences[entry.deviceId]?.isFavorite);
  const pinned = sortPeersWithFavorites([...rawPinned, ...localFavOthers], peerPreferences);
  const others = sortPeersWithFavorites(nonFavOthers, peerPreferences);

  if (totalCount === 0) {
    return null;
  }

  const startEditing = (entry: RoomDirectoryEntry) => {
    if (!isConnected) return;
    setEditingDeviceId(entry.deviceId);
    setAliasDraft(entry.roomAlias || entry.lastKnownName || '');
    setAliasError(null);
  };

  const cancelEditing = () => {
    setEditingDeviceId(null);
    setAliasDraft('');
    setAliasError(null);
  };

  const submitAlias = async (entry: RoomDirectoryEntry) => {
    if (!isConnected || !onUpdateEntry || busyDeviceId) return;
    const nextAlias = resolveNextRoomAlias(aliasDraft, entry.lastKnownName);
    setBusyDeviceId(entry.deviceId);
    setAliasError(null);
    try {
      const saved = await onUpdateEntry(entry.deviceId, { roomAlias: nextAlias });
      if (saved === false) {
        setAliasError(t('roomDirectory.aliasSaveFailed'));
        return;
      }
      setEditingDeviceId(null);
      setAliasDraft('');
      setAliasError(null);
    } catch {
      setAliasError(t('roomDirectory.aliasSaveFailed'));
    } finally {
      setBusyDeviceId(null);
    }
  };

  const handleTogglePin = async (entry: RoomDirectoryEntry) => {
    if (!isConnected || !onUpdateEntry || busyDeviceId) return;
    setBusyDeviceId(entry.deviceId);
    try {
      await onUpdateEntry(entry.deviceId, { isPinned: !entry.isPinned });
    } finally {
      setBusyDeviceId(null);
    }
  };

  const handleRemove = async (entry: RoomDirectoryEntry) => {
    if (!isConnected || !onRemoveEntry || busyDeviceId) return;
    setBusyDeviceId(entry.deviceId);
    try {
      if (editingDeviceId === entry.deviceId) {
        cancelEditing();
      }
      await onRemoveEntry(entry.deviceId);
    } finally {
      setBusyDeviceId(null);
    }
  };

  const renderDeviceRow = (entry: RoomDirectoryEntry) => {
    const pref = peerPreferences[entry.deviceId];
    const isFavorite = Boolean(pref?.isFavorite);
    const isRemotePeer = !myDeviceId || entry.deviceId !== myDeviceId;
    const resolved = resolvePeerLabel(entry, pref);
    const resolvedName = resolved.displayName;
    const hasCustomAlias = resolved.isOverridden;
    const isTargeted = entry.isOnline && selectedTargetIds.includes(entry.deviceId);
    const isDropHover = entry.isOnline && hoveredTargetPeerId === entry.deviceId;
    const isEditing = editingDeviceId === entry.deviceId;
    const isRenamingLocal = renamingLocalDeviceId === entry.deviceId;
    const isBusy = busyDeviceId === entry.deviceId;
    const hostActionDisabled = !isConnected || isBusy;
    const canTarget = Boolean(entry.isOnline && onToggleTargetDevice);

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

    const rowBg = isDropHover || isTargeted
      ? 'var(--accent-soft)'
      : entry.isOnline
        ? 'var(--surface-alt)'
        : 'var(--surface)';

    const rowBorder = isDropHover || isTargeted
      ? 'var(--accent)'
      : isFavorite
        ? 'rgba(245, 158, 11, 0.4)'
        : 'var(--border)';

    const mainContent = (
      <div className="flex items-center gap-3 min-w-0 flex-1">
        <div
          className="relative shrink-0 w-9 h-9 rounded-lg flex items-center justify-center"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
            color: entry.isOnline ? 'var(--text-primary)' : 'var(--text-tertiary)',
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
          <div className="flex items-center gap-1.5 min-w-0">
            <p
              className="text-xs font-semibold truncate"
              style={{ color: entry.isOnline ? 'var(--text-primary)' : 'var(--text-secondary)' }}
            >
              {resolvedName}
            </p>
            {!entry.isOnline && (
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
            )}
          </div>
          <p
            className="text-[11px] truncate"
            style={{ color: entry.isOnline ? 'var(--text-secondary)' : 'var(--text-tertiary)' }}
          >
            {statusLine}
          </p>
        </div>
      </div>
    );

    return (
      <div
        key={entry.deviceId}
        onDragOver={entry.isOnline && onPeerDragOver ? (e) => onPeerDragOver(e, entry.deviceId) : undefined}
        onDragLeave={entry.isOnline && onPeerDragLeave ? (e) => onPeerDragLeave(e, entry.deviceId) : undefined}
        onDrop={entry.isOnline && onPeerDrop ? (e) => onPeerDrop(e, entry.deviceId) : undefined}
        className="flex flex-col gap-2 p-3 rounded-xl transition-colors"
        style={{
          background: rowBg,
          border: `1px ${entry.isOnline ? 'solid' : 'dashed'} ${rowBorder}`,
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
                onClick={() =>
                  void onToggleFavoritePeer({
                    deviceId: entry.deviceId,
                    name: entry.lastKnownName,
                    os: entry.os,
                    lastSeenAt: entry.lastSeenAt || Date.now(),
                  })
                }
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

            {isRemotePeer && onSetPeerNickname && (
              <button
                type="button"
                onClick={() => {
                  setEditingDeviceId(null);
                  setRenamingLocalDeviceId((curr) => (curr === entry.deviceId ? null : entry.deviceId));
                }}
                aria-haspopup="dialog"
                title={t('peerPrefs.renamePeerAria', { name: resolvedName })}
                aria-label={t('peerPrefs.renamePeerAria', { name: resolvedName })}
                className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center border transition-colors ${INTERACTIVE_FOCUS_RING_CLASS}`}
                style={{
                  background: isRenamingLocal ? 'var(--accent-soft)' : 'var(--surface)',
                  borderColor: isRenamingLocal ? 'var(--accent)' : 'var(--border)',
                  color: isRenamingLocal ? 'var(--accent)' : 'var(--text-secondary)',
                }}
              >
                <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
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

            {isHost && onUpdateEntry && (
              <>
                <button
                  type="button"
                  disabled={hostActionDisabled}
                  onClick={() => void handleTogglePin(entry)}
                  aria-pressed={entry.isPinned}
                  title={
                    entry.isPinned
                      ? t('roomDirectory.unpinDevice', { name: resolvedName })
                      : t('roomDirectory.pinDevice', { name: resolvedName })
                  }
                  aria-label={
                    entry.isPinned
                      ? t('roomDirectory.unpinDevice', { name: resolvedName })
                      : t('roomDirectory.pinDevice', { name: resolvedName })
                  }
                  className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center border transition-colors disabled:opacity-50 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                  style={
                    entry.isPinned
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
                  <Pin
                    className="w-3.5 h-3.5"
                    fill={entry.isPinned ? 'currentColor' : 'none'}
                    aria-hidden="true"
                  />
                </button>

                <button
                  type="button"
                  disabled={hostActionDisabled}
                  onClick={() => (isEditing ? cancelEditing() : startEditing(entry))}
                  title={t('roomDirectory.editAlias', { name: resolvedName })}
                  aria-label={t('roomDirectory.editAlias', { name: resolvedName })}
                  className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center border transition-colors disabled:opacity-50 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                  style={{
                    background: isEditing ? 'var(--accent-soft)' : 'var(--surface)',
                    borderColor: isEditing ? 'var(--accent)' : 'var(--border)',
                    color: isEditing ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </>
            )}

            {isHost && onRemoveEntry && (!entry.isOnline || entry.isPinned || hasCustomAlias) && (
              <button
                type="button"
                disabled={hostActionDisabled}
                onClick={() => void handleRemove(entry)}
                title={t('roomDirectory.removeDevice', { name: resolvedName })}
                aria-label={t('roomDirectory.removeDevice', { name: resolvedName })}
                className={`apple-press w-7 h-7 min-w-[28px] min-h-[28px] rounded-lg inline-flex items-center justify-center border transition-colors disabled:opacity-50 ${INTERACTIVE_FOCUS_RING_CLASS}`}
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-secondary)',
                }}
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {isRemotePeer && isRenamingLocal && onSetPeerNickname && (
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
              setRenamingLocalDeviceId(null);
            }}
            onCancel={() => setRenamingLocalDeviceId(null)}
          />
        )}

        {isHost && isEditing && (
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

  return (
    <section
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

      {/* Pinned Devices Section */}
      {pinned.length > 0 && (
        <div>
          <h3
            className="text-[11px] font-semibold tracking-wider uppercase mb-2.5"
            style={{ color: 'var(--text-tertiary)' }}
          >
            {t('roomDirectory.pinnedSection')}
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {pinned.map(renderDeviceRow)}
          </div>
        </div>
      )}

      {/* Divider between sections */}
      {pinned.length > 0 && others.length > 0 && (
        <div className="border-t my-4" style={{ borderColor: 'var(--border)' }} />
      )}

      {/* Other Room Devices Section */}
      {others.length > 0 && (
        <div>
          <h3
            className="text-[11px] font-semibold tracking-wider uppercase mb-2.5"
            style={{ color: 'var(--text-tertiary)' }}
          >
            {t('roomDirectory.otherSection')}
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {others.map(renderDeviceRow)}
          </div>
        </div>
      )}
    </section>
  );
};
