import { runGit } from '@local-code/core';

function capLines(text: string, max: number): string {
  const lines = text.trimEnd().split(/\r?\n/).filter(Boolean);
  if (lines.length <= max) return lines.join('\n');
  return [...lines.slice(0, max), `… (${lines.length - max} more)`].join('\n');
}

/** The git part of the handover note (branch, status, diff stat, recent commits); '' outside a repo. */
export async function buildWorkspaceState(cwd: string): Promise<string> {
  const git = async (args: string[]) =>
    (await runGit(args, { cwd }).catch(() => ({ stdout: '' }))).stdout.trim();
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch) return '';
  const status = capLines(await git(['status', '--short']), 60);
  const diffStat = capLines(await git(['diff', '--stat', 'HEAD']), 40);
  const recent = await git(['log', '-5', '--oneline']);
  return [
    '<workspace_state>',
    `Branch: ${branch}`,
    `Uncommitted changes (git status --short):\n${status || '(none, working tree clean)'}`,
    ...(diffStat ? [`Diff summary (git diff --stat HEAD):\n${diffStat}`] : []),
    ...(recent ? [`Recent commits:\n${recent}`] : []),
    '</workspace_state>',
  ].join('\n');
}
