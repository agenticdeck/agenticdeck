import readline from 'node:readline';
import type {
  AgentEvent,
  ApprovalMode,
  ApprovalRequest,
  CheckpointInfo,
  Session,
  Workspace,
} from '@local-code/core';
import type { DaemonHttpClient } from './daemon-client.js';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
};

export interface PortableTuiOptions {
  client: DaemonHttpClient;
  workspace: Workspace;
  initialSession: Session;
  initialModel: string | null;
  onCleanup?: () => Promise<void>;
}

/**
 * Pure-Node interactive ANSI terminal UI used in single-executable (SEA) builds
 * so `local_code.exe tui` works across Windows PowerShell, cmd.exe, and Unix
 * terminals with zero WASM/native dependencies.
 */
export async function startPortableTui(options: PortableTuiOptions): Promise<void> {
  const { client, workspace, initialModel, onCleanup } = options;
  let session = options.initialSession;
  let checkpoints: CheckpointInfo[] = [];
  let running = false;
  let pendingApproval: ApprovalRequest | null = null;
  let closeWs: (() => void) | null = null;

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });

  const promptLine = () => {
    if (pendingApproval) {
      rl.setPrompt(`${ANSI.yellow}[y] Approve / [e] Auto-Edit / [n] Reject > ${ANSI.reset}`);
    } else if (running) {
      rl.setPrompt('');
    } else {
      rl.setPrompt(`${ANSI.green}local_code❯ ${ANSI.reset}`);
    }
    if (!running || pendingApproval) {
      rl.prompt();
    }
  };

  const subscribeSession = (sessionId: string) => {
    closeWs?.();
    closeWs = client.connectEvents(sessionId, (evt: AgentEvent) => {
      switch (evt.type) {
        case 'turn_start':
          running = true;
          break;
        case 'thinking_delta':
          process.stdout.write(`${ANSI.dim}${evt.delta}${ANSI.reset}`);
          break;
        case 'text_delta':
          process.stdout.write(evt.delta);
          break;
        case 'assistant_message':
          process.stdout.write('\n');
          break;
        case 'tool_call_start':
          console.log(`${ANSI.yellow}⚙ Running ${evt.toolCall.name}...${ANSI.reset}`);
          break;
        case 'tool_approval_required':
          pendingApproval = evt.request;
          console.log(
            `\n${ANSI.yellow}${ANSI.bold}Approval required (${evt.request.riskLevel}):${ANSI.reset} ${evt.request.description}`
          );
          console.log(`${ANSI.dim}${JSON.stringify(evt.request.toolCall.arguments)}${ANSI.reset}`);
          promptLine();
          break;
        case 'tool_approval_resolved':
          pendingApproval = null;
          break;
        case 'tool_result':
          console.log(
            evt.message.isError
              ? `${ANSI.red}✗ ${evt.message.toolName}: error${ANSI.reset}`
              : `${ANSI.green}✓ ${evt.message.toolName}${evt.message.filePath ? ` (${evt.message.filePath})` : ''}${ANSI.reset}`
          );
          break;
        case 'plan_updated':
          console.log(`${ANSI.cyan}Plan updated (${evt.plan.length} steps)${ANSI.reset}`);
          break;
        case 'checkpoint_created':
          checkpoints = [evt.checkpoint, ...checkpoints];
          break;
        case 'turn_complete':
          running = false;
          pendingApproval = null;
          console.log('');
          promptLine();
          break;
        case 'turn_error':
          running = false;
          pendingApproval = null;
          console.log(`\n${ANSI.red}Error: ${evt.error}${ANSI.reset}\n`);
          promptLine();
          break;
      }
    });
  };

  const initial = await client.getMessages(session.id);
  checkpoints = initial.checkpoints;
  subscribeSession(session.id);

  console.log(
    `\n${ANSI.bold}local_code${ANSI.reset} · ${workspace.name} · model: ${session.modelId ?? initialModel ?? 'auto'} · mode: ${session.approvalMode}`
  );
  console.log(
    `${ANSI.dim}Type a prompt or /help (/new, /worktree, /mode, /model, /undo, /status, /exit).${ANSI.reset}\n`
  );

  await new Promise<void>((resolve) => {
    const finish = async () => {
      closeWs?.();
      rl.close();
      await onCleanup?.();
      resolve();
    };

    rl.on('SIGINT', () => {
      if (running) {
        console.log(`\n${ANSI.yellow}Aborting active turn...${ANSI.reset}`);
        void client.abortTurn(session.id);
      } else {
        void finish();
      }
    });

    rl.on('line', async (rawLine) => {
      const line = rawLine.trim();

      if (pendingApproval) {
        const lower = line.toLowerCase();
        const apr = pendingApproval;
        if (lower === 'y' || lower === 'yes') {
          await client.resolveApproval(session.id, apr.approvalId, { approved: true });
        } else if (lower === 'e') {
          await client.resolveApproval(session.id, apr.approvalId, {
            approved: true,
            upgradeMode: 'auto-edit',
          });
          session = { ...session, approvalMode: 'auto-edit' };
        } else {
          await client.resolveApproval(session.id, apr.approvalId, {
            approved: false,
            feedback: lower === 'n' || lower === 'no' ? undefined : line,
          });
        }
        return;
      }

      if (!line || running) {
        promptLine();
        return;
      }

      if (line.startsWith('/')) {
        const parts = line.split(/\s+/);
        const cmd = parts[0].toLowerCase();
        const arg = parts.slice(1).join(' ');
        try {
          if (cmd === '/exit' || cmd === '/quit') {
            await finish();
            return;
          }
          if (cmd === '/help') {
            console.log(
              'Commands: /new | /worktree [branch] | /mode <ask|auto-edit|auto-all> | /model [id] | /undo | /status | /exit'
            );
          } else if (cmd === '/new') {
            const { session: next } = await client.createSession({
              workspaceId: workspace.id,
              modelId: session.modelId ?? initialModel,
              approvalMode: session.approvalMode,
            });
            session = next;
            checkpoints = [];
            subscribeSession(next.id);
            console.log(`Started new session (${next.id}).`);
          } else if (cmd === '/worktree') {
            const { session: next } = await client.createSession({
              workspaceId: workspace.id,
              modelId: session.modelId ?? initialModel,
              approvalMode: session.approvalMode,
              isolatedWorktree: true,
              branchName: arg || undefined,
            });
            session = next;
            checkpoints = [];
            subscribeSession(next.id);
            console.log(`Created isolated worktree session on branch ${next.worktreeBranch}.`);
          } else if (cmd === '/mode') {
            if (arg === 'ask' || arg === 'auto-edit' || arg === 'auto-all') {
              const { session: updated } = await client.updateSession(session.id, {
                approvalMode: arg as ApprovalMode,
              });
              session = updated;
              console.log(`Approval mode set to ${arg}.`);
            } else {
              console.log('Usage: /mode ask | auto-edit | auto-all');
            }
          } else if (cmd === '/model') {
            if (!arg) {
              const { models } = await client.listModels();
              console.log(
                models.length > 0
                  ? `Models: ${models.map((m) => m.id).join(', ')}`
                  : 'No models found in LM Studio.'
              );
            } else {
              const { session: updated } = await client.updateSession(session.id, { modelId: arg });
              session = updated;
              console.log(`Model switched to ${arg}.`);
            }
          } else if (cmd === '/undo') {
            const latest = checkpoints[0];
            if (!latest) {
              console.log('No git checkpoints recorded in this session yet.');
            } else {
              const res = await client.restoreCheckpoint(session.id, latest.id);
              console.log(`Restored checkpoint (${res.restoredFiles} restored, ${res.removedFiles} removed).`);
            }
          } else if (cmd === '/status') {
            const { status } = await client.gitStatus(workspace.id);
            console.log(
              status.isRepo
                ? `Branch: ${status.branch ?? 'HEAD'} · ${status.clean ? 'clean' : `${status.files.length} changed files`}`
                : 'Not a git repository.'
            );
          } else {
            console.log(`Unknown command "${cmd}". Type /help.`);
          }
        } catch (err) {
          console.log(`${ANSI.red}Error: ${err instanceof Error ? err.message : String(err)}${ANSI.reset}`);
        }
        promptLine();
        return;
      }

      try {
        running = true;
        await client.sendTurn(session.id, line, session.modelId ?? initialModel ?? undefined);
      } catch (err) {
        running = false;
        console.log(`${ANSI.red}Error: ${err instanceof Error ? err.message : String(err)}${ANSI.reset}`);
        promptLine();
      }
    });

    promptLine();
  });
}
