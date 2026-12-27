import {
  renderStarterClaudeSettingsJson,
  renderStarterPromptRules,
} from '../../core/src/context/ruleset-sections';

export interface StarterPrompt {
  title: string;
  desc: string;
  prompt: string;
  /** Use the repo's project ruleset (Settings → Prompts & rulesets) instead of `prompt`. */
  usesRuleset?: boolean;
}

export const NEW_PROJECT_STARTER_PROMPT = `You are setting up a new repository and helping me plan its architecture. Reply in the language I write in; write every file, code comment and commit message in English.

# MY PROJECT (I fill this in; ask me about blanks that matter)
- Name: 
- What it does and for whom:
- Must have in the first version:
- Platforms / where it runs:
- Languages or tools I want or refuse:
- Computers I will work from (OS, folder):
- GitHub repository URL (or "not created yet"):
- Local tools or MCP servers this project needs:
- Language of the product's own text:

# HOW TO WORK
Three phases. Stop at the end of phases 1 and 3. Don't write product code in this chat. On cloud agents with quota (Claude Code, Antigravity), don't use subagents; on local models, subagents are allowed if they are more efficient. Don't call personal or unrelated connectors (such as email/Gmail, calendar, etc.).

## Phase 1: plan, change nothing
1. Check the folder: \`git status\`, branch, remote, existing files. If it isn't empty, list what is there and keep it. Never overwrite an existing file without showing me the difference first.
2. Ask me at most 5 questions, in one message, only about things that would change the architecture. Suggest a default answer for each.
3. After I answer, propose, in about one page:
   - One recommended stack and why; at most one alternative, and when it would be better.
   - The folder tree, with one line per folder, and the main modules: what each owns, what it depends on, how they communicate.
   - Main risks, and the smallest test that would settle each one before we build on it.
   - The smallest first version that runs, then milestones, each small enough for one chat.
   - How it will be run and tested, with exact commands.
   - Which decisions are expensive to undo later (data format, IDs, names used in save paths, licences).
4. Design it so that agents (Claude Code, Antigravity, or local models) spend little quota and context on it, and parallel chains merge cleanly:
   - Organise by feature, so that a typical change touches 1 to 3 files.
   - One responsibility per file. Aim for under 300 lines; split before 500. Don't split into tiny files either: opening many files costs too. Avoid "hot hub" monoliths (giant routers, state stores, command registries, or catch-all service/storage files) that every feature edits—split them by domain so context reads stay small and parallel worktrees touch disjoint files.
   - One entry point that only creates and connects modules, without feature logic.
   - Dependencies go one way, with no cycles. Keep core logic separate from UI, network and storage, so it can be tested quickly without them.
   - Single source of truth across boundaries: whenever the project crosses a language, IPC, or API boundary (such as backend/frontend or native/UI), derive or generate shared types and thin wrappers from one source (codegen, macros, or shared schemas) instead of hand-mirroring DTOs across multiple files. Keep version numbers in one canonical place (or checked/bumped by one script).
   - Unique, descriptive names that a search finds at once. Avoid \`utils\` or \`helpers\` catch-alls, dynamic names and hidden registration.
   - Tunable values and content live in data or config files, away from logic.
   - Generated files, dependencies, builds, large data and binaries stay out of the agent's searches, and out of git when they can be rebuilt.
   - One quiet check command (script or task runner) that runs lint/tests and prints only failures and a short summary with a non-zero exit code on failure, plus a way to run a single feature's tests. Split integration tests into one file per feature (sharing a small test-helper module) rather than one giant test file.
   - Popular, stable, well-documented libraries, pinned versions and few dependencies. No abstraction before a second real use.
5. Wait for my approval.

## Phase 2: create the files, after I approve
Create the files below, adapted to this project. Replace every <placeholder>, remove what doesn't apply, and don't invent features, commands or facts. Mark anything not built yet as "planned".

Always-loaded files cost quota and context window in every chat (and slow down local models), so keep \`AGENTS.md\` under about 150 lines and \`CLAUDE.md\` under about 30. Put all shared rules and project conventions in \`AGENTS.md\` (loaded by Antigravity, local models in AgenticDeck, and Claude Code via \`@AGENTS.md\`). Say each thing in only one file. Put long explanations in \`docs/\`, and mention them with the situation in which to read them.

### File 1: \`.claude/settings.json\`
For Claude Code (ignored by Antigravity and local models, which follow the equivalent limits in \`AGENTS.md\`). Start from this:

${renderStarterClaudeSettingsJson()}

Add \`permissions.deny\` rules for reading secrets (such as \`.env\`) and this stack's large generated folders. Personal or per-machine settings go in \`.claude/settings.local.json\`, which must be in \`.gitignore\`. Keep the JSON valid.

### File 2: \`CLAUDE.md\`
Claude Code loads this one, so its first line after the title must be \`@AGENTS.md\`. Keep it as a thin wrapper so Antigravity and local models (which read \`AGENTS.md\`) never miss rules: put only Claude-Code-specific notes here if any are needed, and refer to \`GLOSSARY.md\` by name WITHOUT the \`@\` sign (an \`@\` import would load the whole map in every chat).

### File 3: \`AGENTS.md\`
Single source of truth for every agent (Claude Code, Antigravity, and local models). Include these sections and keep the rules' meaning. If the file already has a block marked as managed by a tool (such as AgenticDeck), leave that block untouched and write outside it, without repeating it.

${renderStarterPromptRules()}

### File 4: \`GLOSSARY.md\`
A map saying WHERE things are; explanations of WHY go in \`docs/\`. Include:
- How to use this file: find the feature, check its links, read the final rules, change, test, update the entry (keeping "Depends on" and "Used by" links two-way).
- The list format: "Depends on" and "Used by" are nested lists, one entry per line, alphabetical, never joined into one line.
- "Architecture in one minute": 4 to 6 bullets from the approved plan.
- Features grouped by area, with a heading each and 3 to 7 short lines (keep \`What:\` to 1–2 short sentences; move deep specs, benchmarks, and edge-case details to \`docs/\`):
    ### <Feature>
    - **What:** <1–2 short sentences>
    - **Where:** \`<path>\` (\`<main function or class>\`)
    - **Depends on:**
      - <feature>
    - **Used by:**
      - <feature>
    - **Notes:** <only what is easy to break>
    - **Tests:** \`<path or command>\`
- If the repository already has a \`GLOSSARY.md\` with "Depends on" or "Used by" lists on one line, convert them once (a one-time job: don't copy these steps into \`AGENTS.md\`):
  - Use a throwaway script outside the repository. One entry per line, sorted alphabetically. Don't split on commas inside parentheses, backticks, links or bold names, and leave prose that isn't a list as it is.
  - Verify that no text was lost: compare the whole entries of each field (not only the words) before and after, ignoring order and whitespace.
  - Update the parts of \`GLOSSARY.md\` and \`AGENTS.md\` that describe the entry format to require the new one. Don't change any product code.
- For now, only the first version's features, marked "planned". Name functions and symbols, not line numbers, because those go stale.
- "Rules that protect the project": things that must never break, with the reason. Consider saved data compatibility, names that define storage paths, licences and credits of third-party assets, tests never writing real data, generated files that do or don't belong in git, and product language. Include only those that apply.

### Supporting files
- \`README.md\`: what it is and how to run it. Short.
- \`docs/DECISIONS.md\`: the approved decisions, each with date, choice, reason and what would make us change it. Later, also known pitfalls. Read only when relevant.
- Quiet check script (such as \`scripts/check.ps1\` / \`scripts/check.sh\`, \`justfile\`, or package script): runs lint/format/tests quietly (printing only failures + summary, non-zero exit on error) plus lightweight hygiene checks (\`GLOSSARY.md\` nested alphabetical lists, zero leftover \`docs/glossary-notes/\` on \`work\`, aligned versions).
- Lightweight CI workflow on \`work\` (if hosted on GitHub): runs the quiet check script without uploading artifacts (or \`retention-days: 1\`).
- \`.gitignore\` for this stack, including secrets, logs, builds and \`.claude/settings.local.json\`.
- \`.gitattributes\` with \`* text=auto\` and binary rules, to avoid line-ending changes between Windows and Linux.

### Git setup
- Show me the file list and ask before the first commit and push.
- If the repository has no commits, make the first one on \`main\`. This is the only exception to the \`main\` rule; don't write it into AGENTS.md. Then create \`work\` from it and push both with upstream set.
- If it already has commits, don't touch \`main\`: create or switch to \`work\`.
- If there is no remote, ask before creating one, and make it private unless I say otherwise.

## Phase 3: check and hand over
1. Verify: the JSON parses, no placeholders remain, every path mentioned exists or is marked "planned", the files don't contradict each other, you are on \`work\`, and the sync check says \`0 0\`.
2. Give me the milestones as ready-to-paste messages for new chats, each in its own code block: goal, relevant decisions, files expected to change, what is out of scope, how to test it, and which milestone it depends on. The first is the smallest version that runs, with its test command.
3. For each milestone, suggest whether a cheaper/local model or lower effort is enough, and keep the strongest models (such as Claude Code or Antigravity at high effort) for architecture and hard bugs.
4. Stop there and suggest a new chat for the first milestone.`;

/**
 * Architecture-planning prompt offered after AgenticDeck has already written the standard
 * managed ruleset files (`.localcode/ruleset.json`, `AGENTS.md`, `CLAUDE.md`,
 * `.claude/settings.json`, `GLOSSARY.md` skeleton). It deliberately does NOT ask the agent
 * to rewrite those standard rules.
 */
export const ARCHITECTURE_PLANNING_PROMPT = `The standard AgenticDeck rules files are already set up in this repository (\`.localcode/ruleset.json\`, \`AGENTS.md\`, \`CLAUDE.md\`, \`.claude/settings.json\`, and a \`GLOSSARY.md\` skeleton). Do NOT rewrite or duplicate the managed blocks inside \`AGENTS.md\`, \`CLAUDE.md\`, or the default entries in \`.claude/settings.json\`.

Help me plan this new project's architecture and write only its repo-specific setup files. Reply in the language I write in; write files, code comments, and commit messages in English.

# MY PROJECT (I fill this in; ask me about blanks that matter)
- Name: 
- What it does and for whom:
- Must have in the first version:
- Platforms / where it runs:
- Languages or tools I want or refuse:
- Computers I will work from (OS, folder):
- GitHub repository URL (or "not created yet"):
- Local tools or MCP servers this project needs:
- Language of the product's own text:

# HOW TO WORK
Three phases. Stop at the end of phases 1 and 3. Don't write product code in this chat.

## Phase 1: plan, change nothing
1. Check the folder: \`git status\`, branch, remote, and existing files. Keep the managed rules files already created.
2. Ask me at most 5 questions, in one message, only about things that would change the architecture. Suggest a default answer for each.
3. After I answer, propose, in about one page:
   - One recommended stack and why; at most one alternative, and when it would be better.
   - The folder tree, with one line per folder, and the main modules: what each owns, what it depends on, and how they communicate.
   - Main risks, and the smallest test that would settle each one before we build on it.
   - The smallest first version that runs, then milestones small enough for one chat each.
   - Exact run, single-feature test, quiet full-check, and build commands (for \`.localcode/ruleset.json\` too if they changed).
   - Decisions that are expensive to undo later (data format, IDs, save paths, licences).
4. Design for low context cost and clean parallel chains:
   - Organise by feature (typical change touches 1–3 files), keep files focused (<300 lines, split before ~500), avoid hot-hub monoliths.
   - Keep core logic separate from UI/network/storage; derive boundary DTOs from a single source of truth.
   - Split integration tests into one file per feature sharing a small helper module.
5. Wait for my approval.

## Phase 2: create repo-specific files, after I approve
Create or fill in only the project-specific files below (leave AgenticDeck's managed rule blocks untouched):
- \`GLOSSARY.md\`: replace the placeholder architecture and example feature with this project's real "Architecture in one minute", planned first-version features (nested alphabetical **Depends on** / **Used by** lists), and "Rules that protect the project".
- \`README.md\`: short overview and how to run it.
- \`docs/DECISIONS.md\`: approved architecture decisions (date, choice, reason, what would change it).
- Quiet check script (lint/format/tests + lightweight hygiene checks) and optional lightweight CI workflow on \`work\` (no retained artifacts).
- \`.gitignore\` (include secrets, logs, builds, and \`.claude/settings.local.json\`) and \`.gitattributes\` (\`* text=auto\`).
- Repo-specific notes outside the managed blocks in \`AGENTS.md\` (only if needed — do not repeat managed rules) and any extra \`permissions.deny\` entries in \`.claude/settings.json\` for this stack's large generated folders.

Ask before the first commit and push. If the repo has no commits yet, commit first on \`main\`, then create \`work\` from it and push both; if it already has commits, stay on \`work\`.

## Phase 3: verify and hand over
1. Verify JSON parses, no placeholders remain, every mentioned path exists or is marked "planned", you are on \`work\`, and the sync check says \`0 0\`.
2. List the milestones as ready-to-paste chat prompts (goal, relevant decisions, files expected, out of scope, tests, dependencies, and suggested model/effort tier).
3. Stop and suggest a new chat for the first milestone.`;

export const STARTER_PROMPTS: StarterPrompt[] = [
  {
    title: 'Setup new project rules for saving quota',
    desc: "Insert this repo's project ruleset: the new-project setup & quota-saving rules (works with Claude, Antigravity, and local models).",
    prompt: NEW_PROJECT_STARTER_PROMPT,
    usesRuleset: true,
  },
];
