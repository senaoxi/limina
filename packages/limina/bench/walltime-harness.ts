import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { runLimina } from '../integration/helpers/run-limina';
import type { CheckIssueSnapshot } from '../src/check-reporting/snapshot/types';
import {
  createBenchmarkChildEnvironment,
  createBenchmarkCliEntry,
  digest,
} from './cli-benchmark';

const FAILURE_LOG_TAIL_LINES = 80;
const FAILURE_LOG_TAIL_CHARS = 8192;

const SEMANTIC_CACHE_TASKS = new Set<string>([
  'checker:build',
  'core:analyze',
  'graph:check',
  'graph:materialize',
  'graph:prepare',
  'proof:check',
]);

export interface AnalysisCacheIndexState {
  readonly blockCount: number;
  readonly indexCount: number;
  readonly indexRelativePath: string;
  readonly revision: string;
  readonly sha256: string;
}

export interface CheckSnapshotVerification {
  readonly cacheBlockCount: number | null;
  readonly cacheRevision: string | null;
  readonly errorIssues: number;
  readonly openIssues: number;
  readonly passedTasks: number;
  readonly result: string;
  readonly startedAt: string;
  readonly status: string;
  readonly taskCount: number;
  readonly warningIssues: number;
}

export interface GraphPrepareVerification {
  readonly cacheBlockCount: number;
  readonly cacheRevision: string;
  readonly generatedConfigCount: number;
  readonly generatedGraphDigest: string;
}

export function readJsonVersion(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  const manifest = JSON.parse(readFileSync(filePath, 'utf8')) as {
    version?: string;
  };
  return manifest.version ?? null;
}

export function readGitHead(directory: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

export function isInside(parent: string, child: string): boolean {
  const relative = path.relative(realpathSync(parent), child);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

export function formatLogTail(text: string): string {
  const normalized = text.trimEnd();
  if (normalized.length === 0) return '<empty>';
  const tailLines = normalized
    .split('\n')
    .slice(-FAILURE_LOG_TAIL_LINES)
    .join('\n');
  return tailLines.length > FAILURE_LOG_TAIL_CHARS
    ? `…\n${tailLines.slice(-FAILURE_LOG_TAIL_CHARS)}`
    : tailLines;
}

export function captureFailedCheckSnapshot(
  fixtureRoot: string,
  folder: string,
): CheckIssueSnapshot | undefined {
  const source = path.join(fixtureRoot, '.limina/check/last-run.json');
  if (!existsSync(source)) return undefined;
  try {
    copyFileSync(source, path.join(folder, 'last-run.json'));
    return JSON.parse(readFileSync(source, 'utf8')) as CheckIssueSnapshot;
  } catch {
    return undefined;
  }
}

async function captureCheckerBuildDiagnostic(options: {
  readonly caseId: string;
  readonly cli: string;
  readonly diagnosticTimeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
  readonly fixtureRoot: string;
  readonly folder: string;
}): Promise<string> {
  const diagnosticPath = path.join(
    options.folder,
    'checker-build-diagnostic.log',
  );
  const diagnostic = await runLimina({
    args: ['checker', 'build'],
    cwd: options.fixtureRoot,
    entry: { args: [options.cli], executable: process.execPath },
    env: options.env,
    fixtureName: `${options.caseId}-checker-build-diagnostic`,
    inheritParentEnv: false,
    timeout: options.diagnosticTimeoutMs,
  });
  const combined = [diagnostic.stdout, diagnostic.stderr]
    .filter((part) => part.length > 0)
    .join('\n');
  writeFileSync(diagnosticPath, combined, 'utf8');
  return [
    `Diagnostic \`limina checker build\` (${String(diagnostic.signal ?? diagnostic.code)}; see ${diagnosticPath}):`,
    formatLogTail(combined),
  ].join('\n');
}

export async function formatInvokeFailureMessage(options: {
  readonly args: readonly string[];
  readonly caseId: string;
  readonly child: Awaited<ReturnType<typeof runLimina>>;
  readonly cli: string;
  readonly diagnosticTimeoutMs?: number;
  readonly env: NodeJS.ProcessEnv;
  readonly fixtureRoot: string;
  readonly folder: string;
  readonly logPath: string;
  readonly name: string;
}): Promise<string> {
  const logContent = existsSync(options.logPath)
    ? readFileSync(options.logPath, 'utf8')
    : [options.child.stdout, options.child.stderr].join('\n');
  const sections = [
    `${options.name} failed (${String(options.child.signal ?? options.child.code)}); see ${options.logPath}`,
    `--- child.log tail ---\n${formatLogTail(logContent)}`,
  ];
  if (options.args[0] === 'check') {
    const snapshot = captureFailedCheckSnapshot(
      options.fixtureRoot,
      options.folder,
    );
    if (snapshot !== undefined && snapshot.issues.length > 0) {
      const errorIssues = snapshot.issues.filter(
        (issue) => issue.severity === 'error',
      );
      const displayedIssues =
        errorIssues.length > 0 ? errorIssues : snapshot.issues;
      sections.push(
        `--- last-run.json issues (${String(displayedIssues.length)}/${String(snapshot.issues.length)}) ---\n${JSON.stringify(displayedIssues.slice(0, 10), null, 2)}`,
      );
      if (
        snapshot.issues.some(
          (issue) => issue.code === 'LIMINA_CHECKER_BUILD_FAILED',
        )
      ) {
        try {
          sections.push(
            `--- checker build diagnostic ---\n${await captureCheckerBuildDiagnostic(
              {
                caseId: options.caseId,
                cli: options.cli,
                diagnosticTimeoutMs: options.diagnosticTimeoutMs ?? 180_000,
                env: options.env,
                fixtureRoot: options.fixtureRoot,
                folder: options.folder,
              },
            )}`,
          );
        } catch (error) {
          sections.push(
            `--- checker build diagnostic failed ---\n${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  }
  return sections.join('\n\n');
}

export async function invokeBenchmarkLimina(options: {
  readonly args: readonly string[];
  readonly basePath?: string;
  readonly caseId: string;
  readonly cli: string;
  readonly diagnosticTimeoutMs?: number;
  readonly dryRun: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly fixtureRoot: string;
  readonly folder: string;
  readonly isWalltime: boolean;
  readonly name: string;
  readonly timeoutMs?: number;
}): Promise<{
  readonly command: readonly string[];
  readonly elapsedMs: number;
}> {
  const childEnvironment = options.env ?? createBenchmarkChildEnvironment();
  const entry = createBenchmarkCliEntry(
    options.cli,
    options.name,
    options.isWalltime,
    options.basePath,
  );
  const command = [entry.executable, ...entry.args, ...options.args];
  if (options.dryRun) {
    process.stdout.write(`[dry-run] ${options.name}: ${command.join(' ')}\n`);
    return { command, elapsedMs: 0 };
  }

  mkdirSync(options.folder, { recursive: true });
  const logPath = path.join(options.folder, 'child.log');
  const logFd = openSync(logPath, 'w');
  const start = performance.now();
  let child: Awaited<ReturnType<typeof runLimina>>;
  try {
    child = await runLimina({
      args: options.args,
      cwd: options.fixtureRoot,
      entry,
      env: childEnvironment,
      fixtureName: options.caseId,
      inheritParentEnv: false,
      onOutput: (chunk) => {
        writeSync(logFd, chunk);
      },
      timeout: options.timeoutMs ?? 1_200_000,
    });
  } finally {
    closeSync(logFd);
  }
  const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
  if (child.code !== 0 || child.timedOut) {
    assert.fail(
      await formatInvokeFailureMessage({
        args: options.args,
        caseId: options.caseId,
        child,
        cli: options.cli,
        diagnosticTimeoutMs: options.diagnosticTimeoutMs,
        env: childEnvironment,
        fixtureRoot: options.fixtureRoot,
        folder: options.folder,
        logPath,
        name: options.name,
      }),
    );
  }
  return { command, elapsedMs };
}

function listFilesSorted(directory: string, suffix: string): string[] {
  if (!existsSync(directory)) return [];
  const entries = readdirSync(directory, {
    encoding: 'utf8',
    recursive: true,
  });
  return entries
    .filter((entry) => entry.endsWith(suffix))
    .map((entry) => entry.split(path.sep).join('/'))
    .toSorted((left, right) => left.localeCompare(right));
}

export function readAnalysisCacheIndexState(
  fixtureRoot: string,
): AnalysisCacheIndexState | null {
  const cacheRoot = path.join(fixtureRoot, '.limina/cache/analysis-v2');
  const indexFiles = listFilesSorted(cacheRoot, 'index.liminainfo');
  if (indexFiles.length === 0) return null;
  const indexRelativePath = indexFiles[0]!;
  const absoluteIndexPath = path.join(cacheRoot, indexRelativePath);
  const raw = readFileSync(absoluteIndexPath, 'utf8');
  const parsed = JSON.parse(raw) as {
    header?: { revision?: unknown };
    storage?: { blocks?: unknown };
  };
  const revision =
    typeof parsed.header?.revision === 'string' ? parsed.header.revision : '';
  const blocks = parsed.storage?.blocks;
  const blockCount = Array.isArray(blocks)
    ? blocks.length
    : blocks !== null && typeof blocks === 'object'
      ? Object.keys(blocks).length
      : 0;
  return {
    blockCount,
    indexCount: indexFiles.length,
    indexRelativePath: `.limina/cache/analysis-v2/${indexRelativePath}`,
    revision,
    sha256: createHash('sha256').update(raw, 'utf8').digest('hex'),
  };
}

export function observeGraphPrepareArtifacts(
  fixtureRoot: string,
  previous?: GraphPrepareVerification,
): GraphPrepareVerification {
  const tsconfigDirectory = path.join(fixtureRoot, '.limina/tsconfig');
  const generatedConfigs = listFilesSorted(tsconfigDirectory, '.json');
  assert.ok(
    generatedConfigs.length > 0,
    `Expected generated graph configs under ${tsconfigDirectory}`,
  );
  const graphHash = createHash('sha256');
  for (const relativeConfig of generatedConfigs) {
    const fileDigest = digest(path.join(tsconfigDirectory, relativeConfig));
    graphHash.update(`${relativeConfig}\0${fileDigest}\n`);
  }
  const generatedGraphDigest = graphHash.digest('hex');

  const cache = readAnalysisCacheIndexState(fixtureRoot);
  assert.ok(
    cache !== null && cache.revision.length > 0,
    `Expected published persistent analysis cache under ${path.join(fixtureRoot, '.limina/cache/analysis-v2')}`,
  );

  if (previous !== undefined) {
    assert.equal(
      generatedConfigs.length,
      previous.generatedConfigCount,
      'warm graph prepare changed generated config count',
    );
    assert.equal(
      generatedGraphDigest,
      previous.generatedGraphDigest,
      'warm graph prepare altered generated tsconfig artifacts',
    );
    assert.equal(
      cache.revision,
      previous.cacheRevision,
      'warm graph prepare republished analysis cache instead of reusing the unchanged snapshot',
    );
  }

  return {
    cacheBlockCount: cache.blockCount,
    cacheRevision: cache.revision,
    generatedConfigCount: generatedConfigs.length,
    generatedGraphDigest,
  };
}

export function observeCheckSnapshot(
  fixtureRoot: string,
  options: {
    readonly allowWarnings?: boolean;
    readonly expectedCacheRevision?: string;
    readonly previousStartedAt?: string;
    readonly requireAnalysisCache?: boolean;
  } = {},
): CheckSnapshotVerification {
  const snapshotPath = path.join(fixtureRoot, '.limina/check/last-run.json');
  assert.ok(
    existsSync(snapshotPath),
    `Missing check snapshot: ${snapshotPath}`,
  );
  const snapshot = JSON.parse(
    readFileSync(snapshotPath, 'utf8'),
  ) as CheckIssueSnapshot;
  assert.equal(snapshot.status, 'completed', 'expected completed check status');
  assert.equal(
    snapshot.run?.result,
    'passed',
    'expected passed check run result',
  );

  const tasks = snapshot.run.tasks;
  assert.ok(
    tasks.length > 0,
    'expected check run to execute at least one task',
  );
  const failedOrBlockedTasks = tasks.filter(
    (task) => task.state === 'failed' || task.state === 'blocked',
  );
  assert.equal(
    failedOrBlockedTasks.length,
    0,
    `expected zero failed or blocked tasks; got: ${failedOrBlockedTasks.map((task) => `${task.label}(${task.state})`).join(', ')}`,
  );
  const passedTasks = tasks.filter((task) => task.state === 'passed');
  assert.ok(
    passedTasks.length > 0,
    'expected at least one passed task instead of all disabled or skipped tasks',
  );

  const errorIssues = snapshot.issues.filter(
    (issue) => issue.severity === 'error',
  );
  if (options.allowWarnings === true) {
    assert.equal(errorIssues.length, 0, 'expected zero error check issues');
  } else {
    assert.equal(snapshot.issues.length, 0, 'expected zero open check issues');
  }

  const startedAt = snapshot.run.startedAt;
  assert.ok(startedAt, 'expected check run startedAt timestamp');
  if (options.previousStartedAt !== undefined) {
    assert.notEqual(
      startedAt,
      options.previousStartedAt,
      'check run retained previous snapshot instead of writing a new report',
    );
  }

  const hasSemanticTask = passedTasks.some((task) =>
    SEMANTIC_CACHE_TASKS.has(task.issueTask),
  );
  const shouldRequireCache = options.requireAnalysisCache ?? hasSemanticTask;
  const cache = readAnalysisCacheIndexState(fixtureRoot);
  if (shouldRequireCache) {
    assert.ok(
      cache !== null && cache.revision.length > 0,
      `expected published persistent analysis cache for semantic check under ${fixtureRoot}`,
    );
  }
  if (options.expectedCacheRevision !== undefined) {
    assert.equal(
      cache?.revision,
      options.expectedCacheRevision,
      'warm check republished analysis cache instead of reusing the unchanged snapshot',
    );
  }

  return {
    cacheBlockCount: cache?.blockCount ?? null,
    cacheRevision: cache?.revision ?? null,
    errorIssues: errorIssues.length,
    openIssues: snapshot.issues.length,
    passedTasks: passedTasks.length,
    result: snapshot.run.result,
    startedAt,
    status: snapshot.status,
    taskCount: tasks.length,
    warningIssues: snapshot.issues.length - errorIssues.length,
  };
}
