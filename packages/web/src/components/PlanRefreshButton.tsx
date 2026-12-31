import React, { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { refreshMessage } from '../utils/project-plans';

/**
 * Refresh that always answers: rereading unchanged plans looks like nothing happened.
 * `onRefresh` resolves to whether anything changed, or null when it failed (the error is shown elsewhere).
 */
export const PlanRefreshButton: React.FC<{ onRefresh: () => Promise<boolean | null> }> = ({ onRefresh }) => {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const refresh = async () => {
    setBusy(true);
    setMessage('');
    const changed = await onRefresh();
    setMessage(changed === null ? '' : refreshMessage(changed, new Date()));
    setBusy(false);
  };

  return (
    <span className="plan-refresh">
      <span className="plans-hint" role="status">
        {message}
      </span>
      <button type="button" className="btn-secondary dash-btn" disabled={busy} onClick={() => void refresh()}>
        <RefreshCw size={12} className={busy ? 'spin' : undefined} /> Refresh
      </button>
    </span>
  );
};
