#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { inject } from 'postject';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'dist-portable');
const webDistDir = path.join(rootDir, 'packages', 'web', 'dist');

const args = process.argv.slice(2);
const targetIdx = args.indexOf('--target');
const requestedTarget = targetIdx !== -1 ? args[targetIdx + 1] : 'current';

function collectFiles(dir, base = dir, acc = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, base, acc);
    } else {
      const rel = '/' + path.relative(base, full).replace(/\\/g, '/');
      acc[rel] = fs.readFileSync(full).toString('base64');
    }
  }
  return acc;
}

async function resolveBaseNodeBinary(target) {
  if (target === 'current') {
    const ext = process.platform === 'win32' ? '.exe' : '';
    const name = `local_code-${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}${ext}`;
    return {
      sourceExe: process.execPath,
      outputPath: path.join(outDir, name),
      isMac: process.platform === 'darwin',
      isWin: process.platform === 'win32',
    };
  }

  if (target === 'win-x64') {
    const outputPath = path.join(outDir, 'local_code-win-x64.exe');
    if (process.platform === 'win32' && process.arch === 'x64') {
      return { sourceExe: process.execPath, outputPath, isMac: false, isWin: true };
    }

    // Cross-package Windows .exe using official Node.js 22 win-x64 runtime
    const cacheDir = path.join(outDir, '.node-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const nodeVer = process.env.LOCAL_CODE_NODE_VERSION || 'v22.21.1';
    const cachedExe = path.join(cacheDir, `node-${nodeVer}-win-x64.exe`);

    if (!fs.existsSync(cachedExe)) {
      const zipUrl = `https://nodejs.org/dist/${nodeVer}/node-${nodeVer}-win-x64.zip`;
      const zipPath = path.join(cacheDir, `node-${nodeVer}-win-x64.zip`);
      console.log(`Downloading official Node.js ${nodeVer} win-x64 runtime...`);
      const res = await fetch(zipUrl);
      if (!res.ok) {
        throw new Error(`Failed to download ${zipUrl}: HTTP ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(zipPath, buf);

      // Extract only node.exe from zip using python3 (available on Linux/macOS) or unzip
      const innerPath = `node-${nodeVer}-win-x64/node.exe`;
      try {
        execFileSync(
          'python3',
          [
            '-c',
            `import zipfile, sys; z = zipfile.ZipFile(sys.argv[1]); open(sys.argv[3], 'wb').write(z.read(sys.argv[2]))`,
            zipPath,
            innerPath,
            cachedExe,
          ],
          { stdio: 'inherit' }
        );
      } catch {
        execFileSync('unzip', ['-p', zipPath, innerPath], {
          stdio: ['ignore', fs.openSync(cachedExe, 'w'), 'inherit'],
        });
      }
      fs.unlinkSync(zipPath);
    }

    return { sourceExe: cachedExe, outputPath, isMac: false, isWin: true };
  }

  throw new Error(`Unsupported --target "${target}". Supported: current, win-x64`);
}

async function main() {
  if (!fs.existsSync(path.join(webDistDir, 'index.html'))) {
    throw new Error('packages/web/dist not found. Run `pnpm build` first.');
  }

  fs.mkdirSync(outDir, { recursive: true });

  // 1. Embed built Web UI assets directly into bundle
  console.log('1/4 Embedding Web UI assets...');
  const webAssets = collectFiles(webDistDir);
  const bakedClientId = (process.env.LOCAL_CODE_GITHUB_CLIENT_ID || '').trim();
  const assetsFile = path.join(outDir, 'web-assets.generated.mjs');
  fs.writeFileSync(
    assetsFile,
    `globalThis.__LOCAL_CODE_WEB_ASSETS__ = ${JSON.stringify(webAssets)};\n` +
      (bakedClientId
        ? `globalThis.__LOCAL_CODE_GITHUB_CLIENT_ID__ = ${JSON.stringify(bakedClientId)};\n`
        : ''),
    'utf8'
  );

  // Empty stub for Ink's optional dev-only react-devtools-core import
  const emptyStub = path.join(outDir, 'empty-stub.cjs');
  fs.writeFileSync(emptyStub, 'module.exports = {};\n', 'utf8');

  const entryFile = path.join(outDir, 'sea-entry.mjs');
  fs.writeFileSync(
    entryFile,
    `import './web-assets.generated.mjs';\nimport '../packages/cli/dist/index.js';\n`,
    'utf8'
  );

  // 2. Bundle CLI + Daemon + Core + embedded Web UI into a single CJS file for Node SEA
  console.log('2/4 Bundling standalone CJS runtime with esbuild...');
  const cjsBundle = path.join(outDir, 'local_code.cjs');
  await esbuild.build({
    entryPoints: [entryFile],
    outfile: cjsBundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    minify: false,
    external: ['node:sqlite', 'node:sea'],
    plugins: [
      {
        name: 'stub-ink-tui-for-sea',
        setup(build) {
          build.onResolve(
            { filter: /^(ink|react|react\/.*|react-devtools-core|\.\/tui\.js)$/ },
            () => ({ path: emptyStub })
          );
        },
      },
    ],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    logLevel: 'warning',
  });

  // 3. Build Node.js Single Executable Application (SEA) preparation blob
  console.log('3/4 Generating Node.js SEA blob...');
  const seaBlob = path.join(outDir, 'sea-prep.blob');
  const seaConfigPath = path.join(outDir, 'sea-config.json');
  fs.writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: cjsBundle,
        output: seaBlob,
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
      },
      null,
      2
    ),
    'utf8'
  );

  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], {
    cwd: rootDir,
    stdio: 'inherit',
  });

  // 4. Copy target Node runtime binary and inject SEA blob via postject
  const { sourceExe, outputPath, isMac, isWin } = await resolveBaseNodeBinary(requestedTarget);
  console.log(`4/4 Injecting SEA blob into ${path.basename(outputPath)}...`);
  fs.copyFileSync(sourceExe, outputPath);
  if (!isWin) {
    fs.chmodSync(outputPath, 0o755);
  }

  const blobData = fs.readFileSync(seaBlob);
  await inject(outputPath, 'NODE_SEA_BLOB', blobData, {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    overwrite: true,
    ...(isMac ? { machoSegmentName: 'NODE_SEA' } : {}),
  });

  const stat = fs.statSync(outputPath);
  const mb = (stat.size / (1024 * 1024)).toFixed(1);
  console.log(`\nBuilt portable executable: ${outputPath} (${mb} MB)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
