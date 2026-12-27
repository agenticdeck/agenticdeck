/**
 * "Continue in terminal": opens a chat's CLI conversation in a real terminal and, on "Return to chat",
 * imports what was said there. While a chat is handed off the app starts no turn in it, so the two
 * never write to the same conversation at once.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  isSafeConversationId,
  markCliHistory,
  openCliTerminal,
  readCliMessagesSince,
  type AgentEvent,
  type CliHistoryHomes,
  type OpenCliTerminalOptions,
  type Session,
  type SessionBackend,
  type StoredMessage,
  type TerminalAgent,
  type TerminalHandoff,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';

const NAMES: Record<TerminalAgent, string> = {
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  codex: 'Codex',
};

export class TerminalHandoffError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 502 = 409
  ) {
    super(message);
  }
}

export interface TerminalHandoffHost {
  db: LocalCodeDatabase;
  /** A turn is running or being started in this chat. */
  isBusy(sessionId: string): boolean;
  isUpdating(backend: SessionBackend): boolean;
  emit(event: AgentEvent): void;
  /** Queued messages waiting for this chat can go out again. */
  onReturned(): void;
  testHooks(): {
    terminalLauncher?: OpenCliTerminalOptions['launcher'];
    findAgentBinary?: OpenCliTerminalOptions['findAgentBinary'];
    historyHomes?: CliHistoryHomes;
  };
}

/** The saved conversation id of the chat's current agent. */
export function conversationIdOf(session: Session): string | null {
  if (session.backend === 'claude-code') return session.claudeSessionId || null;
  if (session.backend === 'antigravity') return session.antigravityConversationId || null;
  if (session.backend === 'codex') return session.codexThreadId || null;
  return null;
}

export class TerminalHandoffs {
  private readonly returning = new Set<string>();

  constructor(private readonly host: TerminalHandoffHost) {}

  get(sessionId: string): TerminalHandoff | null {
    return this.host.db.getTerminalHandoff(sessionId)?.handoff ?? null;
  }

  /** Why the app can't write to this chat right now, or null. */
  blockedReason(session: Session): string | null {
    const id = conversationIdOf(session);
    const handoff = this.get(session.id) ?? (id ? this.host.db.findTerminalHandoffByConversation(id) : null);
    if (!handoff) return null;
    const where = handoff.sessionId === session.id ? 'This chat' : 'This conversation (in another chat)';
    return `${where} is continued in a terminal. Close the CLI there, then choose "Return to chat".`;
  }

  async continueInTerminal(sessionId: string): Promise<{ cwd: string; handoff: TerminalHandoff }> {
    const { db } = this.host;
    const session = db.getSession(sessionId);
    if (!session) throw new TerminalHandoffError('Session not found.', 404);
    const workspace = db.getWorkspace(session.workspaceId);
    if (!workspace) throw new TerminalHandoffError('Workspace not found.', 404);
    if (session.backend === 'lmstudio') {
      throw new TerminalHandoffError('Local model chats have no terminal CLI to continue in.', 400);
    }
    const agent: TerminalAgent = session.backend;
    const saved = conversationIdOf(session);
    if (saved && !isSafeConversationId(saved)) {
      throw new TerminalHandoffError('The saved conversation id is not valid, so no terminal was opened.', 400);
    }
    const blocked = this.blockedReason(session);
    if (blocked) throw new TerminalHandoffError(blocked);
    const sharing = saved ? db.listSessions().filter((s) => conversationIdOf(s) === saved) : [session];
    if (sharing.some((s) => this.host.isBusy(s.id)) || this.host.isBusy(sessionId)) {
      throw new TerminalHandoffError('Stop the running turn before continuing in a terminal.');
    }
    if (this.host.isUpdating(agent)) {
      throw new TerminalHandoffError("This chat's agent is being updated. Try again when the update finishes.");
    }
    const cwd = session.worktreePath || workspace.path;
    if (!fs.existsSync(cwd)) throw new TerminalHandoffError(`The chat's folder was not found: ${cwd}`, 404);

    // Claude Code lets us name a new conversation, so its messages can still be imported
    const newId = !saved && agent === 'claude-code' ? crypto.randomUUID() : undefined;
    const lastBackend = db.getMeta<SessionBackend>(`lastTurnBackend:${sessionId}`);
    const handoff: TerminalHandoff = {
      sessionId,
      backend: agent,
      conversationId: saved ?? newId ?? null,
      resumed: Boolean(saved),
      canImport: Boolean(newId),
      missesOtherAgents: Boolean(saved && lastBackend && lastBackend !== agent),
      createdAt: Date.now(),
    };
    // Saved before anything is awaited: from here on no turn can start in this chat
    db.saveTerminalHandoff(handoff, newId ? 0 : null);
    try {
      const hooks = this.host.testHooks();
      let mark: number | null = newId ? 0 : null;
      if (saved) {
        mark = await markCliHistory(agent, saved, hooks.historyHomes);
        handoff.canImport = mark !== null;
        db.saveTerminalHandoff(handoff, mark);
      }
      await openCliTerminal(cwd, {
        agent,
        resumeId: saved,
        newSessionId: newId,
        launcher: hooks.terminalLauncher,
        findAgentBinary: hooks.findAgentBinary,
      });
    } catch (err) {
      db.deleteTerminalHandoff(sessionId);
      throw new TerminalHandoffError((err as Error).message, 502);
    }
    this.host.emit({ type: 'terminal_handoff', sessionId, handoff });
    return { cwd, handoff };
  }

  async returnToChat(sessionId: string): Promise<{ imported: number; note: string }> {
    const record = this.host.db.getTerminalHandoff(sessionId);
    if (!record) throw new TerminalHandoffError('This chat is not continued in a terminal.');
    if (this.returning.has(sessionId)) throw new TerminalHandoffError('This chat is already returning.');
    this.returning.add(sessionId);
    try {
      const result = await this.importMessages(record.handoff, record.mark);
      this.host.db.deleteTerminalHandoff(sessionId);
      this.host.emit({ type: 'terminal_handoff', sessionId, handoff: null });
      this.host.onReturned();
      return result;
    } finally {
      this.returning.delete(sessionId);
    }
  }

  private async importMessages(handoff: TerminalHandoff, mark: number | null): Promise<{ imported: number; note: string }> {
    const { db } = this.host;
    const agent = handoff.backend as TerminalAgent;
    const name = NAMES[agent];
    const notImported = (why: string) => ({ imported: 0, note: `Messages from the terminal weren't imported: ${why}` });
    const { conversationId } = handoff;
    if (!conversationId) return notImported(`a new ${name} conversation can't be identified from here.`);
    if (mark === null) return notImported(`${name}'s history for this conversation wasn't found.`);
    const homes = this.host.testHooks().historyHomes;
    let added = await readCliMessagesSince(agent, conversationId, mark, homes);
    // A new conversation has no history file until the first message
    if (!added && !handoff.resumed && (await markCliHistory(agent, conversationId, homes)) === null) added = [];
    if (!added) return notImported(`${name}'s history couldn't be read.`);
    if (added.length === 0) return { imported: 0, note: 'No new terminal messages to import.' };

    const session = db.getSession(handoff.sessionId);
    if (!session) throw new TerminalHandoffError('Session not found.', 404);
    const existing = db.listMessages(session.id, true);
    let createdAt = existing.at(-1)?.createdAt ?? 0;
    let turnId = '';
    let reply: StoredMessage | null = null;
    const messages: StoredMessage[] = [];
    for (const m of added) {
      // One turn per prompt, with everything the agent said in one reply
      if (m.role === 'assistant' && reply) {
        reply.content += `\n\n${m.content}`;
        continue;
      }
      if (m.role === 'user' || !turnId) turnId = `turn_${crypto.randomUUID().slice(0, 10)}`;
      createdAt = Math.max(createdAt + 1, m.createdAt ?? Date.now());
      const message: StoredMessage = {
        id: `msg_${crypto.randomUUID().slice(0, 12)}`,
        sessionId: session.id,
        turnId,
        role: m.role === 'user' ? 'user' : 'assistant',
        content: m.content,
        createdAt,
      };
      reply = message.role === 'assistant' ? message : null;
      messages.push(message);
    }
    for (const message of messages) db.insertMessage(message);

    const firstPrompt = messages.find((m) => m.role === 'user')?.content;
    const title =
      session.title === 'New Chat' && existing.length === 0 && firstPrompt
        ? firstPrompt.replace(/\s+/g, ' ').slice(0, 56)
        : session.title;
    // A new conversation is kept only if it holds the whole chat; otherwise the next turn here
    // starts another one with the full transcript (terminal messages included)
    const adopt = !handoff.resumed && existing.length === 0 && session.backend === 'claude-code';
    db.updateSession(session.id, { title, ...(adopt ? { claudeSessionId: conversationId } : {}) });
    if (adopt) db.setMeta(`lastTurnBackend:${session.id}`, session.backend);
    const count = messages.length;
    return { imported: count, note: `Imported ${count} message${count === 1 ? '' : 's'} from the terminal.` };
  }
}
