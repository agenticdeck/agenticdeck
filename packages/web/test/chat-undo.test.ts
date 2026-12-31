import { describe, expect, it } from 'vitest';
import {
  MAX_CHAT_UNDO_STEPS,
  describeChatUndo,
  isEditableTarget,
  popChatUndo,
  pushChatUndo,
  type ChatUndoEntry,
} from '../src/utils/chat-undo';

describe('chat-undo', () => {
  it('pushes and pops entries in LIFO order', () => {
    const first: ChatUndoEntry = {
      type: 'rename_session',
      sessionId: 's1',
      previousTitle: 'Old',
      newTitle: 'New',
    };
    const second: ChatUndoEntry = {
      type: 'delete_session',
      sessionId: 's2',
      title: 'Gone',
      workspaceId: 'w1',
      wasActive: true,
    };

    let stack = pushChatUndo([], first);
    stack = pushChatUndo(stack, second);
    expect(stack).toHaveLength(2);

    const p1 = popChatUndo(stack);
    expect(p1.entry).toEqual(second);
    expect(p1.rest).toEqual([first]);

    const p2 = popChatUndo(p1.rest);
    expect(p2.entry).toEqual(first);
    expect(p2.rest).toEqual([]);

    const p3 = popChatUndo(p2.rest);
    expect(p3.entry).toBeNull();
    expect(p3.rest).toEqual([]);
  });

  it('caps the stack at MAX_CHAT_UNDO_STEPS (30) by dropping oldest entries', () => {
    let stack: ChatUndoEntry[] = [];
    for (let i = 0; i < MAX_CHAT_UNDO_STEPS + 5; i++) {
      stack = pushChatUndo(stack, {
        type: 'rename_session',
        sessionId: `s-${i}`,
        previousTitle: `old-${i}`,
        newTitle: `new-${i}`,
      });
    }
    expect(stack).toHaveLength(MAX_CHAT_UNDO_STEPS);
    expect(stack[0]).toMatchObject({ sessionId: 's-5' });
    expect(stack[stack.length - 1]).toMatchObject({ sessionId: `s-${MAX_CHAT_UNDO_STEPS + 4}` });
  });

  it('describes each undo action clearly for tooltips', () => {
    expect(describeChatUndo(null)).toContain('Nothing to undo');
    expect(
      describeChatUndo({
        type: 'rename_session',
        sessionId: 's1',
        previousTitle: 'Alpha',
        newTitle: 'Beta',
      })
    ).toContain('Alpha');
    expect(
      describeChatUndo({
        type: 'delete_session',
        sessionId: 's2',
        title: 'Scratch',
        workspaceId: 'w1',
        wasActive: false,
      })
    ).toContain('Scratch');
    expect(
      describeChatUndo({
        type: 'rename_workspace',
        workspaceId: 'w1',
        previousDisplayName: null,
        newDisplayName: 'Repo',
      })
    ).toContain('rename group');
    expect(
      describeChatUndo({
        type: 'reorder_sessions',
        workspaceId: 'w1',
        previousOrder: ['a', 'b'],
      })
    ).toContain('reorder chats');
    expect(
      describeChatUndo({
        type: 'reorder_workspaces',
        previousOrder: ['w1', 'w2'],
      })
    ).toContain('reorder groups');
  });

  it('detects editable targets so Ctrl+Z is not hijacked inside text inputs', () => {
    expect(isEditableTarget({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'SELECT' } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: false } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({ tagName: 'BUTTON' } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});
