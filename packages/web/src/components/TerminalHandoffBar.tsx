import React from 'react';
import { SquareTerminal, Undo2 } from 'lucide-react';
import type { TerminalHandoff } from '../types';
import { terminalHandoffLines } from '../utils/terminal-handoff';

interface TerminalHandoffBarProps {
  handoff: TerminalHandoff;
  busy: boolean;
  onReturn: () => void;
}

/** Shown above the composer while the chat's conversation is open in a terminal. */
export const TerminalHandoffBar: React.FC<TerminalHandoffBarProps> = ({ handoff, busy, onReturn }) => (
  <div className="terminal-handoff-bar" role="status">
    <SquareTerminal size={15} />
    <div className="terminal-handoff-text">
      <strong>Continued in terminal</strong>
      <span>{terminalHandoffLines(handoff).join(' ')}</span>
    </div>
    <button type="button" id="btn-return-to-chat" className="btn btn-primary" disabled={busy} onClick={onReturn}>
      <Undo2 size={13} />
      Return to chat
    </button>
  </div>
);
