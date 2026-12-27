import React, { useCallback, useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { api } from '../api';
import type { CodeSearchStatus } from '../types';

const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

/** Loads the folder's status, polling faster while a download or an index update runs. */
function useCodeSearch(workspaceId: string) {
  const [status, setStatus] = useState<CodeSearchStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async (action: () => Promise<unknown>) => {
    try {
      await action();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refresh = useCallback(
    () => run(async () => setStatus(await api.codeSearchStatus(workspaceId))),
    [run, workspaceId]
  );

  const busy = Boolean(status?.indexing) || status?.download?.status === 'running';
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), busy ? 1000 : 5000);
    return () => clearInterval(timer);
  }, [refresh, busy]);

  return { status, setStatus, error, run, refresh };
}

function modelState(status: CodeSearchStatus): string {
  const d = status.download;
  if (status.modelInstalled) return 'downloaded';
  if (d?.status === 'running') {
    const percent = d.total ? Math.round(((d.received ?? 0) / d.total) * 100) : 0;
    return `downloading… ${percent}%`;
  }
  if (d?.status === 'error') return `download failed: ${d.error}`;
  return 'not downloaded';
}

import { LearnMore } from './LearnMore';

/** Settings → Local models → Advanced: the embedding model used by search by meaning. */
export const EmbeddingModelPanel: React.FC<{ workspaceId: string }> = ({ workspaceId }) => {
  const { status, error, run, refresh } = useCodeSearch(workspaceId);

  return (
    <div className="field-group">
      <label>Search by meaning (embedding model)</label>
      <p className="field-help">
        Lets local models find code by meaning (turn on per folder in ⚙ Chat settings).{' '}
        <LearnMore>Runs on the CPU with the built-in engine, next to the chat model.</LearnMore>
      </p>
      {error && <div className="toast-banner error">{error}</div>}
      {status && (
        <p className="field-help">
          <strong>{status.modelName}</strong> ({megabytes(status.modelSizeBytes)}): {modelState(status)}
          {!status.engineInstalled && '. The built-in engine must be installed too.'}
        </p>
      )}
      {status && !status.modelInstalled && (
        <button
          type="button"
          className="btn btn-secondary self-start"
          disabled={status.download?.status === 'running'}
          onClick={() => void run(() => api.downloadEmbeddingModel()).then(refresh)}
        >
          Download model
        </button>
      )}
    </div>
  );
};

function indexState(status: CodeSearchStatus): string {
  if (!status.engineInstalled) return 'Install the built-in engine in Settings → Local models first.';
  if (!status.modelInstalled) return 'Download the embedding model in Settings → Local models → Advanced first.';
  if (status.indexing) return `Indexing… ${status.indexing.done} of ${status.indexing.total} files`;
  if (status.indexedAt) {
    return `Ready: ${status.files} files, ${status.chunks} chunks, updated ${new Date(status.indexedAt).toLocaleString('en-US')}`;
  }
  return 'Not indexed yet.';
}

/** ⚙ Chat settings: turns search by meaning on for the folder, with index status and rebuild. */
export const CodeSearchPanel: React.FC<{ workspaceId: string }> = ({ workspaceId }) => {
  const { status, setStatus, error, run } = useCodeSearch(workspaceId);

  return (
    <div className="panel-block">
      <div className="panel-block-title">
        <span className="row-inline">
          <Search size={13} /> Search by meaning (shared by every chat in this folder)
        </span>
      </div>
      {error && <div className="toast-banner error">{error}</div>}
      <label className="checkbox-row">
        <input
          id="chat-code-search"
          type="checkbox"
          disabled={status === null}
          checked={status?.enabled ?? false}
          onChange={(e) => {
            const enabled = e.target.checked;
            void run(async () => setStatus(await api.setCodeSearch(workspaceId, enabled)));
          }}
        />
        Index this folder for local models
      </label>
      {status?.enabled && (
        <>
          <p className="field-help">{indexState(status)}</p>
          {status.error && <div className="toast-banner error">{status.error}</div>}
          <button
            type="button"
            className="btn btn-secondary self-start"
            disabled={Boolean(status.indexing) || !status.modelInstalled || !status.engineInstalled}
            onClick={() => void run(async () => setStatus(await api.rebuildCodeIndex(workspaceId)))}
          >
            Rebuild index
          </button>
        </>
      )}
    </div>
  );
};
