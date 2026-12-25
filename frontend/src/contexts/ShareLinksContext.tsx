import React from 'react';
import {
  ShareLinksContext,
  useShareLinksController,
  type ShareToastFn,
} from '../hooks/useShareLinksContext';

interface ShareLinksProviderProps {
  enabled?: boolean;
  showToast?: ShareToastFn;
  children: React.ReactNode;
}

export const ShareLinksProvider: React.FC<ShareLinksProviderProps> = ({
  enabled = true,
  showToast,
  children,
}) => {
  const value = useShareLinksController({
    enabled,
    showToast,
    isProvided: true,
    allowEnableOverride: true,
  });

  return (
    <ShareLinksContext value={value}>
      {children}
    </ShareLinksContext>
  );
};
