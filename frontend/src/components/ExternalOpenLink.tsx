import React from 'react';
import { ExternalLink } from 'lucide-react';
import { formatExternalOpenLinkLabel } from '../utils/urlLinks';

export interface ExternalOpenLinkProps
  extends Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'target' | 'rel' | 'aria-label'> {
  href: string;
  showIcon?: boolean;
  iconClassName?: string;
  children?: React.ReactNode;
}

export const ExternalOpenLink: React.FC<ExternalOpenLinkProps> = ({
  href,
  showIcon = false,
  iconClassName = 'w-3.5 h-3.5',
  children = 'Open',
  ...rest
}) => {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={formatExternalOpenLinkLabel(href)}
      {...rest}
    >
      {showIcon && <ExternalLink className={iconClassName} aria-hidden="true" />}
      {children}
    </a>
  );
};
