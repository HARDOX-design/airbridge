import React from 'react';
import { useTranslation } from '../i18n';

interface SkipLinkProps {
  href?: string;
  label?: string;
}

export const SkipLink: React.FC<SkipLinkProps> = ({
  href = '#main-content',
  label,
}) => {
  const { t } = useTranslation();
  const resolvedLabel = label ?? t('skipLink.label');

  const handleClick = () => {
    if (!href.startsWith('#')) return;
    const targetId = href.slice(1);
    const target = document.getElementById(targetId);
    if (target) {
      target.focus();
    }
  };

  return (
    <a
      href={href}
      onClick={handleClick}
      className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:start-3 focus:z-[60] focus:px-4 focus:py-2.5 focus:rounded-xl focus:text-xs focus:font-semibold focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-[#3B82F6] focus:ring-offset-2 bg-[#111827] text-white dark:bg-[#FAFAFA] dark:text-[#111113] dark:focus:ring-offset-[#111113]"
    >
      {resolvedLabel}
    </a>
  );
};
