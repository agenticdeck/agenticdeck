import React, { useState } from 'react';
import { Bot, ChevronDown, ChevronRight } from 'lucide-react';
import type { SubagentRun } from '../types';
import { formatToolActivity } from '../utils/tool-format';
import { subagentStatusLabel, subagentTotals } from '../utils/subagent';

/** Collapsible card of one `task` call: the subagent's tool calls and, once done, its summary. */
export const SubagentCard: React.FC<{ run: SubagentRun; summary?: string; defaultOpen?: boolean }> = ({
  run,
  summary,
  defaultOpen = false,
}) => {
  const [open, setOpen] = useState(defaultOpen);
  const failed = run.status === 'error' || run.status === 'aborted';
  return (
    <div className={`tool-card${failed ? ' error' : ''}`}>
      <button type="button" className="tool-header" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="tool-header-left">
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <Bot size={14} />
          <span className="tool-headline">Subagent: {run.description}</span>
          <span className="badge">{subagentTotals(run)}</span>
        </span>
        <span className={`badge ${failed ? 'coral' : run.status === 'completed' ? 'emerald' : 'amber'}`}>
          {subagentStatusLabel(run.status)}
        </span>
      </button>
      {open && (
        <div className="tool-body">
          <div className="subagent-prompt">{run.prompt}</div>
          <ul className="subagent-calls">
            {run.calls.map((call) => {
              const fmt = formatToolActivity(call.name, call.arguments);
              return (
                <li key={call.id} className={`subagent-call ${call.status}`} title={call.error}>
                  <span className="subagent-call-status" aria-label={call.status}>
                    {call.status === 'running' ? '…' : call.status === 'ok' ? '✓' : '✗'}
                  </span>
                  <span>{fmt.headline}</span>
                  {fmt.subline && <code>{fmt.subline}</code>}
                </li>
              );
            })}
          </ul>
          {summary && <pre className="tool-output">{summary}</pre>}
        </div>
      )}
    </div>
  );
};
