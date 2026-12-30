import React, { useMemo } from 'react';
import { ChevronDown, Send } from 'lucide-react';
import { useMenuButton } from '../hooks/useMenuButton';
import type { ConnectedDevice } from '../hooks/useWebSocket';
import { useTranslation } from '../i18n';

export interface SendUrlToDeviceButtonProps {
  url: string;
  devices: ConnectedDevice[];
  myDeviceId?: string;
  isConnected?: boolean;
  onSendUrlToDevice?: (targetDeviceId: string, url: string, targetLabel?: string) => boolean;
  compact?: boolean;
  className?: string;
}

export const SendUrlToDeviceButton: React.FC<SendUrlToDeviceButtonProps> = ({
  url,
  devices,
  myDeviceId,
  isConnected = true,
  onSendUrlToDevice,
  compact = false,
  className = '',
}) => {
  const { t } = useTranslation();
  const { isOpen, close, getTriggerProps, getMenuProps } = useMenuButton({
    omitAriaLabelledBy: true,
    closeOnTab: true,
    closeOnBlur: true,
  });

  const otherDevices = useMemo(
    () => devices.filter((d) => d?.id && d.id !== myDeviceId),
    [devices, myDeviceId]
  );

  if (!onSendUrlToDevice || !isConnected || otherDevices.length === 0) {
    return null;
  }

  const getLabel = (device: ConnectedDevice) =>
    (device.roomAlias && device.roomAlias.trim()) || device.name;

  if (otherDevices.length === 1) {
    const target = otherDevices[0];
    const targetLabel = getLabel(target);
    return (
      <button
        type="button"
        data-testid="send-url-to-device-btn"
        onClick={() => onSendUrlToDevice(target.id, url, targetLabel)}
        title={t('tools.sendToNamedDevice', { device: targetLabel })}
        className={
          className ||
          (compact
            ? 'apple-press ab-target-min px-2.5 py-1 rounded text-[11px] font-semibold bg-black/15 dark:bg-white/15 inline-flex items-center gap-1'
            : 'ab-btn ab-btn-ghost h-8 px-3 text-xs')
        }
      >
        <Send className={compact ? 'w-3 h-3 shrink-0' : 'w-3.5 h-3.5 shrink-0'} aria-hidden="true" />
        <span className="truncate max-w-[140px]">
          {t('tools.sendToDevice')}
        </span>
      </button>
    );
  }

  const triggerProps = getTriggerProps();
  const menuProps = getMenuProps();

  return (
    <div className="relative inline-flex">
      <button
        {...triggerProps}
        data-testid="send-url-to-device-btn"
        className={
          className ||
          (compact
            ? 'apple-press ab-target-min px-2.5 py-1 rounded text-[11px] font-semibold bg-black/15 dark:bg-white/15 inline-flex items-center gap-1'
            : 'ab-btn ab-btn-ghost h-8 px-3 text-xs')
        }
      >
        <Send className={compact ? 'w-3 h-3 shrink-0' : 'w-3.5 h-3.5 shrink-0'} aria-hidden="true" />
        <span>{t('tools.sendToDevice')}</span>
        <ChevronDown className="w-3 h-3 shrink-0 opacity-75" aria-hidden="true" />
      </button>

      {isOpen && (
        <div
          {...menuProps}
          aria-label={t('tools.sendUrlSelectDevice')}
          data-testid="send-url-device-menu"
          className="absolute end-0 top-full mt-1.5 z-40 min-w-[180px] max-w-[240px] rounded-xl p-1 shadow-lg"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
          }}
        >
          {otherDevices.map((device) => {
            const label = getLabel(device);
            return (
              <button
                key={device.id}
                type="button"
                role="menuitem"
                tabIndex={-1}
                data-testid={`send-url-target-${device.id}`}
                onClick={() => {
                  onSendUrlToDevice(device.id, url, label);
                  close({ restoreFocus: true });
                }}
                className="w-full text-start px-2.5 py-2 rounded-lg text-xs flex items-center justify-between gap-2 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                style={{ color: 'var(--text-primary)' }}
              >
                <span className="truncate font-medium">{label}</span>
                <span
                  className="text-[10px] font-mono shrink-0"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  {device.os}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default SendUrlToDeviceButton;
