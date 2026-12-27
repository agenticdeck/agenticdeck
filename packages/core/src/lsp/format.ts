export interface LspDiagnostic {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  /** 1 = error, 2 = warning, 3 = information, 4 = hint; servers may omit it (then it's an error). */
  severity?: number;
  code?: number | string;
  source?: string;
  message: string;
}

export interface FileDiagnostics {
  /** Workspace-relative path. */
  path: string;
  diagnostics: LspDiagnostic[];
}

export const MAX_DIAGNOSTIC_LINES = 20;
const MAX_MESSAGE_CHARS = 300;

/**
 * One `path:line:column: message` line per error (warnings and hints are left out),
 * at most `maxLines` lines including the "more errors" note. Null when there are no errors.
 */
export function formatDiagnostics(
  files: FileDiagnostics[],
  maxLines = MAX_DIAGNOSTIC_LINES
): { text: string; count: number } | null {
  const lines: string[] = [];
  for (const file of files) {
    const errors = file.diagnostics
      .filter((d) => (d.severity ?? 1) === 1)
      .sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character);
    for (const d of errors) {
      let message = d.message.replace(/\s*\r?\n\s*/g, ' ').trim();
      if (message.length > MAX_MESSAGE_CHARS) message = `${message.slice(0, MAX_MESSAGE_CHARS)}…`;
      const tag = [d.source, d.code].filter((v) => v !== undefined && v !== '').join(' ');
      lines.push(
        `${file.path}:${d.range.start.line + 1}:${d.range.start.character + 1}: ${message}${tag ? ` [${tag}]` : ''}`
      );
    }
  }
  if (lines.length === 0) return null;
  const count = lines.length;
  if (count > maxLines) {
    lines.splice(maxLines - 1);
    lines.push(`... and ${count - lines.length} more errors`);
  }
  return { text: lines.join('\n'), count };
}
