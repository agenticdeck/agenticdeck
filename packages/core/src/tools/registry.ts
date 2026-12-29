import type { OpenAIToolSchema } from '../types/index.js';
import type { AgentTool } from './types.js';
import { editFileTool, listDirTool, readFileTool, writeFileTool } from './file-tools.js';
import { globTool, grepTool } from './search-tools.js';
import { codeImpactTool } from './code-impact-tool.js';
import { runCommandTool } from './shell-tool.js';
import { manageProcessTool } from './process-tool.js';
import { diagnosticsTool } from './diagnostics-tool.js';
import { taskTool } from './task-tool.js';
import {
  gitBranchCommitTool,
  githubPrTool,
  gitStatusDiffTool,
  updatePlanTool,
} from './plan-git-tools.js';

export class ToolRegistry {
  private readonly tools = new Map<string, AgentTool>();

  constructor(initialTools?: AgentTool[]) {
    for (const tool of initialTools ?? createDefaultTools()) {
      this.register(tool);
    }
  }

  register(tool: AgentTool): void {
    this.tools.set(tool.name, tool);
  }

  get(name: string): AgentTool | undefined {
    return this.tools.get(name);
  }

  list(): AgentTool[] {
    return Array.from(this.tools.values());
  }

  schemas(): OpenAIToolSchema[] {
    // Deterministic ordering preserves KV-cache prefix stability across turns
    return Array.from(this.tools.values()).map((t) => t.schema);
  }
}

export function createDefaultTools(): AgentTool[] {
  return [
    readFileTool,
    writeFileTool,
    editFileTool,
    listDirTool,
    grepTool,
    globTool,
    codeImpactTool,
    runCommandTool,
    manageProcessTool,
    updatePlanTool,
    diagnosticsTool,
    taskTool,
    gitStatusDiffTool,
    gitBranchCommitTool,
    githubPrTool,
  ];
}
