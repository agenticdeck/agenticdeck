import type { PlanItem } from '../types/index.js';

/**
 * Turns the plan / to-do tool calls of each backend into AgenticDeck's shared `PlanItem[]`,
 * so the daemon can emit one `plan_updated` event whatever agent runs the chat.
 *
 * - Local loop: `update_plan` (handled in `tools/plan-git-tools.ts`).
 * - Claude Code: `TodoWrite` (whole list) or `TaskCreate` / `TaskUpdate` (one item at a time).
 * - Antigravity (`agy`): `update_steps` (whole list, statuses pending / in_progress / done).
 */

export function normalizePlanStatus(raw: unknown): PlanItem['status'] {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
  if (s === 'completed' || s === 'done' || s === 'complete' || s === 'finished') return 'completed';
  if (s === 'in_progress' || s === 'active' || s === 'running' || s === 'doing') return 'in_progress';
  if (s === 'blocked' || s === 'failed' || s === 'error') return 'blocked';
  return 'pending';
}

function pickTitle(item: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = item[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function listToPlan(raw: unknown, titleKeys: string[]): PlanItem[] | null {
  if (!Array.isArray(raw)) return null;
  const plan: PlanItem[] = [];
  raw.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const item = entry as Record<string, unknown>;
    const title = pickTitle(item, titleKeys);
    if (!title) return;
    const id = typeof item.id === 'string' && item.id ? item.id : String(idx + 1);
    plan.push({ id, title, status: normalizePlanStatus(item.status) });
  });
  return plan;
}

/** Claude Code `TodoWrite` input: `{ todos: [{ content, status, activeForm }] }`. */
export function planFromClaudeTodoWrite(input: Record<string, unknown>): PlanItem[] | null {
  return listToPlan(input.todos, ['content', 'subject', 'title', 'activeForm']);
}

/** Antigravity `update_steps` parameters: `{ steps: [{ title, status }] }`. */
export function planFromAgyUpdateSteps(params: Record<string, unknown>): PlanItem[] | null {
  return listToPlan(params.steps, ['title', 'content', 'description', 'name']);
}

export function isAgyPlanTool(name: string): boolean {
  return name === 'update_steps';
}

/**
 * Tracks Claude Code's plan across one turn. `TodoWrite` replaces the whole list;
 * `TaskCreate` adds an item whose real id ("Task #3 created") only arrives in its tool result;
 * `TaskUpdate` changes one item by `taskId` (status `deleted` removes it).
 * Each method returns the new plan when it changed, else null.
 */
export class ClaudePlanTracker {
  private plan: PlanItem[];

  constructor(initial: PlanItem[] = []) {
    this.plan = initial.map((p) => ({ ...p }));
  }

  current(): PlanItem[] {
    return this.plan.map((p) => ({ ...p }));
  }

  onToolUse(name: string, callId: string, input: Record<string, unknown>): PlanItem[] | null {
    if (name === 'TodoWrite') {
      const next = planFromClaudeTodoWrite(input);
      if (!next) return null;
      this.plan = next;
      return this.current();
    }
    if (name === 'TaskCreate') {
      const title = pickTitle(input, ['subject', 'title', 'content', 'description']);
      if (!title) return null;
      this.plan.push({ id: callId, title, status: normalizePlanStatus(input.status) });
      return this.current();
    }
    if (name === 'TaskUpdate') {
      const taskId = input.taskId ?? input.task_id ?? input.id;
      if (taskId === undefined || taskId === null) return null;
      const idx = this.plan.findIndex((p) => p.id === String(taskId));
      if (idx < 0) return null;
      if (input.status === 'deleted') {
        this.plan.splice(idx, 1);
        return this.current();
      }
      const item = { ...this.plan[idx]! };
      if (typeof input.status === 'string') item.status = normalizePlanStatus(input.status);
      const title = pickTitle(input, ['subject', 'title']);
      if (title) item.title = title;
      this.plan[idx] = item;
      return this.current();
    }
    return null;
  }

  /** Maps a `TaskCreate` call id to the task number found in its result text. */
  onToolResult(callId: string, content: string): PlanItem[] | null {
    const idx = this.plan.findIndex((p) => p.id === callId);
    if (idx < 0) return null;
    const m = /#\s*(\d+)/.exec(content) ?? /\b(?:task|id)\s*[:=]?\s*(\d+)/i.exec(content);
    if (!m) return null;
    this.plan[idx] = { ...this.plan[idx]!, id: m[1]! };
    return this.current();
  }
}
