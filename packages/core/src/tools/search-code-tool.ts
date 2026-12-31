import { matchBaselinePathDeny } from '../permissions/baseline-safety.js';
import { isPathInsideWorkspace, type AgentTool } from './types.js';

/** Lines of each result shown to the model; it reads the file for the rest. */
const SNIPPET_LINES = 15;
const SNIPPET_LINE_CHARS = 200;

/** Registered only when the folder's index is ready (see the daemon's `CodeSearchService`). */
export const searchCodeTool: AgentTool = {
  name: 'search_code',
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: 'search_code',
      description:
        'Find code by meaning: describe what you are looking for in plain words and get the closest pieces of the workspace with their path and lines. Use grep for exact names or strings.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What the code does, e.g. "where the login token is refreshed".' },
        },
        required: ['query'],
      },
    },
  },
  describeAction: (args) => `Search code for "${String(args.query ?? '')}"`,
  async execute(args, ctx, toolCallId) {
    const query = String(args.query ?? '').trim();
    if (!query) return { toolCallId, name: this.name, isError: true, content: 'query is required.' };
    if (!ctx.searchCode) {
      return { toolCallId, name: this.name, isError: true, content: 'Search by meaning is not available here.' };
    }
    try {
      const hits = (await ctx.searchCode(query, ctx.signal)).filter((h) => {
        if (!isPathInsideWorkspace(ctx.workspacePath, h.path)) return false;
        if (ctx.baselineSafety !== false && matchBaselinePathDeny(h.path, ctx.workspacePath)) return false;
        return true;
      });
      if (hits.length === 0) return { toolCallId, name: this.name, content: 'No results: the index is empty.' };
      const content = hits
        .map((h) => {
          const lines = h.text.split('\n');
          const shown = lines.slice(0, SNIPPET_LINES).map((l) => l.slice(0, SNIPPET_LINE_CHARS));
          if (lines.length > SNIPPET_LINES) shown.push('...');
          return `${h.path}:${h.startLine}-${h.endLine}\n${shown.join('\n')}`;
        })
        .join('\n\n');
      return { toolCallId, name: this.name, content };
    } catch (err) {
      return {
        toolCallId,
        name: this.name,
        isError: true,
        content: `Search failed: ${err instanceof Error ? err.message : String(err)}. Use grep instead.`,
      };
    }
  },
};
