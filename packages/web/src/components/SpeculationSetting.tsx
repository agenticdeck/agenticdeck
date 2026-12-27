import React from 'react';
import { Gauge } from 'lucide-react';
import type { NativeJob, NativeModelFile, SpeculationMode, SpeedResult } from '../types';

export const SPECULATION_LABELS: Record<SpeculationMode, string> = {
  off: 'Off',
  ngram: 'Repeated text',
  mtp: 'Built-in MTP heads',
};

/** The extra arguments already set up speculative decoding (the daemon skips the setting then). */
export function extraArgsSetSpeculation(extraArgs: string): boolean {
  return /(^|\s)["']?--spec-/.test(extraArgs);
}

export function fastestResult(results: SpeedResult[]): SpeedResult | undefined {
  return results.reduce<SpeedResult | undefined>(
    (best, r) => (r.tokensPerSecond && r.tokensPerSecond > (best?.tokensPerSecond ?? 0) ? r : best),
    undefined
  );
}

export function speedText(r: SpeedResult): string {
  if (!r.tokensPerSecond) return r.error ?? 'failed';
  const accepted =
    r.draftTokens && r.draftAcceptedTokens !== undefined
      ? ` · ${Math.round((r.draftAcceptedTokens / r.draftTokens) * 100)}% of drafts kept`
      : '';
  return `${r.tokensPerSecond.toFixed(1)} tok/s${accepted}`;
}

interface Props {
  model: NativeModelFile;
  value: SpeculationMode;
  extraArgs: string;
  engineInstalled: boolean;
  supported: boolean;
  /** Latest "Compare speed" job for this model */
  job?: NativeJob;
  comparing: boolean;
  onChange: (mode: SpeculationMode) => void;
  onCompare: () => void;
  onCancel: (jobId: string) => void;
}

export const SpeculationSetting: React.FC<Props> = (props) => {
  const { model, value, job } = props;
  if (extraArgsSetSpeculation(props.extraArgs)) {
    return (
      <p className="field-help">
        Speculative decoding is set by your extra llama-server arguments (<code>--spec-*</code>).
      </p>
    );
  }
  const modes: SpeculationMode[] = model.mtpHeads ? ['off', 'ngram', 'mtp'] : ['off', 'ngram'];
  const results = job?.results ?? [];
  const fastest = job?.status === 'done' ? fastestResult(results) : undefined;
  const unsupported = props.engineInstalled && !props.supported;
  return (
    <div className="field-group">
      <label htmlFor="native-spec">Speculative decoding</label>
      <select
        id="native-spec"
        className="select-control"
        value={modes.includes(value) ? value : 'off'}
        onChange={(e) => props.onChange(e.target.value as SpeculationMode)}
      >
        {modes.map((m) => (
          <option key={m} value={m}>
            {SPECULATION_LABELS[m]}
          </option>
        ))}
      </select>
      <p className="field-help">
        {unsupported
          ? 'The installed engine does not support it. Reinstall the engine to update.'
          : 'Guesses several tokens at once, so answers can arrive faster. Repeated text helps when the model rewrites code it has read; no extra model file is needed.'}
      </p>
      <div>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={!props.engineInstalled || unsupported || props.comparing}
          onClick={props.onCompare}
        >
          <Gauge size={13} /> Compare speed
        </button>
      </div>
      <p className="field-help">
        Loads this model once per option with the saved settings, times the same short code edit, then puts the engine
        back as it was. A chat turn stops it.
      </p>
      {job && (
        <div className={`native-job ${job.status}`}>
          <div className="native-job-head">
            <span className="native-job-label">{job.label}</span>
            {job.status === 'running' && (
              <button type="button" className="btn btn-secondary" onClick={() => props.onCancel(job.id)}>
                Cancel
              </button>
            )}
          </div>
          <div className="native-job-msg">{job.message}</div>
          {results.map((r) => (
            <div key={r.mode} className="native-job-msg">
              <strong>{SPECULATION_LABELS[r.mode]}</strong>: {speedText(r)}
              {r === fastest ? ' · fastest' : ''}
            </div>
          ))}
          {fastest &&
            (value === fastest.mode ? (
              <div className="native-job-msg">The fastest option is selected. Save Settings to keep it.</div>
            ) : (
              <button type="button" className="btn btn-primary" onClick={() => props.onChange(fastest.mode)}>
                Use {SPECULATION_LABELS[fastest.mode]} (fastest)
              </button>
            ))}
        </div>
      )}
    </div>
  );
};
