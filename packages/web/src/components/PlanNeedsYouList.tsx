import React, { useState } from 'react';
import { Check, Clock, ListOrdered, X } from 'lucide-react';
import type { NeedsYouItem } from '../../../core/src/plans/views';
import type { JobChain } from '../types';
import type { NeedsYouAction } from '../utils/project-plan-api';
import { NEEDS_YOU_KIND_LABELS, NEEDS_YOU_STATUS_LABELS } from '../utils/project-plans';

export interface PlanNeedsYouListProps {
  items: NeedsYouItem[];
  jobChains: JobChain[];
  busy: boolean;
  label?: string;
  onAnswer: (itemId: string, action: NeedsYouAction, note?: string) => void;
  onOpenChain: (chainId: string) => void;
}

const STATUS_TONE: Record<NeedsYouItem['status'], string> = {
  waiting: 'attention',
  passed: 'done',
  failed: 'fail',
  later: 'idle',
};

export const PlanNeedsYouList: React.FC<PlanNeedsYouListProps> = ({
  items,
  jobChains,
  busy,
  label = 'Needs you',
  onAnswer,
  onOpenChain,
}) => {
  const [failingId, setFailingId] = useState<string | null>(null);
  const [failNote, setFailNote] = useState('');

  if (items.length === 0) return null;

  const chainById = new Map(jobChains.map((c) => [c.id, c]));

  const submitFail = (itemId: string) => {
    onAnswer(itemId, 'fail', failNote.trim() || undefined);
    setFailingId(null);
    setFailNote('');
  };

  return (
    <section className="plan-needs-you" aria-label={label}>
      <strong className="plan-review-sub">
        {label} ({items.filter((i) => i.status === 'waiting').length} waiting)
      </strong>
      <ul className="plan-needs-list">
        {items.map((item) => {
          const chain = item.fixChainId ? chainById.get(item.fixChainId) : undefined;
          const isFailing = failingId === item.id;
          return (
            <li key={item.id} className={`plan-needs-item${item.blocking && item.status === 'waiting' ? ' blocking' : ''}`}>
              <div className="plan-needs-head">
                <span className="plan-badge-pill idle">{NEEDS_YOU_KIND_LABELS[item.kind]}</span>
                {item.blocking && <span className="plan-badge-pill fail">Blocking</span>}
                <span className={`plan-badge-pill ${STATUS_TONE[item.status]}`}>
                  {NEEDS_YOU_STATUS_LABELS[item.status]}
                </span>
                {item.checkId && <span className="plan-check-id">{item.checkId}</span>}
                <span className="plan-needs-title">{item.title}</span>
              </div>

              {item.steps && <p className="plan-text">{item.steps}</p>}
              {item.note && (
                <p className="plans-hint">
                  <strong>Note:</strong> {item.note}
                </p>
              )}

              <div className="plan-actions">
                <button
                  type="button"
                  className="btn-secondary dash-btn"
                  disabled={busy || item.status === 'passed'}
                  onClick={() => onAnswer(item.id, 'pass')}
                >
                  <Check size={12} /> Pass
                </button>
                <button
                  type="button"
                  className="btn-secondary dash-btn"
                  disabled={busy || item.status === 'failed'}
                  onClick={() => {
                    setFailingId((cur) => (cur === item.id ? null : item.id));
                    setFailNote('');
                  }}
                >
                  <X size={12} /> Fail
                </button>
                <button
                  type="button"
                  className="btn-secondary dash-btn"
                  disabled={busy || item.status === 'later'}
                  onClick={() => onAnswer(item.id, 'later')}
                >
                  <Clock size={12} /> Later
                </button>
                {item.fixChainId && (
                  <button
                    type="button"
                    className="btn-secondary dash-btn"
                    disabled={!chain}
                    onClick={() => onOpenChain(item.fixChainId!)}
                  >
                    <ListOrdered size={12} /> {chain ? `${chain.title} (${chain.status})` : `Fix chain ${item.fixChainId.slice(0, 8)}`}
                  </button>
                )}
              </div>

              {isFailing && (
                <div className="plan-fail-form">
                  <label className="plan-field">
                    <span>Optional note for the fix job</span>
                    <input
                      type="text"
                      className="input"
                      placeholder="What failed or needs fixing?"
                      value={failNote}
                      onChange={(e) => setFailNote(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          submitFail(item.id);
                        }
                      }}
                    />
                  </label>
                  <div className="plan-actions">
                    <button type="button" className="btn btn-primary dash-btn" disabled={busy} onClick={() => submitFail(item.id)}>
                      Mark failed & create fix job
                    </button>
                    <button
                      type="button"
                      className="btn-secondary dash-btn"
                      onClick={() => {
                        setFailingId(null);
                        setFailNote('');
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
};
