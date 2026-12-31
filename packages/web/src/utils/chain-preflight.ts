/** Pure request builder and summary wording for the pre-start forecast in RunAsChainDialog. */
import type {
  ChainFallbackAgent,
  Forecast,
  ForecastConfidence,
  ForecastItem,
  ForecastLimit,
  ForecastRange,
  SessionBackend,
} from '../types';
import { CONFIDENCE_LABELS, formatFinish } from './dashboard';
import { AGENT_LABELS, jobInputsFrom, type JobDraft } from './job-chains';
import { OUTSIDE_USAGE_NOTE, limitName, limitSentence, limitWarnings } from './quota-forecast';

export const PREFLIGHT_DEBOUNCE_MS = 220;

const CONFIDENCE: ForecastConfidence[] = ['none', 'low', 'medium', 'high'];

export interface PreviewChainParams {
  sourceSessionId: string;
  drafts: JobDraft[];
  allowParallel: boolean;
  maxParallel: number;
  autoResume: boolean;
  allowAgentFallback: boolean;
  fallbackAgents: ChainFallbackAgent[];
  startAfter: string[];
}

/**
 * Payload for `POST /api/job-chains/preview`. Omits prompt text, approval modes and MCP lists so
 * typing in prompts or changing unrelated options never triggers redundant preview requests.
 */
export function previewChainInputFrom(params: PreviewChainParams) {
  const jobs = jobInputsFrom(params.drafts).map(
    ({ prompt: _prompt, approvalMode: _approval, enabledMcpServers: _mcp, ...rest }) => ({
      ...rest,
      prompt: 'preview',
    })
  );
  return {
    sourceSessionId: params.sourceSessionId,
    autoResume: params.autoResume,
    allowAgentFallback: params.allowAgentFallback,
    fallbackAgents: params.allowAgentFallback ? params.fallbackAgents : undefined,
    allowParallel: params.allowParallel,
    maxParallel: params.allowParallel ? params.maxParallel : undefined,
    startAfter: params.startAfter.length > 0 ? params.startAfter : undefined,
    jobs,
  };
}

export interface ChainPreflightLimitLine {
  key: string;
  backend: SessionBackend;
  sentence: string;
  action: ForecastLimit['action'];
  likely: boolean;
}

export interface ChainPreflightNote {
  key: string;
  tone: 'muted' | 'warn';
  text: string;
}

export interface ChainPreflightSummary {
  finishHeadline: string;
  finishDetail: string | null;
  finishTone: 'ok' | 'warn' | 'muted';
  hasDurationRange: boolean;
  runsInParallel: boolean;
  hasCloudAgents: boolean;
  limits: ChainPreflightLimitLine[];
  quotaNotes: ChainPreflightNote[];
  quotaSafe: boolean;
  caveats: string[];
}

function chainConfidence(items: ForecastItem[]): ForecastConfidence {
  const total = items.reduce((sum, i) => sum + i.remaining.medianMs, 0);
  if (total <= 0) return 'none';
  const score = items.reduce((sum, i) => sum + CONFIDENCE.indexOf(i.confidence) * i.remaining.medianMs, 0) / total;
  return CONFIDENCE[Math.floor(score + 1e-9)]!;
}

function hasOverlap(items: ForecastItem[]): boolean {
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i]!;
      const b = items[j]!;
      if (a.startAt.earliest < b.endAt.earliest && b.startAt.earliest < a.endAt.earliest) return true;
    }
  }
  return false;
}

export function summarizeChainPreflight(params: {
  chainId: string;
  forecast: Forecast;
  drafts: Array<Pick<JobDraft, 'key' | 'number' | 'selected' | 'prompt' | 'backend'>>;
  now?: number;
}): ChainPreflightSummary {
  const { chainId, forecast, drafts, now = forecast.generatedAt } = params;
  const items = forecast.items.filter((i) => i.chainId === chainId);
  const blocked = forecast.blocked.filter((b) => b.chainId === chainId);
  const ticked = drafts.filter((d) => d.selected && d.prompt.trim());
  const numberByKey = new Map(ticked.map((d) => [d.key, d.number]));
  const runsInParallel = hasOverlap(items);

  // Finish range
  let finishHeadline: string;
  let finishDetail: string | null = null;
  let finishTone: ChainPreflightSummary['finishTone'] = 'ok';
  let hasDurationRange = false;

  const limitBlocked = blocked.filter((b) => b.reason === 'limit');
  const otherBlocked = blocked.filter((b) => b.reason !== 'limit');

  if (limitBlocked.length > 0) {
    finishHeadline = 'Does not finish on its own';
    finishDetail = 'Stops when a plan limit is reached.';
    finishTone = 'warn';
  } else if (otherBlocked.length > 0) {
    finishHeadline = 'Waiting on blocked work';
    finishDetail = otherBlocked[0]!.message;
    finishTone = 'warn';
  } else if (items.length === 0) {
    finishHeadline = 'No jobs to forecast';
    finishTone = 'muted';
  } else {
    const withSamples = items.filter((i) => i.sampleCount > 0);
    if (withSamples.length === 0) {
      finishHeadline = 'Not enough past runs to estimate finish time yet';
      finishTone = 'muted';
    } else {
      const range: ForecastRange = {
        earliest: Math.max(...items.map((i) => i.endAt.earliest)),
        latest: Math.max(...items.map((i) => i.endAt.latest)),
      };
      const formatted = formatFinish(range, now);
      const conf = chainConfidence(items);
      finishHeadline = `${formatted.relative} (${formatted.clock})`;
      const detailParts: string[] = [CONFIDENCE_LABELS[conf]];
      if (withSamples.length < items.length) detailParts.push('some jobs have too few past runs');
      if (runsInParallel) detailParts.push('parallel worktrees');
      finishDetail = detailParts.join(' · ');
      hasDurationRange = true;
    }
  }

  // Plan limits for this chain
  const prefix = `job:${chainId}:`;
  const rawLimits = (forecast.quota?.limits ?? []).filter((l) => l.chainId === chainId);
  const limits: ChainPreflightLimitLine[] = limitWarnings(rawLimits).map((l) => {
    const jobId = l.workId.startsWith(prefix) ? l.workId.slice(prefix.length) : null;
    const mapped = jobId && numberByKey.has(jobId) ? { ...l, jobNumber: numberByKey.get(jobId)! } : l;
    return {
      key: `${mapped.workId}:${mapped.backend}:${mapped.group}:${mapped.label}:${mapped.action}`,
      backend: mapped.backend,
      sentence: limitSentence(mapped, now),
      action: mapped.action,
      likely: mapped.likely,
    };
  });

  // Cloud quota data coverage & tight warnings
  const cloudBackends = new Set<SessionBackend>();
  for (const d of ticked) {
    if (d.backend !== 'lmstudio') cloudBackends.add(d.backend);
  }
  for (const item of items) {
    if (item.backend !== 'lmstudio') cloudBackends.add(item.backend);
  }

  const allWindows = forecast.quota?.windows ?? [];
  const relevantWindows = allWindows.filter((w) => cloudBackends.has(w.backend));
  const quotaNotes: ChainPreflightNote[] = [];
  let hasMissingQuotaData = false;
  let hasTightWarning = false;

  for (const backend of cloudBackends) {
    const wins = allWindows.filter((w) => w.backend === backend);
    const hasLimit = limits.some((l) => l.backend === backend);
    if (wins.length === 0) {
      hasMissingQuotaData = true;
      quotaNotes.push({
        key: `no-usage:${backend}`,
        tone: 'muted',
        text: `Not enough usage data to predict ${AGENT_LABELS[backend]} plan limits yet.`,
      });
      continue;
    }
    const learning = wins.filter((w) => w.projected === null && w.risk !== 'likely');
    if (learning.length > 0) {
      hasMissingQuotaData = true;
      const samples = Math.min(...learning.map((w) => w.samples));
      const needed = Math.max(...learning.map((w) => w.neededSamples));
      quotaNotes.push({
        key: `learning:${backend}`,
        tone: 'muted',
        text: `Not enough ${AGENT_LABELS[backend]} quota samples yet (${samples}/${needed} past runs) to predict plan limits.`,
      });
      continue;
    }
    if (!hasLimit) {
      for (const w of wins) {
        if (w.risk === 'tight' && w.projected) {
          hasTightWarning = true;
          const pct = w.projected.median === w.projected.p80 ? `${w.projected.median}%` : `${w.projected.median}–${w.projected.p80}%`;
          quotaNotes.push({
            key: `tight:${backend}:${w.group}:${w.label}`,
            tone: 'warn',
            text: `${limitName(w)} gets tight (${pct}).`,
          });
        }
      }
    }
  }

  const hasCloudAgents = cloudBackends.size > 0;
  const quotaSafe = hasCloudAgents && limits.length === 0 && !hasMissingQuotaData && !hasTightWarning;

  const caveats: string[] = [];
  if (relevantWindows.some((w) => w.stale)) caveats.push('Usage data is old.');
  if (relevantWindows.some((w) => w.assumedReset) || rawLimits.some((l) => l.assumedReset)) {
    caveats.push('Assumes a new window starts at the next use.');
  }
  if (limits.length > 0 || quotaSafe || hasTightWarning) caveats.push(OUTSIDE_USAGE_NOTE);

  return {
    finishHeadline,
    finishDetail,
    finishTone,
    hasDurationRange,
    runsInParallel,
    hasCloudAgents,
    limits,
    quotaNotes,
    quotaSafe,
    caveats,
  };
}
