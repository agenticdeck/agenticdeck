import React, { useCallback, useEffect, useState } from 'react';
import { Download, Loader2, Trash2, X } from 'lucide-react';
import { api } from '../api';
import type { AppSettings, NativeJob, VoiceEngineVariant, VoiceStatus } from '../types';
import { formatBytes } from './NativeModelsPanel';
import { LearnMore } from './LearnMore';

export type VoiceForm = Pick<AppSettings, 'voiceEngineVariant' | 'voiceModel' | 'voiceLanguage' | 'voiceTranslate' | 'voiceDevice'>;

const VARIANT_LABELS: Record<VoiceEngineVariant, string> = {
  cuda: 'CUDA (NVIDIA GPUs, fastest; large download)',
  cpu: 'CPU (small download, works everywhere)',
};

const SPEED_LABELS: Record<string, string> = {
  fastest: 'Fastest',
  fast: 'Fast',
  medium: 'Medium',
  slow: 'Slow on CPU',
  unknown: '',
};

/** Listed first in the language picker. */
const TOP_LANGUAGES = ['pt', 'en', 'es', 'fr', 'de', 'it'];

const JobLine: React.FC<{ job: NativeJob; onCancel: (id: string) => void }> = ({ job, onCancel }) => {
  const pct = job.total ? Math.min(100, Math.round(((job.received ?? 0) / job.total) * 100)) : null;
  return (
    <div className={`native-job ${job.status}`}>
      <div className="native-job-head">
        <span className="native-job-label">{job.label}</span>
        {job.status === 'running' ? (
          <button type="button" className="btn-icon btn-icon-sm" title="Cancel" aria-label="Cancel download" onClick={() => onCancel(job.id)}>
            <X size={13} />
          </button>
        ) : (
          <span className={`badge ${job.status === 'done' ? 'emerald' : job.status === 'error' ? 'coral' : ''}`}>{job.status}</span>
        )}
      </div>
      {job.status === 'running' && (
        <div className="native-progress">
          <div className="native-progress-bar" style={{ width: `${pct ?? 5}%` }} />
        </div>
      )}
      <div className="native-job-msg">
        {job.message}
        {job.status === 'running' && job.total ? ` · ${formatBytes(job.received)} / ${formatBytes(job.total)}` : ''}
      </div>
    </div>
  );
};

interface Props {
  form: VoiceForm;
  setForm: (patch: Partial<VoiceForm>) => void;
}

/** Settings → Voice: whisper.cpp engine, speech models, language and device. */
export const VoicePanel: React.FC<Props> = ({ form, setForm }) => {
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      setStatus(await api.voiceStatus());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const busy = Boolean(status?.jobs.some((j) => j.status === 'running'));
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    const t = setInterval(() => void refresh(), busy ? 1200 : 5000);
    return () => clearInterval(t);
  }, [refresh, busy]);

  const run = async (fn: () => Promise<unknown>) => {
    setError('');
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    void refresh();
  };

  if (!status) {
    return (
      <div className="field-help">
        <Loader2 size={13} className="spin" /> Loading voice input…
      </div>
    );
  }

  const variant = (form.voiceEngineVariant || status.recommendedVariant || 'cpu') as VoiceEngineVariant;
  const installed = status.engines.find((e) => e.variant === variant);
  const installedModels = status.models.filter((m) => m.installed);
  const activeModel = installedModels.find((m) => m.id === form.voiceModel) ?? installedModels[0];
  const jobFor = (label: string) => status.jobs.find((j) => j.status === 'running' && j.label === label);
  const languages = Object.entries(status.languages);
  const top = TOP_LANGUAGES.filter((c) => status.languages[c]).map((c) => [c, status.languages[c]] as const);
  const rest = languages.filter(([c]) => !TOP_LANGUAGES.includes(c)).sort((a, b) => a[1].localeCompare(b[1]));

  return (
    <div className="voice-panel">
      {error && <div className="toast-banner error">{error}</div>}
      <p className="field-help">
        Local speech-to-text in the composer using whisper.cpp (Ctrl+Shift+M).{' '}
        <LearnMore>
          Click the mic button to start and stop, or hold to talk. Speech is transcribed locally on this computer and
          inserted at the cursor without sending automatically.
        </LearnMore>
      </p>

      {!status.supported ? (
        <div className="toast-banner error">{status.unsupportedReason}</div>
      ) : status.externalUrl ? (
        <p className="field-help">Using the whisper-server at {status.externalUrl} (LOCAL_CODE_WHISPER_URL).</p>
      ) : (
        <>
          <div className="field-group">
            <label htmlFor="voice-variant">Speech engine (whisper.cpp)</label>
            <div className="voice-row">
              <select
                id="voice-variant"
                className="select-control"
                value={form.voiceEngineVariant}
                onChange={(e) => setForm({ voiceEngineVariant: e.target.value as VoiceForm['voiceEngineVariant'] })}
              >
                <option value="">Recommended ({status.recommendedVariant ? VARIANT_LABELS[status.recommendedVariant] : 'none'})</option>
                {status.supportedVariants.map((v) => (
                  <option key={v} value={v}>
                    {VARIANT_LABELS[v]}
                  </option>
                ))}
              </select>
              {installed ? (
                <>
                  <span className="badge emerald">{installed.tag} installed</span>
                  <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void run(() => api.voiceInstallEngine(variant))}>
                    Update
                  </button>
                  <button type="button" className="btn-icon" title="Remove" aria-label="Remove voice engine" onClick={() => void run(() => api.voiceRemoveEngine(variant))}>
                    <Trash2 size={13} />
                  </button>
                </>
              ) : (
                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void run(() => api.voiceInstallEngine(variant))}>
                  <Download size={13} /> Install
                </button>
              )}
            </div>
            <span className="field-help">Started when you first use the mic, stopped when AgenticDeck closes.</span>
          </div>

          <div className="field-group">
            <label>Speech model (multilingual)</label>
            <div className="voice-models">
              {status.models.map((m) => {
                const job = jobFor(m.label);
                const selected = activeModel?.id === m.id;
                return (
                  <div key={m.id} className={`voice-model${selected ? ' selected' : ''}`}>
                    <label className="voice-model-main">
                      <input
                        type="radio"
                        name="voice-model"
                        disabled={!m.installed}
                        checked={selected}
                        onChange={() => setForm({ voiceModel: m.id })}
                      />
                      <span className="voice-model-name">{m.label}</span>
                      <span className="voice-model-meta">
                        {formatBytes(m.size)}
                        {SPEED_LABELS[m.speed] ? ` · ${SPEED_LABELS[m.speed]}` : ''}
                      </span>
                    </label>
                    <span className="voice-model-note">{m.note}</span>
                    {m.installed ? (
                      <button type="button" className="btn-icon" title="Delete model" aria-label={`Delete ${m.label} model`} onClick={() => void run(() => api.voiceRemoveModel(m.id))}>
                        <Trash2 size={13} />
                      </button>
                    ) : job ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <button type="button" className="btn btn-secondary" onClick={() => void run(() => api.voiceDownloadModel(m.id))}>
                        <Download size={13} /> Download
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      {status.jobs.length > 0 && (
        <div className="voice-jobs">
          {status.jobs.map((j) => (
            <JobLine key={j.id} job={j} onCancel={(id) => void run(() => api.voiceCancelJob(id))} />
          ))}
        </div>
      )}

      <div className="field-group">
        <label htmlFor="voice-language">Spoken language</label>
        <select id="voice-language" className="select-control" value={form.voiceLanguage} onChange={(e) => setForm({ voiceLanguage: e.target.value })}>
          <option value="auto">Detect automatically</option>
          <optgroup label="Common">
            {top.map(([code, name]) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </optgroup>
          <optgroup label="All languages">
            {rest.map(([code, name]) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </optgroup>
        </select>
        <span className="field-help">A fixed language is a little faster and avoids wrong guesses on short phrases.</span>
      </div>

      <label className="checkbox-row">
        <input type="checkbox" checked={form.voiceTranslate} onChange={(e) => setForm({ voiceTranslate: e.target.checked })} />
        Translate speech to English
      </label>

      {!status.externalUrl && status.supportedVariants.includes('cuda') && (
        <div className="field-group">
          <label htmlFor="voice-device">Run speech on</label>
          <select id="voice-device" className="select-control" value={form.voiceDevice} onChange={(e) => setForm({ voiceDevice: e.target.value as VoiceForm['voiceDevice'] })}>
            <option value="auto">Automatic (CPU while a built-in chat model fills a small GPU)</option>
            <option value="gpu">GPU</option>
            <option value="cpu">CPU (keeps GPU memory for the chat model)</option>
          </select>
          <span className="field-help">Only the CUDA build uses the GPU. The chat model is never unloaded for speech.</span>
        </div>
      )}
      {status.server.status === 'error' && status.server.error && <div className="toast-banner error">{status.server.error}</div>}
    </div>
  );
};
