import type { TurnFailureDetails } from '../types/index.js';

/** Longest stderr tail kept with a failed turn. */
const STDERR_TAIL_CHARS = 4000;
const REDACTED = '[redacted]';

/** A turn failure with the facts behind it (exit code, stderr tail), thrown after its `turn_error`. */
export class TurnFailedError extends Error {
  constructor(
    message: string,
    readonly details?: TurnFailureDetails
  ) {
    super(message);
    this.name = 'TurnFailedError';
  }
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, // JWT
  /\b(?:sk|pk|rk)-[\w-]{12,}/g,
  /\bgh[a-z]_\w{16,}|\bgithub_pat_\w{16,}|\bglpat-[\w-]{12,}/g,
  /\bAIza[\w-]{20,}|\bya29\.[\w.-]{12,}|\b1\/\/[\w-]{20,}/g,
  /\bxox[a-z]-[\w-]{10,}|\bhf_\w{16,}|\bnpm_\w{20,}|\bA(?:KIA|SIA)[A-Z0-9]{12,}/g,
];

/** Hides API keys, tokens and passwords in text that is stored with a chat or shown in it. */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 8 && /(?:key|token|secret|password)$/i.test(name)) out = out.split(value).join(REDACTED);
  }
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
  return out
    .replace(/(\/\/)[^\s/:@]+:[^\s/@]+@/g, `$1${REDACTED}@`)
    .replace(/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${REDACTED}`)
    .replace(
      /((?:api[_-]?key|access[_-]?key|token|secret|password|passwd|cookie)["']?\s*[:=]\s*["']?)[^\s"',;&]{8,}/gi,
      `$1${REDACTED}`
    );
}

/** The end of a CLI's stderr, without terminal colours or secrets. Redacts first, so no secret is cut in half. */
export function stderrTail(stderr: string): string | undefined {
  const clean = redactSecrets(stderr.replace(/\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~])/g, '')).trim();
  return clean ? clean.slice(-STDERR_TAIL_CHARS) : undefined;
}

/** What is safe to store and show for a failed turn, whatever agent reported it. */
export function sanitizeTurnFailure(
  error: string,
  details?: TurnFailureDetails
): { error: string; details?: TurnFailureDetails } {
  const message = redactSecrets(error).trim() || 'The turn failed without giving a reason.';
  if (!details) return { error: message };
  return { error: message, details: { ...details, stderr: details.stderr ? stderrTail(details.stderr) : undefined } };
}
