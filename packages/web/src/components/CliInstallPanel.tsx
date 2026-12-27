import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, Loader2 } from 'lucide-react';
import { api } from '../api';
import type { CliInstallState, UpdatableCli } from '../types';

interface CliInstallPanelProps {
  provider: UpdatableCli;
  cliName: string;
  /** Re-reads the CLI status, which swaps this panel for the sign-in ones. */
  onInstalled: () => Promise<void> | void;
}

const POLL_MS = 1000;

/** Shown in the sign-in dialog while the CLI is missing: one-click install, or the command to copy. */
export const CliInstallPanel: React.FC<CliInstallPanelProps> = ({ provider, cliName, onInstalled }) => {
  const [state, setState] = useState<CliInstallState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [copied, setCopied] = useState(false);
  const logRef = useRef<HTMLPreElement | null>(null);
  const run = state?.run;
  const running = run?.state === 'running';

  useEffect(() => {
    let active = true;
    setState(null);
    setError(null);
    api
      .getCliInstall(provider)
      .then((res) => active && setState(res))
      .catch((err) => active && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      active = false;
    };
  }, [provider]);

  // The installer keeps going in the daemon, so closing and reopening the dialog picks it up again
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(async () => {
      try {
        const res = await api.getCliInstall(provider);
        setState(res);
        if (res.run?.state === 'done') await onInstalled();
      } catch {
        // Ignore transient poll error
      }
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [running, provider, onInstalled]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [run?.output]);

  const install = async () => {
    setStarting(true);
    setError(null);
    try {
      setState(await api.startCliInstall(provider));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  const copy = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard denial
    }
  };

  const canInstall = state !== null && state.canInstallHere !== false;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <p className="field-help">
        <code>{cliName}</code> isn't installed on this computer.{' '}
        {canInstall
          ? 'Install runs the official installer below. You can also paste it in a terminal, then click Refresh.'
          : 'Install it from the PC, then click Refresh.'}
      </p>
      {state && (
        <div className="cli-install-row">
          <code className="cli-install-command">{state.command}</code>
          <button
            type="button"
            className="btn-icon"
            title="Copy install command"
            aria-label="Copy install command"
            onClick={() => void copy(state.command)}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
        </div>
      )}
      {canInstall && run?.state !== 'done' && (
        <button
          type="button"
          className="btn btn-primary"
          style={{ alignSelf: 'flex-start' }}
          disabled={starting || running}
          onClick={() => void install()}
        >
          {running ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
          {running ? 'Installing…' : run?.state === 'failed' ? 'Try again' : 'Install'}
        </button>
      )}
      {(error || run?.error) && (
        <div className="toast-banner error">
          <span>{error || run?.error}</span>
        </div>
      )}
      {run && (
        <pre ref={logRef} className="cli-auth-log">
          {run.output}
        </pre>
      )}
    </div>
  );
};
