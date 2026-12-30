/**
 * Pure, browser-safe single source of truth for the built-in AgenticDeck project ruleset.
 *
 * Used by:
 * - `packages/core/src/context/ruleset-blocks.ts` & `ruleset-engine.ts` (deterministic managed sync)
 * - `packages/core/src/git/auto-sync.ts` (`branchWorkflowRules`)
 * - `packages/web/src/starter-prompts.ts` (`NEW_PROJECT_STARTER_PROMPT`)
 *
 * Keep this file free of Node.js built-ins so the web bundle can import it directly.
 */

/** ID of the built-in "AgenticDeck" project ruleset (never rename: compatibility rule). */
export const BUILTIN_RULESET_ID = 'localcode';

/** Committed, secret-free per-repo ruleset configuration path (relative to repo root). */
export const RULESET_CONFIG_FILE = '.localcode/ruleset.json';

/** Current schema version of `.localcode/ruleset.json`. */
export const RULESET_CONFIG_VERSION = 1;

export type RulesetSectionId =
  | 'project-conventions'
  | 'branch-workflow'
  | 'start-of-chat-check'
  | 'saving-quota-and-context'
  | 'feature-map'
  | 'doing-a-change'
  | 'testing'
  | 'local-builds'
  | 'releases'
  | 'visual-style'
  | 'local-tools';

export interface RepoRulesetBranches {
  work?: string;
  main?: string;
}

export interface RepoRulesetLanguages {
  /** Language for chat replies (default "the language the user writes in", e.g. "English" or "Spanish"). */
  chat?: string;
  /** Language for code, comments, docs and commit messages (default "English"). */
  code?: string;
  /** Language for the product's own UI/user-facing text (optional). */
  product?: string;
}

export interface RepoRulesetCommands {
  /** Quiet full check command (lint, typecheck, tests). */
  check?: string;
  /** Command to run one feature's tests. */
  singleTest?: string;
  /** Local build command for the product (enables the `local-builds` section). */
  build?: string;
}

/** Secret-free, committed per-repo values stored in `.localcode/ruleset.json`. */
export interface RepoRulesetConfig {
  version?: number;
  rulesetId?: string;
  branches?: RepoRulesetBranches;
  languages?: RepoRulesetLanguages;
  commands?: RepoRulesetCommands;
  /** Optional sections explicitly opted into (e.g. `releases`, `local-builds`). */
  enabledSections?: RulesetSectionId[];
  /** Sections explicitly disabled for this repo. */
  disabledSections?: RulesetSectionId[];
  /** Extra `.claude/settings.json` `permissions.deny` rules (e.g. `Read(./node_modules/**)`). */
  claudeDenyPaths?: string[];
}

export interface ResolvedRepoRulesetConfig {
  version: number;
  rulesetId: string;
  branches: {
    work: string;
    main: string;
  };
  languages: {
    chat: string;
    code: string;
    product: string;
  };
  commands: {
    check: string;
    singleTest: string;
    build: string;
  };
  enabledSections: RulesetSectionId[];
  disabledSections: RulesetSectionId[];
  claudeDenyPaths: string[];
}

export interface RulesetSectionDefinition {
  id: RulesetSectionId;
  title: string;
  /** Optional sections are omitted by default unless enabled by config or `enabledSections`. */
  optional?: boolean;
  /** Short note shown next to the heading in the new-project starter prompt. */
  starterNote?: string;
  defaultEnabled: (config: ResolvedRepoRulesetConfig) => boolean;
  render: (config: ResolvedRepoRulesetConfig) => string;
}

export const ALL_RULESET_SECTION_IDS: readonly RulesetSectionId[] = [
  'project-conventions',
  'branch-workflow',
  'start-of-chat-check',
  'saving-quota-and-context',
  'feature-map',
  'doing-a-change',
  'testing',
  'local-builds',
  'releases',
  'visual-style',
  'local-tools',
];

const SECTION_ID_SET = new Set<string>(ALL_RULESET_SECTION_IDS);

export const DEFAULT_REPO_RULESET_CONFIG: ResolvedRepoRulesetConfig = {
  version: RULESET_CONFIG_VERSION,
  rulesetId: BUILTIN_RULESET_ID,
  branches: {
    work: 'work',
    main: 'main',
  },
  languages: {
    chat: 'the language the user writes in',
    code: 'English',
    product: '',
  },
  commands: {
    check: '',
    singleTest: '',
    build: '',
  },
  enabledSections: [],
  disabledSections: [],
  claudeDenyPaths: [],
};

/** Default `.claude/settings.json` entries merged without removing user content. */
export const DEFAULT_CLAUDE_SETTINGS = {
  $schema: 'https://json.schemastore.org/claude-code-settings.json',
  env: {
    BASH_MAX_OUTPUT_LENGTH: '8000',
    CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: '6000',
  },
  attribution: { commit: '', pr: '' },
  permissions: {
    deny: [
      'Read(./.env)',
      'Read(./.env.*)',
      'Read(./**/.env)',
      'Read(./**/.env.*)',
    ],
  },
} as const;

/** Short, stable FNV-1a 8-hex-char content hash (matches `web/src/utils/rulesets.ts`). */
export function rulesetContentHash(text: string): string {
  let h = 0x811c9dc5;
  const normalized = text.replace(/\r\n/g, '\n').trim();
  for (let i = 0; i < normalized.length; i++) {
    h ^= normalized.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

function containsSecretLikeValue(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some((re) => re.test(value));
}

function cleanSingleLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]+/g, ' ').trim();
}

function cleanBranchName(value: unknown, fallback: string): string {
  const cleaned = cleanSingleLine(value);
  if (!cleaned || /\s/.test(cleaned) || cleaned.includes('..') || cleaned.startsWith('-')) {
    return fallback;
  }
  return cleaned;
}

function cleanSectionList(value: unknown): RulesetSectionId[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<RulesetSectionId>();
  for (const item of value) {
    if (typeof item === 'string' && SECTION_ID_SET.has(item)) {
      seen.add(item as RulesetSectionId);
    }
  }
  return [...seen];
}

function cleanDenyPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    const cleaned = cleanSingleLine(item);
    if (!cleaned || containsSecretLikeValue(cleaned)) continue;
    // Accept full Claude permission syntax (e.g. "Read(./dist/**)") or wrap a bare path glob
    const rule = /^[A-Za-z]+\(.+\)$/.test(cleaned)
      ? cleaned
      : `Read(${cleaned.startsWith('./') ? cleaned : `./${cleaned.replace(/^\/+/, '')}`})`;
    seen.add(rule);
  }
  return [...seen];
}

/** Validates that a raw config object contains no secret-like tokens in string fields. */
export function findConfigSecretErrors(raw: unknown): string[] {
  const errors: string[] = [];
  const visit = (node: unknown, keyPath: string) => {
    if (typeof node === 'string') {
      if (containsSecretLikeValue(node)) {
        errors.push(`Config field "${keyPath}" looks like a secret token and cannot be stored in ${RULESET_CONFIG_FILE}.`);
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => visit(item, `${keyPath}[${i}]`));
      return;
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        visit(v, keyPath ? `${keyPath}.${k}` : k);
      }
    }
  };
  visit(raw, '');
  return errors;
}

/**
 * Normalizes a partial/untrusted config into a clean, secret-free resolved config.
 * Unknown keys are dropped so secrets or unrelated local state never enter `.localcode/ruleset.json`.
 */
export function normalizeRepoRulesetConfig(
  input?: Partial<RepoRulesetConfig> | null,
  fallback?: Partial<RepoRulesetConfig> | null
): ResolvedRepoRulesetConfig {
  const base = fallback ? normalizeRepoRulesetConfig(fallback) : DEFAULT_REPO_RULESET_CONFIG;
  if (!input || typeof input !== 'object') return {
    ...base,
    branches: { ...base.branches },
    languages: { ...base.languages },
    commands: { ...base.commands },
    enabledSections: [...base.enabledSections],
    disabledSections: [...base.disabledSections],
    claudeDenyPaths: [...base.claudeDenyPaths],
  };

  const rulesetId = cleanSingleLine(input.rulesetId) || base.rulesetId;
  const work = cleanBranchName(input.branches?.work, base.branches.work);
  const main = cleanBranchName(input.branches?.main, base.branches.main);

  const chatRaw = cleanSingleLine(input.languages?.chat);
  const codeRaw = cleanSingleLine(input.languages?.code);
  const productRaw =
    input.languages && 'product' in input.languages
      ? cleanSingleLine(input.languages.product)
      : base.languages.product;

  const checkRaw =
    input.commands && 'check' in input.commands ? cleanSingleLine(input.commands.check) : base.commands.check;
  const singleTestRaw =
    input.commands && 'singleTest' in input.commands
      ? cleanSingleLine(input.commands.singleTest)
      : base.commands.singleTest;
  const buildRaw =
    input.commands && 'build' in input.commands ? cleanSingleLine(input.commands.build) : base.commands.build;

  const enabledSections =
    'enabledSections' in input ? cleanSectionList(input.enabledSections) : [...base.enabledSections];
  const disabledSections =
    'disabledSections' in input ? cleanSectionList(input.disabledSections) : [...base.disabledSections];
  const claudeDenyPaths =
    'claudeDenyPaths' in input ? cleanDenyPaths(input.claudeDenyPaths) : [...base.claudeDenyPaths];

  return {
    version: RULESET_CONFIG_VERSION,
    rulesetId,
    branches: { work, main },
    languages: {
      chat: chatRaw && !containsSecretLikeValue(chatRaw) ? chatRaw : base.languages.chat,
      code: codeRaw && !containsSecretLikeValue(codeRaw) ? codeRaw : base.languages.code,
      product: productRaw && !containsSecretLikeValue(productRaw) ? productRaw : '',
    },
    commands: {
      check: checkRaw && !containsSecretLikeValue(checkRaw) ? checkRaw : '',
      singleTest: singleTestRaw && !containsSecretLikeValue(singleTestRaw) ? singleTestRaw : '',
      build: buildRaw && !containsSecretLikeValue(buildRaw) ? buildRaw : '',
    },
    enabledSections,
    disabledSections,
    claudeDenyPaths,
  };
}

/** Converts a resolved config into a minimal, deterministic, secret-free JSON object for `.localcode/ruleset.json`. */
export function serializeRepoRulesetConfig(config: ResolvedRepoRulesetConfig): RepoRulesetConfig {
  const out: RepoRulesetConfig = {
    version: RULESET_CONFIG_VERSION,
    rulesetId: config.rulesetId,
    branches: {
      work: config.branches.work,
      main: config.branches.main,
    },
    languages: {
      chat: config.languages.chat,
      code: config.languages.code,
      ...(config.languages.product ? { product: config.languages.product } : {}),
    },
  };
  const commands: RepoRulesetCommands = {};
  if (config.commands.check) commands.check = config.commands.check;
  if (config.commands.singleTest) commands.singleTest = config.commands.singleTest;
  if (config.commands.build) commands.build = config.commands.build;
  if (Object.keys(commands).length > 0) out.commands = commands;
  if (config.enabledSections.length > 0) out.enabledSections = [...config.enabledSections];
  if (config.disabledSections.length > 0) out.disabledSections = [...config.disabledSections];
  if (config.claudeDenyPaths.length > 0) out.claudeDenyPaths = [...config.claudeDenyPaths];
  return out;
}

/** Renders the `branch-workflow` section body (also used by `auto-sync.ts`). */
export function renderBranchWorkflowBody(workBranch: string, mainBranch: string): string {
  return `## Branch workflow

- All work in this repo happens on the \`${workBranch}\` branch, shared by every chat and agent.
- Never commit to, push to, or merge into \`${mainBranch}\` yourself. \`${mainBranch}\` only gets work when the user asks to merge \`${workBranch}\` (via a pull request). Don't open pull requests unless asked.
- Before starting a task, make sure you have GitHub's latest version: \`git fetch origin\`, \`git switch ${workBranch}\`, then \`git pull --ff-only origin ${workBranch}\`. AgenticDeck also does this automatically when "Always push" is on.
- Never force-push, rewrite the history of \`${workBranch}\` or \`${mainBranch}\`, or discard local changes. On a conflict or a failed update, stop and tell the user; if GitHub can't be reached, say this copy may be out of date. Only exception: when AgenticDeck asks a chain job's own chat to resolve a merge conflict in its worktree, resolve it there as that message says.
- The \`localcode-chats\` branch holds AgenticDeck's encrypted chat sync and is managed by the app: never check it out, commit to it or push it yourself. Only the app force-pushes it (when it squashes that branch), never \`${workBranch}\` or \`${mainBranch}\`.
- When the chat runs in AgenticDeck with "Always push" on, AgenticDeck commits and pushes every change to \`origin/${workBranch}\` after each chat turn, so you don't need to push. When you mention this, say AgenticDeck will commit and push to \`${workBranch}\` **at the end of this reply** (not "after this reply", which sounds like it waits for another message). Otherwise (Claude Code, Antigravity or another tool on its own), when a task is finished and tested, commit with a clear message and \`git push origin ${workBranch}\`; this is approved in advance. Then repeat the sync check: it must say \`0 0\`.
- If a tool forces a separate worktree or temporary branch, bring the result back into \`${workBranch}\`, push it, and update the user's own folder.
- No AI or model names in commits or code. Never commit secrets.`;
}

function renderProjectConventions(config: ResolvedRepoRulesetConfig): string {
  const { chat, code, product } = config.languages;
  const productPart = product ? ` Product text: ${product}.` : '';
  const commandParts: string[] = [];
  if (config.commands.check) commandParts.push(`full check: \`${config.commands.check}\``);
  if (config.commands.singleTest) commandParts.push(`single-feature test: \`${config.commands.singleTest}\``);
  if (config.commands.build) commandParts.push(`local build: \`${config.commands.build}\``);
  const commandsLine =
    commandParts.length > 0
      ? `\n- Commands: ${commandParts.join('; ')}.`
      : '\n- Keep exact build, run, test and publish commands (including a quiet check command and a single-feature test command) documented in this repository.';

  return `## Project conventions

- Languages: reply in ${chat}; write code, comments, docs and commit messages in ${code}.${productPart}${commandsLine}
- Keep files focused and parallel-friendly: aim for under ~300 lines and split by feature/domain before a file passes ~500 lines—especially shared hubs (routers, state stores, command/API registries, storage/service layers) that parallel chain jobs would otherwise collide on.
- Single source of truth across boundaries: avoid hand-mirroring DTOs, IPC/API wrappers, or version numbers across many files; prefer codegen, macros, shared schemas, or one canonical source.
- Never read or commit secrets (such as \`.env\`) or search inside large generated folders.
- GitHub Actions free tier shares 500 MB of artifact storage across the whole account: in release workflows, stage build outputs directly on a draft GitHub Release (\`gh release upload\`) instead of \`actions/upload-artifact\` (and set \`retention-days: 1\` for any non-release artifacts), so releases never hit the artifact storage quota.`;
}

function renderStartOfChatCheck(config: ResolvedRepoRulesetConfig): string {
  const work = config.branches.work;
  return `## Check at the start of every chat

Before anything else, even a question, run \`git fetch origin\`, \`git status -sb\` and \`git rev-list --left-right --count HEAD...origin/${work}\`. Report the result in one line and act on it:

| Result | Action |
|---|---|
| \`0 0\`, nothing changed | Carry on. |
| Only GitHub ahead | \`git pull --ff-only origin ${work}\`; say what came in. |
| Only this computer ahead | Push to \`origin/${work}\`; say so. |
| Uncommitted files | List them. Another chat may be using them: ask before committing, never discard them. |
| Both have new commits | Stop and tell the user. |
| Not on \`${work}\` | Switch if nothing is uncommitted; otherwise ask. |
| GitHub unreachable | Say this copy may be out of date. |

Check again before a change if the chat has been idle.`;
}

function renderSavingQuotaAndContext(): string {
  return `## Saving quota and context

Every step re-reads the whole chat, so long chats cost more quota on cloud agents (Claude Code, Antigravity) and fill the context window (especially on local models). Local models have no quota cost: for them keep every rule that improves productivity, planning, organisation (such as \`GLOSSARY.md\`) and context efficiency, with exceptions only where a rule exists just to save paid quota. None of this is a reason to skip tests or to guess instead of reading what a change needs.

- Several big jobs: a request with several large parts, a plan or roadmap you just wrote, or "do all of this". Don't offer to start here, and don't wait to be asked whether to split. In that same answer, say that separate chats would probably use less quota and keep context cleaner, then give the split right away:
  - Numbered jobs in order, each in its own code block under a bold title that states its exact prerequisites (\`waits for: nothing\`, \`after Job 1\`, \`after Job 2 and 3\`) and proposes a model and effort matching the job's complexity (stronger model / higher effort for architecture or hard bugs, lighter model / lower effort for straightforward work). Keep this exact shape so AgenticDeck can read the dependency graph: the bold title on its own line (for example \`**Job 2: Build the UI (after Job 1; Model: Sonnet, Effort: medium)**\`), then the code block right below it with nothing in between, and the whole prompt inside the block.
  - In AgenticDeck the user can run the whole list with **Run as chain** under the reply: each job runs in its own new chat, with independent jobs running in parallel in isolated git worktrees (when "Always push" is on; otherwise one at a time) and merging back when done (based on the \`(after Job N)\` / \`(waits for: nothing)\` titles), and proposed models mapped to the equivalent tier of whichever agent runs the chain.
  - Each message is self-contained: what to build, where the details are (for example, a section of a doc in \`docs/\`), which \`GLOSSARY.md\` entries to read, what is out of scope, which tests to add and run, updating \`GLOSSARY.md\` (or writing glossary notes, see Feature map), and the local build if the project has one.
  - Decide what can really run in parallel: jobs may run at the same time only if they don't change the same files and neither needs the other's result (worktrees only delay a clash until the merge). Chain the others with \`after Job N\`, listing every number (\`after Job 1, 2 and 3\`; no ranges, "all previous" or job names); a title without a dependency note waits for every earlier job. Shared files such as lockfiles or version numbers count too unless the edits are in clearly separate places; \`GLOSSARY.md\` does not, because chain jobs write notes instead (see Feature map). Say which jobs can run at the same time, and when to publish a release if the project has releases.
  - A chain with parallel jobs ends with one more job after all the others (its title lists every number) that applies the notes in \`docs/glossary-notes/\` to \`GLOSSARY.md\`, deletes them and runs the full tests.
  - Wait for the user's choice. If they want everything in one chat, do it without asking again. Don't do this for small or closely related changes.
- Look in \`GLOSSARY.md\` first, then search, then read only the lines needed. For files over 150 lines, search before opening. Never print several whole files in one command.
- Keep command output and file reads bounded: if output is cut off, search for the part you need. Don't raise the limits in \`.claude/settings.json\` without asking, and apply the same restraint on Antigravity and local models.
- Keep prose brief: skip filler and don't restate the prompt, while keeping code, file paths, errors, and safety warnings verbatim.
- Don't re-read what is already in the chat and hasn't changed.
- Confirm a guessed cause with one small test before changing several files. After 3 failed attempts at the same bug, stop: report what was tried, the evidence and the options.
- If the job grows well beyond the request, stop, say what you found, and ask.
- Send long logs to a file outside the repository; print the result, errors and failed checks. Never hide a failure.
- Use as few and as small images as the check needs; the exception is motion or flicker, which needs a few frames from about one second.
- On cloud agents with quota (Claude Code, Antigravity), don't start subagents unless asked. On local models, subagents are allowed whenever they make the work more efficient or help keep context focused.
- When a job is done and the user moves to an unrelated one, suggest a new chat.
- If a long chat must stop with work left, end with a self-contained prompt for a new chat: goal, done, left, decisions, failed attempts, checks to run.
- Don't call personal or unrelated connectors (such as email/Gmail, calendar, messaging, etc.) or load their tools. Keep useful project MCP servers enabled (such as Blender MCP, Godot MCP, or others this project needs — especially with local models). Just leave them unused: don't mention that they are on, and don't suggest turning them off or disabling all MCP servers. The only exception is a connector you can see taking a large share of the context (over about 10%): then say so once, naming only that one and how to turn it off. Don't turn it off yourself.`;
}

function renderFeatureMap(): string {
  return `## Feature map

- Before changing a feature, read its \`GLOSSARY.md\` entry and check everything under **Depends on** and **Used by**. Follow the rules at its end.
- Update \`GLOSSARY.md\` in the same commit that adds, changes, renames or removes a feature. Keep **Depends on** and **Used by** links two-way: whenever feature A depends on feature B (or on a shared hub/runtime), list A in B's **Used by** too, so future changes to B can foresee what might break.
- Keep each entry's \`What:\` to 1–2 short sentences (move deep specs, benchmarks, and edge-case details to \`docs/\`), so \`GLOSSARY.md\` stays quick to scan.
- Write every **Depends on** and **Used by** list as a nested list, one entry per line, in alphabetical order (ignoring \`*\` and backticks), so parallel branches merge cleanly. Never join it back into one line. A remark about the whole list goes on the field's own line.
- A job on an \`agenticdeck-chain/\` branch doesn't edit \`GLOSSARY.md\`: it writes the exact changes (entry, field, lines to add, change or remove) to \`docs/glossary-notes/<feature>.md\`, named after the job's own feature. Only the chain's final notes job applies them, even if it runs on such a branch. Exception: notes left over when no chain is running are applied and deleted by any chat on the work branch.
- Don't mix in entries or rules from other repositories.`;
}

function renderDoingAChange(): string {
  return `## Doing a change

- Before a non-trivial change, state what "done" means as checks someone else could run. If the request is ambiguous, ask first and don't implement until the user agrees.
- Review against the original request and the real code, never against the author's summary.
- Prefer, in this order: not building what wasn't asked; reusing code already in the repo; the standard library or platform; an installed dependency; only then new code, as little as works.
- Before changing a shared function, find all its callers, and fix the root cause there once.
- Finish the change: update every caller and test it affects.
- Small never means unsafe: don't cut validation, data-loss handling, security or accessibility.
- Mark a deliberate shortcut in a comment: \`shortcut: <limit>, <when to upgrade>\`.`;
}

function renderTesting(config: ResolvedRepoRulesetConfig): string {
  const work = config.branches.work;
  const checkCmd = config.commands.check
    ? `Run \`${config.commands.check}\` before a milestone or release.`
    : 'Run the full quiet check command before a milestone or release.';
  const singleTestCmd = config.commands.singleTest
    ? `Use \`${config.commands.singleTest}\` for a single feature's tests, plus the tests of whatever uses it.`
    : "Run the changed feature's tests, plus those of whatever uses it.";

  return `## Testing

- ${singleTestCmd} ${checkCmd}
- Maintain one quiet check command (only failures + summary, non-zero exit on fail) and a single-feature test command so checks stay within output limits.
- "0 failed" isn't enough: also check the exit code and search the log for runtime errors.
- Passing tests isn't enough for visible or runtime changes: run the app, read its log and look at the result.
- Tests and trial runs never touch real user data.
- Prefer one test file per feature (sharing a small test-helper module) over shared monolith test files, so parallel jobs don't edit the same file.
- Keep hygiene checks fast and automated (in the check command and optional \`${work}\` CI, with zero uploaded artifacts or \`retention-days: 1\`): valid nested alphabetical \`GLOSSARY.md\` lists, zero leftover \`docs/glossary-notes/\` on \`${work}\`, and aligned version manifests.
- Report failures and skipped checks plainly.`;
}

function renderLocalBuilds(config: ResolvedRepoRulesetConfig): string {
  const buildLine = config.commands.build
    ? `Run \`${config.commands.build}\` after every change that affects the product, once the checks pass, and tell the user the output path.`
    : 'After every change that affects the product, once the checks pass, make a local build for the current system only and tell the user the file path.';

  return `## Local builds

- ${buildLine} Skip it for docs, agent rules and CI. It isn't a published release: don't bump the version or push a tag for it.
- The program may be running during the build: never close it. If its file is in use, rename the old file, build, and tell the user to restart it; if the build fails, rename it back.
- Never delete a folder with user data, even when it sits beside the build output.`;
}

function renderReleases(config: ResolvedRepoRulesetConfig): string {
  const work = config.branches.work;
  return `## Releases

- Publish few versions: only when the user asks, when they say they are moving to another computer, or when a whole set of changes is finished. Otherwise say the change is on \`${work}\` and not in a release yet. When unsure, ask. Never publish for docs, agent rules or CI alone.
- To publish: run all the checks, bump the version from one canonical source or via a version-bump script (patch for fixes, minor for features), commit and push on \`${work}\`, then push a matching new tag. Never move or reuse a tag.
- Don't wait for a remote build: answer with the release link and say the files are still being built. At the start of the next turn, check that the build passed and every expected file is there; if not, tell the user.`;
}

function renderLocalTools(): string {
  return `## Local tools

- Keep a table per tool: machine, OS, exact command or address. Write "not set yet" for unknown values; never guess, but fill one in when you are on that computer and can confirm it. Check which computer you are on first.
- Record known side effects, such as a tool version that rewrites tracked files.
- Never close a program or window that you didn't start.`;
}

function renderVisualStyle(): string {
  return `## Visual style

- Before visual work, read \`docs/STYLE_GUIDE.md\`, open the closest pictures in the \`approved\` folder and the outside reference for that subject, and say in the reply which ones you used.
- Never copy the look of pictures in the \`need_improvement\` folder: aim for the reference the guide lists instead.
- Save redone captures in \`need_improvement/new_version/\`.
- Only the owner approves: never mark or move a picture to \`approved\` yourself.
- A new style needs one approved example first, before it is used anywhere else.
- This repository keeps its own style and pictures: don't bring in another repository's.`;
}

/** Ordered built-in ruleset sections with stable IDs. */
export const BUILTIN_RULESET_SECTIONS: readonly RulesetSectionDefinition[] = [
  {
    id: 'project-conventions',
    title: 'Project conventions',
    defaultEnabled: () => true,
    render: renderProjectConventions,
  },
  {
    id: 'branch-workflow',
    title: 'Branch workflow',
    defaultEnabled: () => true,
    render: (c) => renderBranchWorkflowBody(c.branches.work, c.branches.main),
  },
  {
    id: 'start-of-chat-check',
    title: 'Check at the start of every chat',
    defaultEnabled: () => true,
    render: renderStartOfChatCheck,
  },
  {
    id: 'saving-quota-and-context',
    title: 'Saving quota and context',
    defaultEnabled: () => true,
    render: () => renderSavingQuotaAndContext(),
  },
  {
    id: 'feature-map',
    title: 'Feature map',
    defaultEnabled: () => true,
    render: () => renderFeatureMap(),
  },
  {
    id: 'doing-a-change',
    title: 'Doing a change',
    defaultEnabled: () => true,
    render: () => renderDoingAChange(),
  },
  {
    id: 'testing',
    title: 'Testing',
    defaultEnabled: () => true,
    render: renderTesting,
  },
  {
    id: 'local-builds',
    title: 'Local builds',
    optional: true,
    starterNote: 'only if the project produces an app or another build I run myself',
    defaultEnabled: (c) => Boolean(c.commands.build),
    render: renderLocalBuilds,
  },
  {
    id: 'releases',
    title: 'Releases',
    optional: true,
    starterNote: 'only if the project publishes versions',
    defaultEnabled: () => false,
    render: renderReleases,
  },
  {
    id: 'visual-style',
    title: 'Visual style',
    optional: true,
    starterNote: 'only if the project has its own visual style to keep',
    defaultEnabled: () => false,
    render: () => renderVisualStyle(),
  },
  {
    id: 'local-tools',
    title: 'Local tools',
    defaultEnabled: () => true,
    render: () => renderLocalTools(),
  },
];

/** Returns the built-in sections active for `config`, in canonical order. */
export function selectActiveRulesetSections(config: ResolvedRepoRulesetConfig): RulesetSectionDefinition[] {
  const enabled = new Set(config.enabledSections);
  const disabled = new Set(config.disabledSections);
  return BUILTIN_RULESET_SECTIONS.filter((section) => {
    if (disabled.has(section.id)) return false;
    if (enabled.has(section.id)) return true;
    return section.defaultEnabled(config);
  });
}

/**
 * Renders the built-in general rules sections for `NEW_PROJECT_STARTER_PROMPT` (File 3: `AGENTS.md`)
 * from the exact same `BUILTIN_RULESET_SECTIONS` definitions used by the managed sync engine.
 */
export function renderStarterPromptRules(config: ResolvedRepoRulesetConfig = DEFAULT_REPO_RULESET_CONFIG): string {
  return BUILTIN_RULESET_SECTIONS.map((section) => {
    const body = section.render(config);
    if (!section.starterNote) return body;
    // Annotate optional headings in the starter prompt without duplicating the body
    return body.replace(/^## (.+)$/m, `## $1 (${section.starterNote})`);
  }).join('\n\n');
}

/** Renders the starter `.claude/settings.json` snippet from `DEFAULT_CLAUDE_SETTINGS`. */
export function renderStarterClaudeSettingsJson(): string {
  return JSON.stringify(
    {
      $schema: DEFAULT_CLAUDE_SETTINGS.$schema,
      env: DEFAULT_CLAUDE_SETTINGS.env,
      attribution: DEFAULT_CLAUDE_SETTINGS.attribution,
    },
    null,
    2
  );
}
