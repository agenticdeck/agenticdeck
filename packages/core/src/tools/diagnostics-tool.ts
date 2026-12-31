import { formatDiagnostics, type FileDiagnostics } from '../lsp/format.js';
import { runCommandTool } from './shell-tool.js';
import { isPathInsideWorkspace, resolveWorkspacePath, type AgentTool } from './types.js';

const CHECK_TIMEOUT_MS = 300_000;

export const diagnosticsTool: AgentTool = {
  name: 'diagnostics',
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: 'diagnostics',
      description:
        'Report compile/type errors from the language server, for one file or for every file checked so far. ' +
        "With check=true (or when no language server is available) it runs the folder's check command, if the user set one.",
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File to check. Omit for all files checked so far.' },
          check: { type: 'boolean', description: "Run the folder's whole-project check command instead." },
        },
      },
    },
  },
  describeAction: (args) =>
    args.check ? 'Run the folder check command' : `Check errors in ${String(args.path ?? 'open files')}`,

  async resolveShellCommand(args, ctx) {
    const command = ctx.getCheckCommand?.()?.trim();
    if (!command) return null;
    if (args.check === true || !ctx.diagnostics) return command;
    const filePath = String(args.path ?? '').trim();
    if (!filePath) return ctx.diagnostics.openFiles(ctx.workspacePath).length ? null : command;
    const { absPath } = resolveWorkspacePath(ctx.workspacePath, filePath);
    return (await ctx.diagnostics.canCheck(ctx.workspacePath, absPath)) ? null : command;
  },

  async execute(args, ctx, toolCallId) {
    const reply = (content: string, isError = false) => ({ toolCallId, name: 'diagnostics', isError, content });

    // Only ever the command that went through the permission rules and the approval gate
    if (ctx.approvedCommand) {
      const run = await runCommandTool.execute(
        { command: ctx.approvedCommand, timeout_ms: CHECK_TIMEOUT_MS },
        ctx,
        toolCallId
      );
      return { ...run, name: 'diagnostics', content: `Check command: ${ctx.approvedCommand}\n${run.content}` };
    }
    if (args.check === true) {
      return reply('No check command is set for this folder (the user can set one in the chat settings).', true);
    }
    const lsp = ctx.diagnostics;
    if (!lsp) return reply('Code diagnostics are not available.', true);

    const filePath = String(args.path ?? '').trim();
    const targets = filePath
      ? [resolveWorkspacePath(ctx.workspacePath, filePath).absPath]
      : lsp.openFiles(ctx.workspacePath).filter((p) => isPathInsideWorkspace(ctx.workspacePath, p));
    if (targets.length === 0) {
      return reply('No files checked yet. Pass a path, or set a check command for this folder in the chat settings.');
    }

    const files: FileDiagnostics[] = [];
    const problems = new Set<string>();
    for (const target of targets) {
      if (ctx.signal?.aborted) break;
      const result = await lsp.checkFile(ctx.workspacePath, target, ctx.signal);
      if (result.status === 'ok') files.push(result.file);
      else problems.add(result.message);
    }
    const errors = formatDiagnostics(files);
    const parts: string[] = [];
    if (errors) parts.push(`${errors.count} error(s):\n${errors.text}`);
    else if (files.length) parts.push(`No errors in ${files.length === 1 ? files[0]!.path : `${files.length} files`}.`);
    parts.push(...problems);
    return reply(parts.join('\n'), files.length === 0);
  },
};
