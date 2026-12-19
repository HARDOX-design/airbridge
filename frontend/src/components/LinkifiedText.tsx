import React from 'react';
import { tokenizeTextWithLinks } from '../utils/urlLinks';

interface LinkifiedTextProps {
  text: string;
  linkClassName?: string;
}

export const LinkifiedText: React.FC<LinkifiedTextProps> = ({ text, linkClassName }) => {
  const segments = tokenizeTextWithLinks(text);

  return (
    <>
      {segments.map((segment, index) =>
        segment.type === 'link' ? (
          <a
            key={index}
            href={segment.href}
            target="_blank"
            rel="noopener noreferrer"
            className={linkClassName}
          >
            {segment.text}
          </a>
        ) : (
          <React.Fragment key={index}>{segment.text}</React.Fragment>
        ),
      )}
    </>
  );
};
