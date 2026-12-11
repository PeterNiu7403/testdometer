import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadDaemonConfig } from '../src/config.js';
import {
  DiscoveryService,
  discoverTargets,
  isNoiseDirectoryName,
  resolveAdapterCli,
} from '../src/discovery.js';
import { TelemetryStore } from '../src/store.js';
import { FileTelemetryWatcher } from '../src/watchers/file-watcher.js';

test('discoverTargets detects all supported frameworks and skips ignored directories', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-discover-'));

  try {
    // 1. Vitest + Playwright project
    const webDir = path.join(tmpDir, 'web-app');
    await fsp.mkdir(webDir, { recursive: true });
    await fsp.writeFile(
      path.join(webDir, 'package.json'),
      JSON.stringify({
        name: 'web-app',
        devDependencies: { vitest: '^3.0.0', '@playwright/test': '^1.50.0' },
      }),
    );
    await fsp.writeFile(path.join(webDir, 'vitest.config.ts'), 'export default {};');
    await fsp.writeFile(path.join(webDir, 'playwright.config.ts'), 'export default {};');

    // Ignored node_modules nested project (must NOT be discovered)
    const ignoredDir = path.join(webDir, 'node_modules', 'some-dep');
    await fsp.mkdir(ignoredDir, { recursive: true });
    await fsp.writeFile(path.join(ignoredDir, 'jest.config.js'), 'module.exports = {};');

    // 2. Jest + node:test project
    const apiDir = path.join(tmpDir, 'api-service');
    await fsp.mkdir(apiDir, { recursive: true });
    await fsp.writeFile(
      path.join(apiDir, 'package.json'),
      JSON.stringify({
        name: 'api-service',
        scripts: { test: 'node --test test/*.test.js' },
        devDependencies: { jest: '^29.0.0' },
      }),
    );

    // 3. Pytest project
    const pyDir = path.join(tmpDir, 'ml-worker');
    await fsp.mkdir(pyDir, { recursive: true });
    await fsp.writeFile(path.join(pyDir, 'pyproject.toml'), '[tool.pytest.ini_options]\naddopts = "-q"\n');

    // 4. Go project
    const goDir = path.join(tmpDir, 'edge-proxy');
    await fsp.mkdir(goDir, { recursive: true });
    await fsp.writeFile(path.join(goDir, 'go.mod'), 'module example.com/edge-proxy\n');

    // 5. Cargo project
    const rustDir = path.join(tmpDir, 'fast-engine');
    await fsp.mkdir(rustDir, { recursive: true });
    await fsp.writeFile(path.join(rustDir, 'Cargo.toml'), '[package]\nname = "fast-engine"\n');

    // 6. Evidence file-status directory
    const evidenceDir = path.join(tmpDir, 'live-evidence');
    await fsp.mkdir(evidenceDir, { recursive: true });
    await fsp.writeFile(path.join(evidenceDir, 'live-status.json'), '{}');

    const result = await discoverTargets({
      roots: [tmpDir],
      maxDepth: 3,
      watchedDirs: [evidenceDir],
      daemonUrl: 'http://127.0.0.1:47890',
    });

    const frameworks = new Set(result.targets.map((t) => t.framework));
    for (const expected of ['vitest', 'playwright', 'jest', 'node:test', 'pytest', 'go', 'cargo', 'file-status']) {
      assert.ok(frameworks.has(expected), `Expected framework ${expected} to be discovered`);
    }

    // Verify node_modules skipped
    assert.ok(!result.targets.some((t) => t.rootPath.includes('node_modules')));

    // Verify integrationStatus + snippets
    const evidenceTarget = result.targets.find((t) => t.framework === 'file-status');
    assert.equal(evidenceTarget?.integrationStatus, 'auto_watched');

    const vitestTarget = result.targets.find((t) => t.framework === 'vitest');
    assert.ok(vitestTarget);
    assert.equal(vitestTarget.integrationStatus, 'available');
    assert.match(vitestTarget.quickSetupSnippet, /@testdometer\/adapters\/vitest/);
    assert.match(vitestTarget.cliWrapCommand, /--project web-app -- npx vitest run/);
    assert.match(vitestTarget.mcpSnippet, /http:\/\/127\.0\.0\.1:47890/);
    // Must resolve local built adapter CLI (never 404ing unpublished npm package)
    assert.ok(!vitestTarget.mcpSnippet.includes('"@testdometer/adapters"'));
    assert.ok(!vitestTarget.cliWrapCommand.startsWith('npx testdometer-wrap'));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('discoverTargets skips archive/backup/old/bak noise directories and resolves local or PATH CLI snippets', async () => {
  assert.equal(isNoiseDirectoryName('acme-app-merge-archive-20261127'), true);
  assert.equal(isNoiseDirectoryName('acme-app-merge-backup-20261130'), true);
  assert.equal(isNoiseDirectoryName('service-old'), true);
  assert.equal(isNoiseDirectoryName('legacy.bak'), true);
  assert.equal(isNoiseDirectoryName('acme-app'), false);
  assert.equal(isNoiseDirectoryName('scaffold-app'), false);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-discover-noise-'));

  try {
    // Active repo (must be discovered)
    const activeDir = path.join(tmpDir, 'active-app');
    await fsp.mkdir(activeDir, { recursive: true });
    await fsp.writeFile(
      path.join(activeDir, 'package.json'),
      JSON.stringify({ name: 'active-app', scripts: { test: 'node --test' } }),
    );

    // Archive / backup / old / bak noise repos (must be skipped)
    for (const noiseName of [
      'acme-app-merge-archive-20261204',
      'my-service-backup-20261130',
      'api-old-v1',
      'client.bak.2026',
    ]) {
      const noiseDir = path.join(tmpDir, noiseName);
      await fsp.mkdir(noiseDir, { recursive: true });
      await fsp.writeFile(path.join(noiseDir, 'vitest.config.ts'), 'export default {};');
    }

    const result = await discoverTargets({
      roots: [tmpDir],
      maxDepth: 3,
      daemonUrl: 'http://127.0.0.1:47890',
    });

    assert.equal(result.targets.length, 1);
    assert.equal(result.targets[0]!.projectName, 'active-app');
    assert.equal(result.targets[0]!.framework, 'node:test');

    // Local built CLI resolution points to existing local adapter scripts even if node_modules/.bin is on PATH
    const fakeNodeModulesBin = path.join(tmpDir, 'node_modules', '.bin');
    await fsp.mkdir(fakeNodeModulesBin, { recursive: true });
    await fsp.writeFile(path.join(fakeNodeModulesBin, 'testdometer-wrap'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    });
    const localCli = resolveAdapterCli({ pathEnv: fakeNodeModulesBin });
    assert.match(localCli.wrapCmd, /node .*testdometer-wrap\.js/);
    assert.equal(localCli.mcpCommand, 'node');
    assert.equal(localCli.mcpArgs.length, 1);
    assert.match(localCli.mcpArgs[0]!, /testdometer-mcp\.js$/);

    // When installed binaries exist in PATH, resolve directly to binary names
    const fakeBinDir = path.join(tmpDir, 'bin');
    await fsp.mkdir(fakeBinDir, { recursive: true });
    for (const binName of ['testdometer-wrap', 'testdometer-mcp', 'testdometer']) {
      const binPath = path.join(fakeBinDir, binName);
      await fsp.writeFile(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    const pathCli = resolveAdapterCli({ pathEnv: fakeBinDir });
    assert.equal(pathCli.wrapCmd, 'testdometer-wrap');
    assert.equal(pathCli.mcpCommand, 'testdometer-mcp');
    assert.deepEqual(pathCli.mcpArgs, []);
    assert.equal(pathCli.daemonCmd, 'testdometer');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('DiscoveryService.connectTarget marks file-status as auto_watched and framework targets as connected', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-connect-'));
  const projDir = path.join(tmpDir, 'demo-repo');
  const nodeDir = path.join(tmpDir, 'node-repo');
  const evidenceDir = path.join(tmpDir, 'evidence-dir');
  await fsp.mkdir(projDir, { recursive: true });
  await fsp.mkdir(nodeDir, { recursive: true });
  await fsp.mkdir(evidenceDir, { recursive: true });
  await fsp.writeFile(path.join(projDir, 'vitest.config.ts'), 'export default {};');
  await fsp.writeFile(
    path.join(nodeDir, 'package.json'),
    JSON.stringify({ name: 'node-repo', scripts: { test: 'node --test' } }),
  );
  await fsp.writeFile(path.join(evidenceDir, 'live-status.json'), '{}');

  const dataDir = path.join(tmpDir, 'data');
  const configPath = path.join(dataDir, 'config.json');
  const store = new TelemetryStore({
    historyPath: path.join(dataDir, 'history.jsonl'),
    enableBackgroundRefresh: false,
  });
  await store.init();

  const watcher = new FileTelemetryWatcher({
    store,
    dataDir,
    includeStandardRoots: false,
    pollIntervalMs: 500,
    envStatusCmd: null,
  });

  try {
    const discovery = new DiscoveryService({
      store,
      watcher,
      configPath,
      daemonUrlProvider: () => 'http://127.0.0.1:47890',
    });

    const scanned = await discovery.discover({ roots: [tmpDir] });
    assert.equal(scanned.targets.length, 3);

    const vitestTarget = scanned.targets.find((t) => t.framework === 'vitest')!;
    const nodeTarget = scanned.targets.find((t) => t.framework === 'node:test')!;
    const fileStatusTarget = scanned.targets.find((t) => t.framework === 'file-status')!;
    assert.equal(vitestTarget.integrationStatus, 'available');
    assert.equal(nodeTarget.integrationStatus, 'available');
    assert.equal(fileStatusTarget.integrationStatus, 'available');

    // Connect framework targets -> MUST become 'connected' (never 'auto_watched')
    const connectedVitest = await discovery.connectTarget({ targetId: vitestTarget.id });
    assert.ok(connectedVitest);
    assert.equal(connectedVitest.target.integrationStatus, 'connected');

    const connectedNode = await discovery.connectTarget({ targetId: nodeTarget.id });
    assert.ok(connectedNode);
    assert.equal(connectedNode.target.integrationStatus, 'connected');

    // Connect file-status target -> MUST become 'auto_watched' and attach watcher
    const connectedEvidence = await discovery.connectTarget({ targetId: fileStatusTarget.id });
    assert.ok(connectedEvidence);
    assert.equal(connectedEvidence.target.integrationStatus, 'auto_watched');

    const savedConfig = await loadDaemonConfig(configPath);
    assert.ok(savedConfig.watchDirs.includes(evidenceDir));
    assert.ok(!savedConfig.watchDirs.includes(projDir));
    assert.ok(!savedConfig.watchDirs.includes(nodeDir));
    assert.equal(savedConfig.connectedTargets.length, 3);
    assert.ok(watcher.getWatchedDirs().includes(evidenceDir));

    // Re-discover preserves exact statuses: file-status=auto_watched, vitest & node:test=connected
    const rescanned = await discovery.discover({ roots: [tmpDir] });
    assert.equal(
      rescanned.targets.find((t) => t.id === fileStatusTarget.id)?.integrationStatus,
      'auto_watched',
    );
    assert.equal(
      rescanned.targets.find((t) => t.id === vitestTarget.id)?.integrationStatus,
      'connected',
    );
    assert.equal(
      rescanned.targets.find((t) => t.id === nodeTarget.id)?.integrationStatus,
      'connected',
    );
  } finally {
    watcher.close();
    await store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('discoverTargets rolls up nested monorepo subpackages to clean top-level git repo candidates', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-discover-monorepo-'));

  try {
    const monoDir = path.join(tmpDir, 'acme-platform');
    await fsp.mkdir(path.join(monoDir, '.git'), { recursive: true });
    await fsp.writeFile(path.join(monoDir, 'package.json'), JSON.stringify({ name: '@acme/root' }));

    // Multiple nested packages sharing node:test + vitest + cargo
    const pkgA = path.join(monoDir, 'packages', 'protocol');
    const pkgB = path.join(monoDir, 'packages', 'daemon');
    const webPkg = path.join(monoDir, 'web');
    const rustPkg = path.join(monoDir, 'apps', 'desktop');
    await fsp.mkdir(pkgA, { recursive: true });
    await fsp.mkdir(pkgB, { recursive: true });
    await fsp.mkdir(webPkg, { recursive: true });
    await fsp.mkdir(rustPkg, { recursive: true });

    await fsp.writeFile(
      path.join(pkgA, 'package.json'),
      JSON.stringify({ name: '@acme/protocol', scripts: { test: 'node --test' } }),
    );
    await fsp.writeFile(
      path.join(pkgB, 'package.json'),
      JSON.stringify({ name: '@acme/daemon', scripts: { test: 'node --test' } }),
    );
    await fsp.writeFile(path.join(webPkg, 'vitest.config.ts'), 'export default {};');
    await fsp.writeFile(path.join(rustPkg, 'Cargo.toml'), '[package]\nname = "desktop"\n');

    const result = await discoverTargets({
      roots: [tmpDir],
      maxDepth: 3,
      daemonUrl: 'http://127.0.0.1:47890',
    });

    // All subpackages roll up cleanly under top-level git repo 'acme-platform' (1 target per framework)
    assert.equal(result.targets.length, 3);
    for (const target of result.targets) {
      assert.equal(target.projectName, 'acme-platform');
      assert.equal(target.rootPath, monoDir);
    }
    const frameworks = new Set(result.targets.map((t) => t.framework));
    assert.deepEqual(frameworks, new Set(['node:test', 'vitest', 'cargo']));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('resolveAdapterCli prefers standalone bundled resources (TESTDOMETER_RESOURCES_DIR and sibling ../adapters/*.mjs)', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-bundled-cli-'));
  try {
    const runtimeDir = path.join(tmpDir, 'resources', 'runtime');
    const daemonDir = path.join(runtimeDir, 'daemon');
    const adaptersDir = path.join(runtimeDir, 'adapters');
    await fsp.mkdir(daemonDir, { recursive: true });
    await fsp.mkdir(adaptersDir, { recursive: true });

    const wrapMjs = path.join(adaptersDir, 'testdometer-wrap.mjs');
    const mcpMjs = path.join(adaptersDir, 'testdometer-mcp.mjs');
    const ingestMjs = path.join(adaptersDir, 'testdometer-ingest.mjs');
    const daemonMjs = path.join(daemonDir, 'cli.mjs');
    await fsp.writeFile(wrapMjs, '// bundled wrap\n');
    await fsp.writeFile(mcpMjs, '// bundled mcp\n');
    await fsp.writeFile(ingestMjs, '// bundled ingest\n');
    await fsp.writeFile(daemonMjs, '// bundled daemon\n');

    // 1. Sibling ../adapters/*.mjs discovery relative to bundled daemon/cli.mjs
    const siblingResolved = resolveAdapterCli({ pathEnv: '', moduleDir: daemonDir, resourcesDir: '' });
    assert.equal(siblingResolved.wrapScriptPath, wrapMjs);
    assert.equal(siblingResolved.mcpScriptPath, mcpMjs);
    assert.equal(siblingResolved.ingestScriptPath, ingestMjs);
    assert.equal(siblingResolved.mcpCommand, 'node');
    assert.deepEqual(siblingResolved.mcpArgs, [mcpMjs]);
    assert.ok(siblingResolved.daemonCmd.includes(daemonMjs));

    // 2. Explicit TESTDOMETER_RESOURCES_DIR pointing to resources/ (containing runtime/)
    const envResolved = resolveAdapterCli({
      pathEnv: '',
      moduleDir: tmpDir,
      resourcesDir: path.join(tmpDir, 'resources'),
    });
    assert.equal(envResolved.wrapScriptPath, wrapMjs);
    assert.equal(envResolved.mcpScriptPath, mcpMjs);
    assert.equal(envResolved.ingestScriptPath, ingestMjs);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
