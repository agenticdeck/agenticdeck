/**
 * Browser-safe code review finding types shared between core review logic,
 * phase review views, and the web app. Types only — no runtime imports.
 */

export type ReviewSeverity = 'critical' | 'major' | 'minor' | 'nit';

export interface ReviewFinding {
  /** Repository-relative path, forward slashes. */
  file: string;
  /** Line in the new version of the file; null when the finding is about the whole file. */
  line: number | null;
  severity: ReviewSeverity;
  summary: string;
}
