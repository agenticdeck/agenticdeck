import { spawn } from 'node:child_process';
import { truncateToolOutput } from '../context/context-manager.js';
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

    const { absPath: cwd } = resolveWorkspacePath(ctx.workspacePath, String(args.cwd ?? '.'));
    const timeoutMs = Math.min(300_000, Math.max(1000, Number(args.timeout_ms ?? 60_000) || 60_000));

    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      output: string;
      timedOut: boolean;
      aborted: boolean;
    }>((resolve) => {
      const child = spawn(command, {
        cwd,
        shell: true,
        env: { ...process.env, PAGER: 'cat', CI: '1' },
        windowsHide: true,
      });

      let output = '';
      let timedOut = false;
      let aborted = false;
      const maxCapture = 200_000;

      const append = (chunk: Buffer) => {
        if (output.length < maxCapture) {
          output += chunk.toString('utf8');
        }
      };

      child.stdout?.on('data', append);
      child.stderr?.on('data', append);

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2000).unref();
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        child.kill('SIGTERM');
      };
      ctx.signal?.addEventListener('abort', onAbort, { once: true });

      child.on('error', (err) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener('abort', onAbort);
        resolve({
          code: 1,
          signal: null,
          output: `${output}\nProcess error: ${err.message}`,
          timedOut,
          aborted,
        });
      });

      child.on('close', (code, signal) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener('abort', onAbort);
        resolve({ code, signal, output, timedOut, aborted });
      });
    });

    const truncated = await truncateToolOutput(
      result.output.trim() || '(no output)',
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
