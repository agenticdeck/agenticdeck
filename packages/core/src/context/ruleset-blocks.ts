/**
 * Pure, filesystem-free parser, planner and non-destructive file mergers for the
 * deterministic managed ruleset engine.
 */

import {
  BUILTIN_RULESET_SECTIONS,
  DEFAULT_CLAUDE_SETTINGS,
  renderBranchWorkflowBody,
  rulesetContentHash,
  selectActiveRulesetSections,
  type ResolvedRepoRulesetConfig,
  type RulesetSectionId,
} from './ruleset-sections.js';

export type RulesetBlockState = 'missing' | 'current' | 'outdated' | 'edited-locally';
export type RulesetBlockAction = 'insert' | 'update' | 'keep' | 'skip-local-edit';
export type RulesetBlockChoice = 'keep' | 'replace';
export type RulesetBlockChoices = Partial<Record<RulesetSectionId, RulesetBlockChoice>>;
export type RulesetFileAction = 'create' | 'update' | 'unchanged' | 'conflict';

export interface LegacyRulesetMarker {
  id: string;
  hash: string;
  raw: string;
}

export interface ParsedManagedBlock {
  id: string;
  /** 8-hex hash from the start marker, or null for legacy unhashed blocks (e.g. old `branch-workflow`). */
  storedHash: string | null;
  /** Content between start and end markers (LF-normalized, trimmed). */
  body: string;
  /** Full raw block including markers (LF-normalized). */
  rawBlock: string;
  /** Character offset in the LF-normalized document where the start marker line begins. */
  startOffset: number;
  /** Character offset in the LF-normalized document where the end marker line ends. */
  endOffset: number;
}

export interface ParseManagedBlocksResult {
  blocks: ParsedManagedBlock[];
  conflicts: string[];
}

export interface RulesetBlockPlan {
  id: RulesetSectionId;
  title: string;
  state: RulesetBlockState;
  action: RulesetBlockAction;
  expectedHash: string;
  storedHash: string | null;
  actualHash: string | null;
  renderedBlock: string;
  existingBlock: string | null;
}

export interface RulesetFilePlan {
  /** Relative POSIX path inside the repository. */
  path: string;
  action: RulesetFileAction;
  exists: boolean;
  /** Planned file content (with preserved EOL) when `action` is `'create'` or `'update'`, else null. */
  nextContent: string | null;
  /** Reason string when `action === 'conflict'`. */
  conflictReason?: string;
}

export interface AgentsMdPlanResult {
  file: RulesetFilePlan;
  blocks: RulesetBlockPlan[];
  legacyMarker: LegacyRulesetMarker | null;
  /** IDs of managed blocks present in `AGENTS.md` that are not in the active built-in section list. */
  extraBlockIds: string[];
}

const LEGACY_MARKER_RE = /<!--\s*localcode-ruleset:\s*([^@\s]+)@([0-9a-f]{8})\s*-->/;
const BLOCK_START_LINE_RE = /^[ \t]*<!--\s*local_code:([a-z0-9-]+):start(?:\s+hash=([0-9a-f]{8}))?\s*-->[ \t]*$/i;
const BLOCK_END_LINE_RE = /^[ \t]*<!--\s*local_code:([a-z0-9-]+):end\s*-->[ \t]*$/i;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

export function detectEol(raw: string | null): '\r\n' | '\n' {
  return raw && raw.includes('\r\n') ? '\r\n' : '\n';
}

export function normalizeLf(raw: string): string {
  return raw.replace(/\r\n/g, '\n');
}

export function applyEol(lfText: string, eol: '\r\n' | '\n'): string {
  return eol === '\r\n' ? lfText.replace(/\n/g, '\r\n') : lfText;
}

/** Parses the legacy `<!-- localcode-ruleset: <id>@<hash> -->` header marker if present. */
export function parseLegacyRulesetMarker(agentsMd: string | null | undefined): LegacyRulesetMarker | null {
  if (!agentsMd) return null;
  const match = LEGACY_MARKER_RE.exec(agentsMd);
  if (!match) return null;
  return { id: match[1], hash: match[2], raw: match[0] };
}

/** Formats the legacy `<!-- localcode-ruleset: <id>@<hash> -->` marker used by custom rulesets. */
export function formatLegacyRulesetMarker(id: string, hash: string): string {
  return `<!-- localcode-ruleset: ${id}@${hash} -->`;
}

/** Legacy header-marker sync check (compatible with `web/src/utils/rulesets.ts`). */
export function legacyRulesetSyncStatus(
  agentsMd: string | null | undefined,
  rulesetId: string,
  rulesetText: string
): 'synced' | 'outdated' | 'never' {
  const marker = parseLegacyRulesetMarker(agentsMd);
  if (!marker) return 'never';
  return marker.id === rulesetId && marker.hash === rulesetContentHash(rulesetText) ? 'synced' : 'outdated';
}

/** Renders a single managed block with its section ID and 8-hex content hash. */
export function renderManagedBlock(id: string, body: string): { block: string; hash: string } {
  const normalizedBody = normalizeLf(body).trim();
  const hash = rulesetContentHash(normalizedBody);
  const block = `<!-- local_code:${id}:start hash=${hash} -->\n${normalizedBody}\n<!-- local_code:${id}:end -->`;
  return { block, hash };
}

/**
 * Parses all `<!-- local_code:<id>:start [hash=<8hex>] --> ... <!-- local_code:<id>:end -->`
 * managed blocks outside fenced code blocks in an LF-normalized string.
 */
export function parseManagedBlocks(rawText: string): ParseManagedBlocksResult {
  const text = normalizeLf(rawText);
  const lines = text.split('\n');
  const blocks: ParsedManagedBlock[] = [];
  const conflicts: string[] = [];
  const seenIds = new Set<string>();

  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let open: { id: string; storedHash: string | null; startOffset: number; bodyStartOffset: number } | null = null;
  let offset = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineEnd = offset + line.length;

    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const ch = marker[0] as '`' | '~';
      if (fenceChar === null) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (fenceChar === ch && marker.length >= fenceLen && /^[ \t]*(`{3,}|~{3,})[ \t]*$/.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
    } else if (fenceChar === null) {
      const startMatch = BLOCK_START_LINE_RE.exec(line);
      if (startMatch) {
        const id = startMatch[1].toLowerCase();
        const storedHash = startMatch[2] ? startMatch[2].toLowerCase() : null;
        if (open) {
          conflicts.push(`Nested or unclosed managed block "${open.id}" before "${id}" in AGENTS.md.`);
        } else {
          open = {
            id,
            storedHash,
            startOffset: offset,
            bodyStartOffset: Math.min(text.length, lineEnd + 1),
          };
        }
      } else {
        const endMatch = BLOCK_END_LINE_RE.exec(line);
        if (endMatch) {
          const id = endMatch[1].toLowerCase();
          if (!open) {
            conflicts.push(`Unexpected closing marker for managed block "${id}" in AGENTS.md.`);
          } else if (open.id !== id) {
            conflicts.push(`Mismatched closing marker "${id}" for open managed block "${open.id}" in AGENTS.md.`);
            open = null;
          } else {
            if (seenIds.has(id)) {
              conflicts.push(`Duplicate managed block "${id}" in AGENTS.md.`);
            } else {
              seenIds.add(id);
              const bodyRaw = text.slice(open.bodyStartOffset, offset);
              blocks.push({
                id,
                storedHash: open.storedHash,
                body: bodyRaw.trim(),
                rawBlock: text.slice(open.startOffset, lineEnd),
                startOffset: open.startOffset,
                endOffset: lineEnd,
              });
            }
            open = null;
          }
        }
      }
    }

    offset = lineEnd + 1; // +1 for '\n'
  }

  if (open) {
    conflicts.push(`Unclosed managed block "${open.id}" in AGENTS.md.`);
  }

  return { blocks, conflicts };
}

/**
 * Recognizes unedited legacy `branch-workflow` blocks written by earlier versions of
 * `writeBranchWorkflowRules` (which had no `hash=...` attribute in the start comment).
 */
export function isLegacyUneditedBranchWorkflow(body: string): boolean {
  const normalized = normalizeLf(body).trim();
  const workMatch = /All work in this repo happens on the `([^`]+)` branch/.exec(normalized);
  const mainMatch = /Never commit to, push to, or merge into `([^`]+)` yourself/.exec(normalized);
  if (!workMatch || !mainMatch) return false;
  const w = workMatch[1];
  const m = mainMatch[1];

  const legacyV2 = `## Branch workflow

- All work in this repo happens on the \`${w}\` branch, shared by every chat and agent.
- Never commit to, push to, or merge into \`${m}\` yourself. \`${m}\` only gets work when the user asks to merge \`${w}\` (via a pull request).
- This repo is used from more than one computer. Before starting a task, make sure you have GitHub's latest version: \`git fetch origin\`, \`git switch ${w}\`, then \`git pull --ff-only origin ${w}\`. AgenticDeck also does this automatically when "Always push" is on.
- If that update fails, stop and tell the user before changing code; never discard local changes to make it work. If GitHub can't be reached, say that the copy may be out of date.
- AgenticDeck commits and pushes every change to \`origin/${w}\` after each chat turn, so you don't need to push. If you do commit yourself, use clear messages. When you mention this, say AgenticDeck will commit and push to \`${w}\` **at the end of this reply** (not "after this reply", which sounds like it waits for another message).
- If a pull or push reports conflicts, stop and tell the user. Never \`git push --force\` or rewrite the history of \`${w}\` or \`${m}\`.
- The \`localcode-chats\` branch holds AgenticDeck's encrypted chat sync and is managed by the app: never check it out, commit to it or push it yourself. Only the app force-pushes it (when it squashes that branch), never \`${w}\` or \`${m}\`.`;

  const legacyV1 = legacyV2.split('\n').slice(0, -1).join('\n');
  const current = renderBranchWorkflowBody(w, m).trim();
  return normalized === legacyV2 || normalized === legacyV1 || normalized === current;
}

export interface LegacyDuplicateRulesReport {
  hasDuplicates: boolean;
  /** Standard section headings found outside managed blocks in `AGENTS.md`. */
  headings: string[];
  hasLegacyMarker: boolean;
}

/**
 * Detects hand-written `AGENTS.md` headings outside managed `<!-- local_code:... -->` blocks
 * (and outside fenced code blocks) that duplicate built-in ruleset sections.
 * When `activeSectionIds` is provided, only sections active for this repo are treated as duplicates
 * (so optional disabled sections like `Local builds` or `Releases` can remain hand-written).
 */
export function detectLegacyDuplicateRules(
  agentsMd: string | null | undefined,
  activeSectionIds?: readonly RulesetSectionId[]
): LegacyDuplicateRulesReport {
  if (!agentsMd) return { hasDuplicates: false, headings: [], hasLegacyMarker: false };
  const hasLegacyMarker = parseLegacyRulesetMarker(agentsMd) !== null;
  const lf = normalizeLf(agentsMd);
  const parsed = parseManagedBlocks(lf);

  // Blank out managed block ranges so only text outside them is scanned.
  let outside = lf;
  for (const b of [...parsed.blocks].sort((a, b) => b.startOffset - a.startOffset)) {
    outside = outside.slice(0, b.startOffset) + outside.slice(b.endOffset);
  }

  const activeSet = activeSectionIds ? new Set<RulesetSectionId>(activeSectionIds) : null;
  const builtinTitles = new Set(
    BUILTIN_RULESET_SECTIONS.filter((s) => !activeSet || activeSet.has(s.id)).map((s) =>
      s.title.toLowerCase()
    )
  );
  const found: string[] = [];
  const seen = new Set<string>();
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (const line of outside.split('\n')) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const ch = marker[0] as '`' | '~';
      if (fenceChar === null) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (fenceChar === ch && marker.length >= fenceLen && /^[ \t]*(`{3,}|~{3,})[ \t]*$/.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;
    const h2Match = /^##\s+(.+)$/.exec(line);
    if (!h2Match) continue;
    const heading = h2Match[1].trim();
    // "4. Testing (quick)" counts as "Testing"
    const normalizedHeading = heading
      .replace(/^\d+(?:\.\d+)*[.)]?\s+/, '')
      .replace(/\s*\([^)]*\)\s*$/, '')
      .trim()
      .toLowerCase();
    if (builtinTitles.has(normalizedHeading) && !seen.has(heading)) {
      seen.add(heading);
      found.push(heading);
    }
  }

  return { hasDuplicates: found.length > 0, headings: found, hasLegacyMarker };
}

/** Plans per-block states and the resulting `AGENTS.md` content without touching disk. */
export function planAgentsMd(
  existingRaw: string | null,
  config: ResolvedRepoRulesetConfig,
  blockChoices?: RulesetBlockChoices
): AgentsMdPlanResult {
  const exists = existingRaw !== null;
  const eol = detectEol(existingRaw);
  const existingLf = existingRaw !== null ? normalizeLf(existingRaw) : '';
  const legacyMarker = parseLegacyRulesetMarker(existingRaw);
  const parsed = exists ? parseManagedBlocks(existingLf) : { blocks: [], conflicts: [] };
  const activeSections = selectActiveRulesetSections(config);
  const activeIdSet = new Set<string>(activeSections.map((s) => s.id));
  const byId = new Map(parsed.blocks.map((b) => [b.id, b]));
  const extraBlockIds = parsed.blocks.filter((b) => !activeIdSet.has(b.id)).map((b) => b.id);

  const blockPlans: RulesetBlockPlan[] = [];
  const replacements: Array<{ startOffset: number; endOffset: number; replacement: string }> = [];
  const insertions: string[] = [];

  for (const section of activeSections) {
    const body = section.render(config);
    const { block: renderedBlock, hash: expectedHash } = renderManagedBlock(section.id, body);
    const existing = byId.get(section.id);

    if (!existing) {
      blockPlans.push({
        id: section.id,
        title: section.title,
        state: 'missing',
        action: 'insert',
        expectedHash,
        storedHash: null,
        actualHash: null,
        renderedBlock,
        existingBlock: null,
      });
      insertions.push(renderedBlock);
      continue;
    }

    const actualHash = rulesetContentHash(existing.body);
    let state: RulesetBlockState;
    let action: RulesetBlockAction;

    if (actualHash === expectedHash && existing.storedHash === expectedHash) {
      state = 'current';
      action = 'keep';
    } else if (actualHash === expectedHash) {
      // Body already matches expected text, only the start marker hash is missing/stale
      state = 'outdated';
      action = 'update';
    } else if (existing.storedHash !== null && actualHash === existing.storedHash) {
      // Body has not been locally edited since last engine write, and expected content changed
      state = 'outdated';
      action = 'update';
    } else if (existing.storedHash === null && section.id === 'branch-workflow' && isLegacyUneditedBranchWorkflow(existing.body)) {
      // Legacy unhashed branch-workflow block from writeBranchWorkflowRules — upgrade in place
      state = 'outdated';
      action = 'update';
    } else {
      // User modified text inside this block — keep local edit unless user explicitly chose 'replace'
      state = 'edited-locally';
      action = blockChoices?.[section.id] === 'replace' ? 'update' : 'skip-local-edit';
    }

    blockPlans.push({
      id: section.id,
      title: section.title,
      state,
      action,
      expectedHash,
      storedHash: existing.storedHash,
      actualHash,
      renderedBlock,
      existingBlock: existing.rawBlock,
    });

    if (action === 'update') {
      replacements.push({
        startOffset: existing.startOffset,
        endOffset: existing.endOffset,
        replacement: renderedBlock,
      });
    }
  }

  if (parsed.conflicts.length > 0) {
    return {
      file: {
        path: 'AGENTS.md',
        action: 'conflict',
        exists,
        nextContent: null,
        conflictReason: parsed.conflicts.join(' '),
      },
      blocks: blockPlans,
      legacyMarker,
      extraBlockIds,
    };
  }

  if (replacements.length === 0 && insertions.length === 0) {
    return {
      file: { path: 'AGENTS.md', action: 'unchanged', exists, nextContent: null },
      blocks: blockPlans,
      legacyMarker,
      extraBlockIds,
    };
  }

  // Apply in-place replacements from back to front so offsets stay valid
  let nextLf = existingLf;
  for (const r of [...replacements].sort((a, b) => b.startOffset - a.startOffset)) {
    nextLf = nextLf.slice(0, r.startOffset) + r.replacement + nextLf.slice(r.endOffset);
  }

  if (insertions.length > 0) {
    const insertedText = insertions.join('\n\n');
    if (!nextLf.trim()) {
      nextLf = `# Agent instructions\n\n${insertedText}\n`;
    } else {
      nextLf = `${nextLf.trimEnd()}\n\n${insertedText}\n`;
    }
  }

  const nextRaw = applyEol(nextLf, eol);
  if (exists && nextRaw === existingRaw) {
    return {
      file: { path: 'AGENTS.md', action: 'unchanged', exists, nextContent: null },
      blocks: blockPlans,
      legacyMarker,
      extraBlockIds,
    };
  }

  return {
    file: {
      path: 'AGENTS.md',
      action: exists ? 'update' : 'create',
      exists,
      nextContent: nextRaw,
    },
    blocks: blockPlans,
    legacyMarker,
    extraBlockIds,
  };
}

/** Plans creating or non-destructively merging `CLAUDE.md` so it imports `@AGENTS.md`. */
export function planClaudeMd(existingRaw: string | null): RulesetFilePlan {
  const exists = existingRaw !== null;
  if (!exists || !existingRaw.trim()) {
    const eol = detectEol(existingRaw);
    return {
      path: 'CLAUDE.md',
      action: exists ? 'update' : 'create',
      exists,
      nextContent: applyEol('# Agent instructions\n\n@AGENTS.md\n', eol),
    };
  }

  const eol = detectEol(existingRaw);
  const lf = normalizeLf(existingRaw);
  if (/^[ \t]*@AGENTS\.md[ \t]*$/m.test(lf)) {
    return { path: 'CLAUDE.md', action: 'unchanged', exists, nextContent: null };
  }

  // Insert `@AGENTS.md` right after a leading `# Title` line, otherwise at the top, keeping all existing text.
  const lines = lf.split('\n');
  const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
  let nextLf: string;
  if (firstNonEmpty >= 0 && /^#\s+/.test(lines[firstNonEmpty])) {
    const before = lines.slice(0, firstNonEmpty + 1).join('\n');
    const rest = lines.slice(firstNonEmpty + 1).join('\n').replace(/^\n+/, '');
    nextLf = rest ? `${before}\n\n@AGENTS.md\n\n${rest}` : `${before}\n\n@AGENTS.md\n`;
  } else {
    nextLf = `@AGENTS.md\n\n${lf}`;
  }
  if (!nextLf.endsWith('\n')) nextLf += '\n';

  return {
    path: 'CLAUDE.md',
    action: 'update',
    exists,
    nextContent: applyEol(nextLf, eol),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Plans creating or non-destructively merging `.claude/settings.json`. */
export function planClaudeSettings(
  existingRaw: string | null,
  extraDenyPaths: readonly string[] = []
): RulesetFilePlan {
  const exists = existingRaw !== null;
  const requiredDeny = [...new Set([...DEFAULT_CLAUDE_SETTINGS.permissions.deny, ...extraDenyPaths])];

  if (!exists || !existingRaw.trim()) {
    const eol = detectEol(existingRaw);
    const fresh = {
      $schema: DEFAULT_CLAUDE_SETTINGS.$schema,
      env: { ...DEFAULT_CLAUDE_SETTINGS.env },
      attribution: { ...DEFAULT_CLAUDE_SETTINGS.attribution },
      permissions: { deny: requiredDeny },
    };
    return {
      path: '.claude/settings.json',
      action: exists ? 'update' : 'create',
      exists,
      nextContent: applyEol(`${JSON.stringify(fresh, null, 2)}\n`, eol),
    };
  }

  const eol = detectEol(existingRaw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(existingRaw);
  } catch (err) {
    return {
      path: '.claude/settings.json',
      action: 'conflict',
      exists,
      nextContent: null,
      conflictReason: `Invalid JSON in .claude/settings.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      path: '.claude/settings.json',
      action: 'conflict',
      exists,
      nextContent: null,
      conflictReason: '.claude/settings.json must contain a JSON object.',
    };
  }

  const merged: Record<string, unknown> = { ...parsed };
  let changed = false;

  if (typeof merged.$schema !== 'string' || !merged.$schema.trim()) {
    merged.$schema = DEFAULT_CLAUDE_SETTINGS.$schema;
    changed = true;
  }

  if (!('env' in merged) || merged.env === undefined) {
    merged.env = { ...DEFAULT_CLAUDE_SETTINGS.env };
    changed = true;
  } else if (isPlainObject(merged.env)) {
    const envCopy: Record<string, unknown> = { ...merged.env };
    for (const [k, v] of Object.entries(DEFAULT_CLAUDE_SETTINGS.env)) {
      if (!(k in envCopy)) {
        envCopy[k] = v;
        changed = true;
      }
    }
    merged.env = envCopy;
  } else {
    return {
      path: '.claude/settings.json',
      action: 'conflict',
      exists,
      nextContent: null,
      conflictReason: '.claude/settings.json "env" must be a JSON object.',
    };
  }

  if (!('attribution' in merged) || merged.attribution === undefined) {
    merged.attribution = { ...DEFAULT_CLAUDE_SETTINGS.attribution };
    changed = true;
  } else if (isPlainObject(merged.attribution)) {
    const attrCopy: Record<string, unknown> = { ...merged.attribution };
    for (const [k, v] of Object.entries(DEFAULT_CLAUDE_SETTINGS.attribution)) {
      if (!(k in attrCopy)) {
        attrCopy[k] = v;
        changed = true;
      }
    }
    merged.attribution = attrCopy;
  } else {
    return {
      path: '.claude/settings.json',
      action: 'conflict',
      exists,
      nextContent: null,
      conflictReason: '.claude/settings.json "attribution" must be a JSON object.',
    };
  }

  if (!('permissions' in merged) || merged.permissions === undefined) {
    merged.permissions = { deny: requiredDeny };
    changed = true;
  } else if (isPlainObject(merged.permissions)) {
    const permCopy: Record<string, unknown> = { ...merged.permissions };
    if (!('deny' in permCopy) || permCopy.deny === undefined) {
      permCopy.deny = requiredDeny;
      changed = true;
    } else if (Array.isArray(permCopy.deny)) {
      const denyCopy = [...permCopy.deny];
      const existingStrings = new Set(denyCopy.filter((v): v is string => typeof v === 'string'));
      for (const rule of requiredDeny) {
        if (!existingStrings.has(rule)) {
          denyCopy.push(rule);
          existingStrings.add(rule);
          changed = true;
        }
      }
      permCopy.deny = denyCopy;
    } else {
      return {
        path: '.claude/settings.json',
        action: 'conflict',
        exists,
        nextContent: null,
        conflictReason: '.claude/settings.json "permissions.deny" must be an array.',
      };
    }
    merged.permissions = permCopy;
  } else {
    return {
      path: '.claude/settings.json',
      action: 'conflict',
      exists,
      nextContent: null,
      conflictReason: '.claude/settings.json "permissions" must be a JSON object.',
    };
  }

  if (!changed) {
    return { path: '.claude/settings.json', action: 'unchanged', exists, nextContent: null };
  }

  return {
    path: '.claude/settings.json',
    action: 'update',
    exists,
    nextContent: applyEol(`${JSON.stringify(merged, null, 2)}\n`, eol),
  };
}

const GLOSSARY_HOW_TO_USE = `## How to use this file

1. Find the feature you are changing, read its **Depends on** and **Used by** links, and check the rules at the end of this file.
2. Make the change, run its tests (plus tests of everything under **Used by**), and update the matching entries in the same commit.
3. Keep **Depends on** and **Used by** links two-way, formatted as nested alphabetical lists (one entry per line, never joined onto one line).`;

const GLOSSARY_ARCHITECTURE = `## Architecture in one minute

- Document the repository's main packages, layers, and data flow here in 4 to 6 short bullets.`;

const GLOSSARY_FEATURES = `## Features

### Example feature (planned)
- **What:** One or two short sentences explaining what this feature does.
- **Where:** \`src/<module>\` (\`mainEntryPoint\`)
- **Depends on:**
  - (none yet)
- **Used by:**
  - (none yet)
- **Tests:** \`test/<feature>.test.ts\``;

const GLOSSARY_RULES = `## Rules that protect the project

- Document compatibility invariants, storage paths, IDs, and safety rules that must never break here.`;

function collectMarkdownHeadings(lf: string): { h2: string[]; hasH3: boolean } {
  const h2: string[] = [];
  let hasH3 = false;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (const line of lf.split('\n')) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const ch = marker[0] as '`' | '~';
      if (fenceChar === null) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (fenceChar === ch && marker.length >= fenceLen && /^[ \t]*(`{3,}|~{3,})[ \t]*$/.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;
    const h2Match = /^##\s+(.+)$/.exec(line);
    if (h2Match) h2.push(h2Match[1].trim());
    else if (/^###\s+/.test(line)) hasH3 = true;
  }
  return { h2, hasH3 };
}

/** Plans creating a `GLOSSARY.md` skeleton or merging missing core sections without removing existing content. */
export function planGlossaryMd(existingRaw: string | null): RulesetFilePlan {
  const exists = existingRaw !== null;
  if (!exists || !existingRaw.trim()) {
    const eol = detectEol(existingRaw);
    const full = `# Glossary\n\n${GLOSSARY_HOW_TO_USE}\n\n${GLOSSARY_ARCHITECTURE}\n\n${GLOSSARY_FEATURES}\n\n${GLOSSARY_RULES}\n`;
    return {
      path: 'GLOSSARY.md',
      action: exists ? 'update' : 'create',
      exists,
      nextContent: applyEol(full, eol),
    };
  }

  const eol = detectEol(existingRaw);
  const lf = normalizeLf(existingRaw);
  const { h2, hasH3 } = collectMarkdownHeadings(lf);

  const hasHowToUse = h2.some((t) => /^how to use this file\b/i.test(t));
  const hasArchitecture = h2.some((t) => /^architecture in one minute\b/i.test(t));
  const hasFeatures = hasH3 || h2.some((t) => /^features\b/i.test(t));
  const hasRules = h2.some((t) => /^(?:rules that protect the project|compatibility rules)\b/i.test(t));

  const missing: string[] = [];
  if (!hasHowToUse) missing.push(GLOSSARY_HOW_TO_USE);
  if (!hasArchitecture) missing.push(GLOSSARY_ARCHITECTURE);
  if (!hasFeatures) missing.push(GLOSSARY_FEATURES);
  if (!hasRules) missing.push(GLOSSARY_RULES);

  if (missing.length === 0) {
    return { path: 'GLOSSARY.md', action: 'unchanged', exists, nextContent: null };
  }

  const nextLf = `${lf.trimEnd()}\n\n${missing.join('\n\n')}\n`;
  return {
    path: 'GLOSSARY.md',
    action: 'update',
    exists,
    nextContent: applyEol(nextLf, eol),
  };
}
