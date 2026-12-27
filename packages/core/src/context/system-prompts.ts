import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppSettings, Session, SystemPromptPreset } from '../types/index.js';
import { STATIC_SYSTEM_PROMPT } from './context-manager.js';

/** ID of the built-in "AgenticDeck" preset (editable, resettable to STATIC_SYSTEM_PROMPT). */
export const DEFAULT_PROMPT_PRESET_ID = 'local_code';

export function builtinPromptPreset(): SystemPromptPreset {
  return { id: DEFAULT_PROMPT_PRESET_ID, name: 'AgenticDeck (default)', prompt: STATIC_SYSTEM_PROMPT };
}

/**
 * Guarantees the preset list is never empty and the active preset exists, so
 * older databases (without prompt settings) transparently get the built-in prompt.
 */
export function normalizePromptSettings<T extends AppSettings>(settings: T): T {
  const stored = Array.isArray(settings.systemPromptPresets) ? settings.systemPromptPresets : [];
  const presets = stored.filter(
    (p): p is SystemPromptPreset =>
      Boolean(p) && typeof p.id === 'string' && typeof p.name === 'string' && typeof p.prompt === 'string'
  );
  if (!presets.some((p) => p.id === DEFAULT_PROMPT_PRESET_ID)) presets.unshift(builtinPromptPreset());
  // Rename migration (local_code → AgenticDeck) for the stored built-in preset
  for (let i = 0; i < presets.length; i++) {
    const p = presets[i];
    if (p.id !== DEFAULT_PROMPT_PRESET_ID) continue;
    presets[i] = {
      ...p,
      name: p.name === 'local_code (default)' ? builtinPromptPreset().name : p.name,
      prompt: p.prompt.replace(/^You are local_code,/, 'You are AgenticDeck,'),
    };
  }
  const activeId = presets.some((p) => p.id === settings.activeSystemPromptPresetId)
    ? settings.activeSystemPromptPresetId
    : DEFAULT_PROMPT_PRESET_ID;
  return { ...settings, systemPromptPresets: presets, activeSystemPromptPresetId: activeId };
}

/**
 * Resolves the local-model system prompt for a chat:
 * per-chat custom text → per-chat preset → global default preset → built-in prompt.
 */
export function resolveSystemPrompt(
  settings: AppSettings,
  session: Pick<Session, 'systemPromptOverride' | 'systemPromptPresetId'>
): string {
  const custom = session.systemPromptOverride?.trim();
  if (custom) return custom;
  const { systemPromptPresets, activeSystemPromptPresetId } = normalizePromptSettings(settings);
  const preset =
    systemPromptPresets.find((p) => p.id === session.systemPromptPresetId) ??
    systemPromptPresets.find((p) => p.id === activeSystemPromptPresetId);
  return preset?.prompt.trim() || STATIC_SYSTEM_PROMPT;
}

/** Repo instruction files, in load order. Editable from the chat settings dialog. */
export const PROJECT_INSTRUCTION_FILES = ['LOCAL_CODE.md', 'AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md'] as const;
export type ProjectInstructionFile = (typeof PROJECT_INSTRUCTION_FILES)[number];

export function isProjectInstructionFile(name: string): name is ProjectInstructionFile {
  return (PROJECT_INSTRUCTION_FILES as readonly string[]).includes(name);
}

export interface ProjectInstructionFileInfo {
  name: ProjectInstructionFile;
  exists: boolean;
  content: string;
}

export const DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS = 18_000;
export const MIN_PROJECT_INSTRUCTION_CHARS = 4_000;
export const MAX_PROJECT_INSTRUCTION_CHARS = 48_000;
/** Project instructions take at most this share of the model's context window. */
export const PROJECT_INSTRUCTIONS_MAX_CONTEXT_SHARE = 0.15;
/** Matches `estimateTokens` in context-manager.ts. */
const CHARS_PER_TOKEN = 3.8;
const MAX_LISTED_OMITTED_SECTIONS = 20;

export interface ProjectInstructionsOptions {
  /** Model context window in tokens; used to compute an adaptive character budget. */
  maxContextTokens?: number;
  /** Explicit character cap override (takes precedence over maxContextTokens). */
  maxChars?: number;
}

export interface ProjectInstructionsTruncation {
  truncated: boolean;
  originalChars: number;
  limitChars: number;
  maxContextTokens?: number;
  omittedSections: string[];
  partialSection?: string;
}

export interface ProjectInstructionsResult extends ProjectInstructionsTruncation {
  text: string | null;
}

/**
 * Character budget for combined project instructions: adapts to the model's
 * context window (15% of tokens × 3.8 chars/token), clamped between 4k and 48k.
 * Falls back to 18k when the context window is unknown (roughly a 32k model).
 */
export function projectInstructionsMaxChars(maxContextTokens?: number): number {
  if (typeof maxContextTokens !== 'number' || !Number.isFinite(maxContextTokens) || maxContextTokens <= 0) {
    return DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS;
  }
  const scaled = Math.floor(maxContextTokens * PROJECT_INSTRUCTIONS_MAX_CONTEXT_SHARE * CHARS_PER_TOKEN);
  return Math.max(MIN_PROJECT_INSTRUCTION_CHARS, Math.min(MAX_PROJECT_INSTRUCTION_CHARS, scaled));
}

interface InstructionSection {
  file: string;
  heading: string | null;
  label: string;
  text: string;
  isFileStart: boolean;
}

/**
 * Splits a markdown instruction file into sections at top-level headings (# / ## / ###),
 * ignoring lines inside fenced code blocks (``` or ~~~).
 */
function splitInstructionSections(file: string, content: string, multiFile: boolean): InstructionSection[] {
  const lines = content.split(/\r?\n/);
  const chunks: Array<{ heading: string | null; lines: string[] }> = [];
  let currentHeading: string | null = null;
  let currentLines: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fenceChar) {
        fenceChar = marker[0] as '`' | '~';
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed.slice(marker.length).trim() === '') {
        fenceChar = null;
        fenceLen = 0;
      }
      currentLines.push(line);
      continue;
    }

    if (!fenceChar) {
      const headingMatch = /^(#{1,3})\s+(.+?)\s*$/.exec(line);
      if (headingMatch) {
        if (currentLines.some((l) => l.trim().length > 0)) {
          chunks.push({ heading: currentHeading, lines: currentLines });
        }
        currentHeading = headingMatch[2].replace(/\s+#+\s*$/, '').trim();
        currentLines = [line];
        continue;
      }
    }

    currentLines.push(line);
  }

  if (currentLines.some((l) => l.trim().length > 0)) {
    chunks.push({ heading: currentHeading, lines: currentLines });
  }

  return chunks.map((chunk, idx) => {
    const body = chunk.lines.join('\n').trim();
    const text = idx === 0 ? `## ${file}\n${body}` : body;
    const label = chunk.heading
      ? multiFile
        ? `${file}: ${chunk.heading}`
        : chunk.heading
      : file;
    return {
      file,
      heading: chunk.heading,
      label,
      text,
      isFileStart: idx === 0,
    };
  });
}

function formatTruncationNote(info: {
  limitChars: number;
  maxContextTokens?: number;
  omittedSections: string[];
  partialSection?: string;
}): string {
  const limitText = info.limitChars.toLocaleString('en-US');
  const ctxPart =
    typeof info.maxContextTokens === 'number' && info.maxContextTokens > 0
      ? ` (context window: ${info.maxContextTokens.toLocaleString('en-US')} tokens)`
      : '';
  const parts: string[] = [`project instructions truncated to fit ${limitText} chars${ctxPart}`];
  if (info.partialSection) {
    parts.push(`partial: ${info.partialSection}`);
  }
  if (info.omittedSections.length > 0) {
    const listed = info.omittedSections.slice(0, MAX_LISTED_OMITTED_SECTIONS);
    const extra = info.omittedSections.length - listed.length;
    const listText = extra > 0 ? `${listed.join(', ')} (+${extra} more)` : listed.join(', ');
    parts.push(`omitted sections: ${listText}`);
  }
  return `[... ${parts.join('. ')}. Read the file directly if you need them. ...]`;
}

/**
 * Combines non-empty instruction files (skipping exact duplicates) within an adaptive
 * character budget, cutting at section boundaries and naming omitted sections.
 */
export function buildProjectInstructions(
  files: ProjectInstructionFileInfo[],
  options?: ProjectInstructionsOptions
): ProjectInstructionsResult {
  const seen = new Set<string>();
  const uniqueFiles: Array<{ name: ProjectInstructionFile; text: string }> = [];
  for (const f of files) {
    const text = f.content.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    uniqueFiles.push({ name: f.name, text });
  }

  const maxContextTokens =
    typeof options?.maxContextTokens === 'number' &&
    Number.isFinite(options.maxContextTokens) &&
    options.maxContextTokens > 0
      ? Math.floor(options.maxContextTokens)
      : undefined;
  const limitChars =
    typeof options?.maxChars === 'number' && Number.isFinite(options.maxChars) && options.maxChars > 0
      ? Math.floor(options.maxChars)
      : projectInstructionsMaxChars(maxContextTokens);

  if (uniqueFiles.length === 0) {
    return {
      text: null,
      truncated: false,
      originalChars: 0,
      limitChars,
      ...(maxContextTokens ? { maxContextTokens } : {}),
      omittedSections: [],
    };
  }

  const combined = uniqueFiles.map((f) => `## ${f.name}\n${f.text}`).join('\n\n');
  const originalChars = combined.length;
  if (originalChars <= limitChars) {
    return {
      text: combined,
      truncated: false,
      originalChars,
      limitChars,
      ...(maxContextTokens ? { maxContextTokens } : {}),
      omittedSections: [],
    };
  }

  const multiFile = uniqueFiles.length > 1;
  const sections: InstructionSection[] = [];
  for (const f of uniqueFiles) {
    sections.push(...splitInstructionSections(f.name, f.text, multiFile));
  }

  const kept: InstructionSection[] = [];
  let keptLength = 0;

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    const separator = kept.length === 0 ? 0 : section.isFileStart ? 2 : 2;
    const candidateLen = keptLength + separator + section.text.length;
    const remainingLabels = sections.slice(i + 1).map((s) => s.label);
    const note =
      remainingLabels.length > 0
        ? formatTruncationNote({ limitChars, maxContextTokens, omittedSections: remainingLabels })
        : '';
    const totalWithNote = note ? candidateLen + 2 + note.length : candidateLen;

    if (totalWithNote <= limitChars) {
      kept.push(section);
      keptLength = candidateLen;
    } else {
      break;
    }
  }

  let partialSection: string | undefined;
  let body: string;
  let omittedSections: string[];

  if (kept.length === 0) {
    // First section alone exceeds the limit: cut at paragraph or line boundary.
    const first = sections[0];
    partialSection = first.label;
    omittedSections = sections.slice(1).map((s) => s.label);
    const note = formatTruncationNote({ limitChars, maxContextTokens, omittedSections, partialSection });
    const available = Math.max(200, limitChars - note.length - 2);
    const slice = first.text.slice(0, available);
    const lastPara = slice.lastIndexOf('\n\n');
    const lastLine = slice.lastIndexOf('\n');
    const cutAt =
      lastPara > available * 0.4 ? lastPara : lastLine > available * 0.4 ? lastLine : available;
    body = first.text.slice(0, cutAt).trimEnd();
  } else {
    omittedSections = sections.slice(kept.length).map((s) => s.label);
    body = kept.map((s) => s.text).join('\n\n');
  }

  const note = formatTruncationNote({ limitChars, maxContextTokens, omittedSections, partialSection });
  return {
    text: `${body}\n\n${note}`,
    truncated: true,
    originalChars,
    limitChars,
    ...(maxContextTokens ? { maxContextTokens } : {}),
    omittedSections,
    ...(partialSection ? { partialSection } : {}),
  };
}

export async function readProjectInstructionFiles(workspacePath: string): Promise<ProjectInstructionFileInfo[]> {
  return Promise.all(
    PROJECT_INSTRUCTION_FILES.map(async (name) => {
      try {
        const content = await fs.readFile(path.join(workspacePath, name), 'utf8');
        return { name, exists: true, content };
      } catch {
        return { name, exists: false, content: '' };
      }
    })
  );
}

export async function writeProjectInstructionFile(
  workspacePath: string,
  name: ProjectInstructionFile,
  content: string
): Promise<void> {
  const target = path.join(workspacePath, name);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content, 'utf8');
}

/**
 * Loads and combines every non-empty instruction file (skipping exact duplicates)
 * with truncation metadata.
 */
export async function loadProjectInstructionsDetailed(
  workspacePath: string,
  options?: ProjectInstructionsOptions
): Promise<ProjectInstructionsResult> {
  const files = await readProjectInstructionFiles(workspacePath);
  return buildProjectInstructions(files, options);
}

/**
 * Combines every non-empty instruction file (skipping exact duplicates, e.g. a
 * CLAUDE.md that mirrors AGENTS.md) into one labelled block, capped in size.
 */
export async function loadProjectInstructions(
  workspacePath: string,
  options?: ProjectInstructionsOptions
): Promise<string | null> {
  const result = await loadProjectInstructionsDetailed(workspacePath, options);
  return result.text;
}
