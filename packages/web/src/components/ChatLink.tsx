import React, { createContext, useContext } from 'react';
import { classifyChatLink } from '../utils/chat-link';

export interface ChatLinkContextValue {
  workspacePath: string | null;
  onPreviewLocalImage: (filePath: string, label?: string) => void;
  onOpenLocalFile: (filePath: string) => void;
}

const noop = () => undefined;

export const ChatLinkContext = createContext<ChatLinkContextValue>({
  workspacePath: null,
  onPreviewLocalImage: noop,
  onOpenLocalFile: noop,
});

function hasDesktopReveal(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    (window as unknown as { localCodeDesktop?: { showItemInFolder?: unknown } }).localCodeDesktop
      ?.showItemInFolder
  );
}

/**
 * Renders links inside chat markdown safely:
 * - `http:`, `https:`, `mailto:` open externally in a new window/system browser.
 * - Local raster images (`file://` or workspace-relative) open in the in-app image lightbox.
 * - Other local files reveal in the system file manager on desktop (never executed) or copy path.
 * - Empty, unknown, or unsafe links render without navigation so they never reload the app.
 */
export const ChatLink: React.FC<{
  href?: string;
  title?: string;
  children?: React.ReactNode;
}> = ({ href, title, children }) => {
  const { workspacePath, onPreviewLocalImage, onOpenLocalFile } = useContext(ChatLinkContext);
  const target = classifyChatLink(href, workspacePath);

  if (target.kind === 'external') {
    return (
      <a href={target.href} target="_blank" rel="noreferrer" title={title ?? target.href}>
        {children}
      </a>
    );
  }

  if (target.kind === 'local-image') {
    const label = typeof children === 'string' ? children : undefined;
    return (
      <button
        type="button"
        className="chat-local-link"
        title={title ?? `Preview image: ${target.filePath}`}
        onClick={() => onPreviewLocalImage(target.filePath, label)}
      >
        {children}
      </button>
    );
  }

  if (target.kind === 'local-file') {
    const actionLabel = hasDesktopReveal() ? 'Show in folder' : 'Copy path';
    return (
      <button
        type="button"
        className="chat-local-link"
        title={title ?? `${actionLabel}: ${target.filePath}`}
        onClick={() => onOpenLocalFile(target.filePath)}
      >
        {children}
      </button>
    );
  }

  return (
    <span className="chat-blocked-link" title={title}>
      {children}
    </span>
  );
};
