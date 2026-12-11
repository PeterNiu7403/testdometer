import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  API_ROUTES,
  type DaemonOverview,
  type ShellHookResponse,
} from '@testdometer/protocol';
import { createDaemonServer } from '../src/server.js';
import {
  SHELL_HOOK_END_MARKER,
  SHELL_HOOK_START_MARKER,
  detectUserShell,
  getShellHookStatus,
  hasRcMarkerBlock,
  installShellHook,
  removeRcMarkerBlock,
  renderShellHookScript,
  uninstallShellHook,
  upsertRcMarkerBlock,
  validateLoopbackDaemonUrl,
} from '../src/shell-hook.js';

const execFileAsync = promisify(execFile);

test('detectUserShell and marker block helpers behave idempotently without disturbing user rc content', () => {
  assert.equal(detectUserShell('/bin/zsh'), 'zsh');
  assert.equal(detectUserShell('/opt/homebrew/bin/bash'), 'bash');
  assert.equal(detectUserShell('/usr/bin/fish'), 'unknown');

  const original = 'export PATH="$HOME/bin:$PATH"\nalias ll="ls -la"\n';
  const scriptPath = '/tmp/fake-home/.testdometer/shell-hook.zsh';

  const once = upsertRcMarkerBlock(original, scriptPath);
  assert.equal(hasRcMarkerBlock(once), true);
  assert.ok(once.includes('alias ll="ls -la"'));

  // Second install must never duplicate marker blocks
  const twice = upsertRcMarkerBlock(once, scriptPath);
  assert.equal(twice, once);
  assert.equal(twice.split(SHELL_HOOK_START_MARKER).length - 1, 1);
  assert.equal(twice.split(SHELL_HOOK_END_MARKER).length - 1, 1);

  const removed = removeRcMarkerBlock(twice);
  assert.equal(hasRcMarkerBlock(removed), false);
  assert.equal(removed, original);
});

test('installShellHook and uninstallShellHook manage hook script and ~/.zshrc cleanly in isolated temp $HOME', async () => {
  const tmpHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-shell-home-'));
  const dataDir = path.join(tmpHome, '.testdometer');
  const zshrcPath = path.join(tmpHome, '.zshrc');
  const existingRc = '# my custom zshrc\nexport EDITOR=vim\n';
  await fsp.writeFile(zshrcPath, existingRc, 'utf8');

  const opts = {
    homeDir: tmpHome,
    dataDir,
    shellEnv: '/bin/zsh',
    daemonUrl: 'http://127.0.0.1:47890',
  };

  try {
    // 1. Initial status is uninstalled
    const initial = await getShellHookStatus(opts);
    assert.equal(initial.installed, false);
    assert.equal(initial.shell, 'zsh');
    assert.equal(initial.rcFilePath, zshrcPath);
    assert.equal(initial.hookScriptPath, path.join(dataDir, 'shell-hook.zsh'));
    assert.ok(initial.supportedCommands.includes('vitest'));
    assert.ok(initial.supportedCommands.includes('pytest'));

    // 2. Install writes hook script + marker block
    const installed = await installShellHook(opts);
    assert.equal(installed.installed, true);
    const scriptContent = await fsp.readFile(installed.hookScriptPath, 'utf8');
    assert.ok(scriptContent.includes('_testdometer_resolve_project'));
    assert.ok(scriptContent.includes('vitest()'));
    assert.ok(scriptContent.includes('playwright()'));
    assert.ok(scriptContent.includes('jest()'));
    assert.ok(scriptContent.includes('pytest()'));
    assert.ok(scriptContent.includes('td-run()'));

    // Validate generated script has clean zsh syntax
    if (process.platform === 'darwin' || process.platform === 'linux') {
      await execFileAsync('zsh', ['-n', installed.hookScriptPath]);
    }

    // 3. Re-install is idempotent (exactly 1 marker block)
    const reinstalled = await installShellHook(opts);
    assert.equal(reinstalled.installed, true);
    const rcAfterInstall = await fsp.readFile(zshrcPath, 'utf8');
    assert.equal(rcAfterInstall.split(SHELL_HOOK_START_MARKER).length - 1, 1);
    assert.ok(rcAfterInstall.includes('export EDITOR=vim'));

    // 4. Uninstall cleanly removes marker block & deletes hook script
    const uninstalled = await uninstallShellHook(opts);
    assert.equal(uninstalled.installed, false);
    const rcAfterUninstall = await fsp.readFile(zshrcPath, 'utf8');
    assert.equal(rcAfterUninstall, existingRc);
    await assert.rejects(() => fsp.stat(installed.hookScriptPath));
  } finally {
    await fsp.rm(tmpHome, { recursive: true, force: true });
  }
});

test('DaemonServer shell hook routes never auto-install on boot and support explicit install/uninstall', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-shell-http-'));
  const fakeHome = path.join(tmpDir, 'home');
  const dataDir = path.join(fakeHome, '.testdometer');
  await fsp.mkdir(fakeHome, { recursive: true });

  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    shellHookHomeDir: fakeHome,
    shellHookShell: '/bin/zsh',
    includeStandardRoots: false,
    enableProcessWatcher: false,
    envStatusCmd: null,
    uiDistDir: null,
    enableBackgroundRefresh: false,
  });

  const { url } = await daemon.start();

  try {
    // 1. Never auto-installed on boot
    const overviewRes1 = await fetch(`${url}${API_ROUTES.overview}`);
    assert.equal(overviewRes1.status, 200);
    const overview1 = (await overviewRes1.json()) as DaemonOverview;
    assert.ok(overview1.shellHook);
    assert.equal(overview1.shellHook.installed, false);

    const statusRes = await fetch(`${url}${API_ROUTES.shellHookStatus}`);
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as ShellHookResponse;
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.hook.installed, false);
    assert.equal(statusBody.hook.rcFilePath, path.join(fakeHome, '.zshrc'));

    // 2. Explicit install via POST /api/v1/hooks/shell/install
    const installRes = await fetch(`${url}${API_ROUTES.shellHookInstall}`, { method: 'POST' });
    assert.equal(installRes.status, 200);
    const installBody = (await installRes.json()) as ShellHookResponse;
    assert.equal(installBody.ok, true);
    assert.equal(installBody.hook.installed, true);

    const overview2 = (await (await fetch(`${url}${API_ROUTES.overview}`)).json()) as DaemonOverview;
    assert.equal(overview2.shellHook?.installed, true);

    // 3. Explicit uninstall via POST /api/v1/hooks/shell/uninstall
    const uninstallRes = await fetch(`${url}${API_ROUTES.shellHookUninstall}`, { method: 'POST' });
    assert.equal(uninstallRes.status, 200);
    const uninstallBody = (await uninstallRes.json()) as ShellHookResponse;
    assert.equal(uninstallBody.ok, true);
    assert.equal(uninstallBody.hook.installed, false);

    const overview3 = (await (await fetch(`${url}${API_ROUTES.overview}`)).json()) as DaemonOverview;
    assert.equal(overview3.shellHook?.installed, false);
  } finally {
    await daemon.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('renderShellHookScript prevents double-quote shell injection and rejects non-loopback or malicious daemonUrl', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'testdometer-shell-sec-'));
  const markerFile = path.join(tmpDir, 'pwned');
  const injectedProjectsPath = path.join(tmpDir, `dir$(touch ${markerFile})`, 'projects.json');

  try {
    // 1. Valid loopback URLs are accepted
    assert.equal(validateLoopbackDaemonUrl('http://127.0.0.1:47890'), 'http://127.0.0.1:47890');
    assert.equal(validateLoopbackDaemonUrl('https://localhost:8443'), 'https://localhost:8443');
    assert.equal(validateLoopbackDaemonUrl('http://[::1]:47890'), 'http://[::1]:47890');

    // 2. Malicious or non-loopback daemonUrl must throw
    assert.throws(() => validateLoopbackDaemonUrl('http://127.0.0.1:47890"$(id)"'));
    assert.throws(() => validateLoopbackDaemonUrl('http://evil.example:47890'));
    assert.throws(() => validateLoopbackDaemonUrl('file:///etc/passwd'));
    assert.throws(() =>
      renderShellHookScript({
        projectsPath: '/tmp/projects.json',
        daemonUrl: 'http://127.0.0.1:47890"$(id)"',
        adapterCli: { wrapCmd: 'testdometer-wrap', mcpCommand: 'testdometer-mcp', mcpArgs: [], daemonCmd: 'testdometer' },
      }),
    );

    // 3. projectsPath containing $(...) command substitution is safely single-quoted and never executed
    const script = renderShellHookScript({
      projectsPath: injectedProjectsPath,
      daemonUrl: 'http://127.0.0.1:47890',
      adapterCli: { wrapCmd: 'testdometer-wrap', mcpCommand: 'testdometer-mcp', mcpArgs: [], daemonCmd: 'testdometer' },
    });
    assert.ok(script.includes('_td_default_projects='));
    assert.ok(script.includes('local projects_file="${TESTDOMETER_PROJECTS_FILE:-$_td_default_projects}"'));
    assert.ok(script.includes('_td_default_daemon_url='));
    assert.ok(script.includes('local daemon_url="${TESTDOMETER_URL:-$_td_default_daemon_url}"'));

    if (process.platform === 'darwin' || process.platform === 'linux') {
      const hookFile = path.join(tmpDir, 'hook.zsh');
      await fsp.writeFile(hookFile, script, 'utf8');
      // Source hook and invoke _testdometer_resolve_project in zsh: $(touch markerFile) must NEVER run
      await execFileAsync('zsh', ['-c', `source "${hookFile}"; _testdometer_resolve_project || true`]);
      await assert.rejects(() => fsp.stat(markerFile));
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
