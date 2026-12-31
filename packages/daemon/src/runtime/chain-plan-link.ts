/** The plan phase a job chain was started from (see docs/PLANS.md). Stored in the chain's JSON document. */
export interface ChainPlanLink {
  /** File name of the plan without extension: `docs/plans/<slug>.md`. */
  slug: string;
  /** Permanent phase id such as `P1`. */
  phaseId: string;
  planTitle: string;
}

/** No separators, hidden files, control characters, or names Windows treats as streams or devices. */
const SLUG = /^(?![.\s])(?!(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$))[^/\\<>:"|?*\u0000-\u001f]{1,100}$/i;
const PHASE_ID = /^P\d{1,4}$/;
const MAX_PLAN_TITLE_LENGTH = 120;

export function isPlanSlug(value: unknown): value is string {
  return typeof value === 'string' && SLUG.test(value);
}

/** A clean copy of the link, or null when any part is missing or unsafe. */
export function sanitizeChainPlanLink(raw: unknown): ChainPlanLink | null {
  const r = raw as Partial<Record<keyof ChainPlanLink, unknown>> | null | undefined;
  if (!r || typeof r.slug !== 'string' || typeof r.phaseId !== 'string' || typeof r.planTitle !== 'string') return null;
  const planTitle = r.planTitle.replace(/[\u0000-\u001f\s]+/g, ' ').trim().slice(0, MAX_PLAN_TITLE_LENGTH).trim();
  if (!isPlanSlug(r.slug) || !PHASE_ID.test(r.phaseId) || !planTitle) return null;
  return { slug: r.slug, phaseId: r.phaseId, planTitle };
}

export function planBadgeText(link: ChainPlanLink): string {
  return `${link.planTitle} · ${link.phaseId}`;
}
