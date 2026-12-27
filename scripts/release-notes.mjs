#!/usr/bin/env node
/**
 * Prints the "What's changed" text of one version from the hand-written public changelog:
 *   node scripts/release-notes.mjs <vX.Y.Z> [CHANGELOG.md]
 * Fails when the version has no entry, so no release goes out without one. Commit messages are never read.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The text under `## X.Y.Z` (a date may follow), up to the next `## ` heading. */
export function changelogEntry(changelog, version) {
  const lines = changelog.replace(/\r\n/g, '\n').split('\n');
  const isEntry = (line) => /^## /.test(line) && line.slice(3).trim().split(/\s+/)[0] === version;
  const starts = lines.flatMap((line, i) => (isEntry(line) ? [i] : []));
  if (starts.length === 0) {
    throw new Error(`CHANGELOG.md has no entry for ${version}. Add a "## ${version}" section that says what changed for users.`);
  }
  if (starts.length > 1) throw new Error(`CHANGELOG.md has more than one entry for ${version}.`);
  const rest = lines.slice(starts[0] + 1);
  const end = rest.findIndex((line) => /^## /.test(line));
  const text = (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
  // Headings alone say nothing
  if (!text.split('\n').some((line) => line.trim() && !line.startsWith('#'))) {
    throw new Error(`The CHANGELOG.md entry for ${version} is empty.`);
  }
  return text;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [tag, file = 'CHANGELOG.md', ...rest] = process.argv.slice(2);
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? '') || rest.length > 0) {
    console.error('Usage: node scripts/release-notes.mjs <vX.Y.Z> [CHANGELOG.md]');
    process.exit(2);
  }
  try {
    console.log(changelogEntry(fs.readFileSync(file, 'utf8'), tag.slice(1)));
  } catch (error) {
    // On GitHub this also shows on the run's summary page
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${error.message}`);
    process.exit(1);
  }
}
