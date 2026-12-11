#!/usr/bin/env node
/**
 * Stages self-contained runtime artifacts into `apps/desktop/src-tauri/resources/runtime/`
 * so `Testdometer.app` runs 100% standalone outside the monorepo (GitHub Releases).
 *
 * Outputs:
 *   - resources/runtime/daemon/cli.mjs
 *   - resources/runtime/adapters/testdometer-wrap.mjs
 *   - resources/runtime/adapters/testdometer-mcp.mjs
 *   - resources/runtime/adapters/testdometer-ingest.mjs
 *   - resources/runtime/ui/dist/...
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(desktopDir, '../..');
const runtimeDir = path.join(desktopDir, 'src-tauri', 'resources', 'runtime');

const esbuildEntry = path.join(repoRoot, 'node_modules', 'esbuild', 'lib', 'main.js');
if (!fs.existsSync(esbuildEntry)) {
  console.error(
    `[stage-resources] Missing esbuild at ${esbuildEntry}. Run \`npm install\` at repo root first.`,
  );
  process.exit(1);
}

const esbuild = await import(pathToFileURL(esbuildEntry).href);

const bundleTargets = [
  {
    label: 'daemon/cli.mjs',
    entry: path.join(repoRoot, 'packages', 'daemon', 'dist', 'cli.js'),
    outfile: path.join(runtimeDir, 'daemon', 'cli.mjs'),
  },
  {
    label: 'adapters/testdometer-wrap.mjs',
    entry: path.join(repoRoot, 'packages', 'adapters', 'dist', 'bin', 'testdometer-wrap.js'),
    outfile: path.join(runtimeDir, 'adapters', 'testdometer-wrap.mjs'),
  },
  {
    label: 'adapters/testdometer-mcp.mjs',
    entry: path.join(repoRoot, 'packages', 'adapters', 'dist', 'bin', 'testdometer-mcp.js'),
    outfile: path.join(runtimeDir, 'adapters', 'testdometer-mcp.mjs'),
  },
  {
    label: 'adapters/testdometer-ingest.mjs',
    entry: path.join(repoRoot, 'packages', 'adapters', 'dist', 'bin', 'testdometer-ingest.js'),
    outfile: path.join(runtimeDir, 'adapters', 'testdometer-ingest.mjs'),
  },
];

const uiDistSrc = path.join(repoRoot, 'packages', 'ui', 'dist');
const uiDistDst = path.join(runtimeDir, 'ui', 'dist');

const missingInputs = [];
for (const target of bundleTargets) {
  if (!fs.existsSync(target.entry)) {
    missingInputs.push(path.relative(repoRoot, target.entry));
  }
}
if (!fs.existsSync(path.join(uiDistSrc, 'index.html'))) {
  missingInputs.push(path.relative(repoRoot, path.join(uiDistSrc, 'index.html')));
}

if (missingInputs.length > 0) {
  console.error(
    `[stage-resources] Missing built workspace outputs:\n  - ${missingInputs.join('\n  - ')}\nRun \`npm run build\` at repo root before staging desktop resources.`,
  );
  process.exit(1);
}

// Idempotent clean stage: remove stale artifacts before rebuilding.
fs.rmSync(runtimeDir, { recursive: true, force: true });
fs.mkdirSync(path.join(runtimeDir, 'daemon'), { recursive: true });
fs.mkdirSync(path.join(runtimeDir, 'adapters'), { recursive: true });

for (const target of bundleTargets) {
  await esbuild.build({
    entryPoints: [target.entry],
    outfile: target.outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    logLevel: 'warning',
  });
  fs.chmodSync(target.outfile, 0o755);
  const bytes = fs.statSync(target.outfile).size;
  console.log(`[stage-resources] bundled ${target.label} (${(bytes / 1024).toFixed(1)} KiB)`);
}

fs.cpSync(uiDistSrc, uiDistDst, { recursive: true });
const uiFiles = countFiles(uiDistDst);
console.log(`[stage-resources] copied ui/dist (${uiFiles} files) -> ${path.relative(desktopDir, runtimeDir)}`);

function countFiles(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      count += countFiles(path.join(dir, entry.name));
    } else if (entry.isFile()) {
      count += 1;
    }
  }
  return count;
}
