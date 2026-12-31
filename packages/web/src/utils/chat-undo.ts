/**
 * Pure undo stack for sidebar chat & group actions (rename, delete, reorder).
 * Kept in memory up to MAX_CHAT_UNDO_STEPS (30) entries.
 */

export const MAX_CHAT_UNDO_STEPS = 30;

export type ChatUndoEntry =
  | {
      type: 'rename_session';
      sessionId: string;
      previousTitle: string;
      newTitle: string;
    }
  | {
      type: 'delete_session';
      sessionId: string;
      title: string;
      workspaceId: string;
      wasActive: boolean;
    }
  | {
      type: 'rename_workspace';
      workspaceId: string;
      previousDisplayName: string | null;
      newDisplayName: string | null;
    }
  | {
      type: 'reorder_sessions';
      workspaceId: string;
      previousOrder: string[];
    }
  | {
      type: 'reorder_workspaces';
      previousOrder: string[];
    };

/** Pushes an undoable action onto the stack, keeping at most MAX_CHAT_UNDO_STEPS entries. */
export function pushChatUndo(
  stack: readonly ChatUndoEntry[],
  entry: ChatUndoEntry,
  maxSteps = MAX_CHAT_UNDO_STEPS
): ChatUndoEntry[] {
  const next = [...stack, entry];
  return next.length > maxSteps ? next.slice(next.length - maxSteps) : next;
}

/** Pops the most recent undo entry, returning it along with the remaining stack. */
export function popChatUndo(
  stack: readonly ChatUndoEntry[]
): { entry: ChatUndoEntry | null; rest: ChatUndoEntry[] } {
  if (stack.length === 0) return { entry: null, rest: [] };
  return {
    entry: stack[stack.length - 1],
    rest: stack.slice(0, -1),
  };
}

/** Short human-readable label for tooltips (e.g. "Undo: Rename chat (Ctrl+Z)"). */
export function describeChatUndo(entry: ChatUndoEntry | null | undefined): string {
  if (!entry) return 'Nothing to undo (Ctrl+Z)';
  switch (entry.type) {
    case 'rename_session':
      return `Undo rename "${entry.newTitle}" → "${entry.previousTitle}" (Ctrl+Z)`;
    case 'delete_session':
      return `Undo delete "${entry.title}" (Ctrl+Z)`;
    case 'rename_workspace':
      return `Undo rename group (Ctrl+Z)`;
    case 'reorder_sessions':
      return 'Undo reorder chats (Ctrl+Z)';
    case 'reorder_workspaces':
      return 'Undo reorder groups (Ctrl+Z)';
  }
}

/** Returns true when a keyboard event target is an editable text field where native Ctrl+Z should run. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  const tag = (el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
}
