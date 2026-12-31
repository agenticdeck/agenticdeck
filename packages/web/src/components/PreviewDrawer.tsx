import React, { useCallback, useEffect, useState } from 'react';
import {
  Bug,
  ExternalLink,
  Globe,
  MonitorPlay,
  Play,
  RefreshCw,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { api } from '../api';
import type { ManagedProcessInfo } from '../types';
import { browserTestUrl } from '../utils/browser-test';

interface PreviewDrawerProps {
  workspaceId: string;
  sessionId: string | null;
  onSendLogsToAgent: (prompt: string) => void;
  /** "Test in browser" on a running process: the parent builds the prompt and starts the turn. */
  onTestInBrowser: (target: { url: string; command: string }) => void;
  onClose: () => void;
}

export const PreviewDrawer: React.FC<PreviewDrawerProps> = ({
  workspaceId,
  sessionId,
  onSendLogsToAgent,
  onTestInBrowser,
  onClose,
}) => {
  const [processes, setProcesses] = useState<ManagedProcessInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [command, setCommand] = useState('npm run dev');
  const [previewUrl, setPreviewUrl] = useState('');
  const [iframeKey, setIframeKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      const { processes: list } = await api.listProcesses(workspaceId, sessionId);
      setProcesses(list);
      const current =
        list.find((p) => p.id === selectedId) ??
        list.find((p) => p.status === 'running') ??
        list[0] ??
        null;
      if (current) {
        if (!selectedId || !list.some((p) => p.id === selectedId)) {
          setSelectedId(current.id);
        }
        if (current.detectedUrl && !previewUrl) {
          setPreviewUrl(current.detectedUrl);
        }
        const logData = await api.getProcessLogs(workspaceId, current.id, 120);
        setLogs(logData.logs);
      } else {
        setLogs([]);
      }
    } catch {
      // Ignore transient poll errors
    }
  }, [workspaceId, sessionId, selectedId, previewUrl]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      void refresh();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const handleStart = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!command.trim()) return;
    setBusy(true);
    setError('');
    try {
      const { process } = await api.startProcess(workspaceId, command.trim(), undefined, sessionId);
      setSelectedId(process.id);
      setTimeout(() => void refresh(), 800);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async (procId: string) => {
    setBusy(true);
    try {
      await api.stopProcess(workspaceId, procId);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const selectedProc = processes.find((p) => p.id === selectedId) ?? null;

  const handleSendLogs = () => {
    const tail = logs.slice(-45).join('\n') || '(no logs captured)';
    onSendLogsToAgent(
      `Here are the latest dev server logs from "${selectedProc?.command ?? 'preview'}"${previewUrl ? ` (${previewUrl})` : ''}. Please diagnose and fix any errors:\n\n\`\`\`\n${tail}\n\`\`\``
    );
  };

  return (
    <aside className="right-drawer preview-drawer" aria-label="Dev server">
      <div className="drawer-header">
        <div className="drawer-title">
          <MonitorPlay size={15} />
          <span>Dev server</span>
        </div>
        <div className="drawer-header-actions">
          <button
            type="button"
            className="btn-icon"
            title="Reload preview"
            aria-label="Reload preview"
            onClick={() => {
              setIframeKey((k) => k + 1);
              void refresh();
            }}
          >
            <RefreshCw size={14} />
          </button>
          <button
            type="button"
            className="btn-icon"
            title="Close preview"
            aria-label="Close preview"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="drawer-body">
        {error && <div className="toast-banner error">{error}</div>}

        {/* Dev Server Launcher */}
        <form className="panel-block" onSubmit={handleStart}>
          <div className="panel-block-title">
            <span>Dev Server</span>
            <span className="badge">{processes.filter((p) => p.status === 'running').length} running</span>
          </div>
          <div className="row-gap-6">
            <input
              className="input-control input-mono"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder="npm run dev"
            />
            <button type="submit" className="btn btn-primary shrink-0" disabled={busy || !command.trim()}>
              <Play size={13} />
              Run
            </button>
          </div>

          {processes.length > 0 && (
            <div className="file-status-list preview-proc-list">
              {processes.map((p) => (
                <div
                  key={p.id}
                  className={`file-status-row preview-proc-row${p.id === selectedId ? ' selected' : ''}`}
                  onClick={() => {
                    setSelectedId(p.id);
                    if (p.detectedUrl) setPreviewUrl(p.detectedUrl);
                  }}
                >
                  <span className="preview-proc-name">
                    <span className={`status-dot ${p.status === 'running' ? 'online' : ''}`} />
                    <span className="truncate">
                      {p.name}
                    </span>
                  </span>
                  {p.status === 'running' && (
                    <span className="preview-proc-actions">
                      {(() => {
                        const url = browserTestUrl(p.detectedUrl, p.id === selectedId ? previewUrl : null);
                        return (
                          <button
                            type="button"
                            className="btn-icon btn-icon-xs"
                            disabled={!url}
                            title={
                              url
                                ? `Test in browser: the agent opens ${url}, tries the main flows, takes screenshots and reports bugs`
                                : 'Test in browser: no preview URL yet (type one in the address bar below)'
                            }
                            aria-label="Test in browser"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (url) onTestInBrowser({ url, command: p.command });
                            }}
                          >
                            <Globe size={11} />
                          </button>
                        );
                      })()}
                      <button
                        type="button"
                        className="btn-icon btn-icon-xs"
                        title="Stop server"
                        aria-label="Stop server"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleStop(p.id);
                        }}
                      >
                        <Square size={11} />
                      </button>
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
          {selectedProc?.sandboxNote && (
            <p className="field-help preview-sandbox-note" role="note">
              {selectedProc.sandboxNote}
            </p>
          )}
        </form>

        {/* Preview URL & Embedded Iframe */}
        <div className="panel-block panel-block-flush">
          <div className="preview-url-bar">
            <input
              className="input-control input-mono input-sm"
              value={previewUrl}
              onChange={(e) => setPreviewUrl(e.target.value)}
              placeholder="http://localhost:5173 (auto-detected)"
            />
            {previewUrl && (
              <a
                href={previewUrl}
                target="_blank"
                rel="noreferrer"
                className="btn-icon btn-icon-sm"
                title="Open in new tab"
                aria-label="Open in new tab"
              >
                <ExternalLink size={13} />
              </a>
            )}
          </div>

          {previewUrl ? (
            <iframe
              key={iframeKey}
              src={previewUrl}
              title="App Live Preview"
              className="preview-iframe"
            />
          ) : (
            <div className="preview-empty">
              <p className="field-help">
                Start a dev server above (or ask the agent to launch one via <code>manage_process</code>)
                to preview your web app or game live here.
              </p>
            </div>
          )}
        </div>

        {/* Process Console Logs */}
        <div className="panel-block">
          <div className="panel-block-title">
            <span className="row-inline">
              <Terminal size={13} />
              Console Output
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={logs.length === 0}
              onClick={handleSendLogs}
            >
              <Bug size={12} />
              Send Logs to Agent
            </button>
          </div>
          <pre className="tool-output preview-console-output">
            {logs.length > 0 ? logs.join('\n') : '(No console output yet)'}
          </pre>
        </div>
      </div>
    </aside>
  );
};
