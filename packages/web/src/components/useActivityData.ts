import { useCallback, useEffect, useRef, useState } from 'react';
import type { PlanAttentionSummary } from '../../../core/src/plans/views';
import { api } from '../api';
import type { ActivityEntry, Forecast, JobChain, UsageResponse } from '../types';
import { mergeUsage } from '../utils/dashboard';
import { onPlanChanged } from '../utils/plan-nav';
import { projectPlanApi } from '../utils/project-plan-api';

/** Safety net for missed events; `session_status` and chain updates refresh right away. */
const POLL_MS = 30_000;
/** Chain updates and `session_status` usually arrive together. */
const DEBOUNCE_MS = 200;

export interface ActivityData {
  /** Null until the first answer. */
  entries: ActivityEntry[] | null;
  forecast: Forecast | null;
  usage: UsageResponse | null;
  planAttention: PlanAttentionSummary[];
  entriesError: string | null;
  forecastError: string | null;
  usageError: string | null;
  planAttentionError: string | null;
  antigravityLoading: boolean;
  /** Ticks every second, for elapsed times and countdowns. */
  now: number;
  reload: () => void;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Data of the Activity / Dashboard window. It lives only while the window is open. */
export function useActivityData(refreshKey: number, jobChains: JobChain[]): ActivityData {
  const [entries, setEntries] = useState<ActivityEntry[] | null>(null);
  const [forecast, setForecast] = useState<Forecast | null>(null);
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [planAttention, setPlanAttention] = useState<PlanAttentionSummary[]>([]);
  const [entriesError, setEntriesError] = useState<string | null>(null);
  const [forecastError, setForecastError] = useState<string | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [planAttentionError, setPlanAttentionError] = useState<string | null>(null);
  const [antigravityLoading, setAntigravityLoading] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  /** Only the newest request may answer. */
  const workSeq = useRef(0);

  const loadWork = useCallback(async () => {
    const seq = ++workSeq.current;
    await Promise.all([
      api.getActivity().then(
        (res) => {
          if (seq !== workSeq.current) return;
          setEntries(res.entries);
          setEntriesError(null);
        },
        (err) => seq === workSeq.current && setEntriesError(message(err))
      ),
      api.getForecast().then(
        (res) => {
          if (seq !== workSeq.current) return;
          setForecast(res);
          setForecastError(null);
        },
        (err) => seq === workSeq.current && setForecastError(message(err))
      ),
      projectPlanApi.attention().then(
        (res) => {
          if (seq !== workSeq.current) return;
          setPlanAttention(res.attention);
          setPlanAttentionError(null);
        },
        (err) => seq === workSeq.current && setPlanAttentionError(message(err))
      ),
    ]);
  }, []);

  const loadUsage = useCallback(async (antigravity: boolean) => {
    if (antigravity) setAntigravityLoading(true);
    try {
      // Never `refresh=1`: the daemon's cache decides whether `agy usage` runs
      const next = await api.getUsage({ antigravity });
      setUsage((prev) => mergeUsage(prev, next, antigravity));
      setUsageError(null);
      // The forecast predicts from the Antigravity answer the daemon just cached
      if (antigravity) void loadWork();
    } catch (err) {
      setUsageError(message(err));
    } finally {
      if (antigravity) setAntigravityLoading(false);
    }
  }, [loadWork]);

  useEffect(() => {
    void loadUsage(true);
  }, [loadUsage]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadWork();
      void loadUsage(false);
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [loadWork, loadUsage, refreshKey, jobChains]);

  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    const poll = window.setInterval(() => {
      void loadWork();
      void loadUsage(false);
    }, POLL_MS);
    return () => {
      window.clearInterval(tick);
      window.clearInterval(poll);
    };
  }, [loadWork, loadUsage]);

  useEffect(
    () =>
      onPlanChanged(() => {
        void loadWork();
      }),
    [loadWork]
  );

  const reload = useCallback(() => {
    void loadWork();
    void loadUsage(true);
  }, [loadWork, loadUsage]);

  return {
    entries,
    forecast,
    usage,
    planAttention,
    entriesError,
    forecastError,
    usageError,
    planAttentionError,
    antigravityLoading,
    now,
    reload,
  };
}
