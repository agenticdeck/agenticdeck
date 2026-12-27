/**
 * Writes THIRD_PARTY_NOTICES.md from the installed production dependencies (run `pnpm install` first):
 *   node scripts/third-party-notices.mjs
 * Tools that aren't npm dependencies are listed by hand in TOOLS below.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The private repo keeps it under public-repo/; in the public copy it sits at the root. */
export function noticesPath(repoDir = REPO_DIR) {
  const overlay = path.join(repoDir, 'public-repo');
  return path.join(fs.existsSync(overlay) ? overlay : repoDir, 'THIRD_PARTY_NOTICES.md');
}

/** The license files every build ships and Settings → About shows: shipped name → source path. */
export function legalFiles(repoDir = REPO_DIR) {
  return { LICENSE: path.join(repoDir, 'LICENSE'), 'THIRD_PARTY_NOTICES.md': noticesPath(repoDir) };
}

const TOOLS = `## Inside the released files

| Component | Used for | License |
|---|---|---|
| [Electron](https://github.com/electron/electron) | Desktop shell, includes Chromium and Node.js | MIT; Chromium and its parts under their own licenses, listed in \`LICENSES.chromium.html\` of the Electron distribution |
| [AppImage runtime](https://github.com/AppImage/type2-runtime) | Start-up code of the Linux AppImage | MIT, with the licenses of the libraries it links |
| [NSIS](https://nsis.sourceforge.io/License) | Start-up code of the Windows portable exe | zlib/libpng; some compression modules under their own terms |

## Downloaded at your request

These are not part of AgenticDeck or its release files. The app fetches them from their publishers when you use the feature that needs them, and each comes under its publisher's terms.

| Component | Used for | License or terms |
|---|---|---|
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | Running local models | MIT |
| NVIDIA CUDA runtime, from the llama.cpp and whisper.cpp releases | GPU support on NVIDIA cards | NVIDIA CUDA Toolkit EULA (not open source) |
| [whisper.cpp](https://github.com/ggml-org/whisper.cpp) | Voice input | MIT |
| [Whisper models](https://huggingface.co/ggerganov/whisper.cpp) | Voice input | MIT |
| [nomic-embed-text-v1.5](https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF) | Search by meaning | Apache-2.0 |
| GGUF models you pick | Local agents | Each model has its own license: read its model page |
| [GitHub CLI](https://github.com/cli/cli) | GitHub sign-in and tools | MIT |
| [Node.js](https://github.com/nodejs/node) | Running MCP servers when none is installed | MIT, with the licenses of its parts |
| [uv](https://github.com/astral-sh/uv) | Running the Blender MCP server | MIT or Apache-2.0 |
| [Blender MCP](https://github.com/ahujasid/blender-mcp) | Blender tools | MIT |
| [Godot MCP](https://github.com/Coding-Solo/godot-mcp) | Godot tools | MIT |
| [Playwright MCP](https://github.com/microsoft/playwright-mcp) | Browser testing | Apache-2.0 |
| [Chromium](https://www.chromium.org), installed by Playwright when no suitable browser is found | Browser testing | BSD-3-Clause and the licenses of its parts |
| [Claude Code](https://code.claude.com/docs/en/setup) | Cloud agent | Anthropic's terms |
| [Codex CLI](https://github.com/openai/codex) | Cloud agent | Apache-2.0; the service is under OpenAI's terms |
| [Antigravity CLI](https://antigravity.google/cli) | Cloud agent | Google's terms |
`;

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Node's own lookup: node_modules of the folder and of every parent. */
function findPackage(fromDir, name) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate);
    if (path.dirname(dir) === dir) return null;
  }
}

/** Every package reachable through `dependencies` of the workspace packages, without the workspace itself. */
export function productionDependencies(repoDir = REPO_DIR) {
  const packagesDir = path.join(repoDir, 'packages');
  const queue = fs.readdirSync(packagesDir).map((name) => fs.realpathSync(path.join(packagesDir, name)));
  const workspace = new Set(queue);
  const seen = new Set(queue);
  const found = new Map();
  for (const dir of queue) {
    const manifest = readJson(path.join(dir, 'package.json'));
    if (!workspace.has(dir)) found.set(`${manifest.name}@${manifest.version}`, { dir, manifest });
    const optional = manifest.optionalDependencies ?? {};
    // Required peers ship too
    const peers = Object.keys(manifest.peerDependencies ?? {}).filter((p) => !manifest.peerDependenciesMeta?.[p]?.optional);
    for (const name of [...Object.keys({ ...manifest.dependencies, ...optional }), ...peers]) {
      const target = findPackage(dir, name);
      if (!target) {
        if (name in optional || peers.includes(name)) continue;
        throw new Error(`Dependency not installed: ${name} (run pnpm install)`);
      }
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return [...found.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, value]) => value);
}

function licenseText(dir) {
  return fs
    .readdirSync(dir)
    .filter((f) => /^(licen[sc]e|copying|notice)([.-].*)?$/i.test(f) && fs.statSync(path.join(dir, f)).isFile())
    .sort()
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim())
    .join('\n\n');
}

export function renderNotices(repoDir = REPO_DIR) {
  const rows = [];
  const texts = new Map(); // license text → the packages it belongs to
  for (const { dir, manifest } of productionDependencies(repoDir)) {
    const id = `${manifest.name} ${manifest.version}`;
    const license = typeof manifest.license === 'string' ? manifest.license : 'see text';
    rows.push(`| ${id} | ${license} |`);
    const text = licenseText(dir) || `No license file in the package. package.json declares: ${license}.`;
    texts.set(text, [...(texts.get(text) ?? []), id]);
  }
  const blocks = [...texts].map(([text, ids]) => `### ${ids.join(', ')}\n\n\`\`\`\`text\n${text}\n\`\`\`\``);
  return `# Third-party notices

AgenticDeck is licensed under AGPL-3.0-or-later. It builds on the work below, which keeps its own licenses.

Generated by \`node scripts/third-party-notices.mjs\`; don't edit by hand.

${TOOLS}
## npm packages

Production dependencies of the workspace packages (${rows.length}).

| Package | License |
|---|---|
${rows.join('\n')}

## License texts

${blocks.join('\n\n')}
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  fs.writeFileSync(noticesPath(), renderNotices());
  console.log(`Wrote ${path.relative(REPO_DIR, noticesPath())}`);
}
