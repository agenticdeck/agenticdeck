import React from 'react';
import type { JobChain } from '../types';
import { splitLinks } from '../utils/job-chains';
import { ChatLink } from './ChatLink';

/** Pull Request delivery of a job chain: the dialog's options and the PR / CI status. */

export interface DeliveryOptions {
  mode: 'branch' | 'pr';
  base: string;
  draft: boolean;
  waitForCi: boolean;
}

export const DEFAULT_DELIVERY: DeliveryOptions = { mode: 'branch', base: '', draft: false, waitForCi: false };

/** The create-request fields for these options (none for the default delivery). */
export function deliveryInput(options: DeliveryOptions) {
  if (options.mode !== 'pr') return {};
  return {
    deliveryMode: 'pr' as const,
    prBaseBranch: options.base.trim() || undefined,
    prDraft: options.draft,
    waitForCiChecks: options.waitForCi,
  };
}

export const DeliveryFields: React.FC<{ value: DeliveryOptions; onChange: (next: DeliveryOptions) => void }> = ({
  value,
  onChange,
}) => (
  <>
    <label className="chain-check">
      Delivery
      <select
        className="select-control"
        style={{ width: 'auto', fontSize: 12 }}
        value={value.mode}
        onChange={(e) => onChange({ ...value, mode: e.target.value as DeliveryOptions['mode'] })}
      >
        <option value="branch">Current branch</option>
        <option value="pr">Open Pull Request</option>
      </select>
    </label>
    {value.mode === 'pr' && (
      <div style={{ marginLeft: 24 }}>
        <label className="chain-check">
          Base branch
          <input
            type="text"
            className="input-control"
            style={{ flex: '0 1 220px', fontSize: 12 }}
            placeholder="repository default"
            value={value.base}
            onChange={(e) => onChange({ ...value, base: e.target.value })}
          />
        </label>
        <label className="chain-check">
          <input type="checkbox" checked={value.draft} onChange={(e) => onChange({ ...value, draft: e.target.checked })} />
          Draft Pull Request
        </label>
        <label className="chain-check">
          <input
            type="checkbox"
            checked={value.waitForCi}
            onChange={(e) => onChange({ ...value, waitForCi: e.target.checked })}
          />
          Wait for CI checks
        </label>
        <p className="field-help">
          When all jobs finish, their commits are pushed and the Pull Request gets the chain and audit summary. Nothing is
          pushed to the base branch.
        </p>
      </div>
    )}
  </>
);

/** Text with its links clickable. */
export const LinkedText: React.FC<{ text: string }> = ({ text }) => (
  <>
    {splitLinks(text).map((part, i) =>
      i % 2 ? (
        <ChatLink key={i} href={part}>
          {part}
        </ChatLink>
      ) : (
        part
      )
    )}
  </>
);

const CI_TONES = { pending: 'running', passed: 'done', failed: 'paused' } as const;

/** The chain's Pull Request and, when it waits for them, the live state of its CI checks. */
export const ChainPrStatus: React.FC<{ chain: JobChain }> = ({ chain }) => {
  if (!chain.prUrl) return null;
  return (
    <div className="chain-check">
      <ChatLink href={chain.prUrl}>Pull Request #{chain.prNumber}</ChatLink>
      {chain.ciStatus && (
        <span className={`chain-pill ${CI_TONES[chain.ciStatus]}`} title="CI checks of the pushed commit">
          CI {chain.ciStatus}
        </span>
      )}
    </div>
  );
};
