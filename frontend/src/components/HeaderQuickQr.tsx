import React from 'react';
import { QRCodeSVG } from 'qrcode.react';

interface HeaderQuickQrProps {
  value: string;
  label: string;
}

export const HeaderQuickQr: React.FC<HeaderQuickQrProps> = ({ value, label }) => {
  return (
    <div className="p-2 bg-white rounded-xl border border-black/10 shrink-0">
      <QRCodeSVG
        value={value}
        size={92}
        level="M"
        title={label}
        aria-label={label}
      />
    </div>
  );
};
