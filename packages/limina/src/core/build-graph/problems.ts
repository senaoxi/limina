import type { ResolvedLiminaInputs } from '#config/runner';
import { LIMINA_CHECK_ISSUE_CODES } from '../../check-reporting/codes';
import { LiminaStructuredError } from '../../check-reporting/errors';
import {
  createTaskFailureIssue,
  type LiminaCheckIssue,
} from '../../check-reporting/snapshot';
import {
  createAmbiguousCrossCheckerProviderIssue,
  createOutputBuildCacheBoundaryConflictIssue,
  createUnsafeCrossEngineProviderIssue,
} from './graph-prepare-issues';
import {
  findGeneratedGraphProblemLineValue,
  getGeneratedGraphProblemTitle,
} from './problem-parsing';
import type { PreparedTsconfigGraph } from './types';

const cycleDiagnosticGraphs = new WeakMap<
  LiminaStructuredError,
  PreparedTsconfigGraph
>();

export function attachCycleDiagnosticGraph(
  error: LiminaStructuredError,
  graph: PreparedTsconfigGraph,
): void {
  cycleDiagnosticGraphs.set(error, graph);
}

export function getCycleDiagnosticGraph(
  error: unknown,
): PreparedTsconfigGraph | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (
    current !== null &&
    typeof current === 'object' &&
    !seen.has(current)
  ) {
    seen.add(current);
    if (current instanceof LiminaStructuredError) {
      const attached = cycleDiagnosticGraphs.get(current);
      if (attached !== undefined) return attached;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export function stringifyJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function formatProblemList(
  problems: readonly string[],
  fallback: string,
): string {
  if (problems.length === 0) {
    return fallback;
  }
  return problems.length === 1
    ? getGeneratedGraphProblemTitle(problems[0]!.split('\n'))
    : `${problems.length} generated graph preparation problems.`;
}

type SpecializedIssueFactory = (options: {
  config: ResolvedLiminaInputs;
  lines: readonly string[];
}) => LiminaCheckIssue;

const sourcePackageScopeIssue: SpecializedIssueFactory = ({ config, lines }) =>
  createTaskFailureIssue({
    code: LIMINA_CHECK_ISSUE_CODES.graphSourcePackageScopeMismatch,
    detailLines: lines,
    filePath: findGeneratedGraphProblemLineValue(lines, ['config']),
    fix: 'Give the root a source leaf in its own active package scope and narrow the original leaf to its own roots.',
    reason: findGeneratedGraphProblemLineValue(lines, ['reason']),
    rootDir: config.rootDir,
    task: 'graph:prepare',
    title: getGeneratedGraphProblemTitle(lines),
    verifyCommands: ['limina graph prepare'],
  });

const SPECIALIZED_ISSUE_FACTORIES: ReadonlyMap<
  string,
  SpecializedIssueFactory
> = new Map([
  [
    'Source project crosses its nearest package.json scope',
    sourcePackageScopeIssue,
  ],
  [
    'Source project owns files outside activated workspace package regions',
    sourcePackageScopeIssue,
  ],
  [
    'Circular solution references',
    ({ config, lines }) =>
      createTaskFailureIssue({
        code: LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
        title: 'Circular solution references',
        task: 'graph:check',
        rootDir: config.rootDir,
        detailLines: lines,
        filePath: findGeneratedGraphProblemLineValue(lines, ['config']),
        reason:
          'TypeScript solution tsconfig references must be acyclic (including self-references).',
        fix: 'Remove the cyclic reference from the solution tsconfig.json.',
        verifyCommands: ['limina graph check'],
      }),
  ],
  [
    'Generated project reference cycle',
    ({ config, lines }) =>
      createTaskFailureIssue({
        checkerName: findGeneratedGraphProblemLineValue(lines, ['checker']),
        code: LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
        title: 'Generated project reference cycle',
        task: 'graph:check',
        rootDir: config.rootDir,
        detailLines: lines,
        filePath: findGeneratedGraphProblemLineValue(lines, ['config']),
        reason: 'TypeScript project references must be acyclic.',
        fix: 'Merge coupled source scopes or extract a shared contract to break the compilation cycle.',
        verifyCommands: ['limina graph prepare'],
      }),
  ],
  [
    'Unsafe cross-engine declaration provider',
    createUnsafeCrossEngineProviderIssue,
  ],
  [
    'Ambiguous cross-checker declaration provider',
    createAmbiguousCrossCheckerProviderIssue,
  ],
  [
    'Output build cache boundary conflict',
    createOutputBuildCacheBoundaryConflictIssue,
  ],
]);

function createDefaultGeneratedGraphProblemIssue(options: {
  config: ResolvedLiminaInputs;
  fallback: string;
  lines: readonly string[];
  title: string;
}): LiminaCheckIssue {
  const filePath = findGeneratedGraphProblemLineValue(options.lines, [
    'config',
    'file',
    'project',
    'source config',
  ]);
  const reason = findGeneratedGraphProblemLineValue(options.lines, ['reason']);

  return createTaskFailureIssue({
    code: LIMINA_CHECK_ISSUE_CODES.graphPrepareFailed,
    detailLines: options.lines,
    filePath: filePath ?? options.config.configPath,
    fix: 'Inspect the generated graph diagnostic, then update checker.include, tsconfig references, or generated graph configuration before rerunning `limina graph prepare`.',
    reason: reason ?? options.fallback,
    rootDir: options.config.rootDir,
    task: 'graph:prepare',
    title: options.title,
    verifyCommands: ['limina graph prepare'],
  });
}

function createGeneratedGraphProblemIssue(options: {
  config: ResolvedLiminaInputs;
  fallback: string;
  problem: string;
}): LiminaCheckIssue {
  const lines = options.problem.split('\n');
  const title = getGeneratedGraphProblemTitle(lines);
  const factory = SPECIALIZED_ISSUE_FACTORIES.get(title);
  if (factory) {
    return factory({ config: options.config, lines });
  }

  return createDefaultGeneratedGraphProblemIssue({
    config: options.config,
    fallback: options.fallback,
    lines,
    title,
  });
}

export function createGeneratedGraphStructuredError(options: {
  config: ResolvedLiminaInputs;
  fallback: string;
  problems: readonly string[];
}): LiminaStructuredError {
  const uniqueProblems = [...new Set(options.problems)];
  return new LiminaStructuredError(
    formatProblemList(uniqueProblems, options.fallback),
    uniqueProblems.map((problem) =>
      createGeneratedGraphProblemIssue({
        config: options.config,
        fallback: options.fallback,
        problem,
      }),
    ),
  );
}
