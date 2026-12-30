import type { PrCheck, PrChecksStatus } from '../types/index.js';

/** Conclusions of a completed check run that don't fail the Pull Request. */
const PASSING = new Set(['success', 'neutral', 'skipped']);

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/** Maps an item of `GET /commits/{ref}/check-runs`. */
export function mapCheckRun(run: Record<string, unknown>): PrCheck {
  return {
    name: text(run.name) ?? 'check',
    status: text(run.status) ?? 'queued',
    conclusion: text(run.conclusion),
    url: text(run.html_url) ?? text(run.details_url),
  };
}

/** Maps an item of `GET /commits/{ref}/status` (`success`, `pending`, `failure` or `error`). */
export function mapCommitStatus(status: Record<string, unknown>): PrCheck {
  const state = text(status.state) ?? 'pending';
  const pending = state === 'pending';
  return {
    name: text(status.context) ?? 'status',
    status: pending ? 'in_progress' : 'completed',
    conclusion: pending ? null : state,
    url: text(status.target_url),
  };
}

export function isFailedCheck(check: PrCheck): boolean {
  return check.status === 'completed' && !PASSING.has(check.conclusion ?? '');
}

/** Any failure wins; otherwise anything unfinished (or nothing reported yet) is `pending`. */
export function summarizeChecks(checks: PrCheck[]): PrChecksStatus {
  const state = checks.some(isFailedCheck)
    ? 'failed'
    : checks.length === 0 || checks.some((c) => c.status !== 'completed')
      ? 'pending'
      : 'passed';
  return { state, checks };
}
