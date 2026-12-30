import { truncateToolOutput } from '../context/context-manager.js';
import { matchBaselineCommandDeny } from '../permissions/baseline-safety.js';
import { sanitizeChildEnv } from '../process/env-hygiene.js';
import { spawnIsolatedProcess } from '../process/process-isolation.js';
import { wrapCommandForSandbox } from '../process/sandbox.js';
import { filterShellOutput, saveRawShellOutput } from './shell-output-filter.js';
import type { AgentTool } from './types.js';
import { resolveWorkspacePath } from './types.js';

export const runCommandTool: AgentTool = {
  name: 'run_command',
  riskLevel: 'shell',
  schema: {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        'Execute a shell command inside the workspace (for builds, typechecks, tests, package installation, etc.).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run.' },
          cwd: { type: 'string', description: 'Optional relative working directory.' },
          timeout_ms: {
            type: 'integer',
            description: 'Optional timeout in milliseconds (default 60000, max 300000).',
          },
        },
        required: ['command'],
      },
    },
  },
  describeAction: (args) => `Run shell command: ${String(args.command ?? '')}`,
  async execute(args, ctx, toolCallId) {
    const command = String(args.command ?? '').trim();
    if (!command) {
      return { toolCallId, name: this.name, isError: true, content: 'command cannot be empty.' };
    }

    if (ctx.baselineSafety !== false) {
      const denied = matchBaselineCommandDeny(command);
      if (denied) {
        return {
          toolCallId,
          name: this.name,
          isError: true,
          content: `Blocked by baseline safety rule (${denied.id}: deny command "${denied.pattern}").`,
        };
      }
    }

    const { absPath: cwd } = resolveWorkspacePath(ctx.workspacePath, String(args.cwd ?? '.'));
    const timeoutMs = Math.min(300_000, Math.max(1000, Number(args.timeout_ms ?? 60_000) || 60_000));

    const rawEnv: NodeJS.ProcessEnv = { ...process.env, PAGER: 'cat', CI: '1' };
    const env =
      ctx.envHygiene === false || (typeof ctx.envHygiene === 'object' && ctx.envHygiene.enabled === false)
        ? rawEnv
        : sanitizeChildEnv(
            rawEnv,
            typeof ctx.envHygiene === 'object'
              ? { profile: 'shell', ...ctx.envHygiene }
              : { profile: 'shell' }
          );

    let spawnCmd = command;
    let spawnArgs: string[] = [];
    let spawnCwd = cwd;
    let spawnShell = true;
    let spawnEnv = env;

    if (ctx.sandbox && ctx.sandbox.mode !== 'off') {
      const shellBin = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
      const shellArgs = process.platform === 'win32' ? ['/c', command] : ['-c', command];
      try {
        const wrapped = wrapCommandForSandbox(shellBin, shellArgs, cwd, ctx.sandbox, { env });
        spawnCmd = wrapped.command;
        spawnArgs = wrapped.args;
        spawnCwd = wrapped.cwd;
        spawnShell = false;
        if (wrapped.envOverrides) {
          spawnEnv = { ...env, ...wrapped.envOverrides };
        }
      } catch (err) {
        return {
          toolCallId,
          name: this.name,
          isError: true,
          content: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const isolated = await spawnIsolatedProcess(spawnCmd, spawnArgs, {
      cwd: spawnCwd,
      shell: spawnShell,
      env: spawnEnv,
      label: 'AgenticDeck shell command',
      scopePrefix: 'shell',
    });
    const { child } = isolated;

    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      output: string;
      timedOut: boolean;
      aborted: boolean;
    }>((resolve) => {
      let output = '';
      let timedOut = false;
      let aborted = false;
      let settled = false;
      const maxCapture = 200_000;

      const append = (chunk: Buffer) => {
        if (output.length < maxCapture) {
          output += chunk.toString('utf8');
        }
      };

      const finish = (res: {
        code: number | null;
        signal: NodeJS.Signals | null;
        output: string;
        timedOut: boolean;
        aborted: boolean;
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.signal?.removeEventListener('abort', onAbort);
        void Promise.race([
          isolated.cleanupSurvivors({ graceMs: 500 }),
          new Promise<void>((r) => setTimeout(r, 2000).unref()),
        ]).then(() => resolve(res));
      };

      child.stdout?.on('data', append);
      child.stderr?.on('data', append);

      const timer = setTimeout(() => {
        timedOut = true;
        void isolated.terminateTree({ graceMs: 1500 });
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        void isolated.terminateTree({ graceMs: 1500 });
      };
      if (ctx.signal?.aborted) onAbort();
      else ctx.signal?.addEventListener('abort', onAbort, { once: true });

      child.on('error', (err) => {
        finish({
          code: 1,
          signal: null,
          output: `${output}\nProcess error: ${err.message}`,
          timedOut,
          aborted,
        });
      });

      child.on('close', (code, signal) => {
        finish({ code, signal, output, timedOut, aborted });
      });
    });

    const rawOutput = result.output.trim() || '(no output)';
    const filtered = filterShellOutput(rawOutput, { command, exitCode: result.code });
    let filteredBody = filtered.text || '(no output)';
    if (filtered.significant && ctx.overflowDir) {
      const rawPath = await saveRawShellOutput(rawOutput, ctx.overflowDir);
      if (rawPath) {
        filteredBody += `\n[Filtered ${filtered.removedBytes} chars (${filtered.removedLines} lines) of noise. Full raw output saved to: ${rawPath}]`;
      }
    }

    const truncated = await truncateToolOutput(
      filteredBody,
      10_000,
      ctx.overflowDir,
      'cmd'
    );

    const statusLine = result.aborted
      ? 'Command aborted by user.'
      : result.timedOut
        ? `Command timed out after ${timeoutMs}ms.`
        : `Exit code: ${result.code ?? 'null'}`;

    return {
      toolCallId,
      name: this.name,
      isError: result.timedOut || result.aborted || (result.code !== null && result.code !== 0),
      content: `${statusLine}\n\n${truncated}`,
      metadata: {
        exitCode: result.code,
        timedOut: result.timedOut,
      },
    };
  },
};
