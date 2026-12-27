import type { AgentEvent } from '@local-code/core';

/** The parts of Electron's BrowserWindow used here. */
export interface AlertWindow {
  isDestroyed(): boolean;
  isFocused(): boolean;
  flashFrame(flag: boolean): void;
}

/** The parts of the daemon's job chain runner used here. */
export interface AlertChains {
  subscribe(listener: (event: { chain?: { id: string; status: string; pauseReason?: string | null }; chainId?: string }) => void): () => void;
  isRunningJobChat(sessionId: string): boolean;
}

/** Events worth calling the user back for. A turn they stopped themselves isn't one. */
export function needsAttention(event: AgentEvent): boolean {
  switch (event.type) {
    case 'turn_complete':
      return event.status !== 'aborted';
    case 'turn_error':
    case 'tool_approval_required':
    // Two chats running in the same folder changed the same file
    case 'turn_file_conflict':
      return true;
    default:
      return false;
  }
}

/** Pause reasons the user caused themselves (pause button, stopped the job's turn). */
const USER_PAUSES = new Set(['user', 'stopped']);

/**
 * Flashes the taskbar button when any chat needs attention and the window isn't in use.
 * Permission prompts (`tool_approval_required`) also flash while the window is already open
 * and focused (e.g. when looking at another chat or away from the screen), and stop flashing
 * once all pending approvals are resolved or their turns end.
 * A job inside a job chain finishing (or failing) doesn't flash by itself: the chain moves on,
 * and flashes once it is done or pauses for a reason other than the user's own action.
 */
export function flashOnAgentEvents(
  sessions: { subscribe(listener: (event: AgentEvent) => void): () => void; chains?: AlertChains },
  getWindow: () => AlertWindow | null
): () => void {
  const pendingApprovals = new Map<string, Set<string>>();
  let flashedWhileFocused = false;

  const flash = (evenWhenFocused = false) => {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    if (!evenWhenFocused && win.isFocused()) return;
    if (win.isFocused()) flashedWhileFocused = true;
    win.flashFrame(true);
  };

  const clearFocusedFlashIfIdle = () => {
    if (pendingApprovals.size > 0 || !flashedWhileFocused) return;
    flashedWhileFocused = false;
    const win = getWindow();
    if (win && !win.isDestroyed() && win.isFocused()) win.flashFrame(false);
  };

  const chains = sessions.chains;
  const offSessions = sessions.subscribe((event) => {
    if (event.type === 'tool_approval_required') {
      const ids = pendingApprovals.get(event.sessionId) ?? new Set<string>();
      ids.add(event.request?.approvalId ?? event.turnId);
      pendingApprovals.set(event.sessionId, ids);
      flash(true);
      return;
    }
    if (event.type === 'tool_approval_resolved') {
      const ids = pendingApprovals.get(event.sessionId);
      if (ids) {
        if (event.approvalId) ids.delete(event.approvalId);
        else ids.clear();
        if (ids.size === 0) pendingApprovals.delete(event.sessionId);
      }
      clearFocusedFlashIfIdle();
      return;
    }
    if (event.type === 'turn_complete' || event.type === 'turn_error' || (event.type === 'session_status' && !event.running)) {
      pendingApprovals.delete(event.sessionId);
      clearFocusedFlashIfIdle();
    }
    if (!needsAttention(event)) return;
    // The chain decides what a job's turn end means (see below)
    if ((event.type === 'turn_complete' || event.type === 'turn_error') && chains?.isRunningJobChat(event.sessionId)) return;
    flash();
  });
  // Last seen status per chain, so repeated updates of a paused chain flash only once
  const lastStatus = new Map<string, string>();
  const offChains = chains?.subscribe(({ chain, chainId }) => {
    if (!chain) {
      // The chain was deleted
      if (chainId) lastStatus.delete(chainId);
      return;
    }
    const before = lastStatus.get(chain.id);
    lastStatus.set(chain.id, chain.status);
    if (before === undefined || before === chain.status) return;
    if (chain.status === 'done' || (chain.status === 'paused' && !USER_PAUSES.has(chain.pauseReason ?? ''))) flash();
  });
  return () => {
    offSessions();
    offChains?.();
  };
}
