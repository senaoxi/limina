import {
  type CheckerPackageResolver,
  collectMissingCheckerPeerDependencies,
  formatMissingCheckerPeerDependencies,
  getCheckerAdapter,
} from '#checkers';
import type {
  CheckerExecutionKind,
  ResolvedCheckerConfig,
} from '#config/runner';
import { normalizeSlashes, toRelativePath } from '#utils/path';
import { prependPathEntry, shouldUseShellForCommand } from '#utils/process';
import path from 'pathe';
import { currentProfile } from '../application/analysis/observability';
import type {
  CheckerHostSpawnMeasurement,
  CheckerHostSpawnSpec,
  CheckerOutput,
} from './host-protocol';
import {
  type PreparedCheckerHost,
  runCheckerSpawnMeasured,
} from './process-host';
import {
  createCheckerTargetId,
  type TypecheckRunner,
  type TypecheckRunnerResult,
  type TypecheckTarget,
  type TypecheckTargetResult,
} from './target-types';

export {
  collectFrameworkTargetPreflightFailures,
  type FrameworkTargetPreflightFailure,
} from './framework-target-preflight';
export {
  collectFrameworkCapabilityDescriptors,
  createFrameworkCheckerTarget,
  createFrameworkCheckerTargets,
} from './framework-targets';
export {
  checkerTargetId,
  createCheckerTargetId,
  toCheckerTargetOutcome,
  type BuildTargetCompletion,
  type CheckerTargetId,
  type CheckerTargetOutcome,
  type TypecheckRunner,
  type TypecheckRunnerResult,
  type TypecheckTarget,
  type TypecheckTargetResult,
} from './target-types';

export function getExecutionCheckers(options: {
  checkers: ResolvedCheckerConfig[];
  executionKind: CheckerExecutionKind;
}): ResolvedCheckerConfig[] {
  return options.checkers.filter((checker) => {
    const adapter = getCheckerAdapter(checker.name);
    return adapter?.execution === options.executionKind;
  });
}

export function collectCheckerPeerDependencyDetails(options: {
  checkers: ResolvedCheckerConfig[];
  projectRootDir: string;
  resolvePackage?: CheckerPackageResolver;
}): ReturnType<typeof collectMissingCheckerPeerDependencies> {
  return collectMissingCheckerPeerDependencies({
    checkers: options.checkers,
    projectRootDir: options.projectRootDir,
    resolvePackage: options.resolvePackage,
  });
}

export function collectCheckerPeerDependencyProblems(options: {
  checkers: ResolvedCheckerConfig[];
  projectRootDir: string;
  resolvePackage?: CheckerPackageResolver;
}): string[] {
  const missingDependencies = collectCheckerPeerDependencyDetails(options);
  return missingDependencies.length === 0
    ? []
    : [formatMissingCheckerPeerDependencies(missingDependencies)];
}

type CheckerProcessStdio = 'ignore' | 'inherit';

function resolveDefaultPath(
  value: string | undefined,
  fallback: string,
): string {
  return value === undefined ? fallback : value;
}

function createCheckerDependencyRequirements(
  adapter: NonNullable<ReturnType<typeof getCheckerAdapter>>,
): NonNullable<TypecheckTarget['dependencyRequirements']> {
  if (adapter.dependencies === undefined) {
    throw new Error(
      `Checker adapter "${adapter.name}" has no dependency classification.`,
    );
  }
  return [
    ...adapter.dependencies.externalCheckerPackages.map((packageName) => ({
      category: 'external-checker' as const,
      packageName,
    })),
    ...adapter.dependencies.liminaRuntimePackages.map((packageName) => ({
      category: 'limina-runtime' as const,
      packageName,
    })),
  ];
}

export function createCheckerTarget(options: {
  checker: ResolvedCheckerConfig;
  commandOverride?: string;
  configPath: string;
  dependencyRootDir?: string;
  executionRootDir?: string;
  executionKind: CheckerExecutionKind;
  projectRootDir: string;
  sourceConfigPath?: string;
  watch?: boolean;
}): TypecheckTarget {
  const adapter = getCheckerAdapter(options.checker.name);

  if (adapter === null) {
    throw new Error(
      `Checker "${options.checker.name}" uses unsupported preset "${options.checker.name}".`,
    );
  }

  const commandTarget = adapter.createCommandTarget(options);
  const dependencyRootDirectory = resolveDefaultPath(
    options.dependencyRootDir,
    options.projectRootDir,
  );
  const executionRootDirectory = resolveDefaultPath(
    options.executionRootDir,
    options.projectRootDir,
  );
  const sourceConfigPath = resolveDefaultPath(
    options.sourceConfigPath,
    options.configPath,
  );
  const portableSourceConfigPath = normalizeSlashes(
    toRelativePath(options.projectRootDir, sourceConfigPath),
  );
  const portableConfigPath = normalizeSlashes(
    toRelativePath(options.projectRootDir, options.configPath),
  );

  return {
    ...commandTarget,
    checkerName: options.checker.name,
    configPath: options.configPath,
    cwd: executionRootDirectory,
    dependencyRequirements: createCheckerDependencyRequirements(adapter),
    dependencyRootDir: dependencyRootDirectory,
    executionRootDir: executionRootDirectory,
    executionKind: options.executionKind,
    id: createCheckerTargetId([
      'checker-target',
      options.executionKind,
      options.checker.name,
      options.checker.name,
      portableSourceConfigPath,
      portableConfigPath,
    ]),
    sourceConfigPath,
    workspaceRootDir: options.projectRootDir,
  };
}

function createCheckerProcessEnvironment(
  target: TypecheckTarget,
): NodeJS.ProcessEnv {
  const executionRootDirectory = resolveDefaultPath(
    target.executionRootDir,
    target.cwd,
  );
  return prependPathEntry(
    process.env,
    path.join(executionRootDirectory, 'node_modules/.bin'),
  );
}

function resolveProcessStdio(options: {
  stdio?: CheckerProcessStdio;
}): CheckerProcessStdio {
  return options.stdio === undefined ? 'inherit' : options.stdio;
}

function createRunnerResult(options: {
  configPath: string;
  commandDurationMs?: number;
  durationMs: number;
  error: Error | undefined;
  status: number;
}): TypecheckRunnerResult {
  return {
    configPath: options.configPath,
    durationMs: options.durationMs,
    ...(options.commandDurationMs !== undefined && {
      commandDurationMs: options.commandDurationMs,
    }),
    ...(options.error !== undefined && { error: options.error }),
    status: options.status,
  };
}

export function createDefaultRunner(
  options: {
    onDegraded?: (reason: string) => void;
    onOutput?: CheckerOutput;
    prepared?: PreparedCheckerHost;
    stdio?: CheckerProcessStdio;
  } = {},
): TypecheckRunner {
  const stdio = resolveProcessStdio(options);

  return async (target, runOptions) => {
    const executionRootDirectory = resolveDefaultPath(
      target.executionRootDir,
      target.cwd,
    );
    const measurement = await observeCheckerProcess(
      target,
      {
        args: target.args,
        beforeDispatch: runOptions?.beforeDispatch,
        command: target.command,
        cwd: executionRootDirectory,
        env: createCheckerProcessEnvironment(target),
        shell: shouldUseShellForCommand(target.command),
        stdio,
      },
      {
        onDegraded: options.onDegraded,
        onOutput: options.onOutput,
        onWatchReady: runOptions?.onWatchReady,
        prepared: options.prepared,
        signal: runOptions?.signal,
      },
    );

    return createRunnerResult({
      configPath: target.configPath,
      durationMs: measurement.durationMs,
      commandDurationMs: measurement.commandDurationMs,
      error: measurement.error,
      status: measurement.status,
    });
  };
}

function observeCheckerProcess(
  target: TypecheckTarget,
  spec: CheckerHostSpawnSpec,
  options: NonNullable<Parameters<typeof runCheckerSpawnMeasured>[1]>,
): Promise<CheckerHostSpawnMeasurement> {
  const observer = currentProfile();
  if (observer === undefined) return runCheckerSpawnMeasured(spec, options);
  const source = target.sourceConfigPath;
  const scope =
    source !== undefined &&
    (target.checkerFamily !== undefined || source !== target.configPath)
      ? (['project', observer.project(source)] as const)
      : observer.currentScope;
  if (options.signal?.aborted) {
    observer.notRun('checker-process', scope, 'cancelled-before-spawn');
    return runCheckerSpawnMeasured(spec, options);
  }
  const work = observer.start('checker-process', scope);
  return observer.inWork(work, async () => {
    try {
      const result = await runCheckerSpawnMeasured(spec, options);
      const isCancelled =
        result.error !== undefined &&
        (result.error.name === 'AbortError' ||
          result.error === options.signal?.reason);
      if (isCancelled) observer.finish(work, 'cancelled', 'checker-cancelled');
      else if (result.status === 0) observer.finish(work);
      else if (result.error === undefined)
        observer.fail(
          work,
          `Checker exited with status ${result.status}.`,
          'checker-exit',
        );
      else observer.fail(work, result.error, 'checker-process-error');
      return result;
    } catch (error) {
      observer.fail(work, error, 'checker-process-error');
      throw error;
    }
  });
}

/**
 * Wraps one runner invocation so its result always carries a duration. A
 * runner-reported duration retains custom-runner precedence. The default
 * runner reports the full owned lifetime; optional commandDurationMs carries
 * its independent command observation. The fallback covers custom runners.
 */
export async function runTargetWithMeasuredDuration(
  runner: TypecheckRunner,
  target: TypecheckTarget,
  signal?: AbortSignal,
): Promise<TypecheckTargetResult> {
  const startedAt = performance.now();
  const result = await runner(target, { signal });

  return {
    ...result,
    ...(target.checkerName !== undefined && {
      checkerName: target.checkerName,
    }),
    sourceConfigPath: target.sourceConfigPath,
    durationMs: result.durationMs ?? performance.now() - startedAt,
    id: target.id,
  };
}
