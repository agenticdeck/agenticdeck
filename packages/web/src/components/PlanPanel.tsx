import { Ban, CheckCircle2, ChevronDown, ChevronRight, Circle, Loader2 } from 'lucide-react';
import type { PlanItem } from '../types';

const STATUS_LABEL: Record<PlanItem['status'], string> = {
  pending: 'Pending',
  in_progress: 'In progress',
  completed: 'Done',
  blocked: 'Blocked',
};

function StatusIcon({ status }: { status: PlanItem['status'] }) {
  if (status === 'completed') return <CheckCircle2 size={13} />;
  if (status === 'in_progress') return <Loader2 size={13} className="plan-spin" />;
  if (status === 'blocked') return <Ban size={13} />;
  return <Circle size={13} />;
}

/**
 * Read-only plan checklist pinned above the composer. Fed by the daemon's `plan_updated`
 * event (local `update_plan`, Claude Code to-dos, Antigravity `update_steps`).
 */
export function PlanPanel({
  plan,
  collapsed,
  onToggle,
}: {
  plan: PlanItem[];
  collapsed: boolean;
  onToggle: () => void;
}) {
  if (plan.length === 0) return null;
  const done = plan.filter((p) => p.status === 'completed').length;
  const current = plan.find((p) => p.status === 'in_progress');
  return (
    <section className={`plan-panel${collapsed ? ' collapsed' : ''}`} aria-label="Plan">
      <button
        type="button"
        className="plan-panel-header"
        aria-expanded={!collapsed}
        onClick={onToggle}
        title={collapsed ? 'Show plan' : 'Hide plan'}
      >
        {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
        <span className="plan-panel-title">
          Plan · {done}/{plan.length} done
        </span>
        {collapsed && current && <span className="plan-panel-current">{current.title}</span>}
      </button>
      {!collapsed && (
        <ol className="plan-panel-items">
          {plan.map((item) => (
            <li
              key={item.id}
              className={`plan-panel-item ${item.status}`}
              title={STATUS_LABEL[item.status]}
            >
              <StatusIcon status={item.status} />
              <span>{item.title}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
