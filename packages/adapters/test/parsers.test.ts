import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createEmptyRunSnapshot,
  parseTestEvent,
  reduceRunSnapshot,
} from '@testdometer/protocol';
import {
  TapStreamParser,
  createNodeSpecParserState,
  flushNodeSpecParser,
  ingestReportFile,
  parseGoTestJsonLine,
  parseJUnitXml,
  parseNodeSpecLine,
  parsePytestLine,
  parseTapStream,
} from '../src/parsers.js';
import { startMockDaemon } from './helpers.js';

describe('parseJUnitXml', () => {
  it('parses <testsuites> with failures, errors, skipped, CDATA, and XML entities', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="ci-all" tests="4" failures="1" errors="1">
  <testsuite name="auth.suite" package="backend" tests="2" failures="0" time="0.45">
    <testcase classname="AuthTest" name="login works" time="0.20" />
    <testcase classname="AuthTest" name="sso optional" time="0.01">
      <skipped message="SSO disabled locally" />
    </testcase>
  </testsuite>
  <testsuite name="billing.suite" package="backend" file="tests/billing.test.ts" tests="2" failures="1" errors="1" time="1.25">
    <testcase classname="BillingTest" name="charges &quot;USD&quot; &lt; 100" time="0.50">
      <failure message="Expected &lt;200&gt; &amp; got &apos;500&apos;" type="AssertionError"><![CDATA[
AssertionError: Expected <200> & got '500'
    at BillingTest.charge (tests/billing.test.ts:42:11)
]]></failure>
    </testcase>
    <testcase classname="BillingTest" name="refund timeout" time="0.75">
      <error message="Connection refused &#x26; reset">Stack line 1</error>
    </testcase>
  </testsuite>
</testsuites>`;

    const events = parseJUnitXml(xml, {
      runId: 'junit-1',
      project: 'billing-service',
      at: '2026-12-11T10:00:00.000Z',
    });

    for (const ev of events) {
      const checked = parseTestEvent(ev);
      assert.equal(checked.ok, true, `invalid event ${ev.type}`);
    }

    let snap = createEmptyRunSnapshot({ runId: 'junit-1', project: 'billing-service' });
    for (const ev of events) {
      snap = reduceRunSnapshot(snap, ev);
    }

    assert.equal(snap.phase, 'failed');
    assert.equal(snap.counts.total, 2);
    assert.equal(snap.counts.passed, 1);
    assert.equal(snap.counts.failed, 1);
    assert.equal(snap.elapsedMs, 1700);
    assert.equal(snap.recentFailures.length, 2);
    assert.equal(snap.recentFailures[0]?.message, `Expected <200> & got '500'`);
    assert.match(snap.recentFailures[0]?.stack ?? '', /BillingTest\.charge/);
    assert.equal(snap.recentFailures[0]?.testName, 'BillingTest :: charges "USD" < 100');
    assert.equal(snap.recentFailures[1]?.message, 'Connection refused & reset');
  });

  it('parses standalone <testsuite> root element', () => {
    const xml = `<testsuite name="smoke" tests="1" time="0.12"><testcase name="ping" time="0.12"/></testsuite>`;
    const events = parseJUnitXml(xml, { runId: 'junit-single', project: 'svc' });
    const finished = events.find((e) => e.type === 'run_finished');
    assert.ok(finished && finished.type === 'run_finished');
    assert.equal(finished.exitStatus, 0);
    assert.equal(finished.counts?.passed, 1);
  });
});

describe('parseTapStream', () => {
  it('parses TAP v14 with plan, skip, todo, and YAMLish failure diagnostics', () => {
    const tap = [
      'TAP version 14',
      '1..4',
      'ok 1 - connects to database',
      'not ok 2 - validates webhook signature',
      '  ---',
      '  message: Invalid HMAC signature',
      '  severity: fail',
      '  stack: |',
      '    at verifyWebhook (src/webhook.ts:19:7)',
      '    at TestContext.<anonymous> (test/webhook.test.ts:8:5)',
      '  ...',
      'ok 3 - legacy migration # SKIP not applicable on v2',
      'not ok 4 - upcoming dark mode # TODO implement next sprint',
      '# completed diagnostic summary',
    ].join('\n');

    const events = parseTapStream(tap, { runId: 'tap-1', project: 'webhooks' });
    for (const ev of events) {
      assert.equal(parseTestEvent(ev).ok, true);
    }

    let snap = createEmptyRunSnapshot({ runId: 'tap-1', project: 'webhooks' });
    for (const ev of events) {
      snap = reduceRunSnapshot(snap, ev);
    }

    assert.equal(snap.phase, 'failed');
    assert.equal(snap.counts.total, 4);
    assert.equal(snap.counts.passed, 1);
    assert.equal(snap.counts.failed, 1);
    assert.equal(snap.counts.skipped, 2);
    assert.equal(snap.recentFailures.length, 1);
    assert.equal(snap.recentFailures[0]?.message, 'Invalid HMAC signature');
    assert.match(snap.recentFailures[0]?.stack ?? '', /verifyWebhook/);
  });

  it('emits run_aborted on TAP Bail out!', () => {
    const tap = '1..5\nok 1 - boot\nBail out! database unavailable\n';
    const events = parseTapStream(tap, { runId: 'tap-bail', project: 'svc' });
    const aborted = events.find((e) => e.type === 'run_aborted');
    assert.ok(aborted && aborted.type === 'run_aborted');
    assert.equal(aborted.reason, 'database unavailable');
  });

  it('parses TAP YAML duration_ms, error, location, and suppresses nested Node TAP suite rollups', () => {
    const tap = [
      'TAP version 13',
      '# Subtest: auth suite',
      '    # Subtest: hashes password',
      '    ok 1 - hashes password',
      '      ---',
      '      duration_ms: 525.64',
      "      type: 'test'",
      '      ...',
      '    # Subtest: rejects expired token',
      '    not ok 2 - rejects expired token',
      '      ---',
      '      duration_ms: 42.3',
      "      type: 'test'",
      "      location: '/repo/test/auth.test.mjs:18:5'",
      "      failureType: 'testCodeFailure'",
      '      error: |-',
      '        expected 401',
      '',
      '        200 !== 401',
      "      code: 'ERR_ASSERTION'",
      '      stack: |-',
      '        TestContext.<anonymous> (/repo/test/auth.test.mjs:19:12)',
      '      ...',
      '    1..2',
      'not ok 1 - auth suite',
      '  ---',
      '  duration_ms: 570.1',
      "  type: 'suite'",
      "  failureType: 'subtestsFailed'",
      "  error: '1 subtest failed'",
      '  ...',
      '1..1',
    ].join('\n');

    const events = parseTapStream(tap, { runId: 'tap-dur', project: 'auth' });
    for (const ev of events) {
      assert.equal(parseTestEvent(ev).ok, true, `invalid event ${ev.type}`);
    }

    let snap = createEmptyRunSnapshot({ runId: 'tap-dur', project: 'auth' });
    for (const ev of events) {
      snap = reduceRunSnapshot(snap, ev);
    }

    assert.equal(snap.phase, 'failed');
    assert.equal(snap.completedSuites.length, 2);
    assert.equal(snap.counts.total, 2);
    assert.equal(snap.counts.completed, 2);
    assert.equal(snap.counts.passed, 1);
    assert.equal(snap.counts.failed, 1);
    assert.equal(snap.completedSuites[0]?.durationMs, 526);
    assert.equal(snap.completedSuites[1]?.durationMs, 42);
    assert.equal(snap.recentFailures.length, 1);
    assert.match(snap.recentFailures[0]?.message ?? '', /expected 401/);
    assert.match(snap.recentFailures[0]?.stack ?? '', /auth\.test\.mjs:19:12/);
    assert.equal(snap.recentFailures[0]?.filePath, '/repo/test/auth.test.mjs');
  });
});

describe('TapStreamParser', () => {
  it('streams TAP with YAML duration_ms and failure diagnostics incrementally', () => {
    const parser = new TapStreamParser();
    const lines = [
      'TAP version 13',
      '1..2',
      'ok 1 - fast check',
      '  ---',
      '  duration_ms: 525.64',
      "  type: 'test'",
      '  ...',
      'not ok 2 - slow failure',
      '  ---',
      '  duration_ms: 19.8',
      "  error: 'boom'",
      '  stack: |-',
      '    at test.mjs:10:3',
      '  ...',
    ];

    const opts = { runId: 'tap-stream-1', project: 'stream-app' };
    const events = lines.flatMap((line) => parser.pushLine(line, opts).events);
    events.push(...parser.flush());

    for (const ev of events) {
      assert.equal(parseTestEvent(ev).ok, true, `invalid event ${ev.type}`);
    }

    const finished = events.filter((e) => e.type === 'suite_finished');
    assert.equal(finished.length, 2);
    assert.equal(finished[0]?.type === 'suite_finished' ? finished[0].durationMs : -1, 526);
    assert.equal(finished[1]?.type === 'suite_finished' ? finished[1].durationMs : -1, 20);

    const failed = events.find((e) => e.type === 'suite_failed');
    assert.ok(failed && failed.type === 'suite_failed');
    assert.equal(failed.message, 'boom');
    assert.match(failed.stack ?? '', /test\.mjs:10:3/);
  });
});

describe('parseNodeSpecLine', () => {
  it('parses individual passing, failing, skipped, todo, and summary lines', () => {
    const ctx = { runId: 'node-1', project: 'calc' };

    const pass1 = parseNodeSpecLine('✔ adds positive numbers (12.34ms)', ctx);
    assert.equal(pass1.length, 1);
    assert.equal(pass1[0]?.type, 'suite_finished');
    if (pass1[0]?.type === 'suite_finished') {
      assert.equal(pass1[0].status, 'passed');
      assert.equal(pass1[0].durationMs, 12);
      assert.equal(pass1[0].suiteName, 'adds positive numbers');
    }

    const pass2 = parseNodeSpecLine('✓ handles decimals (1.5s)', ctx);
    assert.equal(pass2.length, 1);
    if (pass2[0]?.type === 'suite_finished') {
      assert.equal(pass2[0].status, 'passed');
      assert.equal(pass2[0].durationMs, 1500);
    }

    const fail1 = parseNodeSpecLine('✖ rejects NaN (4.12ms)', ctx);
    assert.equal(fail1.length, 2);
    assert.equal(fail1[0]?.type, 'suite_failed');
    assert.equal(fail1[1]?.type, 'suite_finished');
    if (fail1[1]?.type === 'suite_finished') {
      assert.equal(fail1[1].status, 'failed');
      assert.equal(fail1[1].durationMs, 4);
    }

    const fail2 = parseNodeSpecLine('× divides by zero (2.6ms)', ctx);
    assert.equal(fail2.length, 2);
    if (fail2[1]?.type === 'suite_finished') {
      assert.equal(fail2[1].status, 'failed');
      assert.equal(fail2[1].durationMs, 3);
    }

    const skip1 = parseNodeSpecLine('− skipped case (0.12ms)', ctx);
    assert.equal(skip1.length, 1);
    if (skip1[0]?.type === 'suite_finished') {
      assert.equal(skip1[0].status, 'skipped');
    }

    const skip2 = parseNodeSpecLine('﹣ pending migration (0.4ms) # SKIP', ctx);
    assert.equal(skip2.length, 1);
    if (skip2[0]?.type === 'suite_finished') {
      assert.equal(skip2[0].status, 'skipped');
    }

    const todo = parseNodeSpecLine('✔ upcoming feature (0.08ms) # TODO implement next', ctx);
    assert.equal(todo.length, 1);
    if (todo[0]?.type === 'suite_finished') {
      assert.equal(todo[0].status, 'skipped');
    }

    const state = createNodeSpecParserState();
    const planEv = parseNodeSpecLine('ℹ tests 10', ctx, state);
    assert.equal(planEv.length, 1);
    assert.equal(planEv[0]?.type, 'plan_ready');
    if (planEv[0]?.type === 'plan_ready') {
      assert.equal(planEv[0].total, 10);
    }
    parseNodeSpecLine('ℹ pass 7', ctx, state);
    parseNodeSpecLine('ℹ fail 2', ctx, state);
    parseNodeSpecLine('ℹ skipped 1', ctx, state);
    assert.equal(state.summary.tests, 10);
    assert.equal(state.summary.pass, 7);
    assert.equal(state.summary.fail, 2);
    assert.equal(state.summary.skipped, 1);
  });

  it('tracks nested ▶ suite hierarchy, skips closing suite rollups, and attaches ✖ failing tests error blocks', () => {
    const state = createNodeSpecParserState();
    const ctx = { runId: 'node-nested', project: 'sample-oj' };
    const lines = [
      '▶ outer suite',
      '  ✔ nested pass (12.34ms)',
      '  ✖ nested fail (4.12ms)',
      '  ▶ inner suite',
      '    ✔ deep pass (3.6ms)',
      '    ﹣ deep skip (0.12ms) # SKIP',
      '  ✔ inner suite (4.2ms)',
      '✖ outer suite (21.5ms)',
      'ℹ tests 4',
      'ℹ suites 2',
      'ℹ pass 2',
      'ℹ fail 1',
      'ℹ skipped 1',
      'ℹ duration_ms 25.4',
      '',
      '✖ failing tests:',
      '',
      'test at scripts/grading.test.mjs:42:3',
      '✖ nested fail (4.12ms)',
      '  AssertionError [ERR_ASSERTION]: Expected score to equal 100',
      '      at TestContext.<anonymous> (scripts/grading.test.mjs:43:10)',
    ];

    const events = lines.flatMap((line) => parseNodeSpecLine(line, ctx, state));
    events.push(...flushNodeSpecParser(state));

    for (const ev of events) {
      assert.equal(parseTestEvent(ev).ok, true, `invalid event ${ev.type}`);
    }

    let snap = createEmptyRunSnapshot({ runId: 'node-nested', project: 'sample-oj' });
    for (const ev of events) {
      snap = reduceRunSnapshot(snap, ev);
    }

    assert.equal(snap.completedSuites.length, 4);
    assert.deepEqual(snap.laneNames, ['node:test']);
    assert.equal(snap.counts.total, 4);
    assert.equal(snap.counts.completed, 4);
    assert.equal(snap.counts.passed, 2);
    assert.equal(snap.counts.failed, 1);
    assert.equal(snap.counts.skipped, 1);
    assert.equal(snap.completedSuites[0]?.name, 'outer suite > nested pass');
    assert.equal(snap.completedSuites[0]?.durationMs, 12);
    assert.equal(snap.completedSuites[1]?.name, 'outer suite > nested fail');
    assert.equal(snap.completedSuites[1]?.durationMs, 4);
    assert.equal(snap.completedSuites[2]?.name, 'outer suite > inner suite > deep pass');
    assert.equal(snap.completedSuites[2]?.durationMs, 4);
    assert.equal(snap.recentFailures.length, 1);
    assert.equal(snap.recentFailures[0]?.message, 'AssertionError [ERR_ASSERTION]: Expected score to equal 100');
    assert.match(snap.recentFailures[0]?.stack ?? '', /scripts\/grading\.test\.mjs:43:10/);
    assert.equal(snap.recentFailures[0]?.filePath, 'scripts/grading.test.mjs');
  });
});

describe('parseGoTestJsonLine & parsePytestLine', () => {
  it('parses go test -json run, output, pass, fail, and skip events', () => {
    const ctx = { runId: 'go-1', project: 'engine' };
    const runEv = parseGoTestJsonLine(
      JSON.stringify({ Time: '2026-12-11T10:00:00Z', Action: 'run', Package: 'example.com/calc', Test: 'TestAdd' }),
      ctx,
    );
    assert.equal(runEv.length, 1);
    assert.equal(runEv[0]?.type, 'suite_started');

    const outEv = parseGoTestJsonLine(
      JSON.stringify({ Action: 'output', Package: 'example.com/calc', Test: 'TestAdd', Output: '    calc_test.go:12: got 5\n' }),
      ctx,
    );
    assert.equal(outEv[0]?.type, 'log_chunk');

    const failEv = parseGoTestJsonLine(
      JSON.stringify({ Action: 'fail', Package: 'example.com/calc', Test: 'TestAdd', Elapsed: 0.25 }),
      ctx,
    );
    assert.equal(failEv.length, 2);
    assert.equal(failEv[0]?.type, 'suite_failed');
    assert.equal(failEv[1]?.type, 'suite_finished');
    if (failEv[0]?.type === 'suite_failed') {
      assert.equal(failEv[0].rerunCommand, 'go test example.com/calc -run ^TestAdd$');
    }

    const skipEv = parseGoTestJsonLine(
      JSON.stringify({ Action: 'skip', Package: 'example.com/calc', Test: 'TestSlow', Elapsed: 0.01 }),
      ctx,
    );
    assert.equal(skipEv[0]?.type, 'suite_finished');
    if (skipEv[0]?.type === 'suite_finished') {
      assert.equal(skipEv[0].status, 'skipped');
    }

    assert.deepEqual(parseGoTestJsonLine('not json at all', ctx), []);
  });

  it('parses verbose pytest progress lines and collected count', () => {
    const ctx = { runId: 'py-1', project: 'ml-worker' };
    const plan = parsePytestLine('collected 14 items', ctx);
    assert.equal(plan[0]?.type, 'plan_ready');
    if (plan[0]?.type === 'plan_ready') {
      assert.equal(plan[0].total, 14);
    }

    const pass = parsePytestLine('tests/test_math.py::test_sum PASSED [ 50%]', ctx);
    assert.equal(pass.length, 1);
    assert.equal(pass[0]?.type, 'suite_finished');

    const fail = parsePytestLine('tests/test_math.py::TestMatrix::test_inv FAILED [100%]', ctx);
    assert.equal(fail.length, 2);
    assert.equal(fail[0]?.type, 'suite_failed');
    if (fail[0]?.type === 'suite_failed') {
      assert.equal(fail[0].filePath, 'tests/test_math.py');
      assert.equal(fail[0].rerunCommand, 'pytest tests/test_math.py::TestMatrix::test_inv');
    }
  });
});

describe('ingestReportFile', () => {
  it('auto-detects JUnit XML and pushes normalized events to daemon', async () => {
    const daemon = await startMockDaemon();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'testdometer-ingest-'));
    try {
      const xmlPath = path.join(tmpDir, 'junit-report.xml');
      await writeFile(
        xmlPath,
        '<testsuite name="api" tests="1" time="0.25"><testcase classname="Api" name="health" time="0.25"/></testsuite>',
        'utf8',
      );

      const res = await ingestReportFile(xmlPath, 'auto', {
        daemonUrl: daemon.url,
        project: 'ingested-app',
        runId: 'ingest-run-1',
      });

      assert.equal(res.ok, true);
      assert.equal(res.format, 'junit');
      assert.ok(res.eventCount >= 4);
      const snap = daemon.snapshots.get('ingest-run-1');
      assert.ok(snap);
      assert.equal(snap.phase, 'passed');
      assert.equal(snap.counts.passed, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
      await daemon.close();
    }
  });
});
