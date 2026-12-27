import React, { useState } from 'react';
import { AlertTriangle, ArrowRightLeft, RotateCcw, SquareTerminal } from 'lucide-react';
import type { SessionBackend, TurnFailure } from '../types';
import { turnFailureFacts, turnFailureTitle } from '../utils/turn-failure';
import { BACKEND_NAMES, isQuotaError } from './Handover';

interface TurnFailureCardProps {
  failure: TurnFailure;
  /** The failed turn is the chat's last one: offer to continue it with another agent. */
  isLast: boolean;
  backend: SessionBackend;
  disabled: boolean;
  onRetry: () => void;
  onHandover: (to: SessionBackend) => void;
  onContinueInTerminal: () => void;
}

/** A failed turn, shown under its prompt (and whatever the agent wrote before it stopped). */
export const TurnFailureCard: React.FC<TurnFailureCardProps> = ({ failure, isLast, backend, disabled, onRetry, onHandover, onContinueInTerminal }) => {
  const [confirming, setConfirming] = useState(false);
  const facts = turnFailureFacts(failure);
  const stderr = failure.details?.stderr;
  const others = (Object.keys(BACKEND_NAMES) as SessionBackend[]).filter((b) => b !== backend);
  return (
    <div className="turn-failure-card" role="alert">
      <div className="turn-failure-title">
        <AlertTriangle size={14} />
        <strong>{turnFailureTitle(failure, isQuotaError(failure.error))}</strong>
      </div>
      <div className="turn-failure-error">{failure.error}</div>
      {isLast && (
        <div className="turn-failure-note">
          Its changes are kept, and they won&apos;t be auto-pushed until a turn completes.
        </div>
      )}
      {(facts.length > 0 || stderr) && (
        <details className="turn-failure-details">
          <summary>Details</summary>
          {facts.map((fact) => (
            <div key={fact}>{fact}</div>
          ))}
          {stderr && <pre>{stderr}</pre>}
        </details>
      )}
      <div className="turn-failure-actions">
        <button
          type="button"
          className="btn btn-secondary"
          disabled={disabled}
          // Retrying an older turn removes everything after it, so that needs a second click
          onClick={() => (isLast || confirming ? onRetry() : setConfirming(true))}
          onBlur={() => setConfirming(false)}
        >
          <RotateCcw size={13} />
          {confirming ? 'Remove later messages and retry?' : 'Retry'}
        </button>
        {isLast && backend !== 'lmstudio' && (
          <button type="button" className="btn btn-secondary" disabled={disabled} onClick={onContinueInTerminal}>
            <SquareTerminal size={13} />
            Continue in terminal
          </button>
        )}
        {isLast &&
          others.map((b) => (
            <button key={b} type="button" className="btn btn-secondary" disabled={disabled} onClick={() => onHandover(b)}>
              <ArrowRightLeft size={13} />
              Continue with {BACKEND_NAMES[b]}
            </button>
          ))}
      </div>
    </div>
  );
};
