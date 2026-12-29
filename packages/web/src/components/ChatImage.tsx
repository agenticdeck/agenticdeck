import React from 'react';
import { loadsWithoutNetwork } from '../utils/chat-image';
import { ChatLink } from './ChatLink';

/**
 * Images in chat text. One from the internet is shown as a link: loading it by itself would let text the
 * model read (a web page, an issue) send chat contents to a stranger's server inside the image address.
 */
export const ChatImage: React.FC<{ src?: string; alt?: string }> = ({ src, alt }) => {
  if (!src) return null;
  if (loadsWithoutNetwork(src)) return <img src={src} alt={alt ?? ''} />;
  return (
    <ChatLink href={src}>
      Image: {alt || src}
    </ChatLink>
  );
};
