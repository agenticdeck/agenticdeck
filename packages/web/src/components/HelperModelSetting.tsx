import React, { useEffect, useState } from 'react';
import { Zap } from 'lucide-react';
import { api } from '../api';
import type { NativeHelperStatus } from '../types';
import { formatBytes, type NativeForm } from './NativeModelsPanel';

type HelperForm = Pick<NativeForm, 'nativeHelperEnabled' | 'nativeHelperModelId'>;

/** One line about the helper as saved, or what is still missing in the form. */
export function helperStatusText(status: NativeHelperStatus | null, form: HelperForm): string {
  if (!form.nativeHelperModelId) return 'Choose a model.';
  if (!status) return 'Checking…';
  if (!status.enabled || status.modelId !== form.nativeHelperModelId) return 'Save Settings to use it.';
  if (status.state === 'loading') return 'Loading…';
  if (status.state === 'loaded') {
    return `Loaded, uses about ${formatBytes(status.memoryBytes)}${status.busy ? ' · answering now' : ''}`;
  }
  if (status.reason) return `Not available, so the main model is used: ${status.reason}`;
  return 'Ready: it loads with the next small job and unloads after 10 idle minutes.';
}

export const HelperModelSetting: React.FC<{ form: HelperForm; setForm: (patch: Partial<HelperForm>) => void }> = ({
  form,
  setForm,
}) => {
  const enabled = Boolean(form.nativeHelperEnabled);
  const [status, setStatus] = useState<NativeHelperStatus | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    const refresh = () =>
      api.nativeHelper().then(
        (next) => {
          if (stopped) return;
          setStatus(next);
          setError('');
        },
        (err: unknown) => {
          if (!stopped) setError(err instanceof Error ? err.message : String(err));
        }
      );
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [enabled]);

  const chosen = form.nativeHelperModelId ?? '';
  const candidates = status?.candidates ?? [];
  return (
    <div className="panel-block">
      <div className="panel-block-title">
        <span>
          <Zap size={14} /> Helper model
        </span>
      </div>
      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setForm({ nativeHelperEnabled: e.target.checked })}
        />
        <span>Use a small second model for commit messages, PR drafts, /btw questions and read-only subagents</span>
      </label>
      <p className="field-help">It needs spare memory next to the main model; without it, the main model does these jobs.</p>
      {enabled && (
        <>
          <div className="field-group">
            <label htmlFor="native-helper">Model</label>
            <select
              id="native-helper"
              className="select-control"
              value={chosen}
              onChange={(e) => setForm({ nativeHelperModelId: e.target.value || null })}
            >
              <option value="">Choose a small model…</option>
              {chosen && !candidates.some((m) => m.id === chosen) && <option value={chosen}>{chosen}</option>}
              {candidates.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} ({formatBytes(m.sizeBytes)})
                </option>
              ))}
            </select>
          </div>
          <p className="field-help" role="status">
            {error || helperStatusText(status, form)}
          </p>
        </>
      )}
    </div>
  );
};
