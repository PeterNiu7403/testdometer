import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DAEMON_VERSION = '0.1.0';

export interface PersistedTargetConnection {
  targetId: string;
  projectName: string;
  rootPath: string;
  framework: string;
  mode: 'auto_watch' | 'cli_wrap' | 'mcp';
  connectedAt: string;
}

export interface DaemonConfig {
  watchDirs: string[];
  scanRoots: string[];
  connectedTargets: PersistedTargetConnection[];
}

export interface DaemonPaths {
  dataDir: string;
  configPath: string;
  projectsPath: string;
  historyPath: string;
  pidPath: string;
  evidenceDir: string;
}

export function resolveDaemonPaths(dataDirOverride?: string): DaemonPaths {
  const dataDir = path.resolve(
    dataDirOverride ??
      process.env['TESTDOMETER_DATA_DIR'] ??
      path.join(os.homedir(), '.testdometer'),
  );
  return {
    dataDir,
    configPath: path.join(dataDir, 'config.json'),
    projectsPath: path.join(dataDir, 'projects.json'),
    historyPath: path.join(dataDir, 'history.jsonl'),
    pidPath: path.join(dataDir, 'daemon.pid'),
    evidenceDir: path.join(dataDir, 'evidence'),
  };
}

export function createDefaultConfig(): DaemonConfig {
  return {
    watchDirs: [],
    scanRoots: [],
    connectedTargets: [],
  };
}

export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const suffix = `${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const tempPath = `${filePath}.tmp.${suffix}`;
  await fs.writeFile(tempPath, content, 'utf8');
  try {
    await fs.rename(tempPath, filePath);
  } catch (err) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function loadDaemonConfig(configPath: string): Promise<DaemonConfig> {
  try {
    const raw = await fs.readFile(configPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return createDefaultConfig();
    }
    const record = parsed as Record<string, unknown>;
    const watchDirs = Array.isArray(record['watchDirs'])
      ? record['watchDirs'].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    const scanRoots = Array.isArray(record['scanRoots'])
      ? record['scanRoots'].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    const connectedTargets: PersistedTargetConnection[] = [];
    if (Array.isArray(record['connectedTargets'])) {
      for (const item of record['connectedTargets']) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          continue;
        }
        const entry = item as Record<string, unknown>;
        if (
          typeof entry['targetId'] === 'string' &&
          typeof entry['projectName'] === 'string' &&
          typeof entry['rootPath'] === 'string' &&
          typeof entry['framework'] === 'string'
        ) {
          const mode =
            entry['mode'] === 'auto_watch' || entry['mode'] === 'cli_wrap' || entry['mode'] === 'mcp'
              ? entry['mode']
              : 'auto_watch';
          connectedTargets.push({
            targetId: entry['targetId'],
            projectName: entry['projectName'],
            rootPath: entry['rootPath'],
            framework: entry['framework'],
            mode,
            connectedAt:
              typeof entry['connectedAt'] === 'string'
                ? entry['connectedAt']
                : new Date().toISOString(),
          });
        }
      }
    }
    return {
      watchDirs: [...new Set(watchDirs.map((dir) => path.resolve(dir)))],
      scanRoots: [...new Set(scanRoots.map((dir) => path.resolve(dir)))],
      connectedTargets,
    };
  } catch {
    return createDefaultConfig();
  }
}

export async function saveDaemonConfig(configPath: string, config: DaemonConfig): Promise<void> {
  const normalized: DaemonConfig = {
    watchDirs: [...new Set(config.watchDirs.map((dir) => path.resolve(dir)))],
    scanRoots: [...new Set(config.scanRoots.map((dir) => path.resolve(dir)))],
    connectedTargets: config.connectedTargets,
  };
  await atomicWriteFile(configPath, `${JSON.stringify(normalized, null, 2)}\n`);
}

export function splitEnvPaths(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) {
    return [];
  }
  const parts = raw
    .split(/[,\n:]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return [...new Set(parts.map((part) => expandHome(part)))];
}

export function expandHome(inputPath: string): string {
  if (inputPath === '~') {
    return os.homedir();
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.resolve(os.homedir(), inputPath.slice(2));
  }
  return path.resolve(inputPath);
}
