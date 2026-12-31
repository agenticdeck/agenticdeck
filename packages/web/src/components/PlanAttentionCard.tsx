import React, { useEffect, useState } from 'react';
import { Check, Clock, Map as PlansIcon } from 'lucide-react';
import type { NeedsYouItem, PlanAttentionSummary } from '../../../core/src/plans/views';
import { requestOpenPlan } from '../utils/plan-nav';
import { projectPlanApi, type NeedsYouAction } from '../utils/project-plan-api';

export interface PlanAttentionCardProps {
  plan: PlanAttentionSummary;
  priority: 'blocking' | 'approval' | 'waiting';
  onOpenPlan?: () => void;
  onChanged: () => void;
}

const PRIORITY_META: Record<PlanAttentionCardProps['priority'], { label: string; tone: string }> = {
  blocking: { label: 'Blocking', tone: 'fail' },
  approval: { label: 'Command approval', tone: 'attention' },
  waiting: { label: 'Needs you', tone: 'attention' },
};

export const PlanAttentionCard: React.FC<PlanAttentionCardProps> = ({ plan, priority, onOpenPlan, onChanged }) => {
  const [items, setItems] = useState<NeedsYouItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (plan.waitingCount <= 0) {
      setItems([]);
      return;
    }
    let cancelled = false;
    projectPlanApi
      .get(plan.workspaceId, plan.slug)
      .then((res) => {
        if (cancelled) return;
        const waiting = (res.plan.needsYou ?? []).filter(
          (item) => item.status === 'waiting' && (!plan.phaseId || item.phaseId === plan.phaseId)
        );
        waiting.sort((a, b) => Number(b.blocking) - Number(a.blocking) || b.updatedAt - a.updatedAt);
        setItems(waiting);
        setError(null);
      })
      .catch(() => {
        // Summary card still remains useful with Open plan.
      });
    return () => {
      cancelled = true;
    };
  }, [plan.workspaceId, plan.slug, plan.phaseId, plan.waitingCount, plan.updatedAt]);

  const answer = async (itemId: string, action: NeedsYouAction) => {
    setBusyId(itemId);
    setError(null);
    try {
      await projectPlanApi.answerNeedsYou(plan.workspaceId, plan.slug, itemId, action);
      setItems((prev) => prev.filter((item) => item.id !== itemId));
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const open = () => {
    requestOpenPlan({
      workspaceId: plan.workspaceId,
      slug: plan.slug,
      ...(plan.phaseId ? { phaseId: plan.phaseId } : {}),
    });
    onOpenPlan?.();
  };

  const badgeText = plan.phaseId ? `${plan.planTitle} · ${plan.phaseId}` : plan.planTitle;
  const meta = PRIORITY_META[priority];

  return (
    <li className={`attention-card plan ${priority}`}>
      <div className="attention-head">
        <span className="activity-state">
          <PlansIcon size={14} />
        </span>
        <span className="activity-main">
          <span className="plan-attention-head-row">
            <span className="plan-badge">{badgeText}</span>
            <span className={`plan-badge-pill ${meta.tone}`}>{meta.label}</span>
          </span>
          <span className="attention-detail">{plan.reason}</span>
        </span>
      </div>

      {error && (
        <div className="toast-banner error" role="alert">
          {error}
        </div>
      )}

      {items.length > 0 && (
        <ul className="plan-attention-items">
          {items.slice(0, 3).map((item) => (
            <li key={item.id} className="plan-attention-item">
              <div className="plan-attention-item-text">
                {item.blocking && <span className="plan-badge-pill fail">Blocking</span>}
                <span className="activity-title">{item.title}</span>
                {item.steps && <span className="attention-detail">{item.steps}</span>}
              </div>
              <div className="plan-attention-item-actions">
                <button
                  type="button"
                  className="btn-secondary dash-btn"
                  disabled={busyId !== null}
                  onClick={() => void answer(item.id, 'pass')}
                >
                  <Check size={12} /> Pass
                </button>
                <button
                  type="button"
                  className="btn-secondary dash-btn"
                  disabled={busyId !== null}
                  onClick={() => void answer(item.id, 'later')}
                >
                  <Clock size={12} /> Later
                </button>
              </div>
            </li>
          ))}
          {items.length > 3 && (
            <li className="plans-hint">+{items.length - 3} more waiting in the plan</li>
          )}
        </ul>
      )}

      <div className="attention-actions">
        <button type="button" className="btn-secondary dash-btn" onClick={open}>
          <PlansIcon size={12} /> Open plan
        </button>
      </div>
    </li>
  );
};
