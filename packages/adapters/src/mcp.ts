import type { Readable, Writable } from 'node:stream';
import {
  API_ROUTES,
  DEFAULT_DAEMON_URL,
  PROTOCOL_VERSION,
  buildRunDetailPath,
  parseTestEvent,
  type AbortRunRequest,
  type AbortRunResponse,
  type ClearRunsResponse,
  type DaemonOverview,
  type DemoScenario,
  type DemoStartRequest,
  type DemoStartResponse,
  type DemoStopRequest,
  type DemoStopResponse,
  type DiscoverRequest,
  type DiscoverResponse,
  type IngestEventResponse,
  type RunDetailResponse,
  type StopIdleRequest,
  type StopIdleResponse,
  type TestEvent,
} from '@testdometer/protocol';
import {
  TestdometerClient,
  defaultProjectName,
  generateRunId,
  resolveDaemonUrl,
} from './client.js';

export const MCP_SERVER_NAME = 'testdometer-mcp';
export const MCP_SERVER_VERSION = '0.1.0';
export const MCP_DEFAULT_PROTOCOL_VERSION = '2024-11-05';

export type McpFramingMode = 'content-length' | 'ndjson';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface TestdometerMcpServerOptions {
  daemonUrl?: string;
  timeoutMs?: number;
  client?: TestdometerClient;
  input?: Readable;
  output?: Writable;
}

export interface AgentIntegrationSnippets {
  daemonUrl: string;
  mcpCommand: string;
  claudeCode: {
    cliCommand: string;
    configJson: string;
  };
  cursor: {
    configPath: string;
    configJson: string;
  };
  codex: {
    configPath: string;
    configToml: string;
  };
  antigravity: {
    configPath: string;
    configJson: string;
  };
  selfWirePrompt: string;
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'testdometer_overview',
    description:
      'Fetch live Testdometer mission control overview: active runs, recent runs, pass/fail/stall counts, connected sources, and host health.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'testdometer_get_run',
    description:
      'Fetch full detail for a specific test run including parallel lanes, stall warnings, failures with pre-built agentPromptContext, and recent events.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'Run identifier returned by testdometer_overview or testdometer_emit_event.',
        },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'testdometer_discover',
    description:
      'Scan one or more local directories to auto-discover test frameworks, existing live-status watchers, and copy-ready integration snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        roots: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute directory paths to scan. Defaults to daemon configured roots.',
        },
        maxDepth: {
          type: 'number',
          description: 'Maximum directory recursion depth (default 3).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'testdometer_emit_event',
    description:
      'Push a live Testdometer protocol event (run_started, plan_ready, suite_started, suite_progress, suite_finished, suite_failed, log_chunk, alert, run_finished, etc.) directly from an AI Agent.',
    inputSchema: {
      type: 'object',
      properties: {
        event: {
          type: 'object',
          description: 'Optional full TestEvent payload. You may also pass fields directly at the top level.',
        },
        type: {
          type: 'string',
          description: 'TestEvent type (e.g. run_started, suite_started, suite_finished, suite_failed, log_chunk, run_finished).',
        },
        runId: { type: 'string', description: 'Run identifier (auto-generated if omitted).' },
        project: { type: 'string', description: 'Project name (defaults to current directory name).' },
        framework: { type: 'string', description: 'Framework or runner label (default: agent).' },
        suiteId: { type: 'string', description: 'Suite identifier for suite_* or log_chunk events.' },
        suiteName: { type: 'string', description: 'Human-readable suite label.' },
        testName: { type: 'string', description: 'Failing test name for suite_failed.' },
        lane: { type: 'string', description: 'Parallel lane or worker label.' },
        status: { type: 'string', description: 'Suite status (passed|failed|skipped|stalled).' },
        phase: { type: 'string', description: 'Run phase (starting|preparing|running|cleaning|idle_grace|passed|failed|aborted).' },
        detail: { type: 'string', description: 'Short status detail.' },
        message: { type: 'string', description: 'Failure or alert message.' },
        stack: { type: 'string', description: 'Optional stack trace for suite_failed.' },
        filePath: { type: 'string', description: 'Optional test file path.' },
        rerunCommand: { type: 'string', description: 'Exact command to re-run the failing test.' },
        stream: { type: 'string', enum: ['stdout', 'stderr', 'system'], description: 'Log stream for log_chunk.' },
        lines: { type: 'array', items: { type: 'string' }, description: 'Log lines for log_chunk.' },
        severity: { type: 'string', enum: ['info', 'warning', 'critical'], description: 'Alert severity for alert events.' },
        total: { type: 'number', description: 'Planned suite count for plan_ready.' },
        exitStatus: { type: 'number', description: 'Process exit status for run_finished.' },
        durationMs: { type: 'number', description: 'Duration in milliseconds.' },
      },
      additionalProperties: true,
    },
  },
  {
    name: 'testdometer_demo',
    description: 'Start or stop a simulated live multi-lane test run in the Testdometer daemon.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'stop'],
          description: 'Whether to start or stop the demo run.',
        },
        scenario: {
          type: 'string',
          enum: ['mixed', 'passing', 'stall_recovery', 'fast'],
          description: 'Demo scenario to launch when action is start.',
        },
        laneCount: { type: 'number', description: 'Number of simulated parallel lanes.' },
        suiteCount: { type: 'number', description: 'Number of simulated test suites.' },
        runId: { type: 'string', description: 'Optional demo runId to stop when action is stop.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'testdometer_action',
    description: 'Control runs and idle stacks in Testdometer: abort_run, stop_idle, or clear_runs.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['abort_run', 'stop_idle', 'clear_runs'],
          description: 'Action to execute against the daemon.',
        },
        runId: { type: 'string', description: 'Target runId (required for abort_run, optional for stop_idle).' },
        project: { type: 'string', description: 'Optional project filter for stop_idle.' },
        reason: { type: 'string', description: 'Optional abort reason for abort_run.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
] as const;

function parseCommandParts(mcpCommand: string): { command: string; args: string[] } {
  const tokens = mcpCommand
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  if (tokens.length === 0) {
    return { command: 'npx', args: ['-y', '@testdometer/adapters', 'testdometer-mcp'] };
  }
  return {
    command: tokens[0]!,
    args: tokens.slice(1),
  };
}

/**
 * Generates copy-ready MCP configuration snippets for Claude Code, Cursor, Codex,
 * Antigravity, plus a 1-paragraph self-wiring prompt for any coding agent.
 */
export function generateAgentIntegrationSnippets(
  daemonUrl: string = DEFAULT_DAEMON_URL,
  mcpCommand = 'npx -y -p @testdometer/adapters testdometer-mcp',
): AgentIntegrationSnippets {
  const cleanUrl = daemonUrl.trim().replace(/\/+$/, '') || DEFAULT_DAEMON_URL;
  const { command, args } = parseCommandParts(mcpCommand);

  const mcpServerEntry = {
    command,
    args,
    env: {
      TESTDOMETER_URL: cleanUrl,
    },
  };

  const standardJson = JSON.stringify(
    {
      mcpServers: {
        testdometer: mcpServerEntry,
      },
    },
    null,
    2,
  );

  const claudeCliArgs = [
    'claude mcp add testdometer',
    `-e TESTDOMETER_URL=${cleanUrl}`,
    '--',
    command,
    ...args,
  ].join(' ');

  const tomlArgs = args.map((arg) => JSON.stringify(arg)).join(', ');
  const codexToml = [
    '[mcp_servers.testdometer]',
    `command = ${JSON.stringify(command)}`,
    `args = [${tomlArgs}]`,
    '',
    '[mcp_servers.testdometer.env]',
    `TESTDOMETER_URL = ${JSON.stringify(cleanUrl)}`,
  ].join('\n');

  const selfWirePrompt =
    `Wire this repository to Testdometer (${cleanUrl}) so test runs stream real-time progress, parallel lanes, stall warnings, and failure diagnostics. ` +
    `Inspect the project's test runner (Vitest, Playwright, Jest, Pytest, Go, Cargo, or custom scripts): add the matching @testdometer/adapters reporter if applicable or wrap the test command with \`npx testdometer-wrap --project <name> -- <test-cmd>\`, ` +
    `then run one quick test slice and verify via the \`testdometer_overview\` MCP tool (or \`GET ${cleanUrl}/api/v1/overview\`) that live telemetry appears with zero impact on normal test exit codes.`;

  return {
    daemonUrl: cleanUrl,
    mcpCommand,
    claudeCode: {
      cliCommand: claudeCliArgs,
      configJson: standardJson,
    },
    cursor: {
      configPath: '.cursor/mcp.json',
      configJson: standardJson,
    },
    codex: {
      configPath: '~/.codex/config.toml',
      configToml: codexToml,
    },
    antigravity: {
      configPath: 'mcp_config.json',
      configJson: standardJson,
    },
    selfWirePrompt,
  };
}

function summarizeOverview(overview: DaemonOverview): string {
  const lines: string[] = [
    `Testdometer Daemon v${overview.version} (${overview.daemonUrl})`,
    `Host: ${overview.hostHealth.hostname} (${overview.hostHealth.platform}/${overview.hostHealth.arch}, ${overview.hostHealth.cpuCores} cores, ${overview.hostHealth.memoryUsedMiB ?? '?'} / ${overview.hostHealth.memoryTotalMiB} MiB RAM)`,
    `Active runs: ${overview.activeRuns.length} | Recent runs: ${overview.recentRuns.length} | Connected sources: ${overview.connectedSources.length}`,
  ];

  for (const run of overview.activeRuns) {
    lines.push(
      `  [ACTIVE] ${run.runId} | ${run.project} (${run.framework}) | phase=${run.phase} | ${run.counts.completed}/${run.counts.total} (pass=${run.counts.passed}, fail=${run.counts.failed}, stalled=${run.counts.stalled}, running=${run.counts.running})`,
    );
  }
  for (const run of overview.recentRuns.slice(0, 5)) {
    lines.push(
      `  [RECENT] ${run.runId} | ${run.project} (${run.framework}) | phase=${run.phase} | ${run.counts.passed} passed, ${run.counts.failed} failed, ${run.counts.stalled} stalled`,
    );
  }

  return `${lines.join('\n')}\n\n${JSON.stringify(overview, null, 2)}`;
}

function summarizeRunDetail(detail: RunDetailResponse): string {
  const { run } = detail;
  const lines: string[] = [
    `Run ${run.runId} (${run.project} / ${run.framework})`,
    `Phase: ${run.phase} — ${run.phaseDetail}`,
    `Counts: total=${run.counts.total}, completed=${run.counts.completed}, passed=${run.counts.passed}, failed=${run.counts.failed}, skipped=${run.counts.skipped}, stalled=${run.counts.stalled}, running=${run.counts.running}`,
    `Lanes: ${(run.laneNames ?? []).join(', ') || 'default'} | Active suites: ${run.activeSuites.length} | Alerts: ${run.alerts.length} | Failures: ${run.recentFailures.length}`,
  ];

  if (run.recentFailures.length > 0) {
    lines.push('', '=== Agent Failure Context ===');
    for (const failure of run.recentFailures) {
      lines.push('', failure.agentPromptContext);
    }
  }

  lines.push('', '=== Full Run Detail JSON ===', JSON.stringify(detail, null, 2));
  return lines.join('\n');
}

function textResult(text: string, isError = false): McpToolCallResult {
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] };
}

export class TestdometerMcpServer {
  private readonly client: TestdometerClient;
  private readonly timeoutMs: number;
  private readonly input?: Readable;
  private readonly output?: Writable;

  private buffer: Buffer = Buffer.alloc(0);
  private started = false;
  private processing: Promise<void> = Promise.resolve();

  constructor(options: TestdometerMcpServerOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.client =
      options.client ??
      new TestdometerClient({
        daemonUrl: resolveDaemonUrl(options.daemonUrl),
        timeoutMs: this.timeoutMs,
      });
    this.input = options.input;
    this.output = options.output;
  }

  start(): void {
    if (this.started) {
      return;
    }
    const input = this.input ?? process.stdin;
    const output = this.output ?? process.stdout;
    this.started = true;

    input.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      this.buffer = Buffer.concat([this.buffer, buf]);
      this.drainBuffer(output);
    });
  }

  async handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request object' },
      };
    }

    const req = raw as Partial<JsonRpcRequest>;
    const hasId = req.id !== undefined;
    const id = req.id ?? null;

    if (typeof req.method !== 'string' || !req.method) {
      if (!hasId) {
        return null;
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Missing JSON-RPC method' },
      };
    }

    // Notifications (no id) require no response per JSON-RPC 2.0 & MCP spec.
    if (!hasId || req.method.startsWith('notifications/')) {
      return null;
    }

    const params =
      typeof req.params === 'object' && req.params !== null && !Array.isArray(req.params)
        ? req.params
        : {};

    switch (req.method) {
      case 'initialize': {
        const clientVersion =
          typeof params['protocolVersion'] === 'string' && params['protocolVersion'].trim()
            ? params['protocolVersion'].trim()
            : MCP_DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: {
              tools: {},
            },
            serverInfo: {
              name: MCP_SERVER_NAME,
              version: MCP_SERVER_VERSION,
            },
          },
        };
      }

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: MCP_TOOLS,
          },
        };

      case 'tools/call': {
        const toolName = typeof params['name'] === 'string' ? params['name'] : '';
        const args =
          typeof params['arguments'] === 'object' &&
          params['arguments'] !== null &&
          !Array.isArray(params['arguments'])
            ? (params['arguments'] as Record<string, unknown>)
            : {};
        if (!toolName) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Missing required parameter: name' },
          };
        }
        const toolResult = await this.callTool(toolName, args);
        return { jsonrpc: '2.0', id, result: toolResult };
      }

      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    switch (name) {
      case 'testdometer_overview': {
        const res = await this.client.getJson<DaemonOverview>(API_ROUTES.overview, this.timeoutMs);
        if (!res.ok || !res.data) {
          return textResult(
            `Testdometer daemon unreachable at ${this.client.daemonUrl}: ${res.error ?? `HTTP ${res.status}`}`,
            true,
          );
        }
        return textResult(summarizeOverview(res.data));
      }

      case 'testdometer_get_run': {
        const runId = typeof args['runId'] === 'string' ? args['runId'].trim() : '';
        if (!runId) {
          return textResult('Missing required argument: runId', true);
        }
        const res = await this.client.getJson<RunDetailResponse>(
          buildRunDetailPath(runId),
          this.timeoutMs,
        );
        if (!res.ok || !res.data) {
          return textResult(
            `Failed to fetch run "${runId}" from ${this.client.daemonUrl}: ${res.error ?? `HTTP ${res.status}`}`,
            true,
          );
        }
        return textResult(summarizeRunDetail(res.data));
      }

      case 'testdometer_discover': {
        const body: DiscoverRequest = {};
        if (Array.isArray(args['roots'])) {
          body.roots = args['roots'].map((r) => String(r));
        }
        if (typeof args['maxDepth'] === 'number' && Number.isFinite(args['maxDepth'])) {
          body.maxDepth = args['maxDepth'];
        }
        const res = await this.client.postJson<DiscoverResponse>(
          API_ROUTES.discover,
          body,
          this.timeoutMs,
        );
        if (!res.ok || !res.data) {
          return textResult(
            `Failed to run discovery at ${this.client.daemonUrl}: ${res.error ?? `HTTP ${res.status}`}`,
            true,
          );
        }
        return textResult(JSON.stringify(res.data, null, 2));
      }

      case 'testdometer_emit_event': {
        const rawCandidate =
          typeof args['event'] === 'object' && args['event'] !== null && !Array.isArray(args['event'])
            ? ({ ...(args['event'] as Record<string, unknown>) })
            : ({ ...args });

        const enriched: Record<string, unknown> = {
          schemaVersion: PROTOCOL_VERSION,
          at: new Date().toISOString(),
          runId: generateRunId('agent'),
          project: defaultProjectName(),
          source: 'mcp',
          framework: 'agent',
          ...rawCandidate,
        };

        const parsed = parseTestEvent(enriched);
        if (!parsed.ok) {
          return textResult(
            `Invalid TestEvent payload (${parsed.path ?? 'root'}): ${parsed.error}`,
            true,
          );
        }

        const event: TestEvent = parsed.value;
        const res = await this.client.postJson<IngestEventResponse>(
          API_ROUTES.events,
          event,
          this.timeoutMs,
        );
        if (!res.ok) {
          return textResult(
            `Failed to emit event to ${this.client.daemonUrl}: ${res.error ?? `HTTP ${res.status}`}`,
            true,
          );
        }
        return textResult(
          JSON.stringify(
            {
              ok: true,
              runId: event.runId,
              type: event.type,
              daemonResponse: res.data ?? { ok: true, accepted: 1, runIds: [event.runId] },
            },
            null,
            2,
          ),
        );
      }

      case 'testdometer_demo': {
        const action = typeof args['action'] === 'string' ? args['action'] : '';
        if (action === 'start') {
          const body: DemoStartRequest = {};
          if (typeof args['scenario'] === 'string') {
            body.scenario = args['scenario'] as DemoScenario;
          }
          if (typeof args['laneCount'] === 'number') {
            body.laneCount = args['laneCount'];
          }
          if (typeof args['suiteCount'] === 'number') {
            body.suiteCount = args['suiteCount'];
          }
          const res = await this.client.postJson<DemoStartResponse>(
            API_ROUTES.demoStart,
            body,
            this.timeoutMs,
          );
          if (!res.ok) {
            return textResult(
              `Failed to start demo at ${this.client.daemonUrl}: ${res.error ?? `HTTP ${res.status}`}`,
              true,
            );
          }
          return textResult(JSON.stringify(res.data ?? { ok: true }, null, 2));
        }

        if (action === 'stop') {
          const body: DemoStopRequest = {};
          if (typeof args['runId'] === 'string' && args['runId'].trim()) {
            body.runId = args['runId'].trim();
          }
          const res = await this.client.postJson<DemoStopResponse>(
            API_ROUTES.demoStop,
            body,
            this.timeoutMs,
          );
          if (!res.ok) {
            return textResult(
              `Failed to stop demo at ${this.client.daemonUrl}: ${res.error ?? `HTTP ${res.status}`}`,
              true,
            );
          }
          return textResult(JSON.stringify(res.data ?? { ok: true }, null, 2));
        }

        return textResult(`Unsupported demo action "${action}". Expected "start" or "stop".`, true);
      }

      case 'testdometer_action': {
        const action = typeof args['action'] === 'string' ? args['action'] : '';
        if (action === 'abort_run') {
          const runId = typeof args['runId'] === 'string' ? args['runId'].trim() : '';
          if (!runId) {
            return textResult('Missing required argument: runId for abort_run', true);
          }
          const body: AbortRunRequest = {
            runId,
            reason: typeof args['reason'] === 'string' ? args['reason'] : undefined,
          };
          const res = await this.client.postJson<AbortRunResponse>(
            API_ROUTES.actionAbortRun,
            body,
            this.timeoutMs,
          );
          if (!res.ok) {
            return textResult(
              `Failed to abort run "${runId}": ${res.error ?? `HTTP ${res.status}`}`,
              true,
            );
          }
          return textResult(JSON.stringify(res.data ?? { ok: true }, null, 2));
        }

        if (action === 'stop_idle') {
          const body: StopIdleRequest = {
            runId: typeof args['runId'] === 'string' ? args['runId'] : undefined,
            project: typeof args['project'] === 'string' ? args['project'] : undefined,
          };
          const res = await this.client.postJson<StopIdleResponse>(
            API_ROUTES.actionStopIdle,
            body,
            this.timeoutMs,
          );
          if (!res.ok) {
            return textResult(
              `Failed to stop idle grace stack: ${res.error ?? `HTTP ${res.status}`}`,
              true,
            );
          }
          return textResult(JSON.stringify(res.data ?? { ok: true }, null, 2));
        }

        if (action === 'clear_runs') {
          const res = await this.client.postJson<ClearRunsResponse>(
            API_ROUTES.actionClearRuns,
            {},
            this.timeoutMs,
          );
          if (!res.ok) {
            return textResult(
              `Failed to clear completed runs: ${res.error ?? `HTTP ${res.status}`}`,
              true,
            );
          }
          return textResult(JSON.stringify(res.data ?? { ok: true }, null, 2));
        }

        return textResult(
          `Unsupported action "${action}". Expected "abort_run", "stop_idle", or "clear_runs".`,
          true,
        );
      }

      default:
        return textResult(`Unknown tool: ${name}`, true);
    }
  }

  private drainBuffer(output: Writable): void {
    while (this.buffer.length > 0) {
      // Strip leading CR/LF whitespace between frames.
      let trimIdx = 0;
      while (trimIdx < this.buffer.length && (this.buffer[trimIdx] === 13 || this.buffer[trimIdx] === 10)) {
        trimIdx += 1;
      }
      if (trimIdx > 0) {
        this.buffer = this.buffer.subarray(trimIdx);
        if (this.buffer.length === 0) {
          return;
        }
      }

      // Check for Content-Length header framing.
      const prefixStr = this.buffer.subarray(0, Math.min(this.buffer.length, 32)).toString('ascii');
      if (/^content-length\s*:/i.test(prefixStr)) {
        const crlfEnd = this.buffer.indexOf('\r\n\r\n');
        const lfEnd = this.buffer.indexOf('\n\n');
        let headerEnd = -1;
        let sepLen = 0;
        if (crlfEnd !== -1 && (lfEnd === -1 || crlfEnd < lfEnd)) {
          headerEnd = crlfEnd;
          sepLen = 4;
        } else if (lfEnd !== -1) {
          headerEnd = lfEnd;
          sepLen = 2;
        }
        if (headerEnd === -1) {
          // Wait for complete headers.
          return;
        }

        const headerText = this.buffer.subarray(0, headerEnd).toString('ascii');
        const lenMatch = /content-length\s*:\s*(\d+)/i.exec(headerText);
        if (!lenMatch || !lenMatch[1]) {
          // Discard malformed header block.
          this.buffer = this.buffer.subarray(headerEnd + sepLen);
          this.writeResponse(output, 'content-length', {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Invalid Content-Length header' },
          });
          continue;
        }

        const bodyLength = Number.parseInt(lenMatch[1], 10);
        const frameEnd = headerEnd + sepLen + bodyLength;
        if (this.buffer.length < frameEnd) {
          // Wait for complete payload bytes.
          return;
        }

        const bodyText = this.buffer.subarray(headerEnd + sepLen, frameEnd).toString('utf8');
        this.buffer = this.buffer.subarray(frameEnd);
        this.enqueueRawMessage(output, 'content-length', bodyText);
        continue;
      }

      // Otherwise treat as newline-delimited JSON-RPC.
      const nlIdx = this.buffer.indexOf(10); // '\n'
      if (nlIdx === -1) {
        return;
      }
      const lineText = this.buffer.subarray(0, nlIdx).toString('utf8').trim();
      this.buffer = this.buffer.subarray(nlIdx + 1);
      if (!lineText) {
        continue;
      }
      this.enqueueRawMessage(output, 'ndjson', lineText);
    }
  }

  private enqueueRawMessage(output: Writable, mode: McpFramingMode, rawJson: string): void {
    this.processing = this.processing.then(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        this.writeResponse(output, mode, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON' },
        });
        return;
      }

      const response = await this.handleMessage(parsed);
      if (response) {
        this.writeResponse(output, mode, response);
      }
    });
  }

  private writeResponse(output: Writable, mode: McpFramingMode, response: JsonRpcResponse): void {
    const json = JSON.stringify(response);
    if (mode === 'content-length') {
      const byteLength = Buffer.byteLength(json, 'utf8');
      output.write(`Content-Length: ${byteLength}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  }
}

export function runMcpCli(argv: string[] = process.argv.slice(2)): void {
  let daemonUrl: string | undefined;
  let printSnippets = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        [
          'Usage: testdometer-mcp [--url <daemonUrl>] [--snippets]',
          '',
          'Starts the Testdometer MCP stdio JSON-RPC 2.0 server.',
          '  --url <daemonUrl>   Testdometer daemon URL (default: $TESTDOMETER_URL or http://127.0.0.1:47890)',
          '  --snippets          Print ready-to-paste MCP configs for Claude Code, Cursor, Codex, and Antigravity',
        ].join('\n') + '\n',
      );
      return;
    }
    if (arg === '--url') {
      daemonUrl = argv[++i];
      continue;
    }
    if (arg === '--snippets') {
      printSnippets = true;
    }
  }

  if (printSnippets) {
    process.stdout.write(
      `${JSON.stringify(generateAgentIntegrationSnippets(resolveDaemonUrl(daemonUrl)), null, 2)}\n`,
    );
    return;
  }

  const server = new TestdometerMcpServer({ daemonUrl });
  server.start();
}
