import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_DAEMON_URL,
  type ShellHookShell,
  type ShellHookStatus,
} from '@testdometer/protocol';
import { atomicWriteFile } from './config.js';
import { resolveAdapterCli, type ResolvedAdapterCli } from './discovery.js';

export const SHELL_HOOK_START_MARKER = '# >>> testdometer shell hook >>>';
export const SHELL_HOOK_END_MARKER = '# <<< testdometer shell hook <<<';

export const SHELL_HOOK_SUPPORTED_COMMANDS: readonly string[] = [
  'vitest',
  'playwright',
  'jest',
  'pytest',
  'node --test',
  'td-run',
];

export interface ShellHookOptions {
  homeDir?: string;
  dataDir?: string;
  projectsPath?: string;
  shellEnv?: string;
  daemonUrl?: string;
  adapterCli?: ResolvedAdapterCli;
}

export interface ResolvedShellHookPaths {
  shell: ShellHookShell;
  homeDir: string;
  dataDir: string;
  projectsPath: string;
  hookScriptPath: string;
  rcFilePath: string;
}

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function validateLoopbackDaemonUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s"'`$\\;|&<>()]/.test(trimmed)) {
    throw new Error(`Invalid daemon URL: ${rawUrl}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid daemon URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Daemon URL must use http:// or https://: ${rawUrl}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`Daemon URL must not include credentials, query, or hash: ${rawUrl}`);
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error(`Daemon URL must not include a path: ${rawUrl}`);
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Daemon URL host must be loopback (127.0.0.1, localhost, or [::1]): ${rawUrl}`);
  }
  return parsed.origin;
}

export function detectUserShell(shellEnv?: string): ShellHookShell {
  const raw = (shellEnv ?? process.env['SHELL'] ?? '').trim();
  if (!raw) {
    return 'unknown';
  }
  const base = path.basename(raw).toLowerCase();
  if (base === 'zsh') {
    return 'zsh';
  }
  if (base === 'bash') {
    return 'bash';
  }
  return 'unknown';
}

export function resolveShellHookPaths(options: ShellHookOptions = {}): ResolvedShellHookPaths {
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const dataDir = path.resolve(options.dataDir ?? path.join(homeDir, '.testdometer'));
  const projectsPath = path.resolve(options.projectsPath ?? path.join(dataDir, 'projects.json'));
  const shell = detectUserShell(options.shellEnv);
  const isBash = shell === 'bash';
  const hookScriptPath = path.join(dataDir, isBash ? 'shell-hook.bash' : 'shell-hook.zsh');
  const rcFilePath = path.join(homeDir, isBash ? '.bashrc' : '.zshrc');

  return {
    shell,
    homeDir,
    dataDir,
    projectsPath,
    hookScriptPath,
    rcFilePath,
  };
}

export function buildRcMarkerBlock(hookScriptPath: string): string {
  const quoted = shellSingleQuote(hookScriptPath);
  return [
    SHELL_HOOK_START_MARKER,
    `[ -f ${quoted} ] && source ${quoted}`,
    SHELL_HOOK_END_MARKER,
  ].join('\n');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const MARKER_BLOCK_RE = new RegExp(
  `${escapeRegExp(SHELL_HOOK_START_MARKER)}[\\s\\S]*?${escapeRegExp(SHELL_HOOK_END_MARKER)}`,
  'g',
);

export function hasRcMarkerBlock(content: string): boolean {
  const startIdx = content.indexOf(SHELL_HOOK_START_MARKER);
  if (startIdx < 0) {
    return false;
  }
  const endIdx = content.indexOf(SHELL_HOOK_END_MARKER, startIdx + SHELL_HOOK_START_MARKER.length);
  return endIdx > startIdx;
}

export function upsertRcMarkerBlock(existingContent: string, hookScriptPath: string): string {
  const block = buildRcMarkerBlock(hookScriptPath);
  if (hasRcMarkerBlock(existingContent)) {
    let replaced = false;
    const updated = existingContent.replace(MARKER_BLOCK_RE, () => {
      if (!replaced) {
        replaced = true;
        return block;
      }
      return '';
    });
    return updated.endsWith('\n') ? updated : `${updated}\n`;
  }

  if (!existingContent.trim()) {
    return `${block}\n`;
  }

  const trimmedRight = existingContent.replace(/\s+$/, '');
  return `${trimmedRight}\n\n${block}\n`;
}

export function removeRcMarkerBlock(existingContent: string): string {
  if (!hasRcMarkerBlock(existingContent)) {
    return existingContent;
  }
  const stripped = existingContent
    .replace(
      new RegExp(
        `(?:\\r?\\n)*${escapeRegExp(SHELL_HOOK_START_MARKER)}[\\s\\S]*?${escapeRegExp(SHELL_HOOK_END_MARKER)}(?:\\r?\\n)*`,
        'g',
      ),
      '\n\n',
    )
    .replace(/^\n+/, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s+$/, '');
  return stripped.length > 0 ? `${stripped}\n` : '';
}

export function renderShellHookScript(params: {
  projectsPath: string;
  daemonUrl: string;
  adapterCli: ResolvedAdapterCli;
  nodeExecPath?: string;
}): string {
  const safeDaemonUrl = validateLoopbackDaemonUrl(params.daemonUrl);
  const nodeBin = params.nodeExecPath ?? process.execPath;
  const wrapBin = params.adapterCli.wrapBinPath ?? '';
  const wrapScript = params.adapterCli.wrapScriptPath ?? '';

  return [
    '# Testdometer optional terminal deep-capture hook (auto-generated, reversible)',
    '# Zero git repo changes: only wraps commands when $PWD is inside an onboarded project.',
    '',
    '_testdometer_resolve_project() {',
    `  local _td_default_projects=${shellSingleQuote(params.projectsPath)}`,
    '  local projects_file="${TESTDOMETER_PROJECTS_FILE:-$_td_default_projects}"',
    '  [ -s "$projects_file" ] || return 1',
    `  local node_bin=${shellSingleQuote(nodeBin)}`,
    '  if [ ! -x "$node_bin" ]; then',
    '    node_bin="$(command -v node 2>/dev/null || true)"',
    '  fi',
    '  [ -n "$node_bin" ] || return 1',
    '  TESTDOMETER_WRAPPED=1 "$node_bin" -e \'',
    '    const fs = require("node:fs");',
    '    const path = require("node:path");',
    '    const cwd = fs.realpathSync(process.cwd());',
    '    const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));',
    '    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.projects) ? raw.projects : []);',
    '    let best = null;',
    '    for (const p of list) {',
    '      if (!p || typeof p.rootPath !== "string" || typeof p.name !== "string") continue;',
    '      let root = path.resolve(p.rootPath);',
    '      try { root = fs.realpathSync(root); } catch {}',
    '      if (cwd === root || cwd.startsWith(root + path.sep)) {',
    '        if (!best || root.length > best.root.length) best = { name: p.name, root };',
    '      }',
    '    }',
    '    if (best) process.stdout.write(best.name);',
    '    else process.exit(1);',
    '  \' "$projects_file" 2>/dev/null',
    '}',
    '',
    '_testdometer_wrap_exec() {',
    '  local cmd="$1"',
    '  shift',
    '  if [ -n "${TESTDOMETER_WRAPPED:-}" ] || [ -n "${TESTDOMETER_NO_HOOK:-}" ]; then',
    '    command "$cmd" "$@"',
    '    return $?',
    '  fi',
    '  local project_name',
    '  project_name="$(_testdometer_resolve_project)" || {',
    '    command "$cmd" "$@"',
    '    return $?',
    '  }',
    `  local _td_default_daemon_url=${shellSingleQuote(safeDaemonUrl)}`,
    '  local daemon_url="${TESTDOMETER_URL:-$_td_default_daemon_url}"',
    `  local wrap_bin=${shellSingleQuote(wrapBin)}`,
    `  local wrap_script=${shellSingleQuote(wrapScript)}`,
    `  local node_bin=${shellSingleQuote(nodeBin)}`,
    '  if [ -n "$wrap_bin" ] && [ -x "$wrap_bin" ]; then',
    '    TESTDOMETER_WRAPPED=1 "$wrap_bin" --project "$project_name" --framework auto --url "$daemon_url" -- "$cmd" "$@"',
    '    return $?',
    '  elif [ -n "$wrap_script" ] && [ -f "$wrap_script" ]; then',
    '    if [ ! -x "$node_bin" ]; then',
    '      node_bin="$(command -v node 2>/dev/null || true)"',
    '    fi',
    '    if [ -n "$node_bin" ]; then',
    '      TESTDOMETER_WRAPPED=1 "$node_bin" "$wrap_script" --project "$project_name" --framework auto --url "$daemon_url" -- "$cmd" "$@"',
    '      return $?',
    '    fi',
    '  elif command -v testdometer-wrap >/dev/null 2>&1; then',
    '    TESTDOMETER_WRAPPED=1 testdometer-wrap --project "$project_name" --framework auto --url "$daemon_url" -- "$cmd" "$@"',
    '    return $?',
    '  fi',
    '  command "$cmd" "$@"',
    '}',
    '',
    'vitest() { _testdometer_wrap_exec vitest "$@"; }',
    'playwright() { _testdometer_wrap_exec playwright "$@"; }',
    'jest() { _testdometer_wrap_exec jest "$@"; }',
    'pytest() { _testdometer_wrap_exec pytest "$@"; }',
    'node() {',
    '  if [ -z "${TESTDOMETER_WRAPPED:-}" ] && [ -z "${TESTDOMETER_NO_HOOK:-}" ]; then',
    '    local arg',
    '    for arg in "$@"; do',
    '      case "$arg" in',
    '        --test|--test=*)',
    '          _testdometer_wrap_exec node "$@"',
    '          return $?',
    '          ;;',
    '      esac',
    '    done',
    '  fi',
    '  command node "$@"',
    '}',
    'td-run() {',
    '  if [ "$#" -eq 0 ]; then',
    '    echo "Usage: td-run <test-command> [args...]" >&2',
    '    return 2',
    '  fi',
    '  _testdometer_wrap_exec "$@"',
    '}',
    '',
  ].join('\n');
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function readFileOrEmpty(filePath: string): Promise<string> {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

export async function getShellHookStatus(options: ShellHookOptions = {}): Promise<ShellHookStatus> {
  const paths = resolveShellHookPaths(options);
  const [scriptPresent, rcContent] = await Promise.all([
    fileExists(paths.hookScriptPath),
    readFileOrEmpty(paths.rcFilePath),
  ]);
  const rcHasMarker = hasRcMarkerBlock(rcContent);
  const installed = scriptPresent && rcHasMarker;

  let detail: string;
  if (installed) {
    detail = `Active in ${paths.rcFilePath} (reopen terminal or source rc file to apply to existing shells)`;
  } else if (rcHasMarker && !scriptPresent) {
    detail = `Marker block present in ${paths.rcFilePath} but hook script is missing; re-install to repair`;
  } else if (scriptPresent && !rcHasMarker) {
    detail = `Hook script exists at ${paths.hookScriptPath} but is not sourced from ${paths.rcFilePath}`;
  } else {
    detail = 'Not installed (passive process monitoring remains active automatically)';
  }

  return {
    installed,
    shell: paths.shell,
    hookScriptPath: paths.hookScriptPath,
    rcFilePath: paths.rcFilePath,
    supportedCommands: [...SHELL_HOOK_SUPPORTED_COMMANDS],
    detail,
  };
}

export async function installShellHook(options: ShellHookOptions = {}): Promise<ShellHookStatus> {
  const paths = resolveShellHookPaths(options);
  const daemonUrl = options.daemonUrl ?? DEFAULT_DAEMON_URL;
  const adapterCli = options.adapterCli ?? resolveAdapterCli();

  const scriptContent = renderShellHookScript({
    projectsPath: paths.projectsPath,
    daemonUrl,
    adapterCli,
  });

  await atomicWriteFile(paths.hookScriptPath, scriptContent);
  await fsp.chmod(paths.hookScriptPath, 0o644).catch(() => undefined);

  const existingRc = await readFileOrEmpty(paths.rcFilePath);
  const nextRc = upsertRcMarkerBlock(existingRc, paths.hookScriptPath);
  await atomicWriteFile(paths.rcFilePath, nextRc);

  return getShellHookStatus(options);
}

export async function uninstallShellHook(options: ShellHookOptions = {}): Promise<ShellHookStatus> {
  const paths = resolveShellHookPaths(options);

  const existingRc = await readFileOrEmpty(paths.rcFilePath);
  if (existingRc && hasRcMarkerBlock(existingRc)) {
    const nextRc = removeRcMarkerBlock(existingRc);
    await atomicWriteFile(paths.rcFilePath, nextRc);
  }

  await fsp.rm(paths.hookScriptPath, { force: true }).catch(() => undefined);

  return getShellHookStatus(options);
}
