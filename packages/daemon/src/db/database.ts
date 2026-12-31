import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import {
  DEFAULT_SETTINGS,
  normalizeProjectPlanSettings,
  normalizeVoiceLanguage,
  getLocalCodeHome,
  type ApprovedPlanCommand,
  type CodeIndexStore,
  normalizePromptSettings,
  normalizeRulesetSettings,
  type ThinkingMode,
  type ApprovalMode,
  type AuditEvent,
  type AuditEventType,
  type CliAuthProvider,
  type AppSettings,
  type CodexExecTurn,
  type CheckpointInfo,
  type McpServerConfig,
  type MessageAttachment,
  type MessageImage,
  type NeedsYouItem,
  type NeedsYouKind,
  type NeedsYouStatus,
  type PermissionRule,
  type PhaseReviewRun,
  type PhaseReviewStatus,
  type PlanItem,
  type PlanUpdateProposalStatus,
  type ProjectPlanRun,
  type ProjectPlanSettings,
  type ProjectPlanUpdateProposal,
  type Session,
  type SessionBackend,
  type StoredMessage,
  type TerminalHandoff,
  type TurnFailure,
  type TurnFailureDetails,
  type TurnUsage,
  type TurnUsageRecord,
  type SandboxMode,
  type Workspace,
  type WorkspaceSecuritySettings,
} from '@local-code/core';
import { MAX_RUN_SAMPLES, runSamplesFromChains, type RunSample } from '../runtime/run-samples.js';
import {
  generateVapidKeys,
  normalizePushConfig,
  type PushNotificationsConfig,
  type VapidKeys,
  type WebPushSubscriptionKeys,
  type WebPushSubscriptionRecord,
} from '../runtime/push-notifications.js';

const THINKING_MODES: ThinkingMode[] = ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'];
const SANDBOX_MODES: SandboxMode[] = ['off', 'bwrap', 'container'];
const WORKSPACE_SELECT_COLS =
  'id, name, path, created_at, last_opened_at, auto_push, work_branch, display_name, sort_order, trusted, allow_autonomous_auto_all, baseline_safety_enabled, sandbox_mode, sandbox_allow_network, sandbox_container_image, sandbox_extra_read_only_paths';

function sanitizeSandboxMode(value: unknown): SandboxMode {
  return SANDBOX_MODES.includes(value as SandboxMode) ? (value as SandboxMode) : 'off';
}

function sanitizeExtraReadOnlyPaths(value: unknown): string[] {
  let list: unknown = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function loadNodeSqlite(): typeof import('node:sqlite') {
  if (typeof require === 'function') {
    return require('node:sqlite') as typeof import('node:sqlite');
  }
  return createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
}

const { DatabaseSync } = loadNodeSqlite();

function stringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Returns true when an MCP server's transport, stdio command, or stdio arguments changed.
 * Changing any of these resets `runsOutsideSandbox` back to false.
 */
export function mcpLaunchCommandChanged(prev: McpServerConfig, next: McpServerConfig): boolean {
  if (prev.transport !== next.transport) return true;
  if (next.transport !== 'stdio') return false;
  if ((prev.command ?? '').trim() !== (next.command ?? '').trim()) return true;
  return !stringArraysEqual(prev.args, next.args);
}

/**
 * Normalizes a persisted `McpServerConfig`:
 * - `runsOutsideSandbox` defaults to false and is always false for HTTP servers.
 * - Changing a stdio server's command or args resets `runsOutsideSandbox` to false.
 */
export function normalizeMcpServerConfig(
  incoming: McpServerConfig,
  prev?: McpServerConfig
): McpServerConfig {
  const transport = incoming.transport === 'http' ? 'http' : 'stdio';
  const normalized: McpServerConfig = {
    ...incoming,
    transport,
    ...(transport === 'stdio'
      ? {
          command: incoming.command?.trim() ?? '',
          args: Array.isArray(incoming.args) ? incoming.args.map(String) : [],
        }
      : {
          url: incoming.url?.trim() ?? '',
        }),
    enabled: incoming.enabled !== false,
    runsOutsideSandbox: false,
  };
  if (transport === 'stdio') {
    const commandChanged = prev ? mcpLaunchCommandChanged(prev, normalized) : false;
    normalized.runsOutsideSandbox = commandChanged ? false : Boolean(incoming.runsOutsideSandbox);
  }
  return normalized;
}

/** Links a chat to the plan it drafts (`draft`) or the phase it writes the job list for (`jobs`). */
export interface ProjectPlanChat {
  sessionId: string;
  workspaceId: string;
  kind: 'draft' | 'jobs';
  /** Null for a draft that was not saved yet. */
  slug: string | null;
  phaseId: string | null;
  createdAt: number;
}

/** Tracks an active throwaway tester worktree so crash/restart recovery always cleans it up. */
export interface ProjectPlanTesterRun {
  id: string;
  workspaceId: string;
  reviewId: string;
  worktreePath: string;
  tempDataDir: string;
  branchName: string;
  createdAt: number;
}

export class LocalCodeDatabase {
  private readonly db: NodeDatabaseSync;

  constructor(dbPath?: string) {
    const resolvedPath =
      dbPath ?? path.join(getLocalCodeHome(), 'state.db');

    if (resolvedPath !== ':memory:') {
      fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    }

    this.db = new DatabaseSync(resolvedPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_opened_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        model_id TEXT,
        approval_mode TEXT NOT NULL DEFAULT 'ask',
        plan_json TEXT NOT NULL DEFAULT '[]',
        compacted_summary TEXT,
        worktree_path TEXT,
        worktree_branch TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        thinking TEXT,
        tool_calls_json TEXT,
        tool_call_id TEXT,
        tool_name TEXT,
        is_error INTEGER NOT NULL DEFAULT 0,
        diff TEXT,
        file_path TEXT,
        compacted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session_created
        ON messages(session_id, created_at);

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        ref TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_checkpoints_session_created
        ON checkpoints(session_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS turn_usage (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL,
        estimated INTEGER NOT NULL DEFAULT 0,
        prompt_tps REAL,
        output_tps REAL,
        draft_acceptance REAL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, turn_id)
      );

      -- Failed turns, shown under their prompt. A turn has a 'running' row while it runs, so one
      -- cut off by a crash is found at the next start; it is removed when the turn ends well.
      CREATE TABLE IF NOT EXISTS turn_failures (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        state TEXT NOT NULL,
        error TEXT NOT NULL DEFAULT '',
        details_json TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, turn_id)
      );

      -- Chats whose CLI conversation is open in a terminal; mark = where its history ended then
      CREATE TABLE IF NOT EXISTS terminal_handoffs (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        conversation_id TEXT,
        mark INTEGER,
        handoff_json TEXT NOT NULL
      );

      -- Job chains: one row per chain, its jobs and their states in chain_json (Job chains)
      CREATE TABLE IF NOT EXISTS job_chains (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        chain_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_job_chains_workspace
        ON job_chains(workspace_id, created_at);

      -- Chats that draft a plan or write a phase's job list (docs/PLANS.md). slug is NULL until the plan is saved
      CREATE TABLE IF NOT EXISTS project_plan_chats (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        slug TEXT,
        phase_id TEXT,
        created_at INTEGER NOT NULL
      );

      -- Approved auto check commands per workspace+plan, keyed by exact SHA-256 hash of command text
      CREATE TABLE IF NOT EXISTS project_plan_approved_commands (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        command_hash TEXT NOT NULL,
        command_text TEXT NOT NULL,
        approved_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, slug, command_hash)
      );

      -- Per-plan review settings (tester toggle, Needs You threshold)
      CREATE TABLE IF NOT EXISTS project_plan_settings (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        settings_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, slug)
      );

      -- Phase 17 automatic phase review runs, stored as one JSON document per run
      CREATE TABLE IF NOT EXISTS project_plan_reviews (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        phase_id TEXT NOT NULL,
        trigger_chain_id TEXT NOT NULL,
        status TEXT NOT NULL,
        review_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_project_plan_reviews_plan
        ON project_plan_reviews(workspace_id, slug, phase_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_project_plan_reviews_trigger
        ON project_plan_reviews(trigger_chain_id);
      CREATE INDEX IF NOT EXISTS idx_project_plan_reviews_status
        ON project_plan_reviews(status);

      -- Active throwaway tester worktrees tracked for crash/restart cleanup
      CREATE TABLE IF NOT EXISTS project_plan_tester_runs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        review_id TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        temp_data_dir TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_project_plan_tester_runs_workspace
        ON project_plan_tester_runs(workspace_id, created_at);

      -- "Needs you" items (you checks, unverified review checks, stopped reviews)
      CREATE TABLE IF NOT EXISTS project_plan_needs_you (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        phase_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        check_id TEXT,
        review_id TEXT,
        title TEXT NOT NULL,
        steps TEXT NOT NULL,
        blocking INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        note TEXT,
        fix_chain_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_project_plan_needs_you_plan
        ON project_plan_needs_you(workspace_id, slug, phase_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_project_plan_needs_you_status
        ON project_plan_needs_you(workspace_id, status);

      -- Phase 18 hands-off plan runs, stored as one JSON document per run
      CREATE TABLE IF NOT EXISTS project_plan_runs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        status TEXT NOT NULL,
        run_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_project_plan_runs_plan
        ON project_plan_runs(workspace_id, slug, status);

      -- Phase 18 between-phases plan update proposals, stored as one JSON document per proposal
      CREATE TABLE IF NOT EXISTS project_plan_proposals (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        status TEXT NOT NULL,
        proposal_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_project_plan_proposals_plan
        ON project_plan_proposals(workspace_id, slug, status);

      -- Run samples: how long each turn / chain job took and the quota it used (Forecast)
      CREATE TABLE IF NOT EXISTS run_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_key TEXT NOT NULL UNIQUE,
        backend TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        thinking_mode TEXT NOT NULL DEFAULT 'default',
        started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        waited_ms INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL,
        quota_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE INDEX IF NOT EXISTS idx_run_samples_ended
        ON run_samples(ended_at);

      -- Schedules: one row per schedule, stored whole in schedule_json
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        schedule_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      -- Append-only local audit log (no FK cascade so events survive chat/chain deletion)
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        workspace_id TEXT,
        session_id TEXT,
        chain_id TEXT,
        turn_id TEXT,
        event_type TEXT NOT NULL,
        actor TEXT NOT NULL,
        details_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_events_session
        ON audit_events(session_id, ts);
      CREATE INDEX IF NOT EXISTS idx_audit_events_chain
        ON audit_events(chain_id, ts);
      CREATE INDEX IF NOT EXISTS idx_audit_events_ts
        ON audit_events(ts);

      CREATE TRIGGER IF NOT EXISTS audit_events_no_update BEFORE UPDATE ON audit_events
        BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_events_no_delete BEFORE DELETE ON audit_events
        BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
    `);

    // Idempotent column migrations for existing databases
    const cols = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has('worktree_path')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN worktree_path TEXT;');
    }
    if (!colNames.has('worktree_branch')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN worktree_branch TEXT;');
    }
    if (!colNames.has('backend')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN backend TEXT NOT NULL DEFAULT 'lmstudio';");
    }
    if (!colNames.has('enabled_mcp_json')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN enabled_mcp_json TEXT NOT NULL DEFAULT '[]';");
    }
    if (!colNames.has('claude_session_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN claude_session_id TEXT;');
    }
    if (!colNames.has('antigravity_conversation_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN antigravity_conversation_id TEXT;');
    }
    if (!colNames.has('claude_model')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN claude_model TEXT;');
    }
    if (!colNames.has('antigravity_model')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN antigravity_model TEXT;');
    }
    if (!colNames.has('codex_thread_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN codex_thread_id TEXT;');
    }
    if (!colNames.has('codex_model')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN codex_model TEXT;');
    }
    // The Gemini CLI backend was removed: its chats, chains, schedules and auto-review move to
    // Antigravity (the chat continues from its transcript). The gemini_* columns stay, unused.
    this.db.exec("UPDATE sessions SET backend = 'antigravity' WHERE backend = 'gemini'");
    for (const [table, column] of [
      ['job_chains', 'chain_json'],
      ['schedules', 'schedule_json'],
      ['settings', 'value_json'],
    ] as const) {
      this.db.exec(
        `UPDATE ${table} SET ${column} = replace(${column}, '"backend":"gemini"', '"backend":"antigravity"')`
      );
    }
    if (!colNames.has('system_prompt_preset_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN system_prompt_preset_id TEXT;');
    }
    if (!colNames.has('system_prompt_override')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN system_prompt_override TEXT;');
    }
    if (!colNames.has('thinking_mode')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN thinking_mode TEXT NOT NULL DEFAULT 'default';");
    }
    if (!colNames.has('include_project_instructions')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN include_project_instructions INTEGER NOT NULL DEFAULT 1;');
    }
    // Chat sync: last-synced state per chat (sync_hash = remote manifest hash, sync_local_hash =
    // this machine's export hash at that moment), where an imported chat came from, recap choice
    for (const [col, type] of [
      ['sync_hash', 'TEXT'],
      ['sync_local_hash', 'TEXT'],
      ['synced_at', 'INTEGER'],
      ['origin_machine', 'TEXT'],
      ['chat_sync_full_history', 'INTEGER NOT NULL DEFAULT 0'],
      // Plan first switch and whether a plan was proposed since it was turned on (per machine)
      ['plan_first', 'INTEGER NOT NULL DEFAULT 0'],
      ['plan_proposed', 'INTEGER NOT NULL DEFAULT 0'],
      ['deleted_at', 'INTEGER'],
    ] as const) {
      if (!colNames.has(col)) this.db.exec(`ALTER TABLE sessions ADD COLUMN ${col} ${type};`);
    }
    const usageCols = new Set(
      (this.db.prepare('PRAGMA table_info(turn_usage)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    for (const col of ['prompt_tps', 'output_tps', 'draft_acceptance']) {
      if (!usageCols.has(col)) this.db.exec(`ALTER TABLE turn_usage ADD COLUMN ${col} REAL;`);
    }
    if (!colNames.has('sort_order')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;');
      // Keep the order the sidebar showed until now (most recently updated chat first, per workspace)
      const wsRows = this.db
        .prepare('SELECT DISTINCT workspace_id FROM sessions')
        .all() as Array<{ workspace_id: string }>;
      for (const { workspace_id } of wsRows) {
        const rows = this.db
          .prepare('SELECT id FROM sessions WHERE workspace_id = ? ORDER BY updated_at DESC')
          .all(workspace_id) as Array<{ id: string }>;
        this.reorderSessions(rows.map((r) => r.id));
      }
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_sync_deletions (
        session_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        deleted_at INTEGER NOT NULL,
        sync_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_sync_repo_keys (
        workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
        repo_key TEXT,
        checked_at INTEGER NOT NULL
      );
    `);

    // Search by meaning: indexed files and their chunk vectors, keyed by folder (workspace or worktree)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS code_index_roots (
        root TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        indexed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS code_index_files (
        root TEXT NOT NULL,
        path TEXT NOT NULL,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        hash TEXT NOT NULL,
        model TEXT NOT NULL,
        PRIMARY KEY (root, path)
      );
      CREATE INDEX IF NOT EXISTS code_index_files_hash ON code_index_files(hash, model);
      CREATE TABLE IF NOT EXISTS code_index_chunks (
        root TEXT NOT NULL,
        path TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        vector BLOB NOT NULL,
        FOREIGN KEY (root, path) REFERENCES code_index_files(root, path) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS code_index_chunks_file ON code_index_chunks(root, path);
    `);

    const wsCols = new Set(
      (this.db.prepare('PRAGMA table_info(workspaces)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!wsCols.has('auto_push')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN auto_push INTEGER NOT NULL DEFAULT 0;');
    }
    if (!wsCols.has('work_branch')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN work_branch TEXT;');
    }
    if (!wsCols.has('display_name')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN display_name TEXT;');
    }
    if (!wsCols.has('permission_rules_json')) {
      this.db.exec("ALTER TABLE workspaces ADD COLUMN permission_rules_json TEXT NOT NULL DEFAULT '[]';");
    }
    if (!wsCols.has('trusted_hooks_hash')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN trusted_hooks_hash TEXT;');
    }
    if (!wsCols.has('check_command')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN check_command TEXT;');
    }
    if (!wsCols.has('code_search')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN code_search INTEGER NOT NULL DEFAULT 0;');
    }
    if (!wsCols.has('sort_order')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;');
      // Keep the order the sidebar showed until now (most recent chat first)
      const rows = this.db
        .prepare(
          `SELECT id FROM workspaces ORDER BY COALESCE(
             (SELECT MAX(updated_at) FROM sessions WHERE workspace_id = workspaces.id AND deleted_at IS NULL), last_opened_at) DESC`
        )
        .all() as Array<{ id: string }>;
      this.reorderWorkspaces(rows.map((r) => r.id));
    }
    if (!wsCols.has('trusted')) {
      // Existing workspaces default to trusted=1 on migration for backward compatibility;
      // newly created/opened workspaces explicitly insert trusted=0.
      this.db.exec('ALTER TABLE workspaces ADD COLUMN trusted INTEGER NOT NULL DEFAULT 1;');
    }
    if (!wsCols.has('allow_autonomous_auto_all')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN allow_autonomous_auto_all INTEGER NOT NULL DEFAULT 0;');
    }
    if (!wsCols.has('baseline_safety_enabled')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN baseline_safety_enabled INTEGER NOT NULL DEFAULT 1;');
    }
    if (!wsCols.has('sandbox_mode')) {
      this.db.exec("ALTER TABLE workspaces ADD COLUMN sandbox_mode TEXT NOT NULL DEFAULT 'off';");
    }
    if (!wsCols.has('sandbox_allow_network')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN sandbox_allow_network INTEGER NOT NULL DEFAULT 0;');
    }
    if (!wsCols.has('sandbox_container_image')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN sandbox_container_image TEXT;');
    }
    if (!wsCols.has('sandbox_extra_read_only_paths')) {
      this.db.exec("ALTER TABLE workspaces ADD COLUMN sandbox_extra_read_only_paths TEXT NOT NULL DEFAULT '[]';");
    }

    const msgCols = this.db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>;
    const msgColNames = new Set(msgCols.map((c) => c.name));
    if (!msgColNames.has('images_json')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN images_json TEXT;');
    }
    if (!msgColNames.has('attachments_json')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN attachments_json TEXT;');
    }
    if (!msgColNames.has('subagent_json')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN subagent_json TEXT;');
    }

    this.backfillRunSamples();
  }

  // ---- Settings ----

  getSettings(): AppSettings {
    const rows = this.db
      .prepare('SELECT key, value_json FROM settings')
      .all() as Array<{ key: string; value_json: string }>;

    const result: AppSettings = {
      ...DEFAULT_SETTINGS,
      lmStudioUrl: process.env.LOCAL_CODE_LM_STUDIO_URL || DEFAULT_SETTINGS.lmStudioUrl,
      githubClientId: process.env.LOCAL_CODE_GITHUB_CLIENT_ID || DEFAULT_SETTINGS.githubClientId,
    };

    for (const row of rows) {
      try {
        const val = JSON.parse(row.value_json);
        if (row.key in result) {
          (result as unknown as Record<string, unknown>)[row.key] = val;
        }
      } catch {
        // Ignore malformed setting row
      }
    }
    if (typeof result.chatSyncMachineName !== 'string' || !result.chatSyncMachineName.trim()) {
      result.chatSyncMachineName = os.hostname() || 'this computer';
    }
    result.chatSyncMachineName = result.chatSyncMachineName.trim().slice(0, 80);
    const voiceDevice = result.voiceDevice;
    result.voiceLanguage = normalizeVoiceLanguage(result.voiceLanguage);
    result.voiceDevice = voiceDevice === 'gpu' || voiceDevice === 'cpu' ? voiceDevice : 'auto';
    result.kvCacheQuant =
      result.kvCacheQuant === 'f16' || result.kvCacheQuant === 'q8_0' ? result.kvCacheQuant : 'auto';
    result.memoryAutoCapture = Boolean(result.memoryAutoCapture);
    result.mcpServers = Array.isArray(result.mcpServers)
      ? result.mcpServers.map((s) => normalizeMcpServerConfig(s))
      : [];
    return normalizeRulesetSettings(normalizePromptSettings(result));
  }

  /** Internal app state kept in the settings table under keys that aren't user settings. */
  getMeta<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(`meta:${key}`) as
      | { value_json: string }
      | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setMeta(key: string, value: unknown): void {
    this.db
      .prepare(
        'INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json'
      )
      .run(`meta:${key}`, JSON.stringify(value));
  }

  deleteMeta(key: string): void {
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(`meta:${key}`);
  }

  getMcpSchemaHash(serverId: string): string | null {
    return this.getMeta<string>(`mcpSchemaHash:${serverId}`);
  }

  setMcpSchemaHash(serverId: string, hash: string): void {
    this.setMeta(`mcpSchemaHash:${serverId}`, hash);
  }

  deleteMcpSchemaHash(serverId: string): void {
    this.deleteMeta(`mcpSchemaHash:${serverId}`);
  }

  // ---- Worktree setup trust (per workspace id, survives folder moves) ----

  getWorktreeSetupTrustHash(workspaceId: string): string | null {
    return this.getMeta<string>(`worktreeSetupTrust:${workspaceId}`);
  }

  setWorktreeSetupTrustHash(workspaceId: string, hash: string | null): void {
    if (hash) {
      this.setMeta(`worktreeSetupTrust:${workspaceId}`, hash);
    } else {
      this.deleteMeta(`worktreeSetupTrust:${workspaceId}`);
    }
  }

  // ---- Phone remote push notifications (opt-in ntfy + local VAPID Web Push) ----

  getPushNotificationsConfig(): PushNotificationsConfig {
    return normalizePushConfig(this.getMeta('pushNotificationsConfig'));
  }

  setPushNotificationsConfig(patch: Partial<PushNotificationsConfig>): PushNotificationsConfig {
    const prev = this.getPushNotificationsConfig();
    const definedPatch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) definedPatch[k] = v;
    }
    const merged: Record<string, unknown> = { ...prev, ...definedPatch };
    if (patch.ntfyToken === '' || (patch.ntfyToken as unknown) === null) {
      delete merged.ntfyToken;
    }
    const normalized = normalizePushConfig(merged);
    this.setMeta('pushNotificationsConfig', normalized);
    return normalized;
  }

  getVapidKeys(): VapidKeys {
    const existing = this.getMeta<VapidKeys>('vapidKeys');
    if (
      existing &&
      typeof existing.publicKey === 'string' &&
      existing.publicKey.length > 0 &&
      typeof existing.privateKey === 'string' &&
      existing.privateKey.length > 0
    ) {
      return existing;
    }
    const generated = generateVapidKeys();
    this.setMeta('vapidKeys', generated);
    return generated;
  }

  listWebPushSubscriptions(): WebPushSubscriptionRecord[] {
    const raw = this.getMeta<WebPushSubscriptionRecord[]>('webPushSubscriptions');
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (s) =>
        s &&
        typeof s.id === 'string' &&
        typeof s.endpoint === 'string' &&
        s.keys &&
        typeof s.keys.p256dh === 'string' &&
        typeof s.keys.auth === 'string'
    );
  }

  upsertWebPushSubscription(input: {
    endpoint: string;
    keys: WebPushSubscriptionKeys;
    userAgent?: string;
  }): WebPushSubscriptionRecord {
    const list = this.listWebPushSubscriptions();
    const existing = list.find((s) => s.endpoint === input.endpoint);
    const record: WebPushSubscriptionRecord = {
      id: existing?.id ?? `wps_${crypto.randomUUID().slice(0, 10)}`,
      endpoint: input.endpoint,
      keys: { p256dh: input.keys.p256dh, auth: input.keys.auth },
      ...(input.userAgent ? { userAgent: input.userAgent.slice(0, 200) } : {}),
      createdAt: existing?.createdAt ?? Date.now(),
    };
    const next = [...list.filter((s) => s.endpoint !== input.endpoint), record].slice(-50);
    this.setMeta('webPushSubscriptions', next);
    return record;
  }

  removeWebPushSubscription(idOrEndpoint: string): boolean {
    if (!idOrEndpoint) return false;
    const list = this.listWebPushSubscriptions();
    const next = list.filter((s) => s.id !== idOrEndpoint && s.endpoint !== idOrEndpoint);
    if (next.length === list.length) return false;
    this.setMeta('webPushSubscriptions', next);
    return true;
  }

  /** Every stored value whose key starts with `prefix`. */
  listMeta<T>(prefix: string): T[] {
    const start = `meta:${prefix}`;
    const rows = this.db
      .prepare('SELECT value_json FROM settings WHERE substr(key, 1, ?) = ?')
      .all(start.length, start) as Array<{ value_json: string }>;
    return rows.flatMap((r) => {
      try {
        return [JSON.parse(r.value_json) as T];
      } catch {
        return [];
      }
    });
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    let effectivePatch = patch;
    if (patch.mcpServers !== undefined) {
      const prevById = new Map((this.getSettings().mcpServers ?? []).map((s) => [s.id, s]));
      effectivePatch = {
        ...patch,
        mcpServers: patch.mcpServers.map((s) => normalizeMcpServerConfig(s, prevById.get(s.id))),
      };
    }
    const stmt = this.db.prepare(
      'INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json'
    );
    for (const [k, v] of Object.entries(effectivePatch)) {
      if (v !== undefined) {
        stmt.run(k, JSON.stringify(v));
      }
    }
    return this.getSettings();
  }

  // ---- Workspaces ----

  listWorkspaces(): Workspace[] {
    const rows = this.db
      .prepare(`SELECT ${WORKSPACE_SELECT_COLS} FROM workspaces ORDER BY last_opened_at DESC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkspace(r));
  }

  getWorkspace(id: string): Workspace | null {
    const row = this.db
      .prepare(`SELECT ${WORKSPACE_SELECT_COLS} FROM workspaces WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapWorkspace(row) : null;
  }

  createOrOpenWorkspace(workspacePath: string, customName?: string): Workspace {
    const absPath = path.resolve(workspacePath);
    const now = Date.now();
    const existing = this.db
      .prepare(`SELECT ${WORKSPACE_SELECT_COLS} FROM workspaces WHERE path = ?`)
      .get(absPath) as Record<string, unknown> | undefined;

    if (existing) {
      this.db.prepare('UPDATE workspaces SET last_opened_at = ? WHERE id = ?').run(now, String(existing.id));
      return { ...this.mapWorkspace(existing), lastOpenedAt: now };
    }

    const id = `ws_${crypto.randomUUID().slice(0, 10)}`;
    const name = (customName && customName.trim()) || path.basename(absPath) || absPath;
    this.db
      .prepare(
        // New groups go to the top of the sidebar and start untrusted (trusted = 0) until explicitly trusted
        `INSERT INTO workspaces (id, name, path, created_at, last_opened_at, sort_order, trusted)
         VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MIN(sort_order), 1) - 1 FROM workspaces), 0)`
      )
      .run(id, name, absPath, now, now);

    return this.getWorkspace(id)!;
  }

  getWorkspaceSecurity(workspaceId: string): WorkspaceSecuritySettings | null {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) return null;
    return {
      trusted: ws.trusted === true,
      allowAutonomousAutoAll: ws.allowAutonomousAutoAll === true,
      baselineSafetyEnabled: ws.baselineSafetyEnabled !== false,
      sandboxMode: ws.sandboxMode ?? 'off',
      sandboxAllowNetwork: ws.sandboxAllowNetwork === true,
      sandboxContainerImage: ws.sandboxContainerImage ?? null,
      sandboxExtraReadOnlyPaths: ws.sandboxExtraReadOnlyPaths ?? [],
    };
  }

  updateWorkspaceSecurity(id: string, patch: Partial<WorkspaceSecuritySettings>): Workspace | null {
    const current = this.getWorkspace(id);
    if (!current) return null;
    const trusted = patch.trusted !== undefined ? Boolean(patch.trusted) : Boolean(current.trusted);
    const allowAutonomousAutoAll =
      patch.allowAutonomousAutoAll !== undefined
        ? Boolean(patch.allowAutonomousAutoAll)
        : Boolean(current.allowAutonomousAutoAll);
    const baselineSafetyEnabled =
      patch.baselineSafetyEnabled !== undefined
        ? Boolean(patch.baselineSafetyEnabled)
        : current.baselineSafetyEnabled !== false;
    const sandboxMode =
      patch.sandboxMode !== undefined ? sanitizeSandboxMode(patch.sandboxMode) : (current.sandboxMode ?? 'off');
    const sandboxAllowNetwork =
      patch.sandboxAllowNetwork !== undefined
        ? Boolean(patch.sandboxAllowNetwork)
        : Boolean(current.sandboxAllowNetwork);
    const sandboxContainerImage =
      patch.sandboxContainerImage !== undefined
        ? patch.sandboxContainerImage?.trim() || null
        : (current.sandboxContainerImage ?? null);
    const sandboxExtraReadOnlyPaths =
      patch.sandboxExtraReadOnlyPaths !== undefined
        ? sanitizeExtraReadOnlyPaths(patch.sandboxExtraReadOnlyPaths)
        : (current.sandboxExtraReadOnlyPaths ?? []);

    this.db
      .prepare(
        `UPDATE workspaces
         SET trusted = ?, allow_autonomous_auto_all = ?, baseline_safety_enabled = ?,
             sandbox_mode = ?, sandbox_allow_network = ?, sandbox_container_image = ?,
             sandbox_extra_read_only_paths = ?
         WHERE id = ?`
      )
      .run(
        trusted ? 1 : 0,
        allowAutonomousAutoAll ? 1 : 0,
        baselineSafetyEnabled ? 1 : 0,
        sandboxMode,
        sandboxAllowNetwork ? 1 : 0,
        sandboxContainerImage,
        JSON.stringify(sandboxExtraReadOnlyPaths),
        id
      );

    return {
      ...current,
      trusted,
      allowAutonomousAutoAll,
      baselineSafetyEnabled,
      sandboxMode,
      sandboxAllowNetwork,
      sandboxContainerImage,
      sandboxExtraReadOnlyPaths,
    };
  }

  /** Workspace allow / deny permission rules (see core `permissions/permission-rules.ts`). */
  getTrustedHooksHash(workspaceId: string): string | null {
    const row = this.db.prepare('SELECT trusted_hooks_hash FROM workspaces WHERE id = ?').get(workspaceId) as
      | { trusted_hooks_hash?: string | null }
      | undefined;
    return row?.trusted_hooks_hash ? String(row.trusted_hooks_hash) : null;
  }

  setTrustedHooksHash(workspaceId: string, hash: string | null): void {
    this.db.prepare('UPDATE workspaces SET trusted_hooks_hash = ? WHERE id = ?').run(hash, workspaceId);
  }

  getPermissionRules(workspaceId: string): PermissionRule[] {
    const row = this.db.prepare('SELECT permission_rules_json FROM workspaces WHERE id = ?').get(workspaceId) as
      | { permission_rules_json?: string }
      | undefined;
    if (!row?.permission_rules_json) return [];
    try {
      return JSON.parse(String(row.permission_rules_json)) as PermissionRule[];
    } catch {
      return [];
    }
  }

  setPermissionRules(workspaceId: string, rules: PermissionRule[]): void {
    this.db.prepare('UPDATE workspaces SET permission_rules_json = ? WHERE id = ?').run(JSON.stringify(rules), workspaceId);
  }

  /** Command the local model's `diagnostics` tool runs in this folder (null = none). */
  getCheckCommand(workspaceId: string): string | null {
    const row = this.db.prepare('SELECT check_command FROM workspaces WHERE id = ?').get(workspaceId) as
      | { check_command?: string | null }
      | undefined;
    return row?.check_command ? String(row.check_command) : null;
  }

  setCheckCommand(workspaceId: string, command: string | null): void {
    this.db.prepare('UPDATE workspaces SET check_command = ? WHERE id = ?').run(command?.trim() || null, workspaceId);
  }

  /** Sets the sidebar group name; null goes back to the repo/folder name. */
  renameWorkspace(id: string, displayName: string | null): Workspace | null {
    this.db.prepare('UPDATE workspaces SET display_name = ? WHERE id = ?').run(displayName?.trim() || null, id);
    return this.getWorkspace(id);
  }

  /** Stores the sidebar group order, first id on top. */
  reorderWorkspaces(ids: string[]): void {
    const stmt = this.db.prepare('UPDATE workspaces SET sort_order = ? WHERE id = ?');
    ids.forEach((id, i) => stmt.run(i, id));
  }

  /**
   * Points a workspace at another folder in one transaction (workspace relocate): the folder path,
   * moved worktree chat paths, and CLI conversations dropped for chats whose folder changed (their
   * next turn replays AgenticDeck's transcript). Chats, display name, sort order and rules stay.
   */
  relocateWorkspace(
    id: string,
    newPath: string,
    changes: { worktreePaths?: Array<{ sessionId: string; path: string }>; detachCliSessionIds?: string[] } = {}
  ): Workspace | null {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE workspaces SET path = ? WHERE id = ?').run(path.resolve(newPath), id);
      const wt = this.db.prepare('UPDATE sessions SET worktree_path = ? WHERE id = ? AND workspace_id = ?');
      for (const w of changes.worktreePaths ?? []) wt.run(w.path, w.sessionId, id);
      const detach = this.db.prepare(
        'UPDATE sessions SET claude_session_id = NULL, antigravity_conversation_id = NULL, codex_thread_id = NULL WHERE id = ? AND workspace_id = ?'
      );
      for (const sid of changes.detachCliSessionIds ?? []) detach.run(sid, id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getWorkspace(id);
  }

  /** Workspace that already uses this folder (case-insensitive on Windows). */
  findWorkspaceByPath(folder: string): Workspace | null {
    const abs = path.resolve(folder);
    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    return this.listWorkspaces().find((w) => norm(path.resolve(w.path)) === norm(abs)) ?? null;
  }

  // ---- Search by meaning ----

  getCodeSearchEnabled(workspaceId: string): boolean {
    const row = this.db.prepare('SELECT code_search FROM workspaces WHERE id = ?').get(workspaceId) as
      | { code_search?: number }
      | undefined;
    return Number(row?.code_search ?? 0) === 1;
  }

  setCodeSearchEnabled(workspaceId: string, enabled: boolean): void {
    this.db.prepare('UPDATE workspaces SET code_search = ? WHERE id = ?').run(enabled ? 1 : 0, workspaceId);
  }

  private transaction(run: () => void): void {
    this.db.exec('BEGIN');
    try {
      run();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Vector store of one workspace (its folder and worktrees). */
  codeIndexStore(workspaceId: string): CodeIndexStore {
    const toBlob = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    // Copied so the bytes are aligned for Float32Array
    const toChunk = (r: Record<string, unknown>) => ({
      startLine: Number(r.start_line),
      endLine: Number(r.end_line),
      vector: new Float32Array(new Uint8Array(r.vector as Uint8Array).buffer),
    });
    return {
      files: (root) => {
        const rows = this.db
          .prepare('SELECT path, mtime_ms, size, hash, model FROM code_index_files WHERE root = ?')
          .all(root) as Array<Record<string, unknown>>;
        return new Map(
          rows.map((r) => [
            String(r.path),
            { mtimeMs: Number(r.mtime_ms), size: Number(r.size), hash: String(r.hash), model: String(r.model) },
          ])
        );
      },
      putFile: (root, filePath, file, chunks) =>
        this.transaction(() => {
          // Deleting the row drops its old chunks (cascade)
          this.db.prepare('DELETE FROM code_index_files WHERE root = ? AND path = ?').run(root, filePath);
          this.db
            .prepare(
              'INSERT INTO code_index_files (root, path, workspace_id, mtime_ms, size, hash, model) VALUES (?, ?, ?, ?, ?, ?, ?)'
            )
            .run(root, filePath, workspaceId, file.mtimeMs, file.size, file.hash, file.model);
          const insert = this.db.prepare(
            'INSERT INTO code_index_chunks (root, path, start_line, end_line, vector) VALUES (?, ?, ?, ?, ?)'
          );
          for (const c of chunks) insert.run(root, filePath, c.startLine, c.endLine, toBlob(c.vector));
        }),
      touchFile: (root, filePath, mtimeMs, size) => {
        this.db
          .prepare('UPDATE code_index_files SET mtime_ms = ?, size = ? WHERE root = ? AND path = ?')
          .run(mtimeMs, size, root, filePath);
      },
      deleteFiles: (root, paths) =>
        this.transaction(() => {
          const remove = this.db.prepare('DELETE FROM code_index_files WHERE root = ? AND path = ?');
          for (const p of paths) remove.run(root, p);
        }),
      findByHash: (hash, model) => {
        const file = this.db
          .prepare('SELECT root, path FROM code_index_files WHERE hash = ? AND model = ? LIMIT 1')
          .get(hash, model) as { root: string; path: string } | undefined;
        if (!file) return null;
        const rows = this.db
          .prepare('SELECT start_line, end_line, vector FROM code_index_chunks WHERE root = ? AND path = ?')
          .all(file.root, file.path) as Array<Record<string, unknown>>;
        return rows.map(toChunk);
      },
      chunks: (root, model) => {
        const rows = this.db
          .prepare(
            `SELECT c.path, c.start_line, c.end_line, c.vector FROM code_index_chunks c
             JOIN code_index_files f ON f.root = c.root AND f.path = c.path
             WHERE c.root = ? AND f.model = ?`
          )
          .all(root, model) as Array<Record<string, unknown>>;
        return rows.map((r) => ({ path: String(r.path), ...toChunk(r) }));
      },
    };
  }

  /** When the folder's index was last completed with this model (null: not ready). */
  getCodeIndexedAt(root: string, model: string): number | null {
    const row = this.db
      .prepare('SELECT indexed_at FROM code_index_roots WHERE root = ? AND model = ?')
      .get(root, model) as { indexed_at?: number } | undefined;
    return row ? Number(row.indexed_at) : null;
  }

  setCodeIndexed(workspaceId: string, root: string, model: string): void {
    this.db
      .prepare('INSERT OR REPLACE INTO code_index_roots (root, workspace_id, model, indexed_at) VALUES (?, ?, ?, ?)')
      .run(root, workspaceId, model, Date.now());
  }

  getCodeIndexCounts(root: string): { files: number; chunks: number } {
    const count = (table: string) =>
      Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE root = ?`).get(root) as { n: number }).n);
    return { files: count('code_index_files'), chunks: count('code_index_chunks') };
  }

  /** Forgets one folder's index, or all of a workspace's. */
  deleteCodeIndex(target: { root: string } | { workspaceId: string }): void {
    const [column, value] = 'root' in target ? ['root', target.root] : ['workspace_id', target.workspaceId];
    this.db.prepare(`DELETE FROM code_index_files WHERE ${column} = ?`).run(value);
    this.db.prepare(`DELETE FROM code_index_roots WHERE ${column} = ?`).run(value);
  }

  deleteWorkspace(id: string): boolean {
    // Removing a group is not deleting its chats on other computers: drop its pending deletions
    this.db.prepare('DELETE FROM chat_sync_deletions WHERE workspace_id = ?').run(id);
    this.deleteMeta(`worktreeSetupTrust:${id}`);
    const res = this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  updateWorkspaceGitSync(id: string, patch: { autoPush?: boolean; workBranch?: string | null }): Workspace | null {
    const current = this.getWorkspace(id);
    if (!current) return null;
    const autoPush = patch.autoPush !== undefined ? patch.autoPush : Boolean(current.autoPush);
    const workBranch =
      patch.workBranch !== undefined ? patch.workBranch?.trim() || null : (current.workBranch ?? null);
    this.db
      .prepare('UPDATE workspaces SET auto_push = ?, work_branch = ? WHERE id = ?')
      .run(autoPush ? 1 : 0, workBranch, id);
    return { ...current, autoPush, workBranch };
  }

  private mapWorkspace(r: Record<string, unknown>): Workspace {
    return {
      id: String(r.id),
      name: String(r.name),
      path: String(r.path),
      autoPush: Number(r.auto_push ?? 0) === 1,
      workBranch: r.work_branch ? String(r.work_branch) : null,
      displayName: r.display_name ? String(r.display_name) : null,
      sortOrder: Number(r.sort_order ?? 0),
      trusted: Number(r.trusted ?? 1) === 1,
      allowAutonomousAutoAll: Number(r.allow_autonomous_auto_all ?? 0) === 1,
      baselineSafetyEnabled: Number(r.baseline_safety_enabled ?? 1) === 1,
      sandboxMode: sanitizeSandboxMode(r.sandbox_mode),
      sandboxAllowNetwork: Number(r.sandbox_allow_network ?? 0) === 1,
      sandboxContainerImage: r.sandbox_container_image ? String(r.sandbox_container_image) : null,
      sandboxExtraReadOnlyPaths: sanitizeExtraReadOnlyPaths(r.sandbox_extra_read_only_paths),
      createdAt: Number(r.created_at),
      lastOpenedAt: Number(r.last_opened_at),
    };
  }

  // ---- Sessions ----

  listSessions(workspaceId?: string): Session[] {
    const rows = workspaceId
      ? (this.db
          .prepare('SELECT * FROM sessions WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC')
          .all(workspaceId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM sessions WHERE deleted_at IS NULL ORDER BY updated_at DESC')
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapSession(r));
  }

  getSession(id: string): Session | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE id = ? AND deleted_at IS NULL')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : null;
  }

  findSessionByExternalId(
    provider: CliAuthProvider,
    externalId: string
  ): Session | null {
    const col = {
      'claude-code': 'claude_session_id',
      antigravity: 'antigravity_conversation_id',
      codex: 'codex_thread_id',
    }[provider];
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE ${col} = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1`)
      .get(externalId) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : null;
  }

  createSession(input: {
    id?: string;
    workspaceId: string;
    title?: string;
    backend?: SessionBackend;
    modelId?: string | null;
    approvalMode?: ApprovalMode;
    enabledMcpServers?: string[];
    claudeSessionId?: string | null;
    antigravityConversationId?: string | null;
    codexThreadId?: string | null;
    worktreePath?: string | null;
    worktreeBranch?: string | null;
  }): Session {
    const id = input.id ?? `sess_${crypto.randomUUID().slice(0, 10)}`;
    const now = Date.now();
    const title = (input.title && input.title.trim()) || 'New Chat';
    const backend: SessionBackend = input.backend ?? 'lmstudio';
    const approvalMode: ApprovalMode = input.approvalMode ?? 'ask';
    const enabledMcpServers = input.enabledMcpServers ?? [];
    const claudeSessionId = input.claudeSessionId ?? null;
    const antigravityConversationId = input.antigravityConversationId ?? null;
    const codexThreadId = input.codexThreadId ?? null;
    // New chats go to the top of their workspace group in the sidebar
    const sortOrder = this.nextSessionSortOrder(input.workspaceId);

    this.db
      .prepare(
        `INSERT INTO sessions (
          id, workspace_id, title, backend, model_id, approval_mode, plan_json, compacted_summary,
          enabled_mcp_json, claude_session_id, antigravity_conversation_id, codex_thread_id, worktree_path, worktree_branch,
          sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, '[]', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.workspaceId,
        title,
        backend,
        input.modelId ?? null,
        approvalMode,
        JSON.stringify(enabledMcpServers),
        claudeSessionId,
        antigravityConversationId,
        codexThreadId,
        input.worktreePath ?? null,
        input.worktreeBranch ?? null,
        sortOrder,
        now,
        now
      );

    return {
      id,
      workspaceId: input.workspaceId,
      title,
      backend,
      modelId: input.modelId ?? null,
      approvalMode,
      plan: [],
      compactedSummary: null,
      enabledMcpServers,
      claudeSessionId,
      antigravityConversationId,
      codexThreadId,
      worktreePath: input.worktreePath ?? null,
      worktreeBranch: input.worktreeBranch ?? null,
      claudeModel: null,
      antigravityModel: null,
      codexModel: null,
      systemPromptPresetId: null,
      systemPromptOverride: null,
      includeProjectInstructions: true,
      thinkingMode: 'default',
      sortOrder,
      createdAt: now,
      updatedAt: now,
    };
  }

  private nextSessionSortOrder(workspaceId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MIN(sort_order), 1) - 1 AS n FROM sessions WHERE workspace_id = ?')
      .get(workspaceId) as { n: number };
    return Number(row.n);
  }

  /** Stores the sidebar chat order, first id on top. */
  reorderSessions(ids: string[]): void {
    const stmt = this.db.prepare('UPDATE sessions SET sort_order = ? WHERE id = ?');
    ids.forEach((id, i) => stmt.run(i, id));
  }

  updateSession(
    id: string,
    patch: Partial<{
      title: string;
      backend: SessionBackend;
      modelId: string | null;
      approvalMode: ApprovalMode;
      plan: PlanItem[];
      compactedSummary: string | null;
      enabledMcpServers: string[];
      claudeSessionId: string | null;
      antigravityConversationId: string | null;
      codexThreadId: string | null;
      claudeModel: string | null;
      antigravityModel: string | null;
      codexModel: string | null;
      systemPromptPresetId: string | null;
      systemPromptOverride: string | null;
      includeProjectInstructions: boolean;
      thinkingMode: ThinkingMode;
      worktreePath: string | null;
      worktreeBranch: string | null;
    }>
  ): Session | null {
    const current = this.getSession(id);
    if (!current) return null;

    const nextTitle = patch.title !== undefined ? patch.title : current.title;
    const nextBackend = patch.backend !== undefined ? patch.backend : current.backend;
    const nextModel = patch.modelId !== undefined ? patch.modelId : current.modelId;
    const nextMode = patch.approvalMode !== undefined ? patch.approvalMode : current.approvalMode;
    const nextPlan = patch.plan !== undefined ? patch.plan : current.plan;
    const nextSummary =
      patch.compactedSummary !== undefined ? patch.compactedSummary : current.compactedSummary;
    const nextMcp =
      patch.enabledMcpServers !== undefined
        ? patch.enabledMcpServers
        : (current.enabledMcpServers ?? []);
    const nextClaudeId =
      patch.claudeSessionId !== undefined
        ? patch.claudeSessionId
        : (current.claudeSessionId ?? null);
    const nextAgyId =
      patch.antigravityConversationId !== undefined
        ? patch.antigravityConversationId
        : (current.antigravityConversationId ?? null);
    const nextCodexId =
      patch.codexThreadId !== undefined ? patch.codexThreadId : (current.codexThreadId ?? null);
    const nextCodexModel =
      patch.codexModel !== undefined ? patch.codexModel || null : (current.codexModel ?? null);
    const nextClaudeModel =
      patch.claudeModel !== undefined ? patch.claudeModel || null : (current.claudeModel ?? null);
    const nextAgyModel =
      patch.antigravityModel !== undefined
        ? patch.antigravityModel || null
        : (current.antigravityModel ?? null);
    const nextPresetId =
      patch.systemPromptPresetId !== undefined
        ? patch.systemPromptPresetId || null
        : (current.systemPromptPresetId ?? null);
    const nextOverride =
      patch.systemPromptOverride !== undefined
        ? patch.systemPromptOverride?.trim()
          ? patch.systemPromptOverride
          : null
        : (current.systemPromptOverride ?? null);
    const nextIncludeInstr =
      patch.includeProjectInstructions !== undefined
        ? Boolean(patch.includeProjectInstructions)
        : current.includeProjectInstructions !== false;
    const nextThinking: ThinkingMode =
      patch.thinkingMode !== undefined && THINKING_MODES.includes(patch.thinkingMode)
        ? patch.thinkingMode
        : (current.thinkingMode ?? 'default');
    const nextWorktreePath =
      patch.worktreePath !== undefined ? patch.worktreePath : (current.worktreePath ?? null);
    const nextWorktreeBranch =
      patch.worktreeBranch !== undefined ? patch.worktreeBranch : (current.worktreeBranch ?? null);
    const now = Date.now();

    this.db
      .prepare(
        `UPDATE sessions
         SET title = ?, backend = ?, model_id = ?, approval_mode = ?, plan_json = ?,
             compacted_summary = ?, enabled_mcp_json = ?, claude_session_id = ?,
             antigravity_conversation_id = ?, claude_model = ?, antigravity_model = ?,
             codex_thread_id = ?, codex_model = ?,
             system_prompt_preset_id = ?, system_prompt_override = ?, include_project_instructions = ?,
             thinking_mode = ?, worktree_path = ?, worktree_branch = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextTitle,
        nextBackend,
        nextModel,
        nextMode,
        JSON.stringify(nextPlan),
        nextSummary,
        JSON.stringify(nextMcp),
        nextClaudeId,
        nextAgyId,
        nextClaudeModel,
        nextAgyModel,
        nextCodexId,
        nextCodexModel,
        nextPresetId,
        nextOverride,
        nextIncludeInstr ? 1 : 0,
        nextThinking,
        nextWorktreePath,
        nextWorktreeBranch,
        now,
        id
      );

    return {
      ...current,
      title: nextTitle,
      backend: nextBackend,
      modelId: nextModel,
      approvalMode: nextMode,
      plan: nextPlan,
      compactedSummary: nextSummary,
      enabledMcpServers: nextMcp,
      claudeSessionId: nextClaudeId,
      antigravityConversationId: nextAgyId,
      claudeModel: nextClaudeModel,
      worktreePath: nextWorktreePath,
      worktreeBranch: nextWorktreeBranch,
      antigravityModel: nextAgyModel,
      codexThreadId: nextCodexId,
      codexModel: nextCodexModel,
      systemPromptPresetId: nextPresetId,
      systemPromptOverride: nextOverride,
      includeProjectInstructions: nextIncludeInstr,
      thinkingMode: nextThinking,
      updatedAt: now,
    };
  }

  /**
   * Deletes a chat. A chat that was synced before leaves a pending deletion so the next chat sync
   * removes it on GitHub too (`recordSyncDeletion: false` when the sync itself deletes it).
   */
  deleteSession(id: string, options: { recordSyncDeletion?: boolean } = {}): boolean {
    const loopId = this.getMeta<{ loopId?: string }>(`review:${id}`)?.loopId;
    this.deleteMeta(`review:${id}`);
    this.deleteMeta(`codexExecTurns:${id}`);
    // A "Fix and re-review" loop goes with the last of its review chats
    if (loopId) {
      const loop = this.getMeta<{ reviewSessionIds: string[] }>(`reviewLoop:${loopId}`);
      if (!loop?.reviewSessionIds.some((s) => s !== id && this.getSession(s))) this.deleteMeta(`reviewLoop:${loopId}`);
    }
    if (options.recordSyncDeletion !== false) {
      const row = this.db.prepare('SELECT workspace_id, sync_hash FROM sessions WHERE id = ?').get(id) as
        | { workspace_id: string; sync_hash: string | null }
        | undefined;
      if (row?.sync_hash) {
        this.db
          .prepare(
            'INSERT OR REPLACE INTO chat_sync_deletions (session_id, workspace_id, deleted_at, sync_hash) VALUES (?, ?, ?, ?)'
          )
          .run(id, row.workspace_id, Date.now(), row.sync_hash);
      }
    }
    const res = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  /**
   * Soft-deletes a chat so it can be restored via undo.
   * Still records a pending chat_sync_deletions entry if synced, which restoreSession clears.
   */
  softDeleteSession(id: string): boolean {
    const row = this.db
      .prepare('SELECT workspace_id, sync_hash FROM sessions WHERE id = ? AND deleted_at IS NULL')
      .get(id) as { workspace_id: string; sync_hash: string | null } | undefined;
    if (!row) return false;
    const now = Date.now();
    if (row.sync_hash) {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO chat_sync_deletions (session_id, workspace_id, deleted_at, sync_hash) VALUES (?, ?, ?, ?)'
        )
        .run(id, row.workspace_id, now, row.sync_hash);
    }
    const res = this.db
      .prepare('UPDATE sessions SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
      .run(now, id);
    return Number(res.changes) > 0;
  }

  /** Restores a soft-deleted chat and clears any pending sync deletion for it. */
  restoreSession(id: string): Session | null {
    const row = this.db
      .prepare('SELECT id FROM sessions WHERE id = ? AND deleted_at IS NOT NULL')
      .get(id) as { id: string } | undefined;
    if (!row) return null;
    this.db.prepare('UPDATE sessions SET deleted_at = NULL WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM chat_sync_deletions WHERE session_id = ?').run(id);
    return this.getSession(id);
  }

  /** Hard-deletes soft-deleted sessions older than maxAgeMs (default 7 days). */
  purgeExpiredDeletedSessions(maxAgeMs = 7 * 24 * 60 * 60 * 1000): number {
    const cutoff = Date.now() - maxAgeMs;
    const rows = this.db
      .prepare('SELECT id FROM sessions WHERE deleted_at IS NOT NULL AND deleted_at < ?')
      .all(cutoff) as Array<{ id: string }>;
    let count = 0;
    for (const r of rows) {
      if (this.deleteSession(r.id, { recordSyncDeletion: false })) count++;
    }
    return count;
  }

  // ---- Chat sync ----

  /** Last-synced state of a chat (null when never synced from this machine). */
  getChatSyncState(id: string): { hash: string; localHash: string | null; syncedAt: number } | null {
    const r = this.db.prepare('SELECT sync_hash, sync_local_hash, synced_at FROM sessions WHERE id = ?').get(id) as
      | { sync_hash: string | null; sync_local_hash: string | null; synced_at: number | null }
      | undefined;
    if (!r?.sync_hash) return null;
    return { hash: r.sync_hash, localHash: r.sync_local_hash, syncedAt: Number(r.synced_at ?? 0) };
  }

  /** Records a successful sync of a chat without touching its updated_at. */
  setChatSynced(id: string, state: { hash: string; localHash: string; syncedAt: number }): void {
    this.db
      .prepare('UPDATE sessions SET sync_hash = ?, sync_local_hash = ?, synced_at = ? WHERE id = ?')
      .run(state.hash, state.localHash, state.syncedAt, id);
  }

  /** Per-machine recap choice; not synced and doesn't change updated_at. */
  setChatSyncFullHistory(id: string, value: boolean): void {
    this.db.prepare('UPDATE sessions SET chat_sync_full_history = ? WHERE id = ?').run(value ? 1 : 0, id);
  }

  /**
   * The Plan first switch; per machine, so it doesn't change updated_at. A change forgets an earlier
   * plan unless `proposed` says there is one. Returns false when the switch already was that way.
   */
  setPlanFirst(id: string, value: boolean, proposed = false): boolean {
    const { changes } = this.db
      .prepare('UPDATE sessions SET plan_first = ?, plan_proposed = ? WHERE id = ? AND plan_first != ?')
      .run(value ? 1 : 0, value && proposed ? 1 : 0, id, value ? 1 : 0);
    return Number(changes) > 0;
  }

  /** A plan turn completed. Returns false when the switch is off or a plan was already proposed. */
  setPlanProposed(id: string): boolean {
    const { changes } = this.db
      .prepare('UPDATE sessions SET plan_proposed = 1 WHERE id = ? AND plan_first = 1 AND plan_proposed = 0')
      .run(id);
    return Number(changes) > 0;
  }

  listChatSyncDeletions(workspaceIds: string[]): Array<{ sessionId: string; workspaceId: string; deletedAt: number; hash: string }> {
    if (workspaceIds.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM chat_sync_deletions WHERE workspace_id IN (${workspaceIds.map(() => '?').join(',')})`
      )
      .all(...workspaceIds) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      workspaceId: String(r.workspace_id),
      deletedAt: Number(r.deleted_at),
      hash: String(r.sync_hash),
    }));
  }

  clearChatSyncDeletion(sessionId: string): void {
    this.db.prepare('DELETE FROM chat_sync_deletions WHERE session_id = ?').run(sessionId);
  }

  getRepoKeyCache(workspaceId: string): { repoKey: string | null; checkedAt: number } | null {
    const r = this.db.prepare('SELECT repo_key, checked_at FROM chat_sync_repo_keys WHERE workspace_id = ?').get(workspaceId) as
      | { repo_key: string | null; checked_at: number }
      | undefined;
    return r ? { repoKey: r.repo_key ?? null, checkedAt: Number(r.checked_at) } : null;
  }

  setRepoKeyCache(workspaceId: string, repoKey: string | null): void {
    this.db
      .prepare('INSERT OR REPLACE INTO chat_sync_repo_keys (workspace_id, repo_key, checked_at) VALUES (?, ?, ?)')
      .run(workspaceId, repoKey, Date.now());
  }

  /**
   * Writes a chat that came from chat sync: creates it (or replaces its fields and messages)
   * keeping its id, times and message ids, with the CLI session ids cleared (they belong to the
   * machine that made them). One transaction; updated_at ends as the synced value.
   */
  writeSyncedChat(input: {
    session: Omit<Session, 'claudeSessionId' | 'antigravityConversationId' | 'codexThreadId' | 'geminiSessionId' | 'worktreePath' | 'worktreeBranch'>;
    messages: StoredMessage[];
    originMachine: string | null;
  }): void {
    const s = input.session;
    this.db.exec('BEGIN');
    try {
      const exists = this.db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(s.id);
      if (!exists) {
        const sortOrder = this.nextSessionSortOrder(s.workspaceId);
        this.db
          .prepare(
            `INSERT INTO sessions (id, workspace_id, title, backend, model_id, approval_mode, plan_json, compacted_summary,
               enabled_mcp_json, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '[]', NULL, '[]', ?, ?, ?)`
          )
          .run(s.id, s.workspaceId, s.title, s.backend, s.modelId, s.approvalMode, sortOrder, s.createdAt, s.updatedAt);
      }
      this.db
        .prepare(
          `UPDATE sessions SET title = ?, backend = ?, model_id = ?, approval_mode = ?, plan_json = ?, compacted_summary = ?,
             enabled_mcp_json = ?, claude_session_id = NULL, antigravity_conversation_id = NULL, codex_thread_id = NULL, claude_model = ?,
             antigravity_model = ?, codex_model = ?, system_prompt_preset_id = ?, system_prompt_override = ?, include_project_instructions = ?,
             thinking_mode = ?, origin_machine = ?, created_at = ? WHERE id = ?`
        )
        .run(
          s.title,
          s.backend,
          s.modelId,
          s.approvalMode,
          JSON.stringify(s.plan ?? []),
          s.compactedSummary,
          JSON.stringify(s.enabledMcpServers ?? []),
          s.claudeModel ?? null,
          s.antigravityModel ?? null,
          s.codexModel ?? null,
          s.systemPromptPresetId ?? null,
          s.systemPromptOverride ?? null,
          s.includeProjectInstructions === false ? 0 : 1,
          s.thinkingMode ?? 'default',
          input.originMachine,
          s.createdAt,
          s.id
        );
      this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(s.id);
      for (const m of input.messages) this.insertMessage({ ...m, sessionId: s.id });
      this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(s.updatedAt, s.id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private mapSession(r: Record<string, unknown>): Session {
    let plan: PlanItem[] = [];
    try {
      plan = JSON.parse(String(r.plan_json ?? '[]')) as PlanItem[];
    } catch {
      plan = [];
    }
    let enabledMcpServers: string[] = [];
    try {
      enabledMcpServers = JSON.parse(String(r.enabled_mcp_json ?? '[]')) as string[];
    } catch {
      enabledMcpServers = [];
    }
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      title: String(r.title),
      backend: (r.backend ? String(r.backend) : 'lmstudio') as SessionBackend,
      modelId: r.model_id ? String(r.model_id) : null,
      approvalMode: String(r.approval_mode) as ApprovalMode,
      plan,
      compactedSummary: r.compacted_summary ? String(r.compacted_summary) : null,
      enabledMcpServers,
      claudeSessionId: r.claude_session_id ? String(r.claude_session_id) : null,
      antigravityConversationId: r.antigravity_conversation_id
        ? String(r.antigravity_conversation_id)
        : null,
      codexThreadId: r.codex_thread_id ? String(r.codex_thread_id) : null,
      worktreePath: r.worktree_path ? String(r.worktree_path) : null,
      worktreeBranch: r.worktree_branch ? String(r.worktree_branch) : null,
      claudeModel: r.claude_model ? String(r.claude_model) : null,
      antigravityModel: r.antigravity_model ? String(r.antigravity_model) : null,
      codexModel: r.codex_model ? String(r.codex_model) : null,
      systemPromptPresetId: r.system_prompt_preset_id ? String(r.system_prompt_preset_id) : null,
      systemPromptOverride: r.system_prompt_override ? String(r.system_prompt_override) : null,
      includeProjectInstructions: r.include_project_instructions === undefined ? true : Number(r.include_project_instructions) !== 0,
      thinkingMode: THINKING_MODES.includes(r.thinking_mode as ThinkingMode)
        ? (r.thinking_mode as ThinkingMode)
        : 'default',
      originMachine: r.origin_machine ? String(r.origin_machine) : null,
      syncedAt: r.synced_at == null ? null : Number(r.synced_at),
      chatSyncFullHistory: Number(r.chat_sync_full_history ?? 0) !== 0,
      planFirst: Number(r.plan_first ?? 0) !== 0,
      planProposed: Number(r.plan_proposed ?? 0) !== 0,
      sortOrder: Number(r.sort_order ?? 0),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  // ---- Messages ----

  listMessages(sessionId: string, includeCompacted = true): StoredMessage[] {
    const sql = includeCompacted
      ? 'SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC'
      : 'SELECT * FROM messages WHERE session_id = ? AND compacted = 0 ORDER BY created_at ASC, rowid ASC';
    const rows = this.db.prepare(sql).all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMessage(r));
  }

  insertMessage(msg: StoredMessage): void {
    this.db
      .prepare(
        `INSERT INTO messages (
          id, session_id, turn_id, role, content, thinking, tool_calls_json,
          tool_call_id, tool_name, is_error, diff, file_path, images_json, attachments_json, subagent_json, compacted, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        msg.id,
        msg.sessionId,
        msg.turnId,
        msg.role,
        msg.content,
        msg.thinking ?? null,
        msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
        msg.toolCallId ?? null,
        msg.toolName ?? null,
        msg.isError ? 1 : 0,
        msg.diff ?? null,
        msg.filePath ?? null,
        msg.images && msg.images.length > 0 ? JSON.stringify(msg.images) : null,
        msg.attachments && msg.attachments.length > 0 ? JSON.stringify(msg.attachments) : null,
        msg.subagent ? JSON.stringify(msg.subagent) : null,
        msg.createdAt
      );
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(Date.now(), msg.sessionId);
  }

  deleteMessages(messageIds: string[]): number {
    const stmt = this.db.prepare('DELETE FROM messages WHERE id = ?');
    let n = 0;
    for (const id of messageIds) {
      n += Number(stmt.run(id).changes);
    }
    return n;
  }

  /** Stores (or replaces) one turn's token counts and cost. */
  saveTurnUsage(sessionId: string, turnId: string, usage: TurnUsage): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO turn_usage
          (session_id, turn_id, input_tokens, output_tokens, cached_input_tokens, cost_usd, estimated,
           prompt_tps, output_tps, draft_acceptance, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        sessionId,
        turnId,
        Math.round(usage.inputTokens),
        Math.round(usage.outputTokens),
        Math.round(usage.cachedInputTokens ?? 0),
        usage.costUsd ?? null,
        usage.estimated ? 1 : 0,
        usage.promptTokensPerSecond ?? null,
        usage.outputTokensPerSecond ?? null,
        usage.draftAcceptance ?? null,
        Date.now()
      );
  }

  /** A chat's per-turn usage, oldest first. Kept after messages are deleted: the tokens were spent. */
  listTurnUsage(sessionId: string): TurnUsageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM turn_usage WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId) as Record<string, unknown>[];
    return rows.map((r) => {
      const rec: TurnUsageRecord = {
        sessionId: String(r.session_id),
        turnId: String(r.turn_id),
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
        createdAt: Number(r.created_at),
      };
      if (Number(r.cached_input_tokens) > 0) rec.cachedInputTokens = Number(r.cached_input_tokens);
      if (r.cost_usd !== null && r.cost_usd !== undefined) rec.costUsd = Number(r.cost_usd);
      if (Number(r.estimated)) rec.estimated = true;
      if (typeof r.prompt_tps === 'number') rec.promptTokensPerSecond = r.prompt_tps;
      if (typeof r.output_tps === 'number') rec.outputTokensPerSecond = r.output_tps;
      if (typeof r.draft_acceptance === 'number') rec.draftAcceptance = r.draft_acceptance;
      return rec;
    });
  }

  getTerminalHandoff(sessionId: string): { handoff: TerminalHandoff; mark: number | null } | null {
    const row = this.db.prepare('SELECT mark, handoff_json FROM terminal_handoffs WHERE session_id = ?').get(sessionId) as
      | { mark: number | null; handoff_json: string }
      | undefined;
    if (!row) return null;
    return { handoff: JSON.parse(row.handoff_json) as TerminalHandoff, mark: row.mark === null ? null : Number(row.mark) };
  }

  /** The chat that has this CLI conversation open in a terminal (two chats can share one). */
  findTerminalHandoffByConversation(conversationId: string): TerminalHandoff | null {
    const row = this.db.prepare('SELECT handoff_json FROM terminal_handoffs WHERE conversation_id = ?').get(conversationId) as
      | { handoff_json: string }
      | undefined;
    return row ? (JSON.parse(row.handoff_json) as TerminalHandoff) : null;
  }

  saveTerminalHandoff(handoff: TerminalHandoff, mark: number | null): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO terminal_handoffs (session_id, conversation_id, mark, handoff_json) VALUES (?, ?, ?, ?)'
      )
      .run(handoff.sessionId, handoff.conversationId, mark, JSON.stringify(handoff));
  }

  deleteTerminalHandoff(sessionId: string): void {
    this.db.prepare('DELETE FROM terminal_handoffs WHERE session_id = ?').run(sessionId);
  }

  /** Remembers that a turn is running, until `saveTurnFailure` or `clearTurnFailure`. */
  markTurnRunning(sessionId: string, turnId: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO turn_failures (session_id, turn_id, state, created_at) VALUES (?, ?, 'running', ?)")
      .run(sessionId, turnId, Date.now());
  }

  saveTurnFailure(failure: TurnFailure): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO turn_failures (session_id, turn_id, state, error, details_json, created_at)
          VALUES (?, ?, 'failed', ?, ?, ?)`
      )
      .run(
        failure.sessionId,
        failure.turnId,
        failure.error,
        failure.details ? JSON.stringify(failure.details) : null,
        failure.createdAt
      );
  }

  /** The turn ended without a failure. */
  clearTurnFailure(sessionId: string, turnId: string): void {
    this.db.prepare('DELETE FROM turn_failures WHERE session_id = ? AND turn_id = ?').run(sessionId, turnId);
  }

  /** Turns still marked as running when the daemon starts were cut off: they become failures. */
  failInterruptedTurns(error: string): number {
    const details: TurnFailureDetails = { reason: 'interrupted' };
    const res = this.db
      .prepare("UPDATE turn_failures SET state = 'failed', error = ?, details_json = ? WHERE state = 'running'")
      .run(error, JSON.stringify(details));
    return Number(res.changes);
  }

  /** Remembers that a Codex turn ran with `codex exec` though the chat would use the app-server. */
  saveCodexExecTurn(sessionId: string, turn: CodexExecTurn): void {
    this.setMeta(`codexExecTurns:${sessionId}`, [...this.listCodexExecTurns(sessionId), turn].slice(-200));
  }

  listCodexExecTurns(sessionId: string): CodexExecTurn[] {
    return this.getMeta<CodexExecTurn[]>(`codexExecTurns:${sessionId}`) ?? [];
  }

  /** Forgets failures whose whole turn was deleted from the chat. */
  pruneTurnFailures(sessionId: string): void {
    this.db
      .prepare(
        `DELETE FROM turn_failures WHERE session_id = ? AND state = 'failed'
          AND turn_id NOT IN (SELECT turn_id FROM messages WHERE session_id = ?)`
      )
      .run(sessionId, sessionId);
  }

  listTurnFailures(sessionId: string): TurnFailure[] {
    const rows = this.db
      .prepare("SELECT * FROM turn_failures WHERE session_id = ? AND state = 'failed' ORDER BY created_at ASC")
      .all(sessionId) as Record<string, unknown>[];
    return rows.map((r) => {
      const failure: TurnFailure = {
        sessionId: String(r.session_id),
        turnId: String(r.turn_id),
        error: String(r.error),
        createdAt: Number(r.created_at),
      };
      if (r.details_json) {
        try {
          failure.details = JSON.parse(String(r.details_json)) as TurnFailureDetails;
        } catch {
          // The error text is enough
        }
      }
      return failure;
    });
  }

  markMessagesCompacted(messageIds: string[]): void {
    const stmt = this.db.prepare('UPDATE messages SET compacted = 1 WHERE id = ?');
    for (const id of messageIds) {
      stmt.run(id);
    }
  }

  private mapMessage(r: Record<string, unknown>): StoredMessage {
    let toolCalls;
    if (r.tool_calls_json) {
      try {
        toolCalls = JSON.parse(String(r.tool_calls_json));
      } catch {
        toolCalls = undefined;
      }
    }
    let images: MessageImage[] | undefined;
    if (r.images_json) {
      try {
        images = JSON.parse(String(r.images_json)) as MessageImage[];
      } catch {
        images = undefined;
      }
    }
    let attachments: MessageAttachment[] | undefined;
    if (r.attachments_json) {
      try {
        attachments = JSON.parse(String(r.attachments_json)) as MessageAttachment[];
      } catch {
        attachments = undefined;
      }
    }
    let subagent: StoredMessage['subagent'];
    if (r.subagent_json) {
      try {
        subagent = JSON.parse(String(r.subagent_json)) as StoredMessage['subagent'];
      } catch {
        subagent = undefined;
      }
    }
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      turnId: String(r.turn_id),
      role: String(r.role) as StoredMessage['role'],
      content: String(r.content),
      thinking: r.thinking ? String(r.thinking) : undefined,
      toolCalls,
      toolCallId: r.tool_call_id ? String(r.tool_call_id) : undefined,
      toolName: r.tool_name ? String(r.tool_name) : undefined,
      isError: Number(r.is_error) === 1,
      diff: r.diff ? String(r.diff) : undefined,
      filePath: r.file_path ? String(r.file_path) : undefined,
      images,
      attachments,
      subagent,
      createdAt: Number(r.created_at),
    };
  }

  // ---- Checkpoints ----

  listCheckpoints(sessionId: string): CheckpointInfo[] {
    const rows = this.db
      .prepare('SELECT * FROM checkpoints WHERE session_id = ? ORDER BY created_at DESC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      turnId: String(r.turn_id),
      ref: String(r.ref),
      commitSha: String(r.commit_sha),
      summary: String(r.summary),
      createdAt: Number(r.created_at),
    }));
  }

  getCheckpoint(id: string): CheckpointInfo | null {
    const r = this.db
      .prepare('SELECT * FROM checkpoints WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      turnId: String(r.turn_id),
      ref: String(r.ref),
      commitSha: String(r.commit_sha),
      summary: String(r.summary),
      createdAt: Number(r.created_at),
    };
  }

  // ---- Project plan chats (per computer, never synced) ----

  addProjectPlanChat(chat: ProjectPlanChat): void {
    this.db
      .prepare(
        'INSERT INTO project_plan_chats (session_id, workspace_id, kind, slug, phase_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(chat.sessionId, chat.workspaceId, chat.kind, chat.slug, chat.phaseId, chat.createdAt);
  }

  setProjectPlanChatSlug(sessionId: string, slug: string): void {
    this.db.prepare('UPDATE project_plan_chats SET slug = ? WHERE session_id = ?').run(slug, sessionId);
  }

  getProjectPlanChat(sessionId: string): ProjectPlanChat | null {
    const row = this.db.prepare('SELECT * FROM project_plan_chats WHERE session_id = ?').get(sessionId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProjectPlanChat(row) : null;
  }

  /** Newest first, without deleted chats. */
  listProjectPlanChats(workspaceId: string): ProjectPlanChat[] {
    const rows = this.db
      .prepare(
        `SELECT c.* FROM project_plan_chats c JOIN sessions s ON s.id = c.session_id
         WHERE c.workspace_id = ? AND s.deleted_at IS NULL ORDER BY c.created_at DESC, c.rowid DESC`
      )
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((row) => this.mapProjectPlanChat(row));
  }

  private mapProjectPlanChat(r: Record<string, unknown>): ProjectPlanChat {
    return {
      sessionId: String(r.session_id),
      workspaceId: String(r.workspace_id),
      kind: r.kind === 'jobs' ? 'jobs' : 'draft',
      slug: r.slug == null ? null : String(r.slug),
      phaseId: r.phase_id == null ? null : String(r.phase_id),
      createdAt: Number(r.created_at),
    };
  }

  // ---- Project plan approved commands (per computer, keyed by exact hash) ----

  listApprovedPlanCommands(workspaceId: string, slug?: string): ApprovedPlanCommand[] {
    const rows = (
      slug !== undefined
        ? this.db
            .prepare(
              `SELECT workspace_id, slug, command_hash, command_text, approved_at
               FROM project_plan_approved_commands
               WHERE workspace_id = ? AND slug = ?
               ORDER BY approved_at ASC, command_hash ASC`
            )
            .all(workspaceId, slug)
        : this.db
            .prepare(
              `SELECT workspace_id, slug, command_hash, command_text, approved_at
               FROM project_plan_approved_commands
               WHERE workspace_id = ?
               ORDER BY slug ASC, approved_at ASC, command_hash ASC`
            )
            .all(workspaceId)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      workspaceId: String(r.workspace_id),
      slug: String(r.slug),
      commandHash: String(r.command_hash),
      commandText: String(r.command_text),
      approvedAt: Number(r.approved_at),
    }));
  }

  approvePlanCommand(
    entry: Omit<ApprovedPlanCommand, 'approvedAt'> & { approvedAt?: number }
  ): ApprovedPlanCommand {
    const approvedAt = entry.approvedAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO project_plan_approved_commands (workspace_id, slug, command_hash, command_text, approved_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, slug, command_hash) DO UPDATE SET
           command_text = excluded.command_text,
           approved_at = excluded.approved_at`
      )
      .run(entry.workspaceId, entry.slug, entry.commandHash, entry.commandText, approvedAt);
    return {
      workspaceId: entry.workspaceId,
      slug: entry.slug,
      commandHash: entry.commandHash,
      commandText: entry.commandText,
      approvedAt,
    };
  }

  isPlanCommandApproved(workspaceId: string, slug: string, commandHash: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM project_plan_approved_commands
         WHERE workspace_id = ? AND slug = ? AND command_hash = ?`
      )
      .get(workspaceId, slug, commandHash);
    return Boolean(row);
  }

  // ---- Project plan settings ----

  getProjectPlanSettings(workspaceId: string, slug: string): ProjectPlanSettings {
    const row = this.db
      .prepare('SELECT settings_json FROM project_plan_settings WHERE workspace_id = ? AND slug = ?')
      .get(workspaceId, slug) as { settings_json: string } | undefined;
    if (!row) return normalizeProjectPlanSettings(null);
    try {
      const parsed = JSON.parse(row.settings_json) as Partial<ProjectPlanSettings>;
      return normalizeProjectPlanSettings(parsed);
    } catch {
      return normalizeProjectPlanSettings(null);
    }
  }

  setProjectPlanSettings(
    workspaceId: string,
    slug: string,
    patch: Partial<ProjectPlanSettings>,
    updatedAt = Date.now()
  ): ProjectPlanSettings {
    const current = this.getProjectPlanSettings(workspaceId, slug);
    const next = normalizeProjectPlanSettings({ ...current, ...patch });
    this.db
      .prepare(
        `INSERT INTO project_plan_settings (workspace_id, slug, settings_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id, slug) DO UPDATE SET
           settings_json = excluded.settings_json,
           updated_at = excluded.updated_at`
      )
      .run(workspaceId, slug, JSON.stringify(next), updatedAt);
    return next;
  }

  // ---- Project plan phase reviews ----

  saveProjectPlanReview(review: PhaseReviewRun): void {
    this.db
      .prepare(
        `INSERT INTO project_plan_reviews
          (id, workspace_id, slug, phase_id, trigger_chain_id, status, review_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           review_json = excluded.review_json,
           updated_at = excluded.updated_at`
      )
      .run(
        review.id,
        review.workspaceId,
        review.slug,
        review.phaseId,
        review.triggerChainId,
        review.status,
        JSON.stringify(review),
        review.createdAt,
        review.updatedAt
      );
  }

  getProjectPlanReview(id: string): PhaseReviewRun | null {
    const row = this.db
      .prepare('SELECT review_json FROM project_plan_reviews WHERE id = ?')
      .get(id) as { review_json: string } | undefined;
    return row ? this.parseProjectPlanReview(row.review_json) : null;
  }

  getProjectPlanReviewByTriggerChain(triggerChainId: string): PhaseReviewRun | null {
    const row = this.db
      .prepare(
        `SELECT review_json FROM project_plan_reviews
         WHERE trigger_chain_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(triggerChainId) as { review_json: string } | undefined;
    return row ? this.parseProjectPlanReview(row.review_json) : null;
  }

  listProjectPlanReviews(
    filter: {
      workspaceId?: string;
      slug?: string;
      phaseId?: string;
      activeOnly?: boolean;
      status?: PhaseReviewStatus | PhaseReviewStatus[];
    } = {}
  ): PhaseReviewRun[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.workspaceId !== undefined) {
      clauses.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter.slug !== undefined) {
      clauses.push('slug = ?');
      params.push(filter.slug);
    }
    if (filter.phaseId !== undefined) {
      clauses.push('phase_id = ?');
      params.push(filter.phaseId);
    }
    if (filter.activeOnly) {
      clauses.push("status NOT IN ('clean', 'stopped')");
    }
    if (filter.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length === 0) return [];
      clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT review_json FROM project_plan_reviews ${where} ORDER BY created_at DESC, rowid DESC`)
      .all(...params) as Array<{ review_json: string }>;
    const out: PhaseReviewRun[] = [];
    for (const r of rows) {
      const parsed = this.parseProjectPlanReview(r.review_json);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  private parseProjectPlanReview(raw: string): PhaseReviewRun | null {
    try {
      const parsed = JSON.parse(raw) as PhaseReviewRun;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  // ---- Project plan throwaway tester runs ----

  insertPlanTesterRun(run: ProjectPlanTesterRun): void {
    this.db
      .prepare(
        `INSERT INTO project_plan_tester_runs
          (id, workspace_id, review_id, worktree_path, temp_data_dir, branch_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           worktree_path = excluded.worktree_path,
           temp_data_dir = excluded.temp_data_dir,
           branch_name = excluded.branch_name`
      )
      .run(
        run.id,
        run.workspaceId,
        run.reviewId,
        run.worktreePath,
        run.tempDataDir,
        run.branchName,
        run.createdAt
      );
  }

  deletePlanTesterRun(id: string): boolean {
    const res = this.db.prepare('DELETE FROM project_plan_tester_runs WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  listPlanTesterRuns(filter: { workspaceId?: string; reviewId?: string } = {}): ProjectPlanTesterRun[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.workspaceId !== undefined) {
      clauses.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter.reviewId !== undefined) {
      clauses.push('review_id = ?');
      params.push(filter.reviewId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT id, workspace_id, review_id, worktree_path, temp_data_dir, branch_name, created_at
         FROM project_plan_tester_runs ${where}
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      reviewId: String(r.review_id),
      worktreePath: String(r.worktree_path),
      tempDataDir: String(r.temp_data_dir),
      branchName: String(r.branch_name),
      createdAt: Number(r.created_at),
    }));
  }

  // ---- Project plan "Needs you" items ----

  upsertPlanNeedsYouItem(item: NeedsYouItem): NeedsYouItem {
    this.db
      .prepare(
        `INSERT INTO project_plan_needs_you
          (id, workspace_id, slug, phase_id, kind, check_id, review_id, title, steps, blocking, status, note, fix_chain_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           check_id = excluded.check_id,
           review_id = excluded.review_id,
           title = excluded.title,
           steps = excluded.steps,
           blocking = excluded.blocking,
           status = excluded.status,
           note = excluded.note,
           fix_chain_id = excluded.fix_chain_id,
           updated_at = excluded.updated_at`
      )
      .run(
        item.id,
        item.workspaceId,
        item.slug,
        item.phaseId,
        item.kind,
        item.checkId,
        item.reviewId,
        item.title,
        item.steps,
        item.blocking ? 1 : 0,
        item.status,
        item.note,
        item.fixChainId,
        item.createdAt,
        item.updatedAt
      );
    return item;
  }

  getPlanNeedsYouItem(id: string): NeedsYouItem | null {
    const row = this.db
      .prepare('SELECT * FROM project_plan_needs_you WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapPlanNeedsYouRow(row) : null;
  }

  listPlanNeedsYouItems(
    filter: {
      workspaceId?: string;
      slug?: string;
      phaseId?: string;
      status?: NeedsYouStatus | NeedsYouStatus[];
      unresolvedOnly?: boolean;
    } = {}
  ): NeedsYouItem[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.workspaceId !== undefined) {
      clauses.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter.slug !== undefined) {
      clauses.push('slug = ?');
      params.push(filter.slug);
    }
    if (filter.phaseId !== undefined) {
      clauses.push('phase_id = ?');
      params.push(filter.phaseId);
    }
    if (filter.unresolvedOnly) {
      clauses.push("status != 'passed'");
    }
    if (filter.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length === 0) return [];
      clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM project_plan_needs_you ${where} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPlanNeedsYouRow(r));
  }

  updatePlanNeedsYouStatus(
    id: string,
    update: { status: NeedsYouStatus; note?: string | null; fixChainId?: string | null; updatedAt?: number }
  ): NeedsYouItem | null {
    const existing = this.getPlanNeedsYouItem(id);
    if (!existing) return null;
    const note = update.note !== undefined ? update.note : existing.note;
    const fixChainId = update.fixChainId !== undefined ? update.fixChainId : existing.fixChainId;
    const updatedAt = update.updatedAt ?? Date.now();
    this.db
      .prepare(
        `UPDATE project_plan_needs_you
         SET status = ?, note = ?, fix_chain_id = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(update.status, note, fixChainId, updatedAt, id);
    return {
      ...existing,
      status: update.status,
      note,
      fixChainId,
      updatedAt,
    };
  }

  deletePlanNeedsYouForPhase(workspaceId: string, slug: string, phaseId: string): number {
    const res = this.db
      .prepare('DELETE FROM project_plan_needs_you WHERE workspace_id = ? AND slug = ? AND phase_id = ?')
      .run(workspaceId, slug, phaseId);
    return Number(res.changes);
  }

  private mapPlanNeedsYouRow(r: Record<string, unknown>): NeedsYouItem {
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      slug: String(r.slug),
      phaseId: String(r.phase_id),
      kind: r.kind as NeedsYouKind,
      checkId: r.check_id == null ? null : String(r.check_id),
      reviewId: r.review_id == null ? null : String(r.review_id),
      title: String(r.title),
      steps: String(r.steps),
      blocking: Boolean(r.blocking),
      status: r.status as NeedsYouStatus,
      note: r.note == null ? null : String(r.note),
      fixChainId: r.fix_chain_id == null ? null : String(r.fix_chain_id),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  // ---- Project plan hands-off runs ----

  saveProjectPlanRun(run: ProjectPlanRun): void {
    this.db
      .prepare(
        `INSERT INTO project_plan_runs
          (id, workspace_id, slug, status, run_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           run_json = excluded.run_json,
           updated_at = excluded.updated_at`
      )
      .run(
        run.id,
        run.workspaceId,
        run.slug,
        run.status,
        JSON.stringify(run),
        run.startedAt,
        run.updatedAt
      );
  }

  getProjectPlanRun(id: string): ProjectPlanRun | null {
    const row = this.db
      .prepare('SELECT run_json FROM project_plan_runs WHERE id = ?')
      .get(id) as { run_json: string } | undefined;
    return row ? this.parseProjectPlanRun(row.run_json) : null;
  }

  getLatestProjectPlanRun(workspaceId: string, slug: string): ProjectPlanRun | null {
    const row = this.db
      .prepare(
        `SELECT run_json FROM project_plan_runs
         WHERE workspace_id = ? AND slug = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(workspaceId, slug) as { run_json: string } | undefined;
    return row ? this.parseProjectPlanRun(row.run_json) : null;
  }

  listProjectPlanRuns(
    filter: {
      workspaceId?: string;
      slug?: string;
      activeOnly?: boolean;
    } = {}
  ): ProjectPlanRun[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.workspaceId !== undefined) {
      clauses.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter.slug !== undefined) {
      clauses.push('slug = ?');
      params.push(filter.slug);
    }
    if (filter.activeOnly) {
      clauses.push("status = 'running'");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT run_json FROM project_plan_runs ${where} ORDER BY created_at DESC, rowid DESC`)
      .all(...params) as Array<{ run_json: string }>;
    const out: ProjectPlanRun[] = [];
    for (const r of rows) {
      const parsed = this.parseProjectPlanRun(r.run_json);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  private parseProjectPlanRun(raw: string): ProjectPlanRun | null {
    try {
      const parsed = JSON.parse(raw) as ProjectPlanRun;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  // ---- Project plan update proposals ----

  saveProjectPlanProposal(proposal: ProjectPlanUpdateProposal): void {
    this.db
      .prepare(
        `INSERT INTO project_plan_proposals
          (id, workspace_id, slug, status, proposal_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           proposal_json = excluded.proposal_json,
           updated_at = excluded.updated_at`
      )
      .run(
        proposal.id,
        proposal.workspaceId,
        proposal.slug,
        proposal.status,
        JSON.stringify(proposal),
        proposal.createdAt,
        proposal.updatedAt
      );
  }

  getProjectPlanProposal(id: string): ProjectPlanUpdateProposal | null {
    const row = this.db
      .prepare('SELECT proposal_json FROM project_plan_proposals WHERE id = ?')
      .get(id) as { proposal_json: string } | undefined;
    return row ? this.parseProjectPlanProposal(row.proposal_json) : null;
  }

  listProjectPlanProposals(
    filter: {
      workspaceId?: string;
      slug?: string;
      status?: PlanUpdateProposalStatus | PlanUpdateProposalStatus[];
    } = {}
  ): ProjectPlanUpdateProposal[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.workspaceId !== undefined) {
      clauses.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter.slug !== undefined) {
      clauses.push('slug = ?');
      params.push(filter.slug);
    }
    if (filter.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length === 0) return [];
      clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT proposal_json FROM project_plan_proposals ${where} ORDER BY created_at DESC, rowid DESC`)
      .all(...params) as Array<{ proposal_json: string }>;
    const out: ProjectPlanUpdateProposal[] = [];
    for (const r of rows) {
      const parsed = this.parseProjectPlanProposal(r.proposal_json);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  private parseProjectPlanProposal(raw: string): ProjectPlanUpdateProposal | null {
    try {
      const parsed = JSON.parse(raw) as ProjectPlanUpdateProposal;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  // ---- Job chains (stored as one JSON document per chain) ----

  saveJobChain(chain: { id: string; workspaceId: string; status: string; createdAt: number; updatedAt: number }): void {
    this.db
      .prepare(
        `INSERT INTO job_chains (id, workspace_id, status, chain_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, chain_json = excluded.chain_json, updated_at = excluded.updated_at`
      )
      .run(chain.id, chain.workspaceId, chain.status, JSON.stringify(chain), chain.createdAt, chain.updatedAt);
  }

  /** Raw stored chains (parsed JSON), oldest first; the runner validates them. */
  listJobChainRows(): unknown[] {
    const rows = this.db.prepare('SELECT chain_json FROM job_chains ORDER BY created_at ASC, rowid ASC').all() as Array<{
      chain_json: string;
    }>;
    const out: unknown[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.chain_json));
      } catch {
        // Skip a damaged row
      }
    }
    return out;
  }

  deleteJobChain(id: string): void {
    this.db.prepare('DELETE FROM job_chains WHERE id = ?').run(id);
  }

  // ---- Run samples (Forecast) ----

  /** Stores one finished run (a `sourceKey` already stored is ignored) and drops the oldest past the cap. */
  addRunSample(sample: RunSample): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO run_samples
          (source_key, backend, model, thinking_mode, started_at, ended_at, waited_ms, outcome, quota_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        sample.sourceKey,
        sample.backend,
        sample.model,
        sample.thinkingMode,
        sample.startedAt,
        sample.endedAt,
        sample.waitedMs,
        sample.outcome,
        JSON.stringify(sample.quota)
      );
    this.db
      .prepare('DELETE FROM run_samples WHERE id IN (SELECT id FROM run_samples ORDER BY ended_at DESC, id DESC LIMIT -1 OFFSET ?)')
      .run(MAX_RUN_SAMPLES);
  }

  /** Newest first. */
  listRunSamples(): RunSample[] {
    const rows = this.db.prepare('SELECT * FROM run_samples ORDER BY ended_at DESC, id DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => {
      let quota: RunSample['quota'] = [];
      try {
        quota = JSON.parse(String(r.quota_json));
      } catch {
        // Damaged: the duration is still good
      }
      return {
        sourceKey: String(r.source_key),
        backend: r.backend as SessionBackend,
        model: String(r.model),
        thinkingMode: r.thinking_mode as ThinkingMode,
        startedAt: Number(r.started_at),
        endedAt: Number(r.ended_at),
        waitedMs: Number(r.waited_ms),
        outcome: r.outcome as RunSample['outcome'],
        quota,
      };
    });
  }

  /** Once per database: the durations of finished job chain jobs become the first run samples. */
  private backfillRunSamples(): void {
    if (this.getMeta<boolean>('runSamplesBackfilled')) return;
    for (const sample of runSamplesFromChains(this.listJobChainRows())) this.addRunSample(sample);
    this.setMeta('runSamplesBackfilled', true);
  }

  // ---- Schedules (stored as one JSON document each) ----

  saveSchedule(s: { id: string; workspaceId: string; createdAt: number }): void {
    this.db
      .prepare(
        `INSERT INTO schedules (id, workspace_id, schedule_json, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET schedule_json = excluded.schedule_json`
      )
      .run(s.id, s.workspaceId, JSON.stringify(s), s.createdAt);
  }

  listScheduleRows(): unknown[] {
    const rows = this.db.prepare('SELECT schedule_json FROM schedules ORDER BY created_at ASC').all() as Array<{
      schedule_json: string;
    }>;
    return rows.flatMap((r) => {
      try {
        return [JSON.parse(r.schedule_json) as unknown];
      } catch {
        return [];
      }
    });
  }

  deleteSchedule(id: string): void {
    this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
  }

  insertCheckpoint(cp: CheckpointInfo): void {
    this.db
      .prepare(
        `INSERT INTO checkpoints (id, session_id, turn_id, ref, commit_sha, summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(cp.id, cp.sessionId, cp.turnId, cp.ref, cp.commitSha, cp.summary, cp.createdAt);
  }

  // ---- Append-only audit log ----

  appendAuditEvent(event: Omit<AuditEvent, 'id'>): AuditEvent {
    const res = this.db
      .prepare(
        `INSERT INTO audit_events
          (ts, workspace_id, session_id, chain_id, turn_id, event_type, actor, details_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.ts,
        event.workspaceId,
        event.sessionId,
        event.chainId,
        event.turnId,
        event.eventType,
        event.actor,
        JSON.stringify(event.details)
      );
    return { id: Number(res.lastInsertRowid), ...event };
  }

  listAuditEvents(filter: { sessionId?: string; chainId?: string; limit?: number; order?: 'asc' | 'desc' } = {}): AuditEvent[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.sessionId) {
      clauses.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.chainId) {
      clauses.push('chain_id = ?');
      params.push(filter.chainId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const order = filter.order === 'asc' ? 'ASC' : 'DESC';
    const hasLimit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0;
    const limitSql = hasLimit ? 'LIMIT ?' : '';
    if (hasLimit) params.push(Math.floor(filter.limit!));
    const rows = this.db
      .prepare(
        `SELECT id, ts, workspace_id, session_id, chain_id, turn_id, event_type, actor, details_json
         FROM audit_events ${where} ORDER BY ts ${order}, id ${order} ${limitSql}`
      )
      .all(...params) as Array<{
      id: number;
      ts: number;
      workspace_id: string | null;
      session_id: string | null;
      chain_id: string | null;
      turn_id: string | null;
      event_type: string;
      actor: string;
      details_json: string;
    }>;
    return rows.map((r) => {
      let details: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(r.details_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          details = parsed as Record<string, unknown>;
        }
      } catch {
        details = {};
      }
      return {
        id: r.id,
        ts: r.ts,
        workspaceId: r.workspace_id,
        sessionId: r.session_id,
        chainId: r.chain_id,
        turnId: r.turn_id,
        eventType: r.event_type as AuditEventType,
        actor: r.actor,
        details,
      };
    });
  }
}
