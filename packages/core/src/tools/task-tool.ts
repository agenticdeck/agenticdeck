import type { AgentTool } from './types.js';

export const TASK_TOOL_NAME = 'task';

/** Tools a subagent gets when the call names none; only those the parent has are given. */
export const SUBAGENT_DEFAULT_TOOLS = ['read_file', 'list_dir', 'grep', 'glob', 'code_impact', 'search_code', 'diagnostics'];

/** Never given to a subagent: no nesting, and the plan belongs to the parent chat. */
export const SUBAGENT_FORBIDDEN_TOOLS = [TASK_TOOL_NAME, 'update_plan'];

/** Delegates a job to a child agent loop (see `agent/subagent.ts`), which the agent loop provides. */
export const taskTool: AgentTool = {
  name: TASK_TOOL_NAME,
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: TASK_TOOL_NAME,
      description:
        'Hand a self-contained job (e.g. exploring the code to answer a question) to a subagent with its own context. It sees nothing of this chat and returns only a final summary. Read-only unless you name other tools. At most 3 per turn.',
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'Short title of the job (a few words)' },
          prompt: {
            type: 'string',
            description: 'Full instructions for the subagent, with all the context it needs and what to report back',
          },
          tools: {
            type: 'array',
            items: { type: 'string' },
            description: `Tool names the subagent may use (default: ${SUBAGENT_DEFAULT_TOOLS.join(', ')})`,
          },
        },
        required: ['description', 'prompt'],
      },
    },
  },
  describeAction: (args) => `Subagent: ${String(args.description ?? 'task')}`,
  execute: async (args, ctx, toolCallId) => {
    if (!ctx.runSubagent) {
      return { toolCallId, name: TASK_TOOL_NAME, isError: true, content: 'Subagents cannot start other subagents.' };
    }
    return ctx.runSubagent(args, toolCallId);
  },
};
