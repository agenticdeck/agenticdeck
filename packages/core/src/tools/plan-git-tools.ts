import type { PlanItem } from '../types/index.js';
import { formatCurrentPlanBlock, truncateToolOutput } from '../context/context-manager.js';
import { isSandboxActive, resolveWorkspacePath, type AgentTool } from './types.js';

export const updatePlanTool: AgentTool = {
  name: 'update_plan',
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: 'update_plan',
      description:
        'Create or update the structured implementation plan checklist for this session. Use this on multi-step tasks to track progress.',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: 'Ordered list of plan steps.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: {
                  type: 'string',
                  enum: ['pending', 'in_progress', 'completed', 'blocked'],
                },
              },
              required: ['id', 'title', 'status'],
            },
          },
        },
        required: ['items'],
      },
    },
  },
  describeAction: () => 'Update task plan checklist',
  async execute(args, ctx, toolCallId) {
    const rawItems = Array.isArray(args.items) ? args.items : [];
    const validStatuses = new Set(['pending', 'in_progress', 'completed', 'blocked']);
    const plan: PlanItem[] = rawItems.map((item, idx) => {
      const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const status = String(obj.status ?? 'pending');
      return {
        id: String(obj.id ?? `step_${idx + 1}`),
        title: String(obj.title ?? `Step ${idx + 1}`),
        status: (validStatuses.has(status) ? status : 'pending') as PlanItem['status'],
      };
    });

    ctx.onPlanUpdated?.(plan);

    const content =
      plan.length > 0
        ? `Plan updated (${plan.length} items).\n\n${formatCurrentPlanBlock(plan)}`
        : 'Plan cleared (0 items).';
    return {
      toolCallId,
      name: this.name,
      content,
    };
  },
};

export const gitStatusDiffTool: AgentTool = {
  name: 'git_status_diff',
  riskLevel: 'read',
  schema: {
    type: 'function',
    function: {
      name: 'git_status_diff',
      description: 'Inspect git branch, working tree status, and optional diff for the workspace.',
      parameters: {
        type: 'object',
        properties: {
          include_diff: {
            type: 'boolean',
            description: 'If true, also include the git diff output.',
          },
          staged: {
            type: 'boolean',
            description: 'If true with include_diff, show staged (--cached) diff.',
          },
          file_path: {
            type: 'string',
            description: 'Optional relative file path to scope the diff.',
          },
        },
      },
    },
  },
  describeAction: () => 'Inspect git status and diff',
  async execute(args, ctx, toolCallId) {
    const status = await ctx.git.getStatus(ctx.workspacePath);
    if (!status.isRepo) {
      return {
        toolCallId,
        name: this.name,
        content: 'Workspace is not a git repository.',
      };
    }

    const lines: string[] = [
      `Branch: ${status.branch ?? '(detached)'} (ahead ${status.ahead}, behind ${status.behind})`,
      status.remoteOwner && status.remoteRepo
        ? `GitHub remote: ${status.remoteOwner}/${status.remoteRepo}`
        : 'GitHub remote: none',
      status.clean
        ? 'Working tree: clean'
        : `Changed files (${status.files.length}):\n${status.files
            .map((f) => `  ${f.indexStatus}${f.workTreeStatus} ${f.path}`)
            .join('\n')}`,
    ];

    if (args.include_diff) {
      const filePath =
        typeof args.file_path === 'string' && args.file_path.trim()
          ? resolveWorkspacePath(ctx.workspacePath, args.file_path).relPath
          : undefined;
      const diff = await ctx.git.getDiff(ctx.workspacePath, {
        staged: Boolean(args.staged),
        filePath,
        disableHooks: isSandboxActive(ctx.sandbox),
      });
      const truncatedDiff = await truncateToolOutput(
        diff || '(empty diff)',
        10_000,
        ctx.overflowDir,
        'git_diff'
      );
      lines.push(`\nDiff:\n${truncatedDiff}`);
    }

    return {
      toolCallId,
      name: this.name,
      content: lines.join('\n'),
    };
  },
};

export const gitBranchCommitTool: AgentTool = {
  name: 'git_branch_commit',
  riskLevel: 'write',
  schema: {
    type: 'function',
    function: {
      name: 'git_branch_commit',
      description: 'Create/switch a git branch or stage and commit local changes.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create_branch', 'checkout_branch', 'commit'],
            description: 'Git action to perform.',
          },
          branch: { type: 'string', description: 'Branch name (for create_branch / checkout_branch).' },
          message: { type: 'string', description: 'Commit message (for commit).' },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of files to stage for commit (defaults to all changes).',
          },
        },
        required: ['action'],
      },
    },
  },
  describeAction: (args) => {
    const action = String(args.action ?? '');
    if (action === 'commit') return `Git commit: "${String(args.message ?? '')}"`;
    return `Git ${action}: ${String(args.branch ?? '')}`;
  },
  async execute(args, ctx, toolCallId) {
    const action = String(args.action ?? '');
    const disableHooks = isSandboxActive(ctx.sandbox);
    if (action === 'create_branch') {
      const branch = String(args.branch ?? '');
      await ctx.git.createBranch(ctx.workspacePath, branch, true, { disableHooks });
      return { toolCallId, name: this.name, content: `Created and switched to branch "${branch}".` };
    }
    if (action === 'checkout_branch') {
      const branch = String(args.branch ?? '');
      await ctx.git.checkoutBranch(ctx.workspacePath, branch, { disableHooks });
      return { toolCallId, name: this.name, content: `Switched to branch "${branch}".` };
    }
    if (action === 'commit') {
      const message = String(args.message ?? '');
      const files = Array.isArray(args.files)
        ? args.files.map((f) => resolveWorkspacePath(ctx.workspacePath, String(f)).relPath)
        : undefined;
      const committed = await ctx.git.stageAndCommit(ctx.workspacePath, message, files, { disableHooks });
      return {
        toolCallId,
        name: this.name,
        content: `Committed ${committed.commitSha.slice(0, 8)}:\n${committed.summary}`,
      };
    }
    return {
      toolCallId,
      name: this.name,
      isError: true,
      content: `Unknown git_branch_commit action: "${action}".`,
    };
  },
};

export const githubPrTool: AgentTool = {
  name: 'github_pr',
  riskLevel: 'network',
  schema: {
    type: 'function',
    function: {
      name: 'github_pr',
      description:
        'Interact with GitHub Pull Requests: push current branch and create a PR, list open PRs, or read PR comments.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create_pr', 'list_prs', 'get_comments'],
            description: 'Pull Request operation.',
          },
          title: { type: 'string', description: 'PR title (required for create_pr).' },
          body: { type: 'string', description: 'PR markdown description (for create_pr).' },
          base: { type: 'string', description: 'Target base branch (defaults to repo default branch).' },
          draft: { type: 'boolean', description: 'Create as draft PR.' },
          pr_number: { type: 'integer', description: 'PR number (required for get_comments).' },
        },
        required: ['action'],
      },
    },
  },
  describeAction: (args) => {
    const action = String(args.action ?? '');
    if (action === 'create_pr') return `Push branch and create GitHub PR: "${String(args.title ?? '')}"`;
    if (action === 'get_comments') return `Fetch comments on GitHub PR #${String(args.pr_number ?? '')}`;
    return 'List GitHub Pull Requests';
  },
  async execute(args, ctx, toolCallId) {
    if (!ctx.github || !ctx.getGitHubToken) {
      return {
        toolCallId,
        name: this.name,
        isError: true,
        content: 'GitHub integration is not initialized in this runtime.',
      };
    }
    const token = await ctx.getGitHubToken();
    if (!token) {
      return {
        toolCallId,
        name: this.name,
        isError: true,
        content: 'Not connected to GitHub. Connect via GitHub OAuth in the Web UI first.',
      };
    }

    const remote = await ctx.git.getRemoteRepo(ctx.workspacePath);
    if (!remote) {
      return {
        toolCallId,
        name: this.name,
        isError: true,
        content: 'Could not find a github.com origin remote in this repository.',
      };
    }

    const action = String(args.action ?? '');
    if (action === 'list_prs') {
      const prs = await ctx.github.listPullRequests(token, remote.owner, remote.repo, 'open');
      if (prs.length === 0) {
        return { toolCallId, name: this.name, content: `No open PRs in ${remote.owner}/${remote.repo}.` };
      }
      const list = prs
        .map((p) => `#${p.number} [${p.headRef} -> ${p.baseRef}] ${p.title} (${p.htmlUrl})`)
        .join('\n');
      return { toolCallId, name: this.name, content: list };
    }

    if (action === 'get_comments') {
      const prNumber = Number(args.pr_number);
      if (!prNumber) {
        return { toolCallId, name: this.name, isError: true, content: 'pr_number is required.' };
      }
      const comments = await ctx.github.getPullRequestComments(token, remote.owner, remote.repo, prNumber);
      if (comments.length === 0) {
        return { toolCallId, name: this.name, content: `PR #${prNumber} has no comments.` };
      }
      const formatted = comments
        .map((c) => {
          const loc = c.path ? ` (${c.path}${c.line ? `:${c.line}` : ''})` : '';
          return `[${c.kind}] @${c.author}${loc}:\n${c.body}`;
        })
        .join('\n\n---\n\n');
      return { toolCallId, name: this.name, content: formatted };
    }

    if (action === 'create_pr') {
      const status = await ctx.git.getStatus(ctx.workspacePath);
      if (!status.branch) {
        return { toolCallId, name: this.name, isError: true, content: 'Cannot create PR from detached HEAD.' };
      }
      const base = String(args.base ?? '') || (await ctx.git.getDefaultBaseBranch(ctx.workspacePath));
      if (status.branch === base) {
        return {
          toolCallId,
          name: this.name,
          isError: true,
          content: `Current branch "${status.branch}" is the base branch. Create a feature branch first.`,
        };
      }
      const title = String(args.title ?? '').trim();
      if (!title) {
        return { toolCallId, name: this.name, isError: true, content: 'PR title is required.' };
      }
      await ctx.git.pushBranch(ctx.workspacePath, status.branch, {
        token,
        setUpstream: true,
        disableHooks: isSandboxActive(ctx.sandbox),
      });
      const pr = await ctx.github.createPullRequest(token, remote.owner, remote.repo, {
        title,
        body: String(args.body ?? ''),
        head: status.branch,
        base,
        draft: Boolean(args.draft),
      });
      return {
        toolCallId,
        name: this.name,
        content: `Created Pull Request #${pr.number}: ${pr.title}\nURL: ${pr.htmlUrl}`,
        metadata: { pr },
      };
    }

    return { toolCallId, name: this.name, isError: true, content: `Unknown github_pr action: "${action}"` };
  },
};
