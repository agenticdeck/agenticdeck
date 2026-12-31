import React from 'react';
import type { ChainPlanLink } from '../types';
import { requestOpenPlan } from '../utils/plan-nav';
import { planBadgeText } from '../utils/plan-badge';

/**
 * "<plan> · P1" next to a chain that was started from a plan phase; renders nothing otherwise.
 * With the chain's `workspaceId` it is a button that opens the plan: don't place that inside another <button>.
 * `onClick` runs as well, for a dialog that has to close.
 */
export const PlanBadge: React.FC<{ link?: ChainPlanLink | null; workspaceId?: string; onClick?: () => void }> = ({
  link,
  workspaceId,
  onClick,
}) => {
  if (!link) return null;
  const text = planBadgeText(link);
  if (!workspaceId) {
    return (
      <span className="plan-badge" title={`Plan phase: ${text}`}>
        {text}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="plan-badge clickable"
      title={`Plan phase: ${text} (open the plan)`}
      onClick={(e) => {
        e.stopPropagation();
        onClick?.();
        requestOpenPlan({ workspaceId, slug: link.slug, phaseId: link.phaseId });
      }}
      // Rows around the badge handle Enter and Space themselves
      onKeyDown={(e) => e.stopPropagation()}
    >
      {text}
    </button>
  );
};
