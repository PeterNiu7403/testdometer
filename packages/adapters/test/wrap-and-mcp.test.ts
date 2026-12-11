import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  MCP_TOOLS,
  TestdometerMcpServer,
  generateAgentIntegrationSnippets,
  type JsonRpcResponse,
} from '../src/mcp.js';
import { parseWrapArgs, runWrappedCommand } from '../src/wrap.js';
import { startMockDaemon } from './helpers.js';

const execFileAsync = promisify(execFile);

function createMemoryWriter(): { stream: { write: (chunk: string | Uint8Array) => boolean }; text: () => string } {
  const chunks: Buffer[] = [];
  return {
    stream: {
      write(chunk: string | Uint8Array): boolean {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
        return true;
      },
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

function encodeContentLengthFrame(payload: unknown): string {
  const body = JSON.stringify(payload);
  return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
}

function createFrameReader(stream: PassThrough): {
  readContentLength: () => Promise<JsonRpcResponse>;
  readNdjsonLine: () => Promise<JsonRpcResponse>;
} {
  let buf = Buffer.alloc(0);
  const waiters: Array<() => void> = [];

  stream.on('data', (chunk: Buffer | string) => {
    buf = Buffer.concat([buf, typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk]);
    while (waiters.length > 0) {
      waiters.shift()!();
    }
  });

  const waitMore = (): Promise<void> =>
    new Promise((resolve) => {
      waiters.push(resolve);
    });

  return {
    async readContentLength(): Promise<JsonRpcResponse> {
      while (true) {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep !== -1) {
          const header = buf.subarray(0, sep).toString('ascii');
          const match = /content-length:\s*(\d+)/i.exec(header);
          assert.ok(match && match[1]);
          const len = Number.parseInt(match[1], 10);
          const end = sep + 4 + len;
          if (buf.length >= end) {
            const body = buf.subarray(sep + 4, end).toString('utf8');
            buf = buf.subarray(end);
            return JSON.parse(body) as JsonRpcResponse;
          }
        }
        await waitMore();
      }
    },
    async readNdjsonLine(): Promise<JsonRpcResponse> {
      while (true) {
        const nl = buf.indexOf(10);
        if (nl !== -1) {
          const line = buf.subarray(0, nl).toString('utf8').trim();
          buf = buf.subarray(nl + 1);
          if (line) {
            return JSON.parse(line) as JsonRpcResponse;
          }
        }
        await waitMore();
      }
    },
  };
}

describe('runWrappedCommand (testdometer-wrap)', () => {
  it('parses CLI wrapper arguments accurately', () => {
    const parsed = parseWrapArgs([
      '--project',
      'billing',
      '--framework',
      'pytest',
      '--stall-warn',
      '30',
      '--stall-timeout',
      '90',
      '--',
      'pytest',
      '-v',
      'tests/',
    ]);
    assert.equal(parsed.options.project, 'billing');
    assert.equal(parsed.options.framework, 'pytest');
    assert.equal(parsed.options.stallWarnSec, 30);
    assert.equal(parsed.options.stallTimeoutSec, 90);
    assert.deepEqual(parsed.options.command, ['pytest', '-v', 'tests/']);

    const nodeTestParsed = parseWrapArgs([
      '--project',
      'sample-oj',
      '--framework',
      'node:test',
      '--',
      'node',
      '--test',
      'scripts/*.test.mjs',
    ]);
    assert.equal(nodeTestParsed.options.framework, 'node:test');
    assert.deepEqual(nodeTestParsed.options.command, ['node', '--test', 'scripts/*.test.mjs']);
  });

  it('passes through stdout/stderr, preserves exit code, and parses structured output in real time', async () => {
    const daemon = await startMockDaemon();
    const out = createMemoryWriter();
    const err = createMemoryWriter();
    try {
      const script = [
        'console.log("collected 2 items");',
        'console.log("tests/test_api.py::test_ok PASSED [ 50%]");',
        'console.log("tests/test_api.py::test_fail FAILED [100%]");',
        'console.error("AssertionError: expected 200");',
        'process.exit(3);',
      ].join(' ');

      const result = await runWrappedCommand({
        daemonUrl: daemon.url,
        project: 'py-svc',
        framework: 'pytest',
        runId: 'wrap-py-1',
        stallWarnSec: 0,
        stallTimeoutSec: 0,
        command: [process.execPath, '-e', script],
        stdout: out.stream,
        stderr: err.stream,
      });

      assert.equal(result.exitCode, 3);
      assert.match(out.text(), /tests\/test_api\.py::test_ok PASSED/);
      assert.match(err.text(), /AssertionError: expected 200/);

      const snap = daemon.snapshots.get('wrap-py-1');
      assert.ok(snap);
      assert.equal(snap.phase, 'failed');
      assert.equal(snap.exitStatus, 3);
      assert.ok(snap.completedSuites.some((s) => s.id === 'tests/test_api.py::test_ok' && s.status === 'passed'));
      assert.ok(snap.completedSuites.some((s) => s.id === 'tests/test_api.py::test_fail' && s.status === 'failed'));
      assert.ok(snap.recentFailures.some((f) => f.suiteId === 'tests/test_api.py::test_fail'));
    } finally {
      await daemon.close();
    }
  });

  it('parses @@TESTDOMETER_EVENT and @@STUDIO_EVENT lines emitted by child processes', async () => {
    const daemon = await startMockDaemon();
    const out = createMemoryWriter();
    const err = createMemoryWriter();
    try {
      const script = [
        'const td = JSON.stringify({ type: "plan_ready", at: new Date().toISOString(), runId: "wrap-proto-1", project: "proto-app", total: 1 });',
        'console.log("@@TESTDOMETER_EVENT " + td);',
        'const st = JSON.stringify({ type: "suite_started", suiteId: "s1", lane: "lane-a", at: new Date().toISOString() });',
        'console.log("@@STUDIO_EVENT " + st);',
        'const sf = JSON.stringify({ type: "suite_finished", suiteId: "s1", status: "PASS", durationSeconds: 0.2, at: new Date().toISOString() });',
        'console.log("@@STUDIO_EVENT " + sf);',
      ].join(' ');

      const result = await runWrappedCommand({
        daemonUrl: daemon.url,
        project: 'proto-app',
        runId: 'wrap-proto-1',
        stallWarnSec: 0,
        stallTimeoutSec: 0,
        command: [process.execPath, '-e', script],
        stdout: out.stream,
        stderr: err.stream,
      });

      assert.equal(result.exitCode, 0);
      const snap = daemon.snapshots.get('wrap-proto-1');
      assert.ok(snap);
      assert.equal(snap.phase, 'passed');
      assert.ok(snap.completedSuites.some((s) => s.id === 's1' && s.status === 'passed'));
    } finally {
      await daemon.close();
    }
  });

  it('emits suite_stall_warning and suite_stalled when child stays silent past thresholds', async () => {
    const daemon = await startMockDaemon();
    const out = createMemoryWriter();
    const err = createMemoryWriter();
    try {
      const script = 'console.log("booting slow suite"); setTimeout(() => { console.log("done"); }, 450);';
      const result = await runWrappedCommand({
        daemonUrl: daemon.url,
        project: 'slow-app',
        runId: 'wrap-stall-1',
        stallWarnSec: 0.12,
        stallTimeoutSec: 0.28,
        command: [process.execPath, '-e', script],
        stdout: out.stream,
        stderr: err.stream,
      });

      assert.equal(result.exitCode, 0);
      assert.ok(result.stallWarnings >= 1, `expected stall warning, got ${result.stallWarnings}`);
      assert.equal(result.stalled, true);
      assert.ok(daemon.events.some((e) => e.type === 'suite_stall_warning'));
      assert.ok(daemon.events.some((e) => e.type === 'suite_stalled'));
    } finally {
      await daemon.close();
    }
  });

  it('CLI bin testdometer-wrap exits cleanly (code 0, no unsettled top-level await) and flushes run_finished', async () => {
    const daemon = await startMockDaemon();
    const wrapBin = fileURLToPath(new URL('../src/bin/testdometer-wrap.js', import.meta.url));
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          wrapBin,
          '--project',
          'e2e-smoke',
          '--run-id',
          'cli-wrap-e2e-1',
          '--',
          process.execPath,
          '-e',
          "console.log('1..2\\nok 1 - alpha\\nok 2 - beta')",
        ],
        {
          env: { ...process.env, TESTDOMETER_URL: daemon.url },
          timeout: 10000,
        },
      );

      assert.match(stdout, /ok 1 - alpha/);
      assert.match(stdout, /ok 2 - beta/);

      const snap = daemon.snapshots.get('cli-wrap-e2e-1');
      assert.ok(snap, 'expected flushed snapshot in daemon');
      assert.equal(snap.project, 'e2e-smoke');
      assert.equal(snap.phase, 'passed');
      assert.equal(snap.exitStatus, 0);
      assert.equal(snap.counts.total, 2);
      assert.equal(snap.counts.completed, 2);
      assert.equal(snap.counts.passed, 2);
      assert.equal(snap.completedSuites.length, 2);
      assert.deepEqual(snap.laneNames, ['tap']);
      assert.ok(daemon.events.some((e) => e.runId === 'cli-wrap-e2e-1' && e.type === 'run_finished'));
    } finally {
      await daemon.close();
    }
  });

  it('wraps Node 20-26 default spec reporter output with real durationMs and zero ghost wrapper suite', async () => {
    const daemon = await startMockDaemon();
    const out = createMemoryWriter();
    const err = createMemoryWriter();
    try {
      const specLines = [
        '▶ billing suite',
        '  ✔ calculates tax accurately (12.34ms)',
        '  ✖ rejects negative totals (4.12ms)',
        '  − skips legacy VAT rule (0.12ms) # SKIP',
        '✖ billing suite (17.2ms)',
        'ℹ tests 3',
        'ℹ suites 1',
        'ℹ pass 1',
        'ℹ fail 1',
        'ℹ cancelled 0',
        'ℹ skipped 1',
        'ℹ todo 0',
        'ℹ duration_ms 19.5',
        '',
        '✖ failing tests:',
        '',
        'test at test/billing.test.mjs:14:3',
        '✖ rejects negative totals (4.12ms)',
        '  AssertionError [ERR_ASSERTION]: Expected error for negative total',
        '      at TestContext.<anonymous> (test/billing.test.mjs:15:10)',
      ];
      const script = `for (const l of ${JSON.stringify(specLines)}) console.log(l); process.exit(1);`;

      const result = await runWrappedCommand({
        daemonUrl: daemon.url,
        project: 'billing-node',
        framework: 'node:test',
        runId: 'wrap-node-spec-1',
        stallWarnSec: 0,
        stallTimeoutSec: 0,
        command: [process.execPath, '-e', script],
        stdout: out.stream,
        stderr: err.stream,
      });

      assert.equal(result.exitCode, 1);
      const snap = daemon.snapshots.get('wrap-node-spec-1');
      assert.ok(snap);
      assert.equal(snap.phase, 'failed');
      assert.deepEqual(snap.laneNames, ['node:test']);
      assert.equal(snap.completedSuites.length, 3);
      assert.equal(snap.counts.total, 3);
      assert.equal(snap.counts.completed, 3);
      assert.equal(snap.counts.passed, 1);
      assert.equal(snap.counts.failed, 1);
      assert.equal(snap.counts.skipped, 1);

      const passedSuite = snap.completedSuites.find((s) => s.name === 'billing suite > calculates tax accurately');
      const failedSuite = snap.completedSuites.find((s) => s.name === 'billing suite > rejects negative totals');
      const skippedSuite = snap.completedSuites.find((s) => s.name === 'billing suite > skips legacy VAT rule');
      assert.ok(passedSuite && passedSuite.status === 'passed');
      assert.equal(passedSuite.durationMs, 12);
      assert.ok(failedSuite && failedSuite.status === 'failed');
      assert.equal(failedSuite.durationMs, 4);
      assert.ok(skippedSuite && skippedSuite.status === 'skipped');

      assert.equal(snap.recentFailures.length, 1);
      assert.equal(
        snap.recentFailures[0]?.message,
        'AssertionError [ERR_ASSERTION]: Expected error for negative total',
      );
      assert.equal(snap.recentFailures[0]?.filePath, 'test/billing.test.mjs');
    } finally {
      await daemon.close();
    }
  });

  it('wraps real node --test default spec reporter execution end-to-end with zero ghost wrapper suite', async () => {
    const daemon = await startMockDaemon();
    const out = createMemoryWriter();
    const err = createMemoryWriter();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'testdometer-real-node-spec-'));
    try {
      const testFile = path.join(tmpDir, 'real-spec.test.mjs');
      await writeFile(
        testFile,
        [
          'import assert from "node:assert/strict";',
          'import { describe, it } from "node:test";',
          'describe("math suite", () => {',
          '  it("adds", () => { assert.equal(2 + 2, 4); });',
          '  it("fails cleanly", () => { assert.equal(1, 2, "math mismatch"); });',
          '  it.skip("skipped", () => {});',
          '});',
        ].join('\n'),
        'utf8',
      );

      const childEnv = { ...process.env };
      delete childEnv['NODE_TEST_CONTEXT'];
      delete childEnv['NODE_TEST_WORKER_ID'];

      const result = await runWrappedCommand({
        daemonUrl: daemon.url,
        project: 'real-node-app',
        framework: 'auto',
        runId: 'wrap-real-node-spec-1',
        stallWarnSec: 0,
        stallTimeoutSec: 0,
        env: childEnv,
        command: [process.execPath, '--test', testFile],
        stdout: out.stream,
        stderr: err.stream,
      });

      assert.equal(result.exitCode, 1);
      const snap = daemon.snapshots.get('wrap-real-node-spec-1');
      assert.ok(snap);
      assert.equal(snap.phase, 'failed');
      assert.deepEqual(snap.laneNames, ['node:test']);
      assert.equal(snap.completedSuites.length, 3);
      assert.equal(snap.counts.total, 3);
      assert.equal(snap.counts.completed, 3);
      assert.equal(snap.counts.passed, 1);
      assert.equal(snap.counts.failed, 1);
      assert.equal(snap.counts.skipped, 1);
      assert.equal(snap.recentFailures.length, 1);
      assert.match(snap.recentFailures[0]?.message ?? '', /math mismatch/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
      await daemon.close();
    }
  });

  it('wraps TAP output with YAML duration_ms: 525.64 with real durationMs and zero ghost wrapper lane', async () => {
    const daemon = await startMockDaemon();
    const out = createMemoryWriter();
    const err = createMemoryWriter();
    try {
      const tapLines = [
        'TAP version 13',
        '1..3',
        'ok 1 - parses curriculum schedule',
        '  ---',
        '  duration_ms: 525.64',
        "  type: 'test'",
        '  ...',
        'ok 2 - validates student roster',
        '  ---',
        '  duration_ms: 14.2',
        "  type: 'test'",
        '  ...',
        'ok 3 - exports grade sheet',
        '  ---',
        '  duration_ms: 3.1',
        "  type: 'test'",
        '  ...',
      ];
      const script = `for (const l of ${JSON.stringify(tapLines)}) console.log(l);`;

      const result = await runWrappedCommand({
        daemonUrl: daemon.url,
        project: 'sample-oj-tap',
        framework: 'auto',
        runId: 'wrap-tap-dur-1',
        stallWarnSec: 0,
        stallTimeoutSec: 0,
        command: [process.execPath, '-e', script],
        stdout: out.stream,
        stderr: err.stream,
      });

      assert.equal(result.exitCode, 0);
      const snap = daemon.snapshots.get('wrap-tap-dur-1');
      assert.ok(snap);
      assert.equal(snap.phase, 'passed');
      assert.deepEqual(snap.laneNames, ['tap']);
      assert.equal(snap.completedSuites.length, 3);
      assert.equal(snap.counts.total, 3);
      assert.equal(snap.counts.completed, 3);
      assert.equal(snap.counts.passed, 3);
      assert.equal(snap.counts.failed, 0);
      assert.equal(snap.counts.skipped, 0);
      assert.equal(snap.completedSuites[0]?.durationMs, 526);
      assert.equal(snap.completedSuites[1]?.durationMs, 14);
      assert.equal(snap.completedSuites[2]?.durationMs, 3);
    } finally {
      await daemon.close();
    }
  });

  it('reports 1 wrapped suite cleanly for generic commands with no structured output (pass and fail)', async () => {
    const daemon = await startMockDaemon();
    const outPass = createMemoryWriter();
    const errPass = createMemoryWriter();
    const outFail = createMemoryWriter();
    const errFail = createMemoryWriter();
    try {
      const passRes = await runWrappedCommand({
        daemonUrl: daemon.url,
        project: 'generic-cli',
        framework: 'generic',
        runId: 'wrap-generic-pass',
        stallWarnSec: 0,
        stallTimeoutSec: 0,
        command: [process.execPath, '-e', 'console.log("compiling assets"); console.log("all good");'],
        stdout: outPass.stream,
        stderr: errPass.stream,
      });

      assert.equal(passRes.exitCode, 0);
      const passSnap = daemon.snapshots.get('wrap-generic-pass');
      assert.ok(passSnap);
      assert.equal(passSnap.phase, 'passed');
      assert.equal(passSnap.completedSuites.length, 1);
      assert.deepEqual(passSnap.laneNames, ['generic']);
      assert.equal(passSnap.counts.total, 1);
      assert.equal(passSnap.counts.completed, 1);
      assert.equal(passSnap.counts.passed, 1);
      assert.equal(passSnap.counts.failed, 0);

      const failRes = await runWrappedCommand({
        daemonUrl: daemon.url,
        project: 'generic-cli',
        framework: 'generic',
        runId: 'wrap-generic-fail',
        stallWarnSec: 0,
        stallTimeoutSec: 0,
        command: [process.execPath, '-e', 'console.error("fatal: missing env"); process.exit(2);'],
        stdout: outFail.stream,
        stderr: errFail.stream,
      });

      assert.equal(failRes.exitCode, 2);
      const failSnap = daemon.snapshots.get('wrap-generic-fail');
      assert.ok(failSnap);
      assert.equal(failSnap.phase, 'failed');
      assert.equal(failSnap.exitStatus, 2);
      assert.equal(failSnap.completedSuites.length, 1);
      assert.deepEqual(failSnap.laneNames, ['generic']);
      assert.equal(failSnap.counts.total, 1);
      assert.equal(failSnap.counts.completed, 1);
      assert.equal(failSnap.counts.passed, 0);
      assert.equal(failSnap.counts.failed, 1);
      assert.equal(failSnap.recentFailures.length, 1);
      assert.match(failSnap.recentFailures[0]?.message ?? '', /fatal: missing env/);
    } finally {
      await daemon.close();
    }
  });

  it('CLI bin testdometer-ingest exits cleanly (code 0) and flushes JUnit report', async () => {
    const daemon = await startMockDaemon();
    const ingestBin = fileURLToPath(new URL('../src/bin/testdometer-ingest.js', import.meta.url));
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'testdometer-bin-ingest-'));
    try {
      const xmlPath = path.join(tmpDir, 'report.xml');
      await writeFile(
        xmlPath,
        '<testsuite name="cli-smoke" tests="2" time="0.2"><testcase name="a" time="0.1"/><testcase name="b" time="0.1"/></testsuite>',
        'utf8',
      );

      const { stdout } = await execFileAsync(
        process.execPath,
        [ingestBin, xmlPath, '--project', 'cli-ingest-app', '--run-id', 'cli-ingest-e2e-1'],
        {
          env: { ...process.env, TESTDOMETER_URL: daemon.url },
          timeout: 10000,
        },
      );

      assert.match(stdout, /Ingested \d+ events \(junit\)/);
      const snap = daemon.snapshots.get('cli-ingest-e2e-1');
      assert.ok(snap, 'expected ingested snapshot in daemon');
      assert.equal(snap.phase, 'passed');
      assert.equal(snap.counts.passed, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
      await daemon.close();
    }
  });
});

describe('TestdometerMcpServer (testdometer-mcp)', () => {
  it('handles Content-Length framed initialize, tools/list, ping, and all 6 tools/call round-trips', async () => {
    const daemon = await startMockDaemon();
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createFrameReader(output);

    const server = new TestdometerMcpServer({
      daemonUrl: daemon.url,
      input,
      output,
    });
    server.start();

    try {
      // 1. initialize
      input.write(
        encodeContentLengthFrame({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test-client', version: '1.0' } },
        }),
      );
      const initRes = await reader.readContentLength();
      assert.equal(initRes.id, 1);
      assert.equal((initRes.result as { protocolVersion: string }).protocolVersion, '2025-03-26');

      // 2. notifications/initialized (must NOT produce a response)
      input.write(
        encodeContentLengthFrame({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }),
      );

      // 3. ping
      input.write(encodeContentLengthFrame({ jsonrpc: '2.0', id: 2, method: 'ping' }));
      const pingRes = await reader.readContentLength();
      assert.equal(pingRes.id, 2);
      assert.deepEqual(pingRes.result, {});

      // 4. tools/list
      input.write(encodeContentLengthFrame({ jsonrpc: '2.0', id: 3, method: 'tools/list' }));
      const listRes = await reader.readContentLength();
      const listedTools = (listRes.result as { tools: Array<{ name: string }> }).tools;
      assert.equal(listedTools.length, MCP_TOOLS.length);
      assert.deepEqual(
        listedTools.map((t) => t.name),
        [
          'testdometer_overview',
          'testdometer_get_run',
          'testdometer_discover',
          'testdometer_emit_event',
          'testdometer_demo',
          'testdometer_action',
        ],
      );

      // 5. testdometer_emit_event (with UTF-8 content to verify byte-length framing)
      input.write(
        encodeContentLengthFrame({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'testdometer_emit_event',
            arguments: {
              type: 'suite_failed',
              runId: 'mcp-run-1',
              project: 'agent-app',
              suiteId: 'verify-auth',
              message: 'Token signature mismatch — 校验失败',
              rerunCommand: 'npx vitest run auth.test.ts',
            },
          },
        }),
      );
      const emitRes = await reader.readContentLength();
      assert.equal((emitRes.result as { isError?: boolean }).isError, undefined);

      // 6. testdometer_overview
      input.write(
        encodeContentLengthFrame({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'testdometer_overview', arguments: {} },
        }),
      );
      const overviewRes = await reader.readContentLength();
      const overviewText = (overviewRes.result as { content: Array<{ text: string }> }).content[0]!.text;
      assert.match(overviewText, /mcp-run-1/);

      // 7. testdometer_get_run (verifies agentPromptContext surfaced)
      input.write(
        encodeContentLengthFrame({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'testdometer_get_run', arguments: { runId: 'mcp-run-1' } },
        }),
      );
      const runRes = await reader.readContentLength();
      const runText = (runRes.result as { content: Array<{ text: string }> }).content[0]!.text;
      assert.match(runText, /Agent Failure Context/);
      assert.match(runText, /npx vitest run auth\.test\.ts/);

      // 8. testdometer_discover
      input.write(
        encodeContentLengthFrame({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'testdometer_discover', arguments: { roots: ['/tmp/example'] } },
        }),
      );
      const discoverRes = await reader.readContentLength();
      const discoverText = (discoverRes.result as { content: Array<{ text: string }> }).content[0]!.text;
      assert.match(discoverText, /sample-app/);

      // 9. testdometer_demo start + stop
      input.write(
        encodeContentLengthFrame({
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: { name: 'testdometer_demo', arguments: { action: 'start', scenario: 'fast' } },
        }),
      );
      const demoStartRes = await reader.readContentLength();
      assert.match(
        (demoStartRes.result as { content: Array<{ text: string }> }).content[0]!.text,
        /demo-run-001/,
      );

      input.write(
        encodeContentLengthFrame({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'testdometer_demo', arguments: { action: 'stop' } },
        }),
      );
      const demoStopRes = await reader.readContentLength();
      assert.match(
        (demoStopRes.result as { content: Array<{ text: string }> }).content[0]!.text,
        /stoppedRunIds/,
      );

      // 10. testdometer_action (abort_run, stop_idle, clear_runs)
      input.write(
        encodeContentLengthFrame({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'testdometer_action',
            arguments: { action: 'abort_run', runId: 'mcp-run-1', reason: 'operator stop' },
          },
        }),
      );
      const abortRes = await reader.readContentLength();
      assert.match(
        (abortRes.result as { content: Array<{ text: string }> }).content[0]!.text,
        /"aborted": true/,
      );

      input.write(
        encodeContentLengthFrame({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'testdometer_action', arguments: { action: 'stop_idle' } },
        }),
      );
      const stopIdleRes = await reader.readContentLength();
      assert.match(
        (stopIdleRes.result as { content: Array<{ text: string }> }).content[0]!.text,
        /Idle stack released/,
      );

      input.write(
        encodeContentLengthFrame({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'testdometer_action', arguments: { action: 'clear_runs' } },
        }),
      );
      const clearRes = await reader.readContentLength();
      assert.match(
        (clearRes.result as { content: Array<{ text: string }> }).content[0]!.text,
        /"cleared"/,
      );
    } finally {
      input.end();
      await daemon.close();
    }
  });

  it('supports newline-delimited JSON-RPC stdio transport cleanly', async () => {
    const daemon = await startMockDaemon();
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createFrameReader(output);

    const server = new TestdometerMcpServer({
      daemonUrl: daemon.url,
      input,
      output,
    });
    server.start();

    try {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'nd-1', method: 'initialize', params: {} })}\n`);
      const res1 = await reader.readNdjsonLine();
      assert.equal(res1.id, 'nd-1');
      assert.equal((res1.result as { serverInfo: { name: string } }).serverInfo.name, 'testdometer-mcp');

      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'nd-2', method: 'tools/list' })}\n`);
      const res2 = await reader.readNdjsonLine();
      assert.equal(res2.id, 'nd-2');
      assert.equal((res2.result as { tools: unknown[] }).tools.length, 6);
    } finally {
      input.end();
      await daemon.close();
    }
  });

  it('generates ready-to-paste agent onboarding snippets for all supported coding agents', () => {
    const snippets = generateAgentIntegrationSnippets('http://127.0.0.1:47890', 'testdometer-mcp');
    assert.match(snippets.claudeCode.cliCommand, /claude mcp add testdometer/);
    assert.doesNotThrow(() => JSON.parse(snippets.claudeCode.configJson));
    assert.doesNotThrow(() => JSON.parse(snippets.cursor.configJson));
    assert.doesNotThrow(() => JSON.parse(snippets.antigravity.configJson));
    assert.match(snippets.codex.configToml, /\[mcp_servers\.testdometer\]/);
    assert.match(snippets.selfWirePrompt, /testdometer-wrap/);
  });
});

describe('testdometer-wrap process-group cleanup and UTF-8 chunk framing', () => {
  it('forwards SIGTERM to detached child process group so grandchildren are cleaned up with zero orphans', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'testdometer-wrap-pgid-'));
    const pidFile = path.join(tmpDir, 'grandchild.pid');
    const wrapBin = fileURLToPath(new URL('../src/bin/testdometer-wrap.js', import.meta.url));
    const daemon = await startMockDaemon();

    try {
      // Child spawns a sleeping grandchild and records its PID to disk
      const parentScript = [
        'const cp = require("node:child_process");',
        'const fs = require("node:fs");',
        'const gc = cp.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
        'setInterval(() => {}, 1000);',
      ].join(' ');

      const wrapProc = spawn(
        process.execPath,
        [
          wrapBin,
          '--project',
          'orphan-check',
          '--url',
          daemon.url,
          '--stall-warn',
          '0',
          '--stall-timeout',
          '0',
          '--',
          process.execPath,
          '-e',
          parentScript,
        ],
        { stdio: 'ignore' },
      );

      // Wait until grandchild PID is written
      let grandchildPid = 0;
      const pidDeadline = Date.now() + 5000;
      while (Date.now() < pidDeadline) {
        try {
          const raw = (await readFile(pidFile, 'utf8')).trim();
          const parsed = Number.parseInt(raw, 10);
          if (Number.isInteger(parsed) && parsed > 0) {
            grandchildPid = parsed;
            break;
          }
        } catch {
          // Not written yet
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      assert.ok(grandchildPid > 0, 'Expected grandchild process to spawn');

      // Send SIGTERM to testdometer-wrap -> must kill BOTH child and grandchild via process group
      const exitPromise = new Promise<number | null>((resolve) => {
        wrapProc.once('close', (code) => resolve(code));
      });
      wrapProc.kill('SIGTERM');
      await exitPromise;

      const isAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      const cleanupDeadline = Date.now() + 3000;
      while (isAlive(grandchildPid) && Date.now() < cleanupDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      assert.equal(isAlive(grandchildPid), false, 'Expected grandchild process to be terminated on wrap SIGTERM');
    } finally {
      await daemon.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('decodes multi-byte UTF-8 CJK characters split across chunks cleanly and bounds giant lines to 64 KiB', async () => {
    const daemon = await startMockDaemon();
    const out = createMemoryWriter();
    const err = createMemoryWriter();
    try {
      const script = [
        'const buf = Buffer.from("测试日志🚀完成\\n", "utf8");',
        'process.stdout.write(buf.subarray(0, 2));',
        'setTimeout(() => {',
        '  process.stdout.write(buf.subarray(2));',
        '  process.stdout.write("A".repeat(80 * 1024) + "\\n");',
        '}, 30);',
      ].join(' ');

      const result = await runWrappedCommand({
        daemonUrl: daemon.url,
        project: 'utf8-check',
        framework: 'generic',
        runId: 'wrap-utf8-1',
        stallWarnSec: 0,
        stallTimeoutSec: 0,
        command: [process.execPath, '-e', script],
        stdout: out.stream,
        stderr: err.stream,
      });

      assert.equal(result.exitCode, 0);
      const snap = daemon.snapshots.get('wrap-utf8-1');
      assert.ok(snap);
      const logLines = snap.recentLogs.map((l) => l.line);
      assert.ok(
        logLines.some((line) => line.includes('测试日志🚀完成') && !line.includes('\uFFFD')),
        `Expected intact CJK/emoji log without U+FFFD, got: ${JSON.stringify(logLines)}`,
      );
      for (const line of logLines) {
        assert.ok(line.length <= 64 * 1024, `Expected log line bounded to 64 KiB, got ${line.length}`);
      }
    } finally {
      await daemon.close();
    }
  });
});
