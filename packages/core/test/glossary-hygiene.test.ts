import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyGlossaryIndex,
  extractGlossaryEntries,
  findLeftoverGlossaryNotes,
  GLOSSARY_INDEX_END,
  GLOSSARY_INDEX_START,
  renderGlossaryIndex,
  validateGlossaryHygiene,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-glossary-hygiene-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

const SAMPLE_GLOSSARY = `# Feature map

## How to use this file

Read before changing code.

## Architecture in one minute

Core, daemon, web.

---

## Core features

### Alpha feature
- **What:** Does alpha things.
- **Depends on:**
  - **Bravo feature**
  - \`core/src/alpha.ts\`
- **Used by:** Whole-list remark here.
  - **Charlie feature**

### Bravo feature
- **What:** Does bravo things.
\`\`\`md
## Fake section
### Fake heading
- **Depends on:** z, y, x
\`\`\`

---

## Compatibility rules (don't break these)

Keep legacy paths.
`;

describe('glossary-hygiene', () => {
  it('extracts feature entries while skipping meta sections and fenced code blocks', () => {
    const entries = extractGlossaryEntries(SAMPLE_GLOSSARY);
    expect(entries.map((e) => ({ section: e.section, title: e.title }))).toEqual([
      { section: 'Core features', title: 'Alpha feature' },
      { section: 'Core features', title: 'Bravo feature' },
    ]);
    expect(entries[0].line).toBeLessThanOrEqual(entries[0].endLine);
    expect(entries[1].line).toBeLessThanOrEqual(entries[1].endLine);
  });

  it('inserts compact index with self-consistent final line numbers', () => {
    const indexed = applyGlossaryIndex(SAMPLE_GLOSSARY);
    expect(indexed).toContain(GLOSSARY_INDEX_START);
    expect(indexed).toContain(GLOSSARY_INDEX_END);

    // Second pass is a no-op (idempotent / fixed point).
    expect(applyGlossaryIndex(indexed)).toBe(indexed);

    // Every line range printed in the index matches the actual `### ` heading line.
    const lines = indexed.split('\n');
    const entries = extractGlossaryEntries(indexed);
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(lines[entry.line - 1]).toBe(`### ${entry.title}`);
      expect(indexed).toContain(`| ${entry.title} | ${entry.section} | L${entry.line}-L${entry.endLine} |`);
    }

    // No warnings/errors after applying the index.
    expect(validateGlossaryHygiene(indexed)).toEqual([]);
  });

  it('allows whole-list remark on the field line when nested bullets follow', () => {
    const indexed = applyGlossaryIndex(SAMPLE_GLOSSARY);
    expect(validateGlossaryHygiene(indexed)).toEqual([]);
  });

  it('rejects inline comma-separated dependency lists', () => {
    const md = applyGlossaryIndex(`# Map

## Architecture in one minute

Summary.

---

## Features

### One
- **Depends on:** Alpha, Beta, Gamma
`);
    const issues = validateGlossaryHygiene(md);
    expect(issues.some((i) => i.severity === 'error' && i.message.includes('inline comma-separated'))).toBe(true);
  });

  it('flags out-of-order nested bullets ignoring asterisks and backticks', () => {
    const md = applyGlossaryIndex(`# Map

## Architecture in one minute

Summary.

---

## Features

### One
- **Depends on:**
  - **Zeta**
  - \`alpha\`
`);
    const issues = validateGlossaryHygiene(md);
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('error');
    expect(issues[0].message).toContain('out of alphabetical order');
  });

  it('accepts alphabetically sorted bullets ignoring asterisks and backticks', () => {
    const md = applyGlossaryIndex(`# Map

## Architecture in one minute

Summary.

---

## Features

### One
- **Depends on:**
  - \`alpha\`
  - **Bravo**
  - *charlie*
  - \`delta\`
    - sub-note z
    - sub-note a
`);
    expect(validateGlossaryHygiene(md)).toEqual([]);
  });

  it('warns on missing or stale compact index and oversized file', () => {
    const missing = validateGlossaryHygiene(SAMPLE_GLOSSARY);
    expect(missing.some((i) => i.severity === 'warn' && i.message.includes('missing'))).toBe(true);

    const indexed = applyGlossaryIndex(SAMPLE_GLOSSARY);
    const stale = indexed.replace('L', 'L99');
    const staleIssues = validateGlossaryHygiene(stale);
    expect(staleIssues.some((i) => i.severity === 'warn' && i.message.includes('stale'))).toBe(true);

    const oversized = validateGlossaryHygiene(indexed, { maxLines: 10 });
    expect(oversized.some((i) => i.severity === 'warn' && i.message.includes('limit 10'))).toBe(true);
  });

  it('detects leftover markdown notes in docs/glossary-notes/', async () => {
    const dir = await makeTempDir();
    expect(await findLeftoverGlossaryNotes(dir)).toEqual([]);

    const notesDir = path.join(dir, 'docs', 'glossary-notes');
    await fs.mkdir(notesDir, { recursive: true });
    await fs.writeFile(path.join(notesDir, 'zeta.md'), '# zeta\n', 'utf8');
    await fs.writeFile(path.join(notesDir, 'alpha.md'), '# alpha\n', 'utf8');
    await fs.writeFile(path.join(notesDir, 'ignore.txt'), 'not markdown\n', 'utf8');

    expect(await findLeftoverGlossaryNotes(dir)).toEqual(['alpha.md', 'zeta.md']);
  });
});
