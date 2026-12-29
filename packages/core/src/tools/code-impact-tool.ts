import { formatCodeImpact, getCodeImpact } from '../context/code-impact.js';
import type { AgentTool } from './types.js';
import { resolveWorkspacePath } from './types.js';

export const codeImpactTool: AgentTool = {
  name: 'code_impact',
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: 'code_impact',
      description:
        'See what a change to a file may break before editing it: the files that import it (direct and depth 2) and its related tests. TS/JS, Python and GDScript.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path of the file you want to change.' },
          symbol: {
            type: 'string',
            description: 'Optional function, class or variable of that file: also lists other files that mention its name.',
          },
        },
        required: ['path'],
      },
    },
  },
  describeAction: (args) =>
    `Check what depends on ${String(args.path ?? '')}${args.symbol ? ` (${String(args.symbol)})` : ''}`,
  async execute(args, ctx, toolCallId) {
    const fail = (content: string) => ({ toolCallId, name: this.name, isError: true, content });
    const input = String(args.path ?? '').trim();
    if (!input) return fail('path is required.');
    // Models write 'run()' or 'Class.method': the last name is what other files contain
    const symbol = String(args.symbol ?? '').trim().replace(/\(.*$/, '').split('.').pop()!;
    if (symbol && !/^[\w$]+$/.test(symbol)) return fail('symbol must be a single name, e.g. "parseConfig".');
    try {
      const rel = resolveWorkspacePath(ctx.workspacePath, input).relPath.replaceAll('\\', '/');
      const impact = await getCodeImpact(ctx.workspacePath, rel, symbol || undefined, ctx.signal);
      if (!impact) return fail(`"${rel}" is not a file of this workspace. Use glob to find its path.`);
      return { toolCallId, name: this.name, content: formatCodeImpact(impact) };
    } catch (err) {
      return fail(`Could not check the impact: ${err instanceof Error ? err.message : String(err)}`);
    }
  },
};
