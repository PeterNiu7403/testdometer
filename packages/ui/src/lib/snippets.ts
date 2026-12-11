export type ReporterFrameworkId = 'vitest' | 'playwright' | 'jest' | 'pytest' | 'go' | 'cargo';

export interface ReporterSnippet {
  id: ReporterFrameworkId;
  label: string;
  fileHint: string;
  installCmd: string;
  code: string;
}

export function getReporterSnippets(
  daemonUrl: string,
  wrapBin = 'testdometer-wrap',
  ingestBin = 'testdometer-ingest',
): ReporterSnippet[] {
  return [
    {
      id: 'vitest',
      label: 'Vitest',
      fileHint: 'vitest.config.ts',
      installCmd: 'local workspace package @testdometer/adapters',
      code: `import { defineConfig } from 'vitest/config';
import { TestdometerVitestReporter } from '@testdometer/adapters/vitest';

export default defineConfig({
  test: {
    reporters: ['default', new TestdometerVitestReporter({ url: '${daemonUrl}' })],
  },
});

// Zero-config alternative (no devDependency needed):
// TESTDOMETER_URL=${daemonUrl} ${wrapBin} --project my-app --framework vitest -- npx vitest run`,
    },
    {
      id: 'playwright',
      label: 'Playwright',
      fileHint: 'playwright.config.ts',
      installCmd: 'local workspace package @testdometer/adapters',
      code: `import { defineConfig } from '@playwright/test';

export default defineConfig({
  reporter: [
    ['list'],
    ['@testdometer/adapters/playwright', { url: '${daemonUrl}' }],
  ],
});

// Zero-config alternative:
// TESTDOMETER_URL=${daemonUrl} ${wrapBin} --project my-app --framework playwright -- npx playwright test`,
    },
    {
      id: 'jest',
      label: 'Jest',
      fileHint: 'jest.config.js',
      installCmd: 'local workspace package @testdometer/adapters',
      code: `module.exports = {
  reporters: [
    'default',
    ['@testdometer/adapters/jest', { url: '${daemonUrl}' }],
  ],
};

// Zero-config alternative:
// TESTDOMETER_URL=${daemonUrl} ${wrapBin} --project my-app --framework jest -- npx jest`,
    },
    {
      id: 'pytest',
      label: 'Pytest',
      fileHint: 'Zero-config CLI wrap (or JUnit XML)',
      installCmd: `${wrapBin} --help`,
      code: `# Stream live pytest progress + stall watchdog (zero code changes)
TESTDOMETER_URL=${daemonUrl} ${wrapBin} \\
  --project my-python-app --framework pytest -- pytest -v

# Or ingest an existing JUnit XML report
${ingestBin} --format junit --project my-python-app junit.xml`,
    },
    {
      id: 'go',
      label: 'Go',
      fileHint: 'Native go test -json streaming',
      installCmd: `${wrapBin} --help`,
      code: `# Real-time streaming from go test -json
TESTDOMETER_URL=${daemonUrl} ${wrapBin} \\
  --project my-go-service --framework go -- go test -json ./...`,
    },
    {
      id: 'cargo',
      label: 'Cargo',
      fileHint: 'Rust cargo test / nextest',
      installCmd: `${wrapBin} --help`,
      code: `# Live stall watchdog & log stream for Cargo tests
TESTDOMETER_URL=${daemonUrl} ${wrapBin} \\
  --project my-rust-crate --framework cargo -- cargo test`,
    },
  ];
}

export type AgentClientId = 'claude' | 'cursor' | 'codex' | 'antigravity';

export interface AgentMcpSnippet {
  id: AgentClientId;
  label: string;
  configPath: string;
  code: string;
}

export function getAgentMcpSnippets(
  daemonUrl: string,
  mcpCommand = 'testdometer-mcp',
  mcpArgs: string[] = [],
): AgentMcpSnippet[] {
  const argsJson = JSON.stringify(mcpArgs);
  const mcpServerBlock = `{
  "mcpServers": {
    "testdometer": {
      "command": ${JSON.stringify(mcpCommand)},
      "args": ${argsJson},
      "env": {
        "TESTDOMETER_URL": "${daemonUrl}"
      }
    }
  }
}`;

  const tomlArgs = mcpArgs.map((a) => JSON.stringify(a)).join(', ');

  return [
    {
      id: 'claude',
      label: 'Claude Code',
      configPath: '.mcp.json or ~/.claude.json',
      code: mcpServerBlock,
    },
    {
      id: 'cursor',
      label: 'Cursor',
      configPath: '.cursor/mcp.json',
      code: mcpServerBlock,
    },
    {
      id: 'codex',
      label: 'Codex',
      configPath: '~/.codex/config.toml',
      code: `[mcp_servers.testdometer]
command = ${JSON.stringify(mcpCommand)}
args = [${tomlArgs}]

[mcp_servers.testdometer.env]
TESTDOMETER_URL = "${daemonUrl}"`,
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      configPath: 'mcp_config.json',
      code: mcpServerBlock,
    },
  ];
}

export function getSelfWireAgentPrompt(
  daemonUrl: string,
  wrapBin = 'testdometer-wrap',
): string {
  return `Wire this repository to emit real-time test telemetry to my local Testdometer daemon at ${daemonUrl}.
1. Inspect the repository's test runner (Vitest, Playwright, Jest, Node test, Pytest, Go, Cargo, or custom test script).
2. Prefer the lightest non-invasive integration:
   - Wrap the test command with the local CLI wrapper: TESTDOMETER_URL=${daemonUrl} ${wrapBin} --project <repo-name> -- <test-command>
   - Or, if @testdometer/adapters is linked locally, wire the native Vitest/Playwright/Jest reporter.
3. Ensure telemetry degrades silently when Testdometer is offline (never fail CI or slow down runs).
4. Run one quick smoke test and confirm the run appears at ${daemonUrl}/api/v1/overview.`;
}
