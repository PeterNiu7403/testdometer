import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  parsePrefixedEventLine,
  parseTestEvent,
  type CompletedSuiteStatus,
  type RunCounts,
  type TestEvent,
} from '@testdometer/protocol';
import {
  TestdometerClient,
  defaultProjectName,
  detectGitContext,
  generateRunId,
  getHostName,
  stripAnsi,
  type TestdometerClientOptions,
} from './client.js';

export interface ParseOptions {
  runId?: string;
  project?: string;
  source?: string;
  framework?: string;
  host?: string;
  at?: string;
  branch?: string;
  gitSha?: string;
  candidatePath?: string;
}

export interface StreamParseOptions {
  runId?: string;
  project?: string;
  source?: string;
  framework?: string;
  lane?: string;
  at?: string;
}

export type IngestFormat = 'auto' | 'junit' | 'tap' | 'go-json' | 'pytest' | 'jsonl';

export interface IngestOptions extends TestdometerClientOptions, ParseOptions {
  client?: TestdometerClient;
}

export interface IngestResult {
  ok: boolean;
  format: Exclude<IngestFormat, 'auto'>;
  runId: string;
  project: string;
  eventCount: number;
  events: TestEvent[];
}

interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

export function unescapeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) ? String.fromCodePoint(code) : full;
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : full;
        }
        return full;
      }
    }
  });
}

function parseXmlAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(rawAttrs)) !== null) {
    const key = match[1];
    const rawVal = match[2] ?? match[3] ?? '';
    if (key) {
      attrs[key] = unescapeXml(rawVal);
    }
  }
  return attrs;
}

function parseXmlDocument(xml: string): XmlNode[] {
  const roots: XmlNode[] = [];
  const stack: XmlNode[] = [];
  let pos = 0;
  const len = xml.length;

  const appendText = (chunk: string): void => {
    const current = stack[stack.length - 1];
    if (current) {
      current.text += chunk;
    }
  };

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1) {
      appendText(unescapeXml(xml.slice(pos)));
      break;
    }
    if (lt > pos) {
      appendText(unescapeXml(xml.slice(pos, lt)));
    }

    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end === -1) {
        appendText(xml.slice(lt + 9));
        break;
      }
      appendText(xml.slice(lt + 9, end));
      pos = end + 3;
      continue;
    }

    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end === -1) {
        break;
      }
      pos = end + 3;
      continue;
    }

    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end === -1) {
        break;
      }
      pos = end + 2;
      continue;
    }

    if (xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2);
      if (end === -1) {
        break;
      }
      pos = end + 1;
      continue;
    }

    // Find closing '>' outside quoted attribute values.
    let gt = lt + 1;
    let quote: '"' | "'" | null = null;
    while (gt < len) {
      const ch = xml[gt];
      if (quote) {
        if (ch === quote) {
          quote = null;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      gt += 1;
    }
    if (gt >= len) {
      break;
    }

    const inner = xml.slice(lt + 1, gt).trim();
    pos = gt + 1;

    if (!inner) {
      continue;
    }

    if (inner.startsWith('/')) {
      const closeTag = inner.slice(1).trim();
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.tag === closeTag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const selfClosing = inner.endsWith('/');
    const content = selfClosing ? inner.slice(0, -1).trim() : inner;
    const tagMatch = /^([A-Za-z_][\w:.-]*)(?:\s+([\s\S]*))?$/.exec(content);
    if (!tagMatch || !tagMatch[1]) {
      continue;
    }

    const node: XmlNode = {
      tag: tagMatch[1],
      attrs: tagMatch[2] ? parseXmlAttributes(tagMatch[2]) : {},
      children: [],
      text: '',
    };

    const parent = stack[stack.length - 1];
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }

    if (!selfClosing) {
      stack.push(node);
    }
  }

  return roots;
}

function collectJUnitSuites(nodes: XmlNode[], out: XmlNode[] = []): XmlNode[] {
  for (const node of nodes) {
    const lower = node.tag.toLowerCase();
    if (lower === 'testsuite') {
      const nestedSuites = node.children.filter((c) => c.tag.toLowerCase() === 'testsuite');
      const hasDirectCases = node.children.some((c) => c.tag.toLowerCase() === 'testcase');
      if (hasDirectCases || nestedSuites.length === 0) {
        out.push(node);
      }
      if (nestedSuites.length > 0) {
        collectJUnitSuites(nestedSuites, out);
      }
    } else if (lower === 'testsuites') {
      collectJUnitSuites(node.children, out);
    }
  }
  return out;
}

function parseSecondsToMs(raw?: string): number {
  if (!raw) {
    return 0;
  }
  const normalized = raw.replace(/,/g, '').trim();
  const parsed = Number.parseFloat(normalized);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return Math.round(parsed * 1000);
}

/**
 * Parses JUnit XML (<testsuites> or <testsuite>) into canonical Testdometer TestEvent[].
 */
export function parseJUnitXml(xml: string, options: ParseOptions = {}): TestEvent[] {
  const at = options.at ?? new Date().toISOString();
  const runId = options.runId ?? generateRunId('junit');
  const project = options.project ?? defaultProjectName();
  const source = options.source ?? 'parser:junit';
  const framework = options.framework ?? 'junit';
  const host = options.host ?? getHostName();

  const roots = parseXmlDocument(xml);
  let suites = collectJUnitSuites(roots);
  if (suites.length === 0) {
    const orphanCases = roots.filter((node) => node.tag.toLowerCase() === 'testcase');
    if (orphanCases.length > 0) {
      suites = [{ tag: 'testsuite', attrs: { name: project }, children: orphanCases, text: '' }];
    }
  }

  const events: TestEvent[] = [];
  const base = { at, runId, project, source, framework };

  events.push({
    ...base,
    type: 'run_started',
    phase: 'running',
    detail: `Imported JUnit report (${suites.length} suite${suites.length === 1 ? '' : 's'})`,
    host,
    branch: options.branch,
    gitSha: options.gitSha,
    candidatePath: options.candidatePath,
  });

  const laneNames = suites.map(
    (suite, index) => suite.attrs['package']?.trim() || suite.attrs['name']?.trim() || `suite-${index + 1}`,
  );
  events.push({
    ...base,
    type: 'plan_ready',
    total: suites.length,
    lanes: [...new Set(laneNames)],
  });

  let totalPassedSuites = 0;
  let totalFailedSuites = 0;
  let totalSkippedSuites = 0;
  let totalElapsedMs = 0;
  let hasFirstFailure = false;

  for (let i = 0; i < suites.length; i++) {
    const suite = suites[i]!;
    const suiteName = suite.attrs['name']?.trim() || suite.attrs['package']?.trim() || `suite-${i + 1}`;
    const suiteId = suite.attrs['id']?.trim() ? `${suiteName}#${suite.attrs['id']!.trim()}` : suiteName;
    const lane = suite.attrs['package']?.trim() || 'junit';
    const suiteFile = suite.attrs['file']?.trim();

    events.push({
      ...base,
      type: 'suite_started',
      suiteId,
      suiteName,
      lane,
    });

    const cases = suite.children.filter((c) => c.tag.toLowerCase() === 'testcase');
    const systemOutNode = suite.children.find((c) => c.tag.toLowerCase() === 'system-out');
    const systemErrNode = suite.children.find((c) => c.tag.toLowerCase() === 'system-err');
    const suiteLogTail: string[] = [];
    if (systemOutNode?.text.trim()) {
      suiteLogTail.push(...systemOutNode.text.trim().split(/\r?\n/).slice(-10));
    }
    if (systemErrNode?.text.trim()) {
      suiteLogTail.push(...systemErrNode.text.trim().split(/\r?\n/).slice(-10));
    }

    let casePassed = 0;
    let caseFailed = 0;
    let caseSkipped = 0;
    let caseDurationSumMs = 0;
    let firstFailureReason: string | undefined;

    for (const tc of cases) {
      caseDurationSumMs += parseSecondsToMs(tc.attrs['time']);
      const tcName = tc.attrs['name']?.trim() || 'unnamed';
      const className = tc.attrs['classname']?.trim();
      const fullTestName = className ? `${className} :: ${tcName}` : tcName;
      const filePath = tc.attrs['file']?.trim() || suiteFile;

      const failureNode = tc.children.find(
        (c) => c.tag.toLowerCase() === 'failure' || c.tag.toLowerCase() === 'error',
      );
      const skippedNode = tc.children.find((c) => c.tag.toLowerCase() === 'skipped');

      if (failureNode) {
        caseFailed += 1;
        const body = failureNode.text.trim();
        const message =
          failureNode.attrs['message']?.trim() ||
          body.split(/\r?\n/)[0]?.trim() ||
          failureNode.attrs['type']?.trim() ||
          `${fullTestName} failed`;
        firstFailureReason ??= message;
        const isFirstFailure = !hasFirstFailure;
        hasFirstFailure = true;

        const tcOut = tc.children.find((c) => c.tag.toLowerCase() === 'system-out')?.text.trim();
        const tcErr = tc.children.find((c) => c.tag.toLowerCase() === 'system-err')?.text.trim();
        const logTail = [
          ...(tcOut ? tcOut.split(/\r?\n/).slice(-8) : []),
          ...(tcErr ? tcErr.split(/\r?\n/).slice(-8) : []),
          ...suiteLogTail,
        ].slice(-15);

        events.push({
          ...base,
          type: 'suite_failed',
          suiteId,
          suiteName,
          testName: fullTestName,
          lane,
          status: failureNode.tag.toLowerCase() === 'error' ? 'ERROR' : 'FAIL',
          isFirstFailure,
          message,
          stack: body || undefined,
          logTail: logTail.length > 0 ? logTail : undefined,
          filePath,
        });
      } else if (skippedNode) {
        caseSkipped += 1;
      } else {
        casePassed += 1;
      }
    }

    // Fall back to attribute counts if suite had summary attributes without <testcase> nodes.
    const attrFailures =
      (Number.parseInt(suite.attrs['failures'] ?? '0', 10) || 0) +
      (Number.parseInt(suite.attrs['errors'] ?? '0', 10) || 0);
    const attrSkipped = Number.parseInt(suite.attrs['skipped'] ?? '0', 10) || 0;
    const attrTests = Number.parseInt(suite.attrs['tests'] ?? '0', 10) || 0;

    if (cases.length === 0 && attrTests > 0) {
      caseFailed = attrFailures;
      caseSkipped = attrSkipped;
      casePassed = Math.max(0, attrTests - attrFailures - attrSkipped);
      if (caseFailed > 0) {
        const isFirstFailure = !hasFirstFailure;
        hasFirstFailure = true;
        firstFailureReason = `${suiteName} reported ${caseFailed} failure(s)`;
        events.push({
          ...base,
          type: 'suite_failed',
          suiteId,
          suiteName,
          lane,
          status: 'FAIL',
          isFirstFailure,
          message: firstFailureReason,
          logTail: suiteLogTail.length > 0 ? suiteLogTail : undefined,
          filePath: suiteFile,
        });
      }
    }

    const durationMs =
      suite.attrs['time'] !== undefined ? parseSecondsToMs(suite.attrs['time']) : caseDurationSumMs;
    totalElapsedMs += durationMs;

    const suiteStatus: CompletedSuiteStatus =
      caseFailed > 0
        ? 'failed'
        : casePassed === 0 && caseSkipped > 0
          ? 'skipped'
          : 'passed';

    if (suiteStatus === 'failed') {
      totalFailedSuites += 1;
    } else if (suiteStatus === 'skipped') {
      totalSkippedSuites += 1;
    } else {
      totalPassedSuites += 1;
    }

    events.push({
      ...base,
      type: 'suite_finished',
      suiteId,
      suiteName,
      lane,
      status: suiteStatus,
      durationMs,
      reason: suiteStatus === 'failed' ? firstFailureReason : undefined,
      counts: {
        total: casePassed + caseFailed + caseSkipped,
        completed: casePassed + caseFailed + caseSkipped,
        passed: casePassed,
        failed: caseFailed,
        skipped: caseSkipped,
      },
      logTail: suiteLogTail.length > 0 ? suiteLogTail : undefined,
      filePath: suiteFile,
    });
  }

  const exitStatus = totalFailedSuites > 0 ? 1 : 0;
  const counts: Partial<RunCounts> = {
    total: suites.length,
    completed: totalPassedSuites + totalFailedSuites + totalSkippedSuites,
    passed: totalPassedSuites,
    failed: totalFailedSuites,
    skipped: totalSkippedSuites,
    stalled: 0,
    running: 0,
  };

  events.push({
    ...base,
    type: 'run_finished',
    exitStatus,
    phase: exitStatus === 0 ? 'passed' : 'failed',
    detail:
      exitStatus === 0
        ? `JUnit passed (${totalPassedSuites}/${suites.length} suites)`
        : `JUnit failed (${totalFailedSuites}/${suites.length} suites failed)`,
    elapsedMs: totalElapsedMs,
    counts,
  });

  return events;
}

interface TapYamlBlock {
  message?: string;
  error?: string;
  stack?: string;
  severity?: string;
  at?: string;
  durationMs?: number;
  location?: string;
  testType?: string;
  failureType?: string;
  rawLines: string[];
}

interface TapYamlParseState {
  block: TapYamlBlock;
  blockIndent: number;
  inMultilineKey: 'stack' | 'message' | 'error' | null;
  multilineKeyIndent: number;
}

function unquoteYamlValue(val: string): string {
  if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
    return val.slice(1, -1);
  }
  return val;
}

function extractFilePathFromLocation(location?: string): string | undefined {
  if (!location) {
    return undefined;
  }
  const trimmed = location.trim().replace(/^file:\/\//, '');
  if (!trimmed) {
    return undefined;
  }
  const stripped = trimmed.replace(/:\d+(?::\d+)?$/, '');
  return stripped || trimmed;
}

function feedTapYamlLine(state: TapYamlParseState, line: string): void {
  const rawLine = line.trimEnd();
  state.block.rawLines.push(rawLine);

  const indent = line.length - line.trimStart().length;
  const trimmed = line.trim();

  if (state.inMultilineKey) {
    if (!trimmed || indent > state.multilineKeyIndent) {
      const content = trimmed;
      const key = state.inMultilineKey;
      const prev = state.block[key];
      state.block[key] = prev !== undefined ? `${prev}\n${content}` : content;
      return;
    }
    state.inMultilineKey = null;
  }

  const kv = /^(\s+)([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
  if (kv && kv[1] && kv[2]) {
    const keyIndent = kv[1].length;
    const key = kv[2].toLowerCase();
    const val = (kv[3] ?? '').trim();
    if (val === '|' || val === '|-' || val === '|+' || val === '>' || val === '>-') {
      if (key === 'stack' || key === 'message' || key === 'error') {
        state.inMultilineKey = key;
        state.multilineKeyIndent = keyIndent;
      }
      return;
    }
    const unquoted = unquoteYamlValue(val);
    if (key === 'message') state.block.message = unquoted;
    else if (key === 'error') state.block.error = unquoted;
    else if (key === 'stack') state.block.stack = unquoted;
    else if (key === 'severity') state.block.severity = unquoted;
    else if (key === 'at') state.block.at = unquoted;
    else if (key === 'location') state.block.location = unquoted;
    else if (key === 'type') state.block.testType = unquoted;
    else if (key === 'failuretype') state.block.failureType = unquoted;
    else if (key === 'duration_ms' || key === 'durationms') {
      const parsed = Number.parseFloat(unquoted);
      if (Number.isFinite(parsed) && parsed >= 0) {
        state.block.durationMs = parsed;
      }
    }
  }
}

function finalizeTapYamlBlock(block: TapYamlBlock): TapYamlBlock {
  if (block.message) {
    block.message = block.message.trim();
  }
  if (block.error) {
    block.error = block.error.trim();
  }
  if (block.stack) {
    block.stack = block.stack.trim();
  }
  return block;
}

function parseYamlDiagnostic(lines: string[], startIndex: number): { block: TapYamlBlock; nextIndex: number } {
  const startLine = lines[startIndex] ?? '';
  const blockIndent = startLine.length - startLine.trimStart().length;
  const state: TapYamlParseState = {
    block: { rawLines: [] },
    blockIndent,
    inMultilineKey: null,
    multilineKeyIndent: blockIndent,
  };
  let idx = startIndex + 1;

  while (idx < lines.length) {
    const line = lines[idx]!;
    if (/^\s+\.\.\.\s*$/.test(line)) {
      idx += 1;
      break;
    }
    feedTapYamlLine(state, line);
    idx += 1;
  }

  return { block: finalizeTapYamlBlock(state.block), nextIndex: idx };
}

const TAP_SUMMARY_COMMENT_RE =
  /^#\s*(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\d+(?:\.\d+)?)\s*$/i;
const TAP_POINT_STRICT_RE = /^(not ok|ok)(?:\s+(\d+)(?:\s+-\s+|\s+|$)|\s+-\s+)(.*)$/;
const TAP_POINT_BARE_RE = /^(not ok|ok)\s*$/;
const TAP_PLAN_LINE_RE = /^1\.\.(\d+)(?:\s*#\s*(.*))?$/;

interface PendingTapPoint {
  suiteId: string;
  suiteName: string;
  lane: string;
  indent: number;
  isOk: boolean;
  directiveType?: 'SKIP' | 'TODO';
  directiveReason?: string;
  status: CompletedSuiteStatus;
  yamlState?: TapYamlParseState;
  yaml?: TapYamlBlock;
  inYaml: boolean;
  comments: string[];
  base: { at: string; runId: string; project: string; source: string; framework: string };
}

export interface StreamLineParseResult {
  matched: boolean;
  events: TestEvent[];
}

/**
 * Stateful streaming parser for TAP v13 / v14 (including Node.js `--test-reporter=tap`)
 * that attaches YAMLish diagnostic blocks (`duration_ms`, `error`, `message`, `stack`, `location`)
 * to their corresponding test point and suppresses duplicate nested suite rollups.
 */
export class TapStreamParser {
  private seqIndex = 0;
  private emittedCount = 0;
  private lastPlanTotal = 0;
  private seenTap = false;
  private hasFirstFailure = false;
  private usedSuiteIds = new Set<string>();
  private activeChildIndents = new Set<number>();
  private pending: PendingTapPoint | null = null;

  hasSeenTap(): boolean {
    return this.seenTap;
  }

  isInYamlBlock(): boolean {
    return Boolean(this.pending?.inYaml);
  }

  private allocateSuiteId(num: string): string {
    const candidate = `tap-${num}`;
    if (!this.usedSuiteIds.has(candidate)) {
      this.usedSuiteIds.add(candidate);
      return candidate;
    }
    const unique = `tap-${num}-${this.seqIndex}`;
    this.usedSuiteIds.add(unique);
    return unique;
  }

  private finalizePending(): TestEvent[] {
    const p = this.pending;
    if (!p) {
      return [];
    }
    this.pending = null;
    const yaml = p.yaml ?? (p.yamlState ? finalizeTapYamlBlock(p.yamlState.block) : undefined);

    let hadDeeperChildren = false;
    for (const childIndent of this.activeChildIndents) {
      if (childIndent > p.indent) {
        hadDeeperChildren = true;
        break;
      }
    }

    // Clear deeper child indents now that we're back at p.indent.
    for (const childIndent of [...this.activeChildIndents]) {
      if (childIndent > p.indent) {
        this.activeChildIndents.delete(childIndent);
      }
    }

    // Node TAP emits parent suite summary points (`type: 'suite'` or `failureType: 'subtestsFailed'`)
    // after already emitting all nested leaf tests. Skip those rollups so counts stay exact.
    if (
      hadDeeperChildren &&
      (yaml?.testType === 'suite' || yaml?.failureType === 'subtestsFailed')
    ) {
      return [];
    }

    this.activeChildIndents.add(p.indent);
    this.emittedCount += 1;

    const durationMs =
      yaml?.durationMs !== undefined && Number.isFinite(yaml.durationMs)
        ? Math.max(0, Math.round(yaml.durationMs))
        : 0;
    const filePath = extractFilePathFromLocation(yaml?.location);
    const errorMessage = yaml?.message || yaml?.error || p.comments[0];
    const events: TestEvent[] = [];

    if (p.status === 'failed') {
      const isFirstFailure = !this.hasFirstFailure;
      this.hasFirstFailure = true;
      const logTail = [...p.comments, ...(yaml?.rawLines ?? [])].slice(-15);
      events.push({
        ...p.base,
        type: 'suite_failed',
        suiteId: p.suiteId,
        suiteName: p.suiteName,
        testName: p.suiteName,
        lane: p.lane,
        status: 'FAIL',
        isFirstFailure,
        message: errorMessage || `TAP assertion failed: ${p.suiteName}`,
        stack: yaml?.stack,
        filePath,
        logTail: logTail.length > 0 ? logTail : undefined,
      });
    }

    events.push({
      ...p.base,
      type: 'suite_finished',
      suiteId: p.suiteId,
      suiteName: p.suiteName,
      lane: p.lane,
      status: p.status,
      durationMs,
      filePath,
      reason:
        p.status === 'failed'
          ? errorMessage || 'TAP test failed'
          : p.directiveReason,
    });

    return events;
  }

  flush(): TestEvent[] {
    return this.finalizePending();
  }

  pushLine(line: string, options: StreamParseOptions = {}): StreamLineParseResult {
    const cleanRaw = stripAnsi(line);
    const indent = cleanRaw.length - cleanRaw.trimStart().length;
    const trimmed = cleanRaw.trim();

    const base = {
      at: options.at ?? new Date().toISOString(),
      runId: options.runId ?? 'tap',
      project: options.project ?? defaultProjectName(),
      source: options.source ?? 'parser:tap',
      framework: options.framework ?? 'tap',
    };
    const lane = options.lane ?? 'tap';

    if (this.pending?.inYaml && this.pending.yamlState) {
      if (/^\s+\.\.\.\s*$/.test(cleanRaw)) {
        this.pending.inYaml = false;
        this.pending.yaml = finalizeTapYamlBlock(this.pending.yamlState.block);
        return { matched: true, events: this.finalizePending() };
      }
      feedTapYamlLine(this.pending.yamlState, cleanRaw);
      return { matched: true, events: [] };
    }

    let flushedEvents: TestEvent[] = [];

    if (this.pending) {
      if (/^\s+---\s*$/.test(cleanRaw)) {
        this.pending.inYaml = true;
        this.pending.yamlState = {
          block: { rawLines: [] },
          blockIndent: indent,
          inMultilineKey: null,
          multilineKeyIndent: indent,
        };
        return { matched: true, events: [] };
      }
      if (
        trimmed.startsWith('#') &&
        !/^#\s*Subtest:/i.test(trimmed) &&
        !TAP_SUMMARY_COMMENT_RE.test(trimmed)
      ) {
        this.pending.comments.push(trimmed.slice(1).trim());
        return { matched: true, events: [] };
      }
      flushedEvents = this.finalizePending();
    }

    if (!trimmed) {
      return { matched: false, events: flushedEvents };
    }

    if (/^TAP version \d+/i.test(trimmed)) {
      this.seenTap = true;
      return { matched: true, events: flushedEvents };
    }

    const bailMatch = /^Bail out!(?:\s*(.*))?$/i.exec(trimmed);
    if (bailMatch) {
      this.seenTap = true;
      const reason = bailMatch[1]?.trim() || 'TAP Bail out';
      return {
        matched: true,
        events: [
          ...flushedEvents,
          {
            ...base,
            type: 'run_aborted',
            reason,
            message: `TAP bailed out: ${reason}`,
            exitStatus: 1,
          },
        ],
      };
    }

    const planMatch = TAP_PLAN_LINE_RE.exec(trimmed);
    if (planMatch && planMatch[1]) {
      this.seenTap = true;
      if (indent === 0) {
        const planTotal = Number.parseInt(planMatch[1], 10);
        const total = Math.max(planTotal, this.emittedCount);
        this.lastPlanTotal = Math.max(this.lastPlanTotal, total);
        return {
          matched: true,
          events: [
            ...flushedEvents,
            {
              ...base,
              type: 'plan_ready',
              total,
              lanes: [lane],
            },
          ],
        };
      }
      return { matched: true, events: flushedEvents };
    }

    if (/^#\s*Subtest:/i.test(trimmed)) {
      this.seenTap = true;
      return { matched: true, events: flushedEvents };
    }

    const summaryMatch = TAP_SUMMARY_COMMENT_RE.exec(trimmed);
    if (this.seenTap && indent === 0 && summaryMatch && summaryMatch[1] && summaryMatch[2]) {
      const key = summaryMatch[1].toLowerCase();
      if (key === 'tests') {
        const total = Math.max(Number.parseInt(summaryMatch[2], 10), this.emittedCount);
        if (total > this.lastPlanTotal) {
          this.lastPlanTotal = total;
          return {
            matched: true,
            events: [
              ...flushedEvents,
              {
                ...base,
                type: 'plan_ready',
                total,
                lanes: [lane],
              },
            ],
          };
        }
      }
      return { matched: true, events: flushedEvents };
    }

    let pointMatch = TAP_POINT_STRICT_RE.exec(trimmed);
    if (!pointMatch && this.seenTap) {
      const bare = TAP_POINT_BARE_RE.exec(trimmed);
      if (bare && bare[1]) {
        pointMatch = [bare[0], bare[1], undefined as unknown as string, ''] as unknown as RegExpExecArray;
      }
    }

    if (pointMatch && pointMatch[1]) {
      this.seenTap = true;
      this.seqIndex += 1;
      const isOk = pointMatch[1] === 'ok';
      const num = pointMatch[2] ?? String(this.seqIndex);
      let rest = (pointMatch[3] ?? '').trim();
      if (rest.startsWith('- ')) {
        rest = rest.slice(2).trim();
      }

      let directiveType: 'SKIP' | 'TODO' | undefined;
      let directiveReason: string | undefined;
      const directiveMatch = /\s*#\s*(SKIP|TODO)(?:\s+(.*))?$/i.exec(rest);
      if (directiveMatch && directiveMatch[1]) {
        directiveType = directiveMatch[1].toUpperCase() as 'SKIP' | 'TODO';
        directiveReason = directiveMatch[2]?.trim();
        rest = rest.slice(0, directiveMatch.index).trim();
      }

      const suiteId = this.allocateSuiteId(num);
      const suiteName = rest || `Test #${num}`;
      const status: CompletedSuiteStatus =
        directiveType === 'SKIP' || directiveType === 'TODO'
          ? 'skipped'
          : isOk
            ? 'passed'
            : 'failed';

      this.pending = {
        suiteId,
        suiteName,
        lane,
        indent,
        isOk,
        directiveType,
        directiveReason,
        status,
        inYaml: false,
        comments: [],
        base,
      };
      return { matched: true, events: flushedEvents };
    }

    return { matched: false, events: flushedEvents };
  }
}

/**
 * Parses TAP v13 / v14 stream text into canonical Testdometer TestEvent[].
 */
export function parseTapStream(tapText: string, options: ParseOptions = {}): TestEvent[] {
  const at = options.at ?? new Date().toISOString();
  const runId = options.runId ?? generateRunId('tap');
  const project = options.project ?? defaultProjectName();
  const source = options.source ?? 'parser:tap';
  const framework = options.framework ?? 'tap';
  const host = options.host ?? getHostName();
  const base = { at, runId, project, source, framework };

  const rawLines = stripAnsi(tapText).split(/\r?\n/);
  const events: TestEvent[] = [];

  events.push({
    ...base,
    type: 'run_started',
    phase: 'running',
    detail: 'Imported TAP test stream',
    host,
    branch: options.branch,
    gitSha: options.gitSha,
    candidatePath: options.candidatePath,
  });

  let plannedTotal: number | undefined;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let totalElapsedMs = 0;
  let seqIndex = 0;
  let hasFirstFailure = false;
  let bailOutReason: string | undefined;
  const diagnostics: string[] = [];
  const usedSuiteIds = new Set<string>();
  const activeChildIndents = new Set<number>();

  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i]!;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (!trimmed || /^TAP version \d+/i.test(trimmed)) {
      i += 1;
      continue;
    }

    const bailMatch = /^Bail out!(?:\s*(.*))?$/i.exec(trimmed);
    if (bailMatch) {
      bailOutReason = bailMatch[1]?.trim() || 'TAP Bail out';
      i += 1;
      break;
    }

    const planMatch = TAP_PLAN_LINE_RE.exec(trimmed);
    if (planMatch && planMatch[1]) {
      if (indent === 0) {
        const planNum = Number.parseInt(planMatch[1], 10);
        const completedSoFar = passed + failed + skipped;
        plannedTotal = Math.max(planNum, completedSoFar);
        events.push({
          ...base,
          type: 'plan_ready',
          total: plannedTotal,
          lanes: ['tap'],
        });
      }
      i += 1;
      continue;
    }

    if (trimmed.startsWith('#')) {
      diagnostics.push(trimmed.slice(1).trim());
      i += 1;
      continue;
    }

    const pointMatch = /^(not ok|ok)(?:\s+(\d+))?(?:\s+-\s+|\s+)?(.*)$/.exec(trimmed);
    if (pointMatch && pointMatch[1]) {
      seqIndex += 1;
      const isOk = pointMatch[1] === 'ok';
      const num = pointMatch[2] ?? String(seqIndex);
      let rest = (pointMatch[3] ?? '').trim();
      if (rest.startsWith('- ')) {
        rest = rest.slice(2).trim();
      }

      let directiveType: 'SKIP' | 'TODO' | undefined;
      let directiveReason: string | undefined;
      const directiveMatch = /\s*#\s*(SKIP|TODO)(?:\s+(.*))?$/i.exec(rest);
      if (directiveMatch && directiveMatch[1]) {
        directiveType = directiveMatch[1].toUpperCase() as 'SKIP' | 'TODO';
        directiveReason = directiveMatch[2]?.trim();
        rest = rest.slice(0, directiveMatch.index).trim();
      }

      const candidateId = `tap-${num}`;
      const suiteId = usedSuiteIds.has(candidateId) ? `tap-${num}-${seqIndex}` : candidateId;
      const suiteName = rest || `Test #${num}`;

      // Look ahead for YAMLish diagnostic block or comment lines belonging to this test point.
      let yamlBlock: TapYamlBlock | undefined;
      const pointComments: string[] = [];
      let nextIdx = i + 1;
      while (nextIdx < rawLines.length) {
        const peek = rawLines[nextIdx]!;
        const peekTrimmed = peek.trim();
        if (/^\s+---\s*$/.test(peek)) {
          const parsedYaml = parseYamlDiagnostic(rawLines, nextIdx);
          yamlBlock = parsedYaml.block;
          nextIdx = parsedYaml.nextIndex;
          continue;
        }
        if (
          /^\s*#/.test(peek) &&
          !/^#\s*Subtest:/i.test(peekTrimmed) &&
          !TAP_SUMMARY_COMMENT_RE.test(peekTrimmed)
        ) {
          pointComments.push(peekTrimmed.slice(1).trim());
          nextIdx += 1;
          continue;
        }
        break;
      }
      i = nextIdx;

      let hadDeeperChildren = false;
      for (const childIndent of activeChildIndents) {
        if (childIndent > indent) {
          hadDeeperChildren = true;
          break;
        }
      }
      for (const childIndent of [...activeChildIndents]) {
        if (childIndent > indent) {
          activeChildIndents.delete(childIndent);
        }
      }
      if (
        hadDeeperChildren &&
        (yamlBlock?.testType === 'suite' || yamlBlock?.failureType === 'subtestsFailed')
      ) {
        continue;
      }
      activeChildIndents.add(indent);
      usedSuiteIds.add(suiteId);

      const durationMs =
        yamlBlock?.durationMs !== undefined && Number.isFinite(yamlBlock.durationMs)
          ? Math.max(0, Math.round(yamlBlock.durationMs))
          : 0;
      totalElapsedMs += durationMs;
      const filePath = extractFilePathFromLocation(yamlBlock?.location);
      const errorMessage = yamlBlock?.message || yamlBlock?.error || pointComments[0];

      events.push({
        ...base,
        type: 'suite_started',
        suiteId,
        suiteName,
        lane: 'tap',
      });

      let status: CompletedSuiteStatus;
      if (directiveType === 'SKIP' || directiveType === 'TODO') {
        status = 'skipped';
        skipped += 1;
      } else if (isOk) {
        status = 'passed';
        passed += 1;
      } else {
        status = 'failed';
        failed += 1;
      }

      if (status === 'failed') {
        const message = errorMessage || `TAP assertion failed: ${suiteName}`;
        const isFirstFailure = !hasFirstFailure;
        hasFirstFailure = true;
        const logTail = [
          ...pointComments,
          ...(yamlBlock?.rawLines ?? []),
        ].slice(-15);

        events.push({
          ...base,
          type: 'suite_failed',
          suiteId,
          suiteName,
          testName: suiteName,
          lane: 'tap',
          status: 'FAIL',
          isFirstFailure,
          message,
          stack: yamlBlock?.stack,
          filePath,
          logTail: logTail.length > 0 ? logTail : undefined,
        });
      }

      events.push({
        ...base,
        type: 'suite_finished',
        suiteId,
        suiteName,
        lane: 'tap',
        status,
        durationMs,
        filePath,
        reason:
          status === 'failed'
            ? errorMessage || 'TAP test failed'
            : directiveReason,
      });
      continue;
    }

    i += 1;
  }

  if (diagnostics.length > 0) {
    events.push({
      ...base,
      type: 'log_chunk',
      stream: 'stdout',
      lines: diagnostics,
      lane: 'tap',
    });
  }

  if (bailOutReason) {
    events.push({
      ...base,
      type: 'run_aborted',
      reason: bailOutReason,
      message: `TAP bailed out: ${bailOutReason}`,
      exitStatus: 1,
    });
    return events;
  }

  const completed = passed + failed + skipped;
  const total = Math.max(plannedTotal ?? 0, completed);
  const exitStatus = failed > 0 ? 1 : 0;

  events.push({
    ...base,
    type: 'run_finished',
    exitStatus,
    phase: exitStatus === 0 ? 'passed' : 'failed',
    detail: exitStatus === 0 ? `TAP passed (${passed}/${total})` : `TAP failed (${failed}/${total} failed)`,
    elapsedMs: totalElapsedMs > 0 ? totalElapsedMs : undefined,
    counts: {
      total,
      completed,
      passed,
      failed,
      skipped,
      stalled: 0,
      running: 0,
    },
  });

  return events;
}

interface NodeSpecSuiteFrame {
  name: string;
  indent: number;
  hadChildren: boolean;
}

interface NodeSpecFailedEntry {
  suiteId: string;
  suiteName: string;
  testName: string;
  lane: string;
  isFirstFailure: boolean;
  enriched: boolean;
}

interface NodeSpecActiveFailureDetail {
  entry?: NodeSpecFailedEntry;
  name: string;
  filePath?: string;
  lines: string[];
  base: { at: string; runId: string; project: string; source: string; framework: string };
  lane: string;
}

export interface NodeSpecSummary {
  tests?: number;
  suites?: number;
  pass?: number;
  fail?: number;
  cancelled?: number;
  skipped?: number;
  todo?: number;
  durationMs?: number;
}

export interface NodeSpecParserState {
  suiteStack: NodeSpecSuiteFrame[];
  usedSuiteIds: Set<string>;
  seqIndex: number;
  hasFirstFailure: boolean;
  inFailureDetails: boolean;
  pendingFailureFilePath?: string;
  activeFailureDetail?: NodeSpecActiveFailureDetail;
  failedTests: NodeSpecFailedEntry[];
  summary: NodeSpecSummary;
  seenNodeSpec: boolean;
}

export function createNodeSpecParserState(): NodeSpecParserState {
  return {
    suiteStack: [],
    usedSuiteIds: new Set<string>(),
    seqIndex: 0,
    hasFirstFailure: false,
    inFailureDetails: false,
    failedTests: [],
    summary: {},
    seenNodeSpec: false,
  };
}

const NODE_SPEC_SUITE_HEADER_RE = /^[▶▸]\s+(.+)$/;
const NODE_SPEC_FAILING_HEADER_RE = /^[✖×x]\s+failing tests:\s*$/i;
const NODE_SPEC_TEST_AT_RE = /^test at\s+(.+?)(?::(\d+)(?::(\d+))?)?\s*$/;
const NODE_SPEC_SUMMARY_RE =
  /^ℹ\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\d+(?:\.\d+)?)\s*$/i;
const NODE_SPEC_TEST_WITH_DURATION_RE =
  /^([✔✓✖×﹣−⊘○-])\s+(.+?)\s+\((\d+(?:\.\d+)?)\s*(ms|s)\)(?:\s+#\s*(.*))?$/;
const NODE_SPEC_TEST_WITH_DIRECTIVE_RE =
  /^([✔✓✖×﹣−⊘○-])\s+(.+?)\s+#\s*(SKIP|TODO)(?:\s+(.*))?$/i;
const NODE_SPEC_FAILURE_ITEM_RE =
  /^[✖×]\s+(.+?)(?:\s+\((\d+(?:\.\d+)?)\s*(ms|s)\))?(?:\s+#\s*(.*))?$/;

function parseNodeDurationMs(value: string, unit: string): number {
  const num = Number.parseFloat(value);
  if (!Number.isFinite(num) || num < 0) {
    return 0;
  }
  const ms = unit.toLowerCase() === 's' ? num * 1000 : num;
  return Math.max(0, Math.round(ms));
}

function flushActiveNodeFailureDetail(state: NodeSpecParserState): TestEvent[] {
  const detail = state.activeFailureDetail;
  if (!detail) {
    return [];
  }
  state.activeFailureDetail = undefined;

  const trimmedLines = [...detail.lines];
  while (trimmedLines.length > 0 && !trimmedLines[0]!.trim()) {
    trimmedLines.shift();
  }
  while (trimmedLines.length > 0 && !trimmedLines[trimmedLines.length - 1]!.trim()) {
    trimmedLines.pop();
  }
  if (trimmedLines.length === 0 && !detail.filePath) {
    return [];
  }

  const message =
    trimmedLines.find((l) => l.trim().length > 0)?.trim() || `${detail.name} failed`;
  const stack = trimmedLines.length > 0 ? trimmedLines.join('\n') : undefined;
  const entry = detail.entry;
  if (entry) {
    entry.enriched = true;
  }

  return [
    {
      ...detail.base,
      type: 'suite_failed',
      suiteId: entry?.suiteId ?? detail.name,
      suiteName: entry?.suiteName ?? detail.name,
      testName: entry?.testName ?? detail.name,
      lane: entry?.lane ?? detail.lane,
      status: 'FAIL',
      isFirstFailure: entry?.isFirstFailure,
      message,
      stack,
      filePath: detail.filePath,
      logTail: trimmedLines.length > 0 ? trimmedLines.slice(-15) : undefined,
    },
  ];
}

/**
 * Flushes any buffered failure detail block accumulated by `parseNodeSpecLine` at end-of-stream.
 */
export function flushNodeSpecParser(state: NodeSpecParserState): TestEvent[] {
  return flushActiveNodeFailureDetail(state);
}

/**
 * Parses a single line of Node 20–26 native `node --test` spec reporter output into canonical TestEvent[].
 * Pass a shared `NodeSpecParserState` across lines to track nested `▶ suite` headers,
 * suppress closing suite-summary duplicates, and attach `✖ failing tests:` error/stack blocks.
 */
export function parseNodeSpecLine(
  line: string,
  options: StreamParseOptions = {},
  state?: NodeSpecParserState,
): TestEvent[] {
  const st = state ?? createNodeSpecParserState();
  const cleanRaw = stripAnsi(line);
  const indent = cleanRaw.length - cleanRaw.trimStart().length;
  const trimmed = cleanRaw.trim();

  const base = {
    at: options.at ?? new Date().toISOString(),
    runId: options.runId ?? 'node-test',
    project: options.project ?? defaultProjectName(),
    source: options.source ?? 'parser:node-spec',
    framework: options.framework ?? 'node:test',
  };
  const lane = options.lane ?? 'node:test';

  if (st.inFailureDetails) {
    if (!trimmed) {
      if (st.activeFailureDetail && st.activeFailureDetail.lines.length > 0) {
        st.activeFailureDetail.lines.push('');
      }
      return [];
    }

    const testAtMatch = NODE_SPEC_TEST_AT_RE.exec(trimmed);
    if (testAtMatch && testAtMatch[1]) {
      const flushed = flushActiveNodeFailureDetail(st);
      st.pendingFailureFilePath = extractFilePathFromLocation(testAtMatch[1]);
      return flushed;
    }

    if (indent === 0) {
      const failItemMatch = NODE_SPEC_FAILURE_ITEM_RE.exec(trimmed);
      if (failItemMatch && failItemMatch[1]) {
        const flushed = flushActiveNodeFailureDetail(st);
        const failName = failItemMatch[1].trim();
        const matchedEntry =
          st.failedTests.find((entry) => !entry.enriched && entry.testName === failName) ??
          st.failedTests.find((entry) => !entry.enriched && entry.suiteName.endsWith(failName));
        st.activeFailureDetail = {
          entry: matchedEntry,
          name: failName,
          filePath: st.pendingFailureFilePath,
          lines: [],
          base,
          lane,
        };
        st.pendingFailureFilePath = undefined;
        return flushed;
      }
    }

    if (st.activeFailureDetail) {
      st.activeFailureDetail.lines.push(cleanRaw.trimEnd());
    }
    return [];
  }

  if (!trimmed) {
    return [];
  }

  if (NODE_SPEC_FAILING_HEADER_RE.test(trimmed)) {
    st.seenNodeSpec = true;
    st.inFailureDetails = true;
    return [];
  }

  const summaryMatch = NODE_SPEC_SUMMARY_RE.exec(trimmed);
  if (summaryMatch && summaryMatch[1] && summaryMatch[2]) {
    st.seenNodeSpec = true;
    const key = summaryMatch[1].toLowerCase();
    const numVal = Number.parseFloat(summaryMatch[2]);
    const intVal = Math.max(0, Math.round(numVal));
    switch (key) {
      case 'tests':
        st.summary.tests = intVal;
        return [
          {
            ...base,
            type: 'plan_ready',
            total: intVal,
            lanes: [lane],
          },
        ];
      case 'suites':
        st.summary.suites = intVal;
        return [];
      case 'pass':
        st.summary.pass = intVal;
        return [];
      case 'fail':
        st.summary.fail = intVal;
        return [];
      case 'cancelled':
        st.summary.cancelled = intVal;
        return [];
      case 'skipped':
        st.summary.skipped = intVal;
        return [];
      case 'todo':
        st.summary.todo = intVal;
        return [];
      case 'duration_ms':
        st.summary.durationMs = numVal;
        return [];
    }
    return [];
  }

  const suiteMatch = NODE_SPEC_SUITE_HEADER_RE.exec(trimmed);
  if (suiteMatch && suiteMatch[1]) {
    st.seenNodeSpec = true;
    while (st.suiteStack.length > 0 && st.suiteStack[st.suiteStack.length - 1]!.indent >= indent) {
      st.suiteStack.pop();
    }
    if (st.suiteStack.length > 0) {
      st.suiteStack[st.suiteStack.length - 1]!.hadChildren = true;
    }
    st.suiteStack.push({
      name: suiteMatch[1].trim(),
      indent,
      hadChildren: false,
    });
    return [];
  }

  let symbol: string | undefined;
  let rawTestName: string | undefined;
  let durationMs = 0;
  let directive: string | undefined;

  const durMatch = NODE_SPEC_TEST_WITH_DURATION_RE.exec(trimmed);
  if (durMatch && durMatch[1] && durMatch[2] && durMatch[3] && durMatch[4]) {
    symbol = durMatch[1];
    rawTestName = durMatch[2].trim();
    durationMs = parseNodeDurationMs(durMatch[3], durMatch[4]);
    directive = durMatch[5]?.trim();
  } else {
    const dirMatch = NODE_SPEC_TEST_WITH_DIRECTIVE_RE.exec(trimmed);
    if (dirMatch && dirMatch[1] && dirMatch[2] && dirMatch[3]) {
      symbol = dirMatch[1];
      rawTestName = dirMatch[2].trim();
      directive = dirMatch[4]?.trim() ? `${dirMatch[3].toUpperCase()} ${dirMatch[4].trim()}` : dirMatch[3].toUpperCase();
    }
  }

  if (!symbol || !rawTestName) {
    return [];
  }

  st.seenNodeSpec = true;

  // Pop any deeper suite frames that have ended.
  while (st.suiteStack.length > 0 && st.suiteStack[st.suiteStack.length - 1]!.indent > indent) {
    st.suiteStack.pop();
  }

  // Check whether this line is the closing summary of an open `▶ suite` block.
  const topFrame = st.suiteStack[st.suiteStack.length - 1];
  if (topFrame && topFrame.indent === indent && topFrame.name === rawTestName) {
    st.suiteStack.pop();
    const isFailedSymbol = symbol === '✖' || symbol === '×';
    if (topFrame.hadChildren || !isFailedSymbol) {
      return [];
    }
    // Empty `▶ suite` that failed (e.g. before() hook failure): fall through and emit failure!
  } else if (topFrame) {
    topFrame.hadChildren = true;
  }

  const isSkipSymbol = symbol === '﹣' || symbol === '−' || symbol === '⊘' || symbol === '○' || symbol === '-';
  const isFailSymbol = symbol === '✖' || symbol === '×';
  const hasDirective = Boolean(directive && directive.length > 0);
  const isTodoOrSkipDirective = hasDirective && (/^(SKIP|TODO)\b/i.test(directive!) || !isFailSymbol);

  let status: CompletedSuiteStatus;
  if (isSkipSymbol || isTodoOrSkipDirective) {
    status = 'skipped';
  } else if (isFailSymbol) {
    status = 'failed';
  } else {
    status = 'passed';
  }

  const suitePrefix = st.suiteStack.map((frame) => frame.name);
  const fullName = suitePrefix.length > 0 ? [...suitePrefix, rawTestName].join(' > ') : rawTestName;
  st.seqIndex += 1;
  const suiteId = st.usedSuiteIds.has(fullName) ? `${fullName}#${st.seqIndex}` : fullName;
  st.usedSuiteIds.add(suiteId);

  const events: TestEvent[] = [];
  if (status === 'failed') {
    const isFirstFailure = !st.hasFirstFailure;
    st.hasFirstFailure = true;
    st.failedTests.push({
      suiteId,
      suiteName: fullName,
      testName: rawTestName,
      lane,
      isFirstFailure,
      enriched: false,
    });
    events.push({
      ...base,
      type: 'suite_failed',
      suiteId,
      suiteName: fullName,
      testName: rawTestName,
      lane,
      status: 'FAIL',
      isFirstFailure,
      message: `${fullName} failed`,
    });
  }

  events.push({
    ...base,
    type: 'suite_finished',
    suiteId,
    suiteName: fullName,
    lane,
    status,
    durationMs,
    reason:
      status === 'failed'
        ? `${fullName} failed`
        : status === 'skipped'
          ? directive || 'skipped'
          : undefined,
  });

  return events;
}

interface GoTestJsonRecord {
  Time?: string;
  Action?: string;
  Package?: string;
  Test?: string;
  Elapsed?: number;
  Output?: string;
}

/**
 * Parses a single NDJSON line emitted by `go test -json` into normalized TestEvent[].
 */
export function parseGoTestJsonLine(
  line: string,
  options: StreamParseOptions = {},
): TestEvent[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return [];
  }

  let parsed: GoTestJsonRecord;
  try {
    parsed = JSON.parse(trimmed) as GoTestJsonRecord;
  } catch {
    return [];
  }

  if (typeof parsed.Action !== 'string' || !parsed.Action) {
    return [];
  }

  const pkg = typeof parsed.Package === 'string' && parsed.Package ? parsed.Package : 'go';
  const testName = typeof parsed.Test === 'string' && parsed.Test ? parsed.Test : undefined;
  const suiteId = testName ? `${pkg}::${testName}` : pkg;
  const suiteName = testName ? `${pkg} :: ${testName}` : pkg;
  const at = typeof parsed.Time === 'string' && parsed.Time ? parsed.Time : (options.at ?? new Date().toISOString());
  const runId = options.runId ?? 'go-test';
  const project = options.project ?? defaultProjectName();
  const source = options.source ?? 'parser:go-json';
  const framework = options.framework ?? 'go';
  const base = { at, runId, project, source, framework };
  const durationMs =
    typeof parsed.Elapsed === 'number' && Number.isFinite(parsed.Elapsed)
      ? Math.max(0, Math.round(parsed.Elapsed * 1000))
      : undefined;
  const rerunCommand = testName ? `go test ${pkg} -run ^${testName}$` : `go test ${pkg}`;

  switch (parsed.Action) {
    case 'start':
    case 'run':
      return [
        {
          ...base,
          type: 'suite_started',
          suiteId,
          suiteName,
          lane: pkg,
        },
      ];

    case 'output': {
      const rawOutput = typeof parsed.Output === 'string' ? stripAnsi(parsed.Output).replace(/\r?\n$/, '') : '';
      if (!rawOutput.trim()) {
        return [];
      }
      return [
        {
          ...base,
          type: 'log_chunk',
          stream: 'stdout',
          lines: [rawOutput],
          suiteId,
          lane: pkg,
        },
      ];
    }

    case 'pass':
      return [
        {
          ...base,
          type: 'suite_finished',
          suiteId,
          suiteName,
          lane: pkg,
          status: 'passed',
          durationMs,
          rerunCommand,
        },
      ];

    case 'skip':
      return [
        {
          ...base,
          type: 'suite_finished',
          suiteId,
          suiteName,
          lane: pkg,
          status: 'skipped',
          durationMs,
          rerunCommand,
        },
      ];

    case 'fail':
      return [
        {
          ...base,
          type: 'suite_failed',
          suiteId,
          suiteName,
          testName,
          lane: pkg,
          status: 'FAIL',
          message: testName ? `Go test ${testName} failed in ${pkg}` : `Go package ${pkg} failed`,
          rerunCommand,
        },
        {
          ...base,
          type: 'suite_finished',
          suiteId,
          suiteName,
          lane: pkg,
          status: 'failed',
          durationMs,
          reason: testName ? `${testName} failed` : `${pkg} failed`,
          rerunCommand,
        },
      ];

    default:
      return [];
  }
}

const PYTEST_COLLECTED_RE = /^collected\s+(\d+)\s+items?/i;
const PYTEST_VERBOSE_RE =
  /^([^\s:]+\.py::[^\s]+)\s+(PASSED|FAILED|SKIPPED|ERROR|XFAIL|XPASS)(?:\s+\(([^)]*)\))?(?:\s+\[\s*\d+%\])?$/;
const PYTEST_SUMMARY_RE =
  /^(PASSED|FAILED|SKIPPED|ERROR|XFAIL|XPASS)\s+([^\s:]+\.py::[^\s]+)(?:\s+-\s+(.*))?$/;

/**
 * Parses a single verbose pytest stdout line (e.g. `tests/test_a.py::test_x PASSED`).
 */
export function parsePytestLine(
  line: string,
  options: StreamParseOptions = {},
): TestEvent[] {
  const clean = stripAnsi(line).trim();
  if (!clean) {
    return [];
  }

  const at = options.at ?? new Date().toISOString();
  const runId = options.runId ?? 'pytest';
  const project = options.project ?? defaultProjectName();
  const source = options.source ?? 'parser:pytest';
  const framework = options.framework ?? 'pytest';
  const base = { at, runId, project, source, framework };

  const collectedMatch = PYTEST_COLLECTED_RE.exec(clean);
  if (collectedMatch && collectedMatch[1]) {
    return [
      {
        ...base,
        type: 'plan_ready',
        total: Number.parseInt(collectedMatch[1], 10),
        lanes: ['pytest'],
      },
    ];
  }

  let nodeId: string | undefined;
  let rawStatus: string | undefined;
  let detail: string | undefined;

  const verboseMatch = PYTEST_VERBOSE_RE.exec(clean);
  if (verboseMatch && verboseMatch[1] && verboseMatch[2]) {
    nodeId = verboseMatch[1];
    rawStatus = verboseMatch[2];
    detail = verboseMatch[3]?.trim();
  } else {
    const summaryMatch = PYTEST_SUMMARY_RE.exec(clean);
    if (summaryMatch && summaryMatch[1] && summaryMatch[2]) {
      rawStatus = summaryMatch[1];
      nodeId = summaryMatch[2];
      detail = summaryMatch[3]?.trim();
    }
  }

  if (!nodeId || !rawStatus) {
    return [];
  }

  const sepIdx = nodeId.indexOf('::');
  const filePath = sepIdx > 0 ? nodeId.slice(0, sepIdx) : nodeId;
  const testName = sepIdx > 0 ? nodeId.slice(sepIdx + 2) : nodeId;
  const rerunCommand = `pytest ${nodeId}`;
  const lane = filePath;

  const status: CompletedSuiteStatus =
    rawStatus === 'FAILED' || rawStatus === 'ERROR'
      ? 'failed'
      : rawStatus === 'SKIPPED' || rawStatus === 'XFAIL'
        ? 'skipped'
        : 'passed';

  const events: TestEvent[] = [];
  if (status === 'failed') {
    events.push({
      ...base,
      type: 'suite_failed',
      suiteId: nodeId,
      suiteName: nodeId,
      testName,
      lane,
      status: rawStatus,
      message: detail || `${nodeId} ${rawStatus}`,
      filePath,
      rerunCommand,
    });
  }

  events.push({
    ...base,
    type: 'suite_finished',
    suiteId: nodeId,
    suiteName: nodeId,
    lane,
    status,
    reason: detail || (status === 'failed' ? `${nodeId} ${rawStatus}` : undefined),
    filePath,
    rerunCommand,
  });

  return events;
}

function detectFormat(filePath: string, content: string): Exclude<IngestFormat, 'auto'> {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.xml') {
    return 'junit';
  }
  if (ext === '.tap') {
    return 'tap';
  }

  const trimmed = content.trimStart();
  if (trimmed.startsWith('<') && (trimmed.includes('<testsuite') || trimmed.includes('<testcase'))) {
    return 'junit';
  }
  if (/^TAP version \d+/m.test(trimmed) || /^1\.\.\d+/m.test(trimmed)) {
    return 'tap';
  }
  if (ext === '.jsonl' || ext === '.ndjson' || trimmed.startsWith('{')) {
    const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? '';
    if (firstLine.includes('"Action"') && firstLine.includes('"Package"')) {
      return 'go-json';
    }
    return 'jsonl';
  }
  return 'pytest';
}

function wrapLineEventsAsRun(
  lineEvents: TestEvent[],
  meta: { runId: string; project: string; source: string; framework: string; host: string; at: string; filePath: string },
): TestEvent[] {
  const hasRunStart = lineEvents.some((e) => e.type === 'run_started');
  const hasRunFinish = lineEvents.some((e) => e.type === 'run_finished' || e.type === 'run_aborted');

  const out: TestEvent[] = [];
  if (!hasRunStart) {
    out.push({
      type: 'run_started',
      at: meta.at,
      runId: meta.runId,
      project: meta.project,
      source: meta.source,
      framework: meta.framework,
      phase: 'running',
      detail: `Ingested ${path.basename(meta.filePath)}`,
      host: meta.host,
    });
  }
  out.push(...lineEvents);

  if (!hasRunFinish) {
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    for (const ev of lineEvents) {
      if (ev.type === 'suite_finished') {
        if (ev.status === 'passed') passed += 1;
        else if (ev.status === 'skipped') skipped += 1;
        else failed += 1;
      }
    }
    const completed = passed + failed + skipped;
    out.push({
      type: 'run_finished',
      at: new Date().toISOString(),
      runId: meta.runId,
      project: meta.project,
      source: meta.source,
      framework: meta.framework,
      exitStatus: failed > 0 ? 1 : 0,
      phase: failed > 0 ? 'failed' : 'passed',
      detail: `Ingested ${completed} suite result(s)`,
      counts: {
        total: completed,
        completed,
        passed,
        failed,
        skipped,
        stalled: 0,
        running: 0,
      },
    });
  }

  return out;
}

/**
 * Reads a report file (JUnit XML, TAP, go test -json, pytest output, or JSONL events),
 * converts it to canonical TestEvent[], and pushes it to the Testdometer daemon.
 */
export async function ingestReportFile(
  filePath: string,
  format: IngestFormat = 'auto',
  options: IngestOptions = {},
): Promise<IngestResult> {
  const resolvedPath = path.resolve(filePath);
  const content = await readFile(resolvedPath, 'utf8');
  const resolvedFormat = format === 'auto' ? detectFormat(resolvedPath, content) : format;
  const project = options.project ?? defaultProjectName(path.dirname(resolvedPath));
  const runId = options.runId ?? generateRunId(resolvedFormat);
  const at = options.at ?? new Date().toISOString();
  const host = options.host ?? getHostName();
  const git = options.branch || options.gitSha ? {} : detectGitContext(path.dirname(resolvedPath));

  const parseOpts: ParseOptions = {
    runId,
    project,
    source: options.source ?? `ingest:${resolvedFormat}`,
    framework: options.framework,
    host,
    at,
    branch: options.branch ?? git.branch,
    gitSha: options.gitSha ?? git.gitSha,
    candidatePath: options.candidatePath ?? path.dirname(resolvedPath),
  };

  let events: TestEvent[];
  switch (resolvedFormat) {
    case 'junit':
      events = parseJUnitXml(content, parseOpts);
      break;
    case 'tap':
      events = parseTapStream(content, parseOpts);
      break;
    case 'go-json': {
      const lineEvents = content
        .split(/\r?\n/)
        .flatMap((line) => parseGoTestJsonLine(line, parseOpts));
      events = wrapLineEventsAsRun(lineEvents, {
        runId,
        project,
        source: parseOpts.source!,
        framework: parseOpts.framework ?? 'go',
        host,
        at,
        filePath: resolvedPath,
      });
      break;
    }
    case 'pytest': {
      const lineEvents = content
        .split(/\r?\n/)
        .flatMap((line) => parsePytestLine(line, parseOpts));
      events = wrapLineEventsAsRun(lineEvents, {
        runId,
        project,
        source: parseOpts.source!,
        framework: parseOpts.framework ?? 'pytest',
        host,
        at,
        filePath: resolvedPath,
      });
      break;
    }
    case 'jsonl': {
      events = [];
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        const prefixed = parsePrefixedEventLine(trimmed, {
          runId,
          project,
          source: parseOpts.source,
          framework: parseOpts.framework,
        });
        if (prefixed?.ok) {
          events.push(prefixed.value);
          continue;
        }
        try {
          const raw: unknown = JSON.parse(trimmed);
          const parsed = parseTestEvent(raw);
          if (parsed.ok) {
            events.push(parsed.value);
          }
        } catch {
          // Ignore malformed JSONL lines.
        }
      }
      break;
    }
  }

  const client = options.client ?? new TestdometerClient(options);
  client.emitBatch(events);
  await client.flush();

  return {
    ok: true,
    format: resolvedFormat,
    runId,
    project,
    eventCount: events.length,
    events,
  };
}

export async function runIngestCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  let filePath: string | undefined;
  let format: IngestFormat = 'auto';
  let project: string | undefined;
  let daemonUrl: string | undefined;
  let runId: string | undefined;
  let framework: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: testdometer-ingest <report-file> [--format auto|junit|tap|go-json|pytest|jsonl] [--project <name>] [--framework <name>] [--url <daemonUrl>] [--run-id <id>]\n',
      );
      return 0;
    }
    if (arg === '--format' || arg === '-f') {
      const val = argv[++i];
      if (val && ['auto', 'junit', 'tap', 'go-json', 'pytest', 'jsonl'].includes(val)) {
        format = val as IngestFormat;
      }
      continue;
    }
    if (arg === '--project' || arg === '-p') {
      project = argv[++i];
      continue;
    }
    if (arg === '--framework') {
      framework = argv[++i];
      continue;
    }
    if (arg === '--url') {
      daemonUrl = argv[++i];
      continue;
    }
    if (arg === '--run-id') {
      runId = argv[++i];
      continue;
    }
    if (!arg.startsWith('-') && !filePath) {
      filePath = arg;
    }
  }

  if (!filePath) {
    process.stderr.write('testdometer-ingest: missing <report-file>. Run with --help for usage.\n');
    return 1;
  }

  try {
    const result = await ingestReportFile(filePath, format, {
      project,
      daemonUrl,
      runId,
      framework,
    });
    process.stdout.write(
      `Ingested ${result.eventCount} events (${result.format}) for project "${result.project}" (runId=${result.runId})\n`,
    );
    return 0;
  } catch (err) {
    process.stderr.write(
      `testdometer-ingest error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }
}
