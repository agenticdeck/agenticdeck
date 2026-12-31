import type { ChainPlanLink } from '../types';

export function planBadgeText(link: ChainPlanLink): string {
  return `${link.planTitle} · ${link.phaseId}`;
}
