import React, { useMemo } from 'react';
import { tokenizeTextWithLinks, type TextSegment } from '../utils/urlLinks';

interface LinkifiedTextProps {
  text: string;
  linkClassName?: string;
  segments?: TextSegment[];
}

export const LinkifiedText: React.FC<LinkifiedTextProps> = React.memo(({ text, linkClassName, segments }) => {
  const resolvedSegments = useMemo(
    () => segments ?? tokenizeTextWithLinks(text),
    [segments, text],
  );

  return (
    <>
      {resolvedSegments.map((segment, index) =>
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
});

LinkifiedText.displayName = 'LinkifiedText';
