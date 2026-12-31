import crypto from 'node:crypto';
import type { ApprovalMode, Session, SessionBackend } from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';

/** Which agent, model and effort a chat the app creates by itself uses. */
export interface ChatAgent {
  backend: SessionBackend;
  model?: string | null;
  effort?: Session['thinkingMode'] | null;
}

export function createAgentChat(
  db: LocalCodeDatabase,
  workspaceId: string,
  agent: ChatAgent,
  title: string,
  approvalMode: ApprovalMode
): Session {
  const model = agent.model?.trim() || null;
  const created = db.createSession({
    id: `sess_${crypto.randomUUID().slice(0, 10)}`,
    workspaceId,
    title: title.slice(0, 60),
    backend: agent.backend,
    approvalMode,
    modelId: agent.backend === 'lmstudio' ? model : null,
  });
  const modelField = {
    lmstudio: null,
    'claude-code': 'claudeModel',
    antigravity: 'antigravityModel',
    codex: 'codexModel',
  }[agent.backend];
  db.updateSession(created.id, {
    ...(modelField && model ? { [modelField]: model } : {}),
    ...(agent.effort ? { thinkingMode: agent.effort } : {}),
  });
  return created;
}
