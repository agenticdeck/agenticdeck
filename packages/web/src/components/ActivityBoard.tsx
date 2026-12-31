import React from 'react';
import { GitBranch, ListChecks, ListOrdered, Loader2, Map as PlansIcon, MessageSquare, PauseCircle, ShieldAlert, TriangleAlert } from 'lucide-react';
import type { JobChain } from '../types';
import { PlanAttentionCard } from './PlanAttentionCard';
import { PlanBadge } from './PlanBadge';
import {
  CONFIDENCE_LABELS,
  attentionCards,
  formatFinish,
  planProgressLabel,
  quotaByAgent,
  quotaOutlookLines,
  usageLevel,
  type AttentionCard,
} from '../utils/dashboard';
import { AGENT_LABELS, chainJobOfSession } from '../utils/job-chains';
import { RISK_LABELS, agentRisk } from '../utils/quota-forecast';
import { activityStateLabel, formatElapsed } from '../utils/turn-usage';
import { ChainQuickActions } from './ChainQuickActions';
import { QuotaWarnings } from './QuotaWarnings';
import type { ActivityData } from './useActivityData';

export interface ActivityBoardProps {
  activeSessionId: string | null;
  /** Job chains, so a chat that runs a chain job shows "chain title · job 2/4". */
  jobChains: JobChain[];
  /** Chats that can be opened. */
  sessionIds: Set<string>;
  onOpenChat: (sessionId: string) => void;
  onOpenPlan?: () => void;
  onChainChanged: (chain: JobChain) => void;
  onClose: () => void;
}

const CARD_ICONS: Record<AttentionCard['kind'], React.ReactNode> = {
  approval: <ShieldAlert size={14} />,
  chain: <PauseCircle size={14} />,
  plan: <PlansIcon size={14} />,
  blocked: <TriangleAlert size={14} />,
};

const SummaryCard: React.FC<{ label: string; value: React.ReactNode; hint?: React.ReactNode }> = ({ label, value, hint }) => (
  <div className="dash-card">
    <span className="dash-card-label">{label}</span>
    <span className="dash-card-value">{value}</span>
    {hint && <span className="dash-card-hint">{hint}</span>}
  </div>
);

/** Activity tab: summary cards, what needs the user, and every running or waiting chat. */
export const ActivityBoard: React.FC<ActivityBoardProps & { data: ActivityData }> = ({
  activeSessionId,
  jobChains,
  sessionIds,
  onOpenChat,
  onOpenPlan,
  onChainChanged,
  onClose,
  data,
}) => {
  const { entries, forecast, usage, planAttention, entriesError, forecastError, usageError, planAttentionError, now } = data;
  const open = (sessionId: string) => {
    onOpenChat(sessionId);
    onClose();
  };

  if (!entries && !forecast) {
    const failed = entriesError ?? forecastError;
    return failed ? <ErrorState message={failed} onRetry={data.reload} /> : <div className="activity-empty">Loading…</div>;
  }

  const waiting = entries?.filter((e) => e.waitingForApproval).length ?? 0;
  const planned = forecast?.items.filter((i) => i.state === 'planned').length ?? 0;
  const blocked = forecast?.blocked.length ?? 0;
  const finish = forecast?.finish ? formatFinish(forecast.finish, now) : null;
  const quota = quotaByAgent(usage, forecast?.agents ?? [], now).filter((q) => q.highest);
  const outlookLines = quotaOutlookLines(quota, now);
  const attention = attentionCards(entries ?? [], jobChains, forecast?.blocked ?? [], planAttention);
  const risky = quota.flatMap((q) => {
    const risk = agentRisk(forecast?.quota?.windows ?? [], q.backend);
    return risk ? [`${q.label}: ${risk === 'likely' ? RISK_LABELS.likely : 'tight'}`] : [];
  });

  return (
    <>
      <div className="dash-cards">
        <SummaryCard
          label="Active now"
          value={entries ? entries.length : '—'}
          hint={waiting > 0 ? `${waiting} waiting for approval` : entries?.length ? 'running' : 'nothing running'}
        />
        <SummaryCard
          label="Planned work"
          value={forecast ? planned : '—'}
          hint={blocked > 0 ? `${blocked} blocked` : planned > 0 ? 'still to start' : 'nothing waiting'}
        />
        <SummaryCard
          label="Estimated finish"
          value={finish ? finish.relative : '—'}
          hint={
            finish
              ? `${finish.clock} · ${CONFIDENCE_LABELS[forecast!.confidence]}${blocked > 0 ? ' · without blocked work' : ''}`
              : 'nothing to estimate'
          }
        />
        <SummaryCard
          label="Quota outlook"
          value={
            outlookLines.length === 0 ? (
              '—'
            ) : (
              <span className="dash-card-lines">
                {outlookLines.map((line) => (
                  <span key={line.key} className="dash-quota-line" title={line.title}>
                    <span className="dash-quota-name">{line.label}</span>
                    <span className="dash-quota-val">
                      <span className={`usage-pct ${usageLevel(line.window.usedPercent)}`}>{line.window.usedPercent}%</span>
                      {line.reset && <span className="dash-quota-reset"> / {line.reset}</span>}
                    </span>
                  </span>
                ))}
              </span>
            )
          }
          hint={
            outlookLines.length === 0
              ? 'no plan data yet'
              : risky.length > 0
                ? `With planned work: ${risky.join(', ')}`
                : 'current usage / reset'
          }
        />
      </div>

      {entriesError && <div className="toast-banner error">Running chats: {entriesError}</div>}
      {forecastError && <div className="toast-banner error">Planned work: {forecastError}</div>}
      {usageError && <div className="toast-banner error">Quota: {usageError}</div>}
      {planAttentionError && <div className="toast-banner error">Plan attention: {planAttentionError}</div>}

      {forecast && (
        <QuotaWarnings
          forecast={forecast}
          jobChains={jobChains}
          now={now}
          onChanged={onChainChanged}
          extra={(limit) =>
            limit.sessionId && sessionIds.has(limit.sessionId) ? (
              <button type="button" className="btn-secondary dash-btn" onClick={() => open(limit.sessionId!)}>
                <MessageSquare size={12} /> Open chat
              </button>
            ) : null
          }
        />
      )}

      {attention.length > 0 && (
        <section className="dash-section" aria-label="Needs attention">
          <h4 className="dash-heading">Needs attention</h4>
          <ul className="activity-list">
            {attention.map((card) => {
              if (card.kind === 'plan') {
                return (
                  <PlanAttentionCard
                    key={card.key}
                    plan={card.plan}
                    priority={card.priority}
                    onOpenPlan={onOpenPlan}
                    onChanged={data.reload}
                  />
                );
              }
              const openButton = card.sessionId && sessionIds.has(card.sessionId) && (
                <button type="button" className="btn-secondary dash-btn" onClick={() => open(card.sessionId!)}>
                  <MessageSquare size={12} /> Open chat
                </button>
              );
              return (
                <li key={card.key} className={`attention-card ${card.kind}`}>
                  <div className="attention-head">
                    <span className="activity-state">{CARD_ICONS[card.kind]}</span>
                    <span className="activity-main">
                      <span className="activity-title">{card.title}</span>
                      <PlanBadge
                        link={card.kind === 'blocked' ? card.planLink : card.chain?.planLink}
                        workspaceId={
                          card.kind === 'blocked'
                            ? jobChains.find((c) => c.planLink === card.planLink)?.workspaceId
                            : card.chain?.workspaceId
                        }
                      />
                      <span className="attention-detail">
                        {card.detail}
                        {card.kind !== 'blocked' && card.behind > 0 ? ` · ${card.behind} blocked behind it` : ''}
                      </span>
                    </span>
                  </div>
                  {card.kind !== 'blocked' && card.chain ? (
                    <ChainQuickActions chain={card.chain} onChanged={onChainChanged}>
                      {openButton}
                    </ChainQuickActions>
                  ) : (
                    openButton && <div className="attention-actions">{openButton}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section className="dash-section" aria-label="Running chats">
        <h4 className="dash-heading">Running chats</h4>
        {!entries && !entriesError && <div className="activity-empty">Loading…</div>}
        {entries && entries.length === 0 && (
          <div className="activity-empty">No chat is running. Chats that are working or waiting for an approval show up here.</div>
        )}
        {entries && entries.length > 0 && (
          <ul className="activity-list">
            {entries.map((e) => {
              const chainJob = chainJobOfSession(jobChains, e.sessionId);
              const plan = planProgressLabel(e.planProgress);
              return (
                <li key={e.sessionId}>
                  <button
                    type="button"
                    className={`activity-row${e.waitingForApproval ? ' waiting' : ''}${e.sessionId === activeSessionId ? ' current' : ''}`}
                    title="Open this chat"
                    onClick={() => open(e.sessionId)}
                  >
                    <span className="activity-state">
                      {e.waitingForApproval ? <ShieldAlert size={14} /> : <Loader2 size={14} className="spin" />}
                    </span>
                    <span className="activity-main">
                      <span className="activity-title">{e.title}</span>
                      <span className="activity-meta">
                        {e.workspaceName} · {AGENT_LABELS[e.backend] ?? e.backend}
                        {e.branch && (
                          <>
                            {' · '}
                            <GitBranch size={11} style={{ verticalAlign: '-1px' }} /> {e.branch}
                          </>
                        )}
                      </span>
                      {chainJob && (
                        <span
                          className="activity-chain"
                          title={`Job ${chainJob.jobNumber} of ${chainJob.total} in the chain "${chainJob.chain.title}"`}
                        >
                          <ListOrdered size={11} style={{ verticalAlign: '-1px' }} /> {chainJob.label}
                        </span>
                      )}
                      {plan && (
                        <span className="activity-meta" title="Plan progress">
                          <ListChecks size={11} style={{ verticalAlign: '-1px' }} /> {plan}
                        </span>
                      )}
                    </span>
                    <span className="activity-side">
                      <span className="activity-label">{activityStateLabel(e)}</span>
                      <span className="activity-elapsed">{formatElapsed(now - e.startedAt)}</span>
                    </span>
                  </button>
                  {/* Outside the row button, so the badge can be a button of its own */}
                  <PlanBadge link={chainJob?.chain.planLink} workspaceId={chainJob?.chain.workspaceId} />
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
};

export const ErrorState: React.FC<{ message: string; onRetry: () => void }> = ({ message, onRetry }) => (
  <div className="activity-empty">
    <div className="toast-banner error">{message}</div>
    <button type="button" className="btn-secondary dash-btn" onClick={onRetry}>
      Try again
    </button>
  </div>
);
