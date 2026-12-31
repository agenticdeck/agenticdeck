import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Clock, Gauge, Loader2 } from 'lucide-react';
import { api } from '../api';
import type { ChainFallbackAgent, Forecast } from '../types';
import type { JobDraft } from '../utils/job-chains';
import {
  PREFLIGHT_DEBOUNCE_MS,
  previewChainInputFrom,
  summarizeChainPreflight,
} from '../utils/chain-preflight';

interface PreflightResult {
  chainId: string;
  forecast: Forecast;
  drafts: Array<Pick<JobDraft, 'key' | 'number' | 'selected' | 'prompt' | 'backend'>>;
}

/**
 * Live, read-only forecast shown inside RunAsChainDialog before the user starts a chain.
 * Debounced on job/agent/model/fallback/parallel changes; never blocks Start.
 */
export const ChainPreflightForecast: React.FC<{
  sourceSessionId: string;
  drafts: JobDraft[];
  allowParallel: boolean;
  maxParallel: number;
  autoResume: boolean;
  allowAgentFallback: boolean;
  fallbackAgents: ChainFallbackAgent[];
  startAfter: string[];
}> = ({
  sourceSessionId,
  drafts,
  allowParallel,
  maxParallel,
  autoResume,
  allowAgentFallback,
  fallbackAgents,
  startAfter,
}) => {
  const payload = useMemo(
    () =>
      previewChainInputFrom({
        sourceSessionId,
        drafts,
        allowParallel,
        maxParallel,
        autoResume,
        allowAgentFallback,
        fallbackAgents,
        startAfter,
      }),
    [sourceSessionId, drafts, allowParallel, maxParallel, autoResume, allowAgentFallback, fallbackAgents, startAfter]
  );
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const [result, setResult] = useState<PreflightResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  useEffect(() => {
    if (payload.jobs.length === 0) {
      reqIdRef.current += 1;
      setResult(null);
      setError(null);
      setLoading(false);
      return;
    }

    const reqId = ++reqIdRef.current;
    const draftSnapshot = drafts.map(({ key, number, selected, prompt, backend }) => ({
      key,
      number,
      selected,
      prompt,
      backend,
    }));
    let controller: AbortController | null = null;
    setLoading(true);
    const timer = window.setTimeout(() => {
      controller = new AbortController();
      void api
        .previewJobChain(payload, controller.signal)
        .then((res) => {
          if (reqIdRef.current !== reqId) return;
          setResult({ ...res, drafts: draftSnapshot });
          setError(null);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (reqIdRef.current !== reqId) return;
          if (err instanceof DOMException && err.name === 'AbortError') return;
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        });
    }, PREFLIGHT_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payloadKey]);

  const summary = useMemo(
    () =>
      result
        ? summarizeChainPreflight({
            chainId: result.chainId,
            forecast: result.forecast,
            drafts: result.drafts,
          })
        : null,
    [result]
  );

  if (payload.jobs.length === 0) return null;

  return (
    <section
      className={`chain-preflight${loading && summary ? ' updating' : ''}`}
      aria-label="Chain forecast"
      aria-live="polite"
    >
      <div className="chain-preflight-head">
        <span className="chain-preflight-title">
          <Clock size={13} /> Forecast before start
        </span>
        {loading && (
          <span className="chain-preflight-status">
            <Loader2 size={12} className="spin" /> {summary ? 'Updating…' : 'Estimating…'}
          </span>
        )}
      </div>

      {error && !summary && (
        <div className="chain-preflight-muted">Forecast unavailable: {error}</div>
      )}

      {summary && (
        <div className="chain-preflight-body">
          <div className={`chain-preflight-finish ${summary.finishTone}`}>
            <strong>Finish:</strong> {summary.finishHeadline}
            {summary.finishDetail && <span className="chain-preflight-detail"> · {summary.finishDetail}</span>}
          </div>

          {summary.limits.length > 0 && (
            <ul className="chain-preflight-limits">
              {summary.limits.map((l) => (
                <li key={l.key} className={`chain-preflight-limit ${l.action === 'blocked' ? 'danger' : 'warn'}`}>
                  {l.action === 'blocked' ? <AlertTriangle size={13} /> : <Gauge size={13} />}
                  <span>{l.sentence}</span>
                </li>
              ))}
            </ul>
          )}

          {summary.quotaNotes.map((note) => (
            <div key={note.key} className={`chain-preflight-note ${note.tone}`}>
              {note.tone === 'warn' && <Gauge size={13} />}
              <span>{note.text}</span>
            </div>
          ))}

          {summary.quotaSafe && (
            <div className="chain-preflight-note ok">
              <Gauge size={13} />
              <span>No plan limits predicted for this chain.</span>
            </div>
          )}

          {!summary.hasCloudAgents && (
            <div className="chain-preflight-muted">Local models have no plan quota.</div>
          )}

          {summary.caveats.length > 0 && (
            <div className="chain-preflight-caveat">{summary.caveats.join(' ')}</div>
          )}

          {error && <div className="chain-preflight-muted">Could not refresh forecast: {error}</div>}
        </div>
      )}
    </section>
  );
};
