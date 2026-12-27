import type {
  AppSettings,
  ProjectInstructionFileInfo,
  RulesetApplyResponse,
  RulesetPlanResponse,
  RulesetPreset,
  Session,
  Workspace,
} from '../types';
import { needsSettingsPatch, newChatSettingsFrom } from './new-chat-from';
import {
  BUILTIN_RULESET_ID,
  buildRulesetSyncPrompt,
  isManagedRuleset,
  listRulesets,
  rulesetForWorkspace,
  rulesetSyncStatus,
  type RulesetSyncStatus,
} from './rulesets';

export type RulesetSyncTargetStatus = RulesetSyncStatus | 'unreadable' | 'busy' | 'conflict' | 'edited';

export interface RulesetSyncTarget {
  workspace: Workspace;
  /** The ruleset this repo uses (its override or the default). */
  ruleset: RulesetPreset;
  /** `'managed'` applies deterministically without starting a chat; `'prompt'` starts a sync chat. */
  mode: 'managed' | 'prompt';
  /** `unreadable`: the folder's agent files could not be read (moved, unplugged drive). */
  status: RulesetSyncTargetStatus;
  /** Latest managed plan (present when `mode === 'managed'` and planning succeeded). */
  plan?: RulesetPlanResponse;
}

export type ManagedPlanLoader = (
  workspaceId: string,
  body?: { rulesetId?: string; isBuiltinEdited?: boolean }
) => Promise<RulesetPlanResponse>;

function statusFromManagedPlan(plan: RulesetPlanResponse): RulesetSyncTargetStatus {
  if (plan.hasConflicts) return 'conflict';
  if (plan.turnRunning) return 'busy';
  if (!plan.hasConfigFile && plan.blocks.every((b) => b.state === 'missing')) return 'never';
  if (plan.hasChanges) return 'outdated';
  if (plan.summary.blocks.editedLocally > 0) return 'edited';
  return 'synced';
}

/**
 * Checks every repo against its effective ruleset.
 * Managed built-in repos are planned via the daemon engine (no chats needed); custom or edited
 * built-in rulesets keep the legacy `AGENTS.md` marker check. One unreadable folder doesn't stop the rest.
 */
export async function loadRulesetSyncTargets(
  workspaces: Workspace[],
  settings: Partial<AppSettings>,
  readInstructions: (workspaceId: string) => Promise<{ files: ProjectInstructionFileInfo[] }>,
  planManaged?: ManagedPlanLoader
): Promise<RulesetSyncTarget[]> {
  const allRulesets = listRulesets(settings);
  return Promise.all(
    workspaces.map(async (workspace): Promise<RulesetSyncTarget> => {
      const { ruleset } = rulesetForWorkspace(settings, workspace.id);
      const managed = Boolean(planManaged) && isManagedRuleset(ruleset, allRulesets);
      if (managed && planManaged) {
        try {
          const plan = await planManaged(workspace.id, {
            rulesetId: BUILTIN_RULESET_ID,
            isBuiltinEdited: false,
          });
          return {
            workspace,
            ruleset,
            mode: 'managed',
            status: statusFromManagedPlan(plan),
            plan,
          };
        } catch {
          return { workspace, ruleset, mode: 'managed', status: 'unreadable' };
        }
      }
      try {
        const { files } = await readInstructions(workspace.id);
        const agents = files.find((f) => f.name === 'AGENTS.md');
        return {
          workspace,
          ruleset,
          mode: 'prompt',
          status: rulesetSyncStatus(agents?.exists ? agents.content : null, ruleset),
        };
      } catch {
        return { workspace, ruleset, mode: 'prompt', status: 'unreadable' };
      }
    })
  );
}

export interface ManagedRulesetApplyApi {
  applyRulesetSync: (
    workspaceId: string,
    body?: {
      rulesetId?: string;
      isBuiltinEdited?: boolean;
      snapshots?: RulesetPlanResponse['snapshots'];
    }
  ) => Promise<RulesetApplyResponse>;
}

/**
 * Applies the deterministic managed ruleset to a target repo without creating or starting any chat.
 * Locally edited blocks are always kept as-is (never overwritten in bulk sync).
 */
export async function applyManagedRulesetSync(
  api: ManagedRulesetApplyApi,
  target: RulesetSyncTarget
): Promise<{ ok: boolean; message: string; result: RulesetApplyResponse }> {
  const result = await api.applyRulesetSync(target.workspace.id, {
    rulesetId: BUILTIN_RULESET_ID,
    isBuiltinEdited: false,
    snapshots: target.plan?.snapshots,
  });
  if (!result.ok) {
    const message =
      result.postReason === 'turn-running'
        ? 'Skipped: turn running'
        : result.postReason === 'files-changed'
          ? 'Skipped: files changed'
          : `Failed: ${result.error ?? 'conflict'}`;
    return { ok: false, message, result };
  }
  const parts: string[] = [];
  if (result.writtenFiles.length > 0) {
    parts.push(`Updated ${result.writtenFiles.length} file${result.writtenFiles.length === 1 ? '' : 's'}`);
  } else {
    parts.push('Already in sync');
  }
  if (result.skippedBlocks.length > 0) {
    parts.push(`${result.skippedBlocks.length} local edit${result.skippedBlocks.length === 1 ? '' : 's'} kept`);
  }
  return { ok: true, message: parts.join(' · '), result };
}

type CreateInput = ReturnType<typeof newChatSettingsFrom>['create'] & { workspaceId: string; title: string };

export interface RulesetSyncApi {
  createSession: (input: CreateInput) => Promise<{ session: Session }>;
  updateSession: (
    id: string,
    patch: ReturnType<typeof newChatSettingsFrom>['patch']
  ) => Promise<{ session: Session }>;
  queueTurn: (sessionId: string, prompt: string, modelId?: string, attachments?: undefined, waitForRepo?: boolean) => Promise<unknown>;
}

/**
 * Starts the two-phase sync prompt in a new chat of the target repo, with the agent settings of
 * `source`. Used only for custom (or edited built-in) rulesets. It goes through the turn queue,
 * so a repo where chats or job chains are working waits its turn.
 */
export async function startRulesetSync(
  api: RulesetSyncApi,
  target: RulesetSyncTarget,
  source: Session | null,
  onChatCreated: (session: Session) => void
): Promise<void> {
  const chat = newChatSettingsFrom(source);
  let { session } = await api.createSession({
    ...chat.create,
    workspaceId: target.workspace.id,
    title: `Sync ruleset: ${target.ruleset.name}`,
  });
  if (source && needsSettingsPatch(session, chat.patch)) {
    ({ session } = await api.updateSession(session.id, chat.patch));
  }
  onChatCreated(session);
  await api.queueTurn(session.id, buildRulesetSyncPrompt(target.ruleset), session.modelId ?? undefined, undefined, true);
}
