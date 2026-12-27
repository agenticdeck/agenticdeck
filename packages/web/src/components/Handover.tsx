import React from 'react';
import { ArrowRightLeft, X } from 'lucide-react';
import type { SessionBackend } from '../types';

export const BACKEND_NAMES: Record<SessionBackend, string> = {
  lmstudio: 'Local Model',
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  codex: 'Codex',
};

/** Filled into the composer when the user chooses a handover prompt for another agent. */
export const HANDOFF_PROMPT =
  'Please continue the work from earlier in this chat; the previous agent may have stopped mid-task. ' +
  'First check `git status` and `git diff`, and read GLOSSARY.md if this project has one. ' +
  'Briefly tell me what is already done and what is left, then finish the remaining work. ' +
  'Run the typecheck and tests before you finish.';

/** Merges `HANDOFF_PROMPT` into a composer draft without duplicating it or discarding existing text. */
export function withHandoffPrompt(current: string): string {
  if (!current.trim()) return HANDOFF_PROMPT;
  if (current.includes(HANDOFF_PROMPT)) return current;
  return `${HANDOFF_PROMPT}\n\n${current}`;
}

/** Rough check for "the agent ran out of quota" errors from the CLIs. Job chains copy it (`daemon/src/runtime/job-chains.ts`): keep both in sync. */
export function isQuotaError(error: string): boolean {
  return /usage limit|rate limit|quota|limit reached|hit your (?:[\w-]+ )*limit|resets? (at|in)|too many requests|\b429\b/i.test(error);
}

interface HandoverModalProps {
  from: SessionBackend;
  to: SessionBackend;
  onHandover: () => void;
  onJustSwitch: () => void;
  onClose: () => void;
}

/** Asked when switching agents in a chat that already has messages. */
export const HandoverModal: React.FC<HandoverModalProps> = ({ from, to, onHandover, onJustSwitch, onClose }) => (
  <div className="modal-backdrop" onClick={onClose}>
    <div className="modal-card" onClick={(e) => e.stopPropagation()}>
      <div className="modal-header">
        <h3>
          Switch this chat to {BACKEND_NAMES[to]}?
        </h3>
        <button type="button" className="btn-icon" title="Close" aria-label="Close" onClick={onClose}>
          <X size={15} />
        </button>
      </div>
      <div className="modal-content">
        <p className="field-help">
          {BACKEND_NAMES[from]} has been working in this chat. Either way, {BACKEND_NAMES[to]} gets the conversation
          and the current git status on its next turn.
        </p>
        <p className="field-help">
          <strong>Handover prompt</strong> also fills the input box with a handover message so you can pick a model
          and effort, edit it, and send when ready.
        </p>
      </div>
      <div className="modal-footer">
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn btn-secondary" onClick={onHandover}>
          <ArrowRightLeft size={14} />
          Handover prompt
        </button>
        <button type="button" className="btn btn-primary" onClick={onJustSwitch} autoFocus>
          Just switch
        </button>
      </div>
    </div>
  </div>
);
