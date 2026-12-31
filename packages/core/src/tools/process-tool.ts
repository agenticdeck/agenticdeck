import type { AgentTool } from './types.js';
import { resolveWorkspacePath } from './types.js';

export const manageProcessTool: AgentTool = {
  name: 'manage_process',
  riskLevel: 'shell',
  schema: {
    type: 'function',
    function: {
      name: 'manage_process',
      description:
        'Start, stop, list, or inspect logs of long-running background dev servers (e.g. Vite, Node, Python HTTP server) for live previewing apps and games.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['start', 'stop', 'list', 'logs'],
            description: 'Process management action.',
          },
          command: {
            type: 'string',
            description: 'Command to launch (required for start, e.g. "npm run dev").',
          },
          name: {
            type: 'string',
            description: 'Optional human-friendly label (e.g. "game-dev-server").',
          },
          cwd: {
            type: 'string',
            description: 'Optional relative working directory (for start).',
          },
          process_id: {
            type: 'string',
            description: 'Managed process ID (required for stop or logs).',
          },
          tail_lines: {
            type: 'integer',
            description: 'Number of recent log lines to return (for logs, default 60).',
          },
        },
        required: ['action'],
      },
    },
  },
  describeAction: (args) => {
    const action = String(args.action ?? '');
    if (action === 'start') return `Start background process: ${String(args.command ?? '')}`;
    if (action === 'stop') return `Stop process ${String(args.process_id ?? '')}`;
    if (action === 'logs') return `Read logs for process ${String(args.process_id ?? '')}`;
    return 'List managed background processes';
  },
  async execute(args, ctx, toolCallId) {
    if (!ctx.processes) {
      return {
        toolCallId,
        name: this.name,
        isError: true,
        content: 'Background process manager is not enabled in this runtime.',
      };
    }

    const action = String(args.action ?? '');

    if (action === 'list') {
      const list = ctx.processes.list(ctx.workspacePath);
      if (list.length === 0) {
        return { toolCallId, name: this.name, content: 'No managed processes in this workspace.' };
      }
      const lines = list.map(
        (p) =>
          `${p.id} [${p.status}] ${p.name} — cmd: "${p.command}"${p.detectedUrl ? ` — URL: ${p.detectedUrl}` : ''}${p.sandboxNote ? ` — Note: ${p.sandboxNote}` : ''}`
      );
      return { toolCallId, name: this.name, content: lines.join('\n') };
    }

    if (action === 'logs') {
      const id = String(args.process_id ?? '');
      const proc = ctx.processes.get(id);
      if (!proc) {
        return { toolCallId, name: this.name, isError: true, content: `Process not found: ${id}` };
      }
      const tail = Number(args.tail_lines ?? 60) || 60;
      const logs = ctx.processes.getLogs(id, tail);
      return {
        toolCallId,
        name: this.name,
        content:
          `Process ${proc.id} (${proc.status}${proc.detectedUrl ? `, ${proc.detectedUrl}` : ''}):\n` +
          (logs.length > 0 ? logs.join('\n') : '(no logs yet)'),
      };
    }

    if (action === 'stop') {
      const id = String(args.process_id ?? '');
      const ok = ctx.processes.stop(id);
      return {
        toolCallId,
        name: this.name,
        isError: !ok,
        content: ok ? `Stopped process ${id}.` : `Process not found: ${id}`,
      };
    }

    if (action === 'start') {
      const command = String(args.command ?? '').trim();
      if (!command) {
        return { toolCallId, name: this.name, isError: true, content: 'command is required for start.' };
      }
      const { absPath: cwd } = resolveWorkspacePath(ctx.workspacePath, String(args.cwd ?? '.'));
      let started;
      try {
        started = ctx.processes.start({
          workspacePath: ctx.workspacePath,
          command,
          name: typeof args.name === 'string' ? args.name : undefined,
          cwd,
          sandbox: ctx.sandbox,
          envHygiene: ctx.sandbox && ctx.sandbox.mode !== 'off' ? ctx.envHygiene : undefined,
        });
      } catch (err) {
        return {
          toolCallId,
          name: this.name,
          isError: true,
          content: err instanceof Error ? err.message : String(err),
        };
      }

      // Briefly wait up to 1.5s to capture initial startup logs & auto-detected localhost URL
      await new Promise((r) => setTimeout(r, 1500));
      const latest = ctx.processes.get(started.id) ?? started;
      const initialLogs = ctx.processes.getLogs(started.id, 25);

      return {
        toolCallId,
        name: this.name,
        content: [
          `Started process ${latest.id} (${latest.status}).`,
          latest.sandboxNote ? `Note: ${latest.sandboxNote}` : '',
          latest.detectedUrl ? `Detected URL: ${latest.detectedUrl}` : 'No localhost URL detected yet.',
          initialLogs.length > 0 ? `\nInitial output:\n${initialLogs.join('\n')}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        metadata: { process: latest },
      };
    }

    return {
      toolCallId,
      name: this.name,
      isError: true,
      content: `Unknown manage_process action: "${action}".`,
    };
  },
};
