import React, { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { ForecastItem, Workspace } from '../types';
import {
  BLOCK_LABELS,
  KIND_LABELS,
  basisLabel,
  buildTimeline,
  formatClock,
  formatSpan,
  groupPlanned,
  headroom,
  quotaByAgent,
  usageLevel,
  workspaceName,
  type PlanGrouping,
  type PlanRow,
  type Timeline,
} from '../utils/dashboard';
import {
  OUTSIDE_USAGE_NOTE,
  RISK_LEVELS,
  limitSentence,
  limitWarnings,
  projectionLabel,
  projectionSegments,
  quotaWindowOf,
} from '../utils/quota-forecast';
import { AGENT_LABELS } from '../utils/job-chains';
import { PlanBadge } from './PlanBadge';
import { formatReset } from '../utils/usage-windows';
import { ErrorState, type ActivityBoardProps } from './ActivityBoard';
import type { ActivityData } from './useActivityData';

type Props = Pick<ActivityBoardProps, 'jobChains' | 'sessionIds' | 'onOpenChat' | 'onClose'> & {
  workspaces: Workspace[];
  data: ActivityData;
};

const GROUPINGS: { id: PlanGrouping; label: string }[] = [
  { id: 'workspace', label: 'By workspace' },
  { id: 'agent', label: 'By agent' },
];

const LANE_ROW_PX = 22;

/** "14:30 – 14:45" for planned work, "ends 14:30 – 14:45" while it runs. */
function whenLabel(item: ForecastItem, now: number): string {
  const end = `${formatClock(item.endAt.earliest, now)} – ${formatClock(item.endAt.latest, now)}`;
  if (item.state === 'running') return `ends ${end}`;
  return `starts ${formatClock(item.startAt.earliest, now)} · ends ${end}`;
}

function blockTitle(item: ForecastItem, now: number): string {
  return [
    item.title,
    `${item.state === 'running' ? 'Running' : 'Planned'} · ${AGENT_LABELS[item.backend]}`,
    whenLabel(item, now),
    basisLabel(item.sampleCount),
  ].join('\n');
}

const TimelineChart: React.FC<{ timeline: Timeline; now: number; canOpen: (id: string | null) => boolean; open: (id: string) => void }> = ({
  timeline,
  now,
  canOpen,
  open,
}) => (
  <div className="timeline-chart">
    <div className="timeline-row">
      <span className="timeline-label" />
      <div className="timeline-axis">
        {timeline.ticks.map((t, i) => (
          <span
            key={t.at}
            className="timeline-tick"
            style={{ left: `${t.pct}%`, transform: `translateX(${i === 0 ? '0' : i === timeline.ticks.length - 1 ? '-100%' : '-50%'})` }}
          >
            {formatClock(t.at, now)}
          </span>
        ))}
      </div>
    </div>
    {timeline.lanes.map((lane) => (
      <div key={lane.workspaceId} className="timeline-row">
        <span className="timeline-label" title={lane.label}>
          {lane.label}
        </span>
        <div className="timeline-track" style={{ height: lane.rows * LANE_ROW_PX + 4 }}>
          {lane.blocks.map(({ item, left, width, row }) => (
            <button
              key={item.id}
              type="button"
              className={`timeline-block ${item.state}`}
              style={{ left: `${left}%`, width: `${width}%`, top: 3 + row * LANE_ROW_PX }}
              title={blockTitle(item, now)}
              aria-label={blockTitle(item, now)}
              disabled={!canOpen(item.sessionId)}
              onClick={() => open(item.sessionId!)}
            >
              {item.title}
            </button>
          ))}
          <span className="timeline-now" style={{ left: `${timeline.nowPct}%` }} title="Now" />
        </div>
      </div>
    ))}
  </div>
);

/** Phones: the timeline as a list, in start order. */
const TimelineList: React.FC<{ items: ForecastItem[]; workspaces: Workspace[]; now: number }> = ({ items, workspaces, now }) => (
  <ul className="activity-list timeline-list">
    {items.map((item) => (
      <li key={item.id} className="plan-row">
        <span className={`plan-dot ${item.state}`} />
        <span className="activity-main">
          <span className="activity-title">{item.title}</span>
          <span className="attention-detail">
            {workspaceName(workspaces, item.workspaceId)} · {whenLabel(item, now)}
          </span>
        </span>
      </li>
    ))}
  </ul>
);

/** Dashboard tab: all planned work, a timeline per workspace and quota per agent. */
export const DashboardPanel: React.FC<Props> = ({ jobChains, sessionIds, workspaces, onOpenChat, onClose, data }) => {
  const [grouping, setGrouping] = useState<PlanGrouping>('workspace');
  const { forecast, usage, forecastError, usageError, antigravityLoading, now } = data;

  if (!forecast) {
    return forecastError ? <ErrorState message={forecastError} onRetry={data.reload} /> : <div className="activity-empty">Loading…</div>;
  }

  const canOpen = (id: string | null) => !!id && sessionIds.has(id);
  const open = (id: string) => {
    onOpenChat(id);
    onClose();
  };
  const groups = groupPlanned(forecast, grouping, jobChains, workspaces);
  const timeline = buildTimeline(forecast.items, workspaces, now);
  const quota = quotaByAgent(usage, forecast.agents, now);

  const row = (r: PlanRow) => {
    const content = (
      <>
        <span className={`plan-dot ${r.item?.state ?? 'blocked'}`} />
        <span className="activity-main">
          <span className="activity-title">{r.title}</span>
          <span className="attention-detail">
            {KIND_LABELS[r.kind]} ·{' '}
            {grouping === 'agent' ? workspaceName(workspaces, r.workspaceId) : AGENT_LABELS[r.backend]}
            {r.item ? ` · ${whenLabel(r.item, now)}` : ` · ${r.blocked!.message || BLOCK_LABELS[r.blocked!.reason]}`}
          </span>
        </span>
        <span className="activity-side">
          {r.item ? (
            <>
              <span>
                {formatSpan(r.item.remaining.medianMs, r.item.remaining.p80Ms)}
                {r.item.state === 'running' ? ' left' : ''}
              </span>
              <span className="activity-elapsed">{basisLabel(r.item.sampleCount)}</span>
            </>
          ) : (
            <span>{BLOCK_LABELS[r.blocked!.reason]}</span>
          )}
        </span>
      </>
    );
    return (
      <li key={r.id}>
        {canOpen(r.sessionId) ? (
          <button type="button" className="activity-row" title="Open this chat" onClick={() => open(r.sessionId!)}>
            {content}
          </button>
        ) : (
          <div className="plan-row">{content}</div>
        )}
      </li>
    );
  };

  return (
    <>
      {forecastError && <div className="toast-banner error">Could not refresh, showing the last data: {forecastError}</div>}

      <section className="dash-section" aria-label="Planned work">
        <div className="dash-heading-row">
          <h4 className="dash-heading">Planned work</h4>
          <div className="dash-switch" role="group" aria-label="Group planned work">
            {GROUPINGS.map((g) => (
              <button
                key={g.id}
                type="button"
                className={`modal-tab${grouping === g.id ? ' active' : ''}`}
                aria-pressed={grouping === g.id}
                onClick={() => setGrouping(g.id)}
              >
                {g.label}
              </button>
            ))}
          </div>
          <button type="button" className="btn-icon" title="Refresh" aria-label="Refresh" onClick={data.reload}>
            <RefreshCw size={13} />
          </button>
        </div>
        {groups.length === 0 && (
          <div className="activity-empty">
            Nothing planned. Running chats, job chains, queued messages and schedules due in the next 24 hours show up here.
          </div>
        )}
        {groups.map((g) => (
          <div key={g.key} className="dash-group">
            <div className="dash-group-title">
                {g.label} <PlanBadge link={g.planLink} workspaceId={g.rows[0]?.workspaceId} />
              </div>
            <ul className="activity-list">{g.rows.map(row)}</ul>
          </div>
        ))}
      </section>

      <section className="dash-section" aria-label="Timeline">
        <h4 className="dash-heading">Timeline</h4>
        {!timeline ? (
          <div className="activity-empty">No work has an estimated time.</div>
        ) : (
          <>
            <TimelineChart timeline={timeline} now={now} canOpen={canOpen} open={open} />
            <TimelineList items={forecast.items} workspaces={workspaces} now={now} />
          </>
        )}
      </section>

      <section className="dash-section" aria-label="Quota per agent">
        <h4 className="dash-heading">Quota per agent</h4>
        {usageError && <div className="toast-banner error">{usageError}</div>}
        {limitWarnings(forecast.quota?.limits ?? []).map((l) => (
          <div key={`${l.workId}-${l.backend}-${l.label}-${l.action}`} className="usage-hint usage-plan danger">
            {limitSentence(l, now)}
          </div>
        ))}
        {(forecast.quota?.windows.length ?? 0) > 0 && <span className="dash-card-hint">{OUTSIDE_USAGE_NOTE}</span>}
        <div className="dash-quota">
          {quota.map((q) => (
            <div key={q.backend} className="dash-card">
              <div className="dash-quota-head">
                <span className="dash-card-title">{q.label}</span>
                <span className="dash-card-hint">
                  {q.planned} planned job{q.planned === 1 ? '' : 's'}
                  {q.blocked > 0 ? ` · ${q.blocked} blocked` : ''}
                </span>
              </div>
              {q.noQuota ? (
                <span className="dash-card-hint">No quota</span>
              ) : q.windows.length === 0 ? (
                <span className="dash-card-hint">
                  {!usage && !usageError
                    ? 'Loading…'
                    : q.backend === 'antigravity'
                      ? antigravityLoading
                        ? 'Loading…'
                        : usage?.antigravityError
                          ? `Unavailable: ${usage.antigravityError}`
                          : 'No data.'
                      : 'No data yet. Shows up after a reply from this agent.'}
                </span>
              ) : (
                q.windows.map((w) => {
                  const predicted = quotaWindowOf(forecast.quota?.windows ?? [], q.backend, w);
                  const segments = projectionSegments(predicted, w.usedPercent);
                  const width = Math.min(100, Math.max(2, w.usedPercent));
                  return (
                  <div key={`${w.group}-${w.label}`} className="usage-row">
                    <div className="usage-row-head">
                      <span>{q.backend === 'antigravity' ? `${w.group} · ${w.label}` : w.label}</span>
                      <span className={`usage-pct ${usageLevel(w.usedPercent)}`}>{w.usedPercent}% used</span>
                    </div>
                    <div className="usage-bar projected">
                      <div className={`usage-bar-fill ${usageLevel(w.usedPercent)}`} style={{ width: `${width}%` }} />
                      {segments && (
                        <>
                          <div
                            className={`usage-bar-plan ${RISK_LEVELS[predicted!.risk]}`}
                            style={{ width: `${segments.median}%` }}
                          />
                          <div
                            className={`usage-bar-plan p80 ${RISK_LEVELS[predicted!.risk]}`}
                            style={{ width: `${segments.p80}%` }}
                          />
                        </>
                      )}
                    </div>
                    <div className="usage-hint">
                      {headroom(w)}% headroom{formatReset(w, now) ? ` · ${formatReset(w, now)}` : ''}
                    </div>
                    {predicted && (
                      <div className={`usage-hint usage-plan ${RISK_LEVELS[predicted.risk]}`}>{projectionLabel(predicted)}</div>
                    )}
                  </div>
                  );
                })
              )}
            </div>
          ))}
        </div>
      </section>
    </>
  );
};
