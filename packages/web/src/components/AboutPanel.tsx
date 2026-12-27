import React, { useEffect, useState } from 'react';
import { appVersion } from 'virtual:app-info';
import { LEGAL_DOCUMENTS, LICENSE_ID, SOURCE_URL, loadLegalDocument, type LegalDocumentId } from '../utils/about';

interface DesktopAppInfo {
  executablePath: string;
  version: string;
  mtimeMs: number | null;
}

/** Settings → About: the running build, its license and where the source is. */
export const AboutPanel: React.FC = () => {
  const [app, setApp] = useState<DesktopAppInfo | null>(null);
  const [open, setOpen] = useState<LegalDocumentId | null>(null);
  const [text, setText] = useState('');

  useEffect(() => {
    const bridge = (window as unknown as { localCodeDesktop?: { getAppInfo?: () => Promise<DesktopAppInfo> } })
      .localCodeDesktop;
    bridge?.getAppInfo?.().then(setApp).catch(() => {});
  }, []);

  useEffect(() => {
    setText('');
    if (!open) return;
    let current = true;
    loadLegalDocument(open).then(
      (loaded) => current && setText(loaded),
      (err: Error) => current && setText(`Could not load the file: ${err.message}`),
    );
    return () => {
      current = false;
    };
  }, [open]);

  return (
    <div className="panel-block" id="settings-about">
      <div className="panel-block-title">
        <span>AgenticDeck</span>
      </div>
      <p className="field-help">Local-first agentic coding studio.</p>
      <dl className="settings-about-list">
        <div className="settings-about-row">
          <dt>Version</dt>
          <dd>v{app?.version ?? appVersion}</dd>
        </div>
        <div className="settings-about-row">
          <dt>License</dt>
          <dd>{LICENSE_ID}</dd>
        </div>
        <div className="settings-about-row">
          <dt>Source</dt>
          <dd className="settings-about-path">
            <a href={SOURCE_URL} target="_blank" rel="noreferrer">
              {SOURCE_URL}
            </a>
          </dd>
        </div>
        {app ? (
          <>
            <div className="settings-about-row">
              <dt>Executable</dt>
              <dd title={app.executablePath}>
                <code>{app.executablePath.split(/[/\\]/).pop()}</code>
              </dd>
            </div>
            <div className="settings-about-row">
              <dt>Location</dt>
              <dd className="settings-about-path">
                <code>{app.executablePath}</code>
              </dd>
            </div>
            {app.mtimeMs && (
              <div className="settings-about-row">
                <dt>Built</dt>
                <dd>{new Date(app.mtimeMs).toLocaleString()}</dd>
              </div>
            )}
          </>
        ) : (
          <div className="settings-about-row">
            <dt>Mode</dt>
            <dd>Browser UI ({window.location.host})</dd>
          </div>
        )}
      </dl>
      <div className="settings-about-documents">
        {LEGAL_DOCUMENTS.map((doc) => (
          <button
            key={doc.id}
            type="button"
            className="btn btn-secondary"
            aria-expanded={open === doc.id}
            onClick={() => setOpen(open === doc.id ? null : doc.id)}
          >
            {open === doc.id ? 'Hide' : 'Read'} {doc.label.toLowerCase()}
          </button>
        ))}
      </div>
      {open && (
        <pre className="settings-about-text" tabIndex={0}>
          {text || 'Loading…'}
        </pre>
      )}
    </div>
  );
};
