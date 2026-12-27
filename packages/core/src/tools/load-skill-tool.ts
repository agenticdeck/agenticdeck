import { listSkills } from '../skills/skills.js';
import type { AgentTool } from './types.js';

export const LOAD_SKILL_TOOL_NAME = 'load_skill';

/** Returns a skill's instructions; the agent loop registers it when the folder has skills. */
export const loadSkillTool: AgentTool = {
  name: LOAD_SKILL_TOOL_NAME,
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: LOAD_SKILL_TOOL_NAME,
      description: 'Load the full instructions of one of the skills listed under [Skills].',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Skill name' } },
        required: ['name'],
      },
    },
  },
  describeAction: (args) => `Load skill: ${String(args.name ?? '')}`,
  execute: async (args, ctx, toolCallId) => {
    const wanted = String(args.name ?? '').trim().toLowerCase();
    const skills = await listSkills(ctx.workspacePath);
    const skill = skills.find((s) => s.name === wanted);
    if (!skill) {
      return {
        toolCallId,
        name: LOAD_SKILL_TOOL_NAME,
        isError: true,
        content: `No skill named "${wanted}". Available: ${skills.map((s) => s.name).join(', ') || 'none'}.`,
      };
    }
    const folder = skill.file.slice(0, skill.file.lastIndexOf('/'));
    return {
      toolCallId,
      name: LOAD_SKILL_TOOL_NAME,
      isError: false,
      content: `[Skill "${skill.name}", folder ${folder}: files it mentions are relative to this folder]\n\n${skill.body}`,
    };
  },
};
