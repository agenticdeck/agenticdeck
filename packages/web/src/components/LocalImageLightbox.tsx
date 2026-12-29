import React, { useEffect, useState } from 'react';
import { Check, Copy, FolderOpen, X } from 'lucide-react';
import { localImageApiUrl } from '../utils/chat-link';
import { copyTextToClipboard } from '../utils/clipboard';

export interface LocalImagePreview {
  filePath: string;
  label?: string;
}

interface LocalImageLightboxProps {
  preview: LocalImagePreview;
  onClose: () => void;
  onRevealInFolder?: (filePath: string) => void;
}

export const LocalImageLightbox: React.FC<LocalImageLightboxProps> = ({
  preview,
  onClose,
  onRevealInFolder,
}) => {
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [preview.filePath]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleCopy = async () => {
    await copyTextToClipboard(preview.filePath);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  const alt = preview.label || preview.filePath.split(/[\\/]/).pop() || 'Local image preview';

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="image-lightbox local-image-lightbox" onClick={(e) => e.stopPropagation()}>
        <div className="image-lightbox-bar">
          <span className="image-lightbox-path" title={preview.filePath}>
            {preview.filePath}
          </span>
          <div className="image-lightbox-actions">
            {onRevealInFolder && (
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => onRevealInFolder(preview.filePath)}
                title="Show in folder"
              >
                <FolderOpen size={13} />
                Show in folder
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => void handleCopy()}
              title={copied ? 'Copied path' : 'Copy file path'}
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? 'Copied' : 'Copy path'}
            </button>
            <button
              type="button"
              className="btn-icon"
              onClick={onClose}
              title="Close preview"
              aria-label="Close preview"
            >
              <X size={16} />
            </button>
          </div>
        </div>
        {failed ? (
          <div className="image-lightbox-error">
            <p>Could not load image from disk.</p>
            <p className="image-lightbox-error-hint">
              The file may have been moved, deleted, or created on another computer.
            </p>
          </div>
        ) : (
          <img
            src={localImageApiUrl(preview.filePath)}
            alt={alt}
            onError={() => setFailed(true)}
          />
        )}
      </div>
    </div>
  );
};
