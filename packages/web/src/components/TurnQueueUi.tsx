import React from 'react';
import { AlertTriangle, Clock, GitBranch, Send, X } from 'lucide-react';
import type { QueuedTurn, RepoActivity } from '../types';
import type { TurnNotice } from '../utils/turn-queue';

/** Turn file tracking UI: busy-folder card, queued messages under the chat, overlap / held-back warnings. */

const MAX_FILES_SHOWN = 8;

interface FolderBusyCardProps {
  turns: RepoActivity['turns'];
  chains: RepoActivity['chains'];
  onQueue: () => void;
  onSendAnyway: () => void;
  onOpenAsWorktree: () => void;
  onClose: () => void;
  onOpenChat: (sessionId: string) => void;
}

/** Shown before sending when chats or job chains are working in the repo. */
export const FolderBusyCard: React.FC<FolderBusyCardProps> = ({
  turns,
  chains,
  onQueue,
  onSendAnyway,
  onOpenAsWorktree,
  onClose,
  onOpenChat,
}) => (
  <div className="folder-busy-card" role="dialog" aria-label="Work is running in this repo">
    <div className="folder-busy-head">
      <AlertTriangle size={14} />
      <span>Work is still running in this repo. Sending now may clash with it.</span>
      <button type="button" className="btn-icon btn-icon-sm" title="Close" aria-label="Close" onClick={onClose}>
        <X size={14} />
      </button>
    </div>
    <ul className="folder-busy-list">
      {chains.map((c) => (
        <li key={c.id}>
          Job chain <strong>{c.title}</strong>
          <span className="folder-busy-state"> ({c.status})</span>
        </li>
      ))}
      {turns.map((t) => (
        <li key={t.sessionId}>
          <button type="button" className="folder-busy-chat" title="Open this chat" onClick={() => onOpenChat(t.sessionId)}>
            {t.title}
          </button>
          {!t.running && <span className="folder-busy-state"> (finished, committing)</span>}
          <div className="folder-busy-files">
            {t.files.length === 0
              ? 'No files changed yet.'
              : t.files.slice(0, MAX_FILES_SHOWN).map((f) => (
                  <code key={f}>{f}</code>
                ))}
            {t.files.length > MAX_FILES_SHOWN && <span> and {t.files.length - MAX_FILES_SHOWN} more</span>}
          </div>
        </li>
      ))}
    </ul>
    <div className="folder-busy-actions">
      <button type="button" className="btn btn-primary" onClick={onQueue} title="Send automatically once the chats and job chains of this repo are done">
        <Clock size={13} /> Send when done
      </button>
      <button type="button" className="btn btn-secondary" onClick={onSendAnyway}>
        <Send size={13} /> Send anyway
      </button>
      <button
        type="button"
        className="btn btn-secondary"
        onClick={onOpenAsWorktree}
        title="Create an isolated worktree chat with this text in its composer"
      >
        <GitBranch size={13} /> Open as worktree chat
      </button>
    </div>
  </div>
);

interface QueuedMessagesProps {
  items: QueuedTurn[];
  onCancel: (item: QueuedTurn) => void;
}

/** Queued messages, shown under the chat until they are sent. */
export const QueuedMessages: React.FC<QueuedMessagesProps> = ({ items, onCancel }) => (
  <div className="queued-messages">
    {items.map((q) => (
      <div key={q.id} className="queued-message">
        <div className="queued-message-head">
          <Clock size={13} />
          <span>
            {q.waitForRepo
              ? 'Queued: sent when the chats and job chains of this repo are done'
              : 'Queued: sent when no other chat is running in this folder'}
          </span>
          <button type="button" className="btn btn-secondary" onClick={() => onCancel(q)}>
            Cancel
          </button>
        </div>
        <div className="queued-message-text">{q.prompt}</div>
        {q.attachments && q.attachments.length > 0 && (
          <div className="queued-message-attachments">
            {q.attachments.length} attachment{q.attachments.length === 1 ? '' : 's'}
          </div>
        )}
      </div>
    ))}
  </div>
);

interface TurnNoticesProps {
  notices: TurnNotice[];
  onDismiss: (id?: string) => void;
}

/** Overlap and held-back warnings for the open chat. */
export const TurnNotices: React.FC<TurnNoticesProps> = ({ notices, onDismiss }) => (
  <div className="turn-notices">
    {notices.map((n) => (
      <div key={n.id} className={`turn-notice turn-notice-${n.kind}`}>
        <AlertTriangle size={13} />
        <span>{n.text}</span>
        <button type="button" className="btn-icon btn-icon-sm" title="Dismiss" aria-label="Dismiss notice" onClick={() => onDismiss(n.id)}>
          <X size={13} />
        </button>
      </div>
    ))}
    {notices.length > 1 && (
      <button type="button" className="turn-notices-clear" onClick={() => onDismiss()}>
        Dismiss all
      </button>
    )}
  </div>
);
