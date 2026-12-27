export interface FormattedToolActivity {
  headline: string;
  subline: string | null;
  isShell: boolean;
  isMcp: boolean;
  badgeLabel: string;
}

function basename(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || filePath;
}

function truncateLine(text: string, maxLen = 220): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

/**
 * Formats a tool invocation (from Claude Code CLI or LM Studio) into a concise
 * human-readable headline plus an indented command/path sub-line (e.g. `$ cd ...`).
 */
export function formatToolActivity(
  toolName: string | undefined,
  args?: Record<string, unknown>,
  fallbackFilePath?: string
): FormattedToolActivity {
  const name = toolName || 'tool';
  const a = args ?? {};
  const isMcp = name.startsWith('mcp__');
  const isShell = name === 'Bash' || name === 'run_command';
  const desc = typeof a.description === 'string' && a.description.trim() ? a.description.trim() : null;

  let badgeLabel = name;
  if (isMcp) {
    const parts = name.split('__').filter(Boolean);
    badgeLabel = parts.length >= 3 ? `${parts[1]}:${parts.slice(2).join('_')}` : name;
  }

  // Local model subagent
  if (name === 'task') {
    return {
      headline: typeof a.description === 'string' && a.description.trim() ? `Subagent: ${a.description.trim()}` : 'Subagent',
      subline: null,
      isShell: false,
      isMcp: false,
      badgeLabel: name,
    };
  }

  // Shell commands (Claude Code Bash, Antigravity run_command, or AgenticDeck run_command)
  if (isShell) {
    const cmd =
      (typeof a.command === 'string' && a.command.trim()) ||
      (typeof a.CommandLine === 'string' && a.CommandLine.trim()) ||
      '';
    return {
      headline: desc || (typeof a.toolAction === 'string' ? a.toolAction : 'Run shell command'),
      subline: cmd ? `$ ${truncateLine(cmd, 340)}` : null,
      isShell: true,
      isMcp: false,
      badgeLabel: name,
    };
  }

  // File read / edit / write tools
  const filePath =
    (typeof a.file_path === 'string' && a.file_path) ||
    (typeof a.path === 'string' && a.path) ||
    (typeof a.Path === 'string' && a.Path) ||
    (typeof a.AbsolutePath === 'string' && a.AbsolutePath) ||
    (typeof a.TargetFile === 'string' && a.TargetFile) ||
    fallbackFilePath ||
    null;

  if (name === 'Read' || name === 'read_file' || name === 'view_file') {
    const range =
      typeof a.offset === 'number' || typeof a.start_line === 'number' || typeof a.StartLine === 'number'
        ? ` (lines ${a.offset ?? a.start_line ?? a.StartLine}${
            a.limit
              ? `+${a.limit}`
              : a.end_line || a.EndLine
                ? `–${a.end_line ?? a.EndLine}`
                : ''
          })`
        : '';
    return {
      headline: desc || (filePath ? `Read ${basename(filePath)}` : 'Read file'),
      subline: filePath ? `${filePath}${range}` : null,
      isShell: false,
      isMcp: false,
      badgeLabel: name,
    };
  }

  if (
    name === 'Edit' ||
    name === 'MultiEdit' ||
    name === 'edit_file' ||
    name === 'replace_file_content' ||
    name === 'Write' ||
    name === 'write_file' ||
    name === 'write_to_file'
  ) {
    const verb =
      name === 'Write' || name === 'write_file' || name === 'write_to_file' ? 'Write' : 'Edit';
    return {
      headline: desc || (filePath ? `${verb} ${basename(filePath)}` : `${verb} file`),
      subline: filePath,
      isShell: false,
      isMcp: false,
      badgeLabel: name,
    };
  }

  if (name === 'Grep' || name === 'grep') {
    const pattern = typeof a.pattern === 'string' ? a.pattern : '';
    const target = typeof a.path === 'string' ? a.path : '.';
    return {
      headline: desc || (pattern ? `Search "${truncateLine(pattern, 60)}"` : 'Search files'),
      subline: pattern ? `/${truncateLine(pattern, 120)}/ in ${target}` : null,
      isShell: false,
      isMcp: false,
      badgeLabel: name,
    };
  }

  if (name === 'Glob' || name === 'glob' || name === 'list_dir') {
    const pattern = typeof a.pattern === 'string' ? a.pattern : typeof a.path === 'string' ? a.path : '';
    return {
      headline: desc || (name === 'list_dir' ? 'List directory' : 'Find files'),
      subline: pattern ? truncateLine(pattern, 160) : null,
      isShell: false,
      isMcp: false,
      badgeLabel: name,
    };
  }

  // MCP tools (e.g. Blender MCP)
  if (isMcp) {
    const parts = name.split('__').filter(Boolean);
    const server = parts[1] ? parts[1].charAt(0).toUpperCase() + parts[1].slice(1) : 'MCP';
    const tool = parts.slice(2).join('_') || name;
    let sub: string | null = null;
    if (typeof a.code === 'string' && a.code.trim()) {
      sub = truncateLine(a.code.replace(/\s+/g, ' '), 200);
    } else if (Object.keys(a).length > 0) {
      sub = truncateLine(
        Object.entries(a)
          .slice(0, 4)
          .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
          .join(' · '),
        200
      );
    }
    return {
      headline: desc || `${server} · ${tool}`,
      subline: sub,
      isShell: false,
      isMcp: true,
      badgeLabel,
    };
  }

  // Generic tool fallback
  const entries = Object.entries(a);
  const subline =
    filePath ||
    (entries.length > 0
      ? truncateLine(
          entries
            .slice(0, 3)
            .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
            .join(' · '),
          180
        )
      : null);

  return {
    headline: desc || name,
    subline,
    isShell: false,
    isMcp: false,
    badgeLabel,
  };
}
