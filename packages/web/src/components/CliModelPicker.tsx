import React, { useEffect, useState } from 'react';
import { Check, X } from 'lucide-react';
import { api } from '../api';
import type { CliModelOption } from '../types';
import { CLI_UPDATES_CHANGED } from '../utils/cli-updates';

const CUSTOM = '__custom__';

interface CliModelPickerProps {
  provider: 'claude-code' | 'antigravity' | 'codex';
  /** Current per-chat model (null = the CLI's own default). */
  value: string | null;
  disabled?: boolean;
  onChange: (model: string | null) => void | Promise<void>;
  /** Optional ref populated with a force-refresh handler (used by AgentMenu). */
  refreshRef?: React.MutableRefObject<(() => Promise<void>) | null>;
}

/**
 * Per-chat model selector for the Claude Code / Antigravity / Codex CLI backends.
 * The choice is passed to the CLI as `--model` on every turn.
 */
export const CliModelPicker: React.FC<CliModelPickerProps> = ({
  provider,
  value,
  disabled,
  onChange,
  refreshRef,
}) => {
  const [models, setModels] = useState<CliModelOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [customMode, setCustomMode] = useState(false);
  const [customText, setCustomText] = useState('');

  const load = async (refresh = false, silent = false, throwOnError = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const res = await api.listCliModels(provider, refresh);
      setModels(res.models);
      if (res.error) {
        setError(res.error);
        if (throwOnError) throw new Error(res.error);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      if (throwOnError) throw err instanceof Error ? err : new Error(message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setCustomMode(false);
    void load();
    // The daemon checks for new models once a day; ask again so an app left open shows them.
    const timer = setInterval(() => void load(false, true), 60 * 60_000);
    // A CLI update drops the cached list
    const reload = () => void load(false, true);
    window.addEventListener(CLI_UPDATES_CHANGED, reload);
    return () => {
      clearInterval(timer);
      window.removeEventListener(CLI_UPDATES_CHANGED, reload);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider]);

  useEffect(() => {
    if (!refreshRef) return;
    refreshRef.current = () => load(true, false, true);
    return () => {
      refreshRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, refreshRef]);

  const current = value ?? '';
  const known = models.some((m) => m.id === current);
  const cliName = { 'claude-code': 'Claude Code', antigravity: 'Antigravity', codex: 'Codex' }[provider];

  const commitCustom = async () => {
    const trimmed = customText.trim();
    setCustomMode(false);
    if (trimmed && trimmed !== current) await onChange(trimmed);
  };

  if (customMode) {
    return (
      <div className="model-picker-wrap">
        <input
          autoFocus
          className="input-control model-select"
          style={{ width: 170 }}
          placeholder={provider === 'claude-code' ? 'e.g. claude-opus-5-5' : 'model id'}
          value={customText}
          onChange={(e) => setCustomText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void commitCustom();
            if (e.key === 'Escape') setCustomMode(false);
          }}
        />
        <button type="button" className="btn-icon" title="Use this model" aria-label="Use this model" onClick={() => void commitCustom()}>
          <Check size={13} />
        </button>
        <button type="button" className="btn-icon" title="Cancel" aria-label="Cancel" onClick={() => setCustomMode(false)}>
          <X size={13} />
        </button>
      </div>
    );
  }

  return (
    <div className="model-picker-wrap">
      <select
        id="cli-model-select"
        className="select-control model-select"
        value={current}
        disabled={disabled}
        title={error ? `Could not list models: ${error}` : `${cliName} model for this chat (--model)`}
        onChange={(e) => {
          const next = e.target.value;
          if (next === CUSTOM) {
            setCustomText(current);
            setCustomMode(true);
            return;
          }
          void onChange(next || null);
        }}
      >
        <option value="">{loading ? 'Loading models…' : 'Default model'}</option>
        {current && !known && <option value={current}>{current}</option>}
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
        <option value={CUSTOM}>Custom model…</option>
      </select>
    </div>
  );
};
