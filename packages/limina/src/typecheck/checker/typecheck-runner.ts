import {
  type CheckerPackageResolver,
  formatMissingCheckerPeerDependencies,
} from '#checkers';
import type { ResolvedCheckerConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { normalizeAbsolutePath, toRelativePath } from '#utils/path';
import path from 'pathe';
import type { ExecutionPhaseItemSnapshot } from '../../check-reporting/snapshot';
import { resolveCheckerTypecheckConcurrency } from '../../execution/config';
import { measureGraphMaterialization } from '../../execution/graph-materialization-progress';
import { measureTaskProgress } from '../../execution/progress';
import { createPhaseItemStats } from '../../execution/stats';
import { TypecheckLogger } from '../../logger';
import { resolvePreflight } from '../../preflight';
import { ExecutionAdmission } from '../admission/execution-admission';
import {
  admissionFailureTargets,
  rejectedBeforeLaunch,
} from '../admission/reporting';
import { runComponentTargets } from '../build/component-execution';
import { createBuildDependencyPlan } from '../build/dependency-plan';
import {
  createCheckerTargetFlow,
  type MeasuredPhaseInterval,
  measureUnionDurationMs,
  resolveTypecheckRunner,
  shouldLogCheckReport,
} from '../runner-shared';
import type {
  RunCheckerTypecheckOptions,
  RunCheckerTypecheckResult,
} from '../runner-types';
import type { BuildTargetCompletion } from '../target-types';
import {
  type CheckerTargetId,
  collectCheckerPeerDependencyDetails,
  collectFrameworkTargetPreflightFailures,
  createCheckerTarget,
  createFrameworkCheckerTarget,
  createFrameworkCheckerTargets,
  type FrameworkTargetPreflightFailure,
  getExecutionCheckers,
  type TypecheckTarget,
  type TypecheckTargetResult,
} from '../targets';
import { ensureBuilt } from './build-runner';
import { executeAuthorizedTypecheck } from './typecheck-execution';
import {
  createNoTypecheckCheckerResult,
  createTypecheckExecutionResult,
  createTypecheckPeerFailure,
} from './typecheck-reporting';

type TypecheckCheckers = ReturnType<typeof getExecutionCheckers>;

interface CheckerTypecheckContext {
  checkers: TypecheckCheckers;
  cwd: string;
  flowDepth: number;
  options: RunCheckerTypecheckOptions;
  projectRootDir: string;
  rootConfigPaths: string[];
}

function createConfiguredTypecheckTargets(options: {
  context: CheckerTypecheckContext;
  generatedGraph: GeneratedTsconfigGraphResult;
}): TypecheckTarget[] {
  return options.context.checkers.map((checker) => {
    const configPath = options.generatedGraph.checkerEntries.get(checker.name);
    if (configPath === undefined) {
      throw new Error(`Missing generated entry for checker "${checker.name}".`);
    }
    options.context.rootConfigPaths.push(configPath);
    return createCheckerTarget({
      checker,
      commandOverride: options.context.options.tscCommand,
      configPath,
      executionKind: 'typecheck',
      projectRootDir: options.context.projectRootDir,
    });
  });
}

function createTypecheckTargets(options: {
  context: CheckerTypecheckContext;
  generatedGraph: GeneratedTsconfigGraphResult;
}): TypecheckTarget[] {
  const configuredTargets = createConfiguredTypecheckTargets(options);
  const frameworkTargets = createFrameworkCheckerTargets({
    generatedGraph: options.generatedGraph,
    workspaceRootDir: options.context.projectRootDir,
  });
  const rootConfigPaths = new Set(options.context.rootConfigPaths);
  for (const target of frameworkTargets) {
    rootConfigPaths.add(target.sourceConfigPath!);
  }
  options.context.rootConfigPaths = [...rootConfigPaths];
  return [...configuredTargets, ...frameworkTargets];
}

function logTypecheckStart(options: {
  context: CheckerTypecheckContext;
  targets: readonly TypecheckTarget[];
}): void {
  options.context.options.flow?.info(
    `found ${options.targets.length} checker typecheck entry(s)`,
    { depth: options.context.flowDepth + 1 },
  );
  if (!shouldLogCheckReport(options.context.options.report)) return;
  TypecheckLogger.info(
    [
      `Running typecheck for ${options.targets.length} checker entry(s).`,
      `CWD: ${toRelativePath(
        options.context.cwd,
        options.context.projectRootDir,
      )}`,
      `Entries: ${options.context.rootConfigPaths
        .map((configPath) =>
          toRelativePath(options.context.projectRootDir, configPath),
        )
        .join(', ')}`,
    ].join('\n'),
  );
}

function normalizeTargetError(
  target: TypecheckTarget,
  error: unknown,
): TypecheckTargetResult {
  return {
    ...(target.checkerName !== undefined && {
      checkerName: target.checkerName,
    }),
    configPath: target.configPath,
    durationMs: 0,
    error: error instanceof Error ? error : new Error(String(error)),
    id: target.id,
    sourceConfigPath: target.sourceConfigPath,
    status: 1,
  };
}

async function executeTypecheckTargets(options: {
  admission: ExecutionAdmission;
  context: CheckerTypecheckContext;
  phases: ExecutionPhaseItemSnapshot[];
  targets: readonly TypecheckTarget[];
}): Promise<BuildTargetCompletion[]> {
  const taskFlow = createCheckerTargetFlow({
    flow: options.context.options.flow,
    flowDepth: options.context.flowDepth,
    prefix: 'checker typecheck',
    progress: options.context.options.progress,
    projectRootDir: options.context.projectRootDir,
    targets: options.targets,
  });
  const runner = resolveTypecheckRunner(options.context.options);
  const plan = createBuildDependencyPlan(
    [...options.targets],
    options.admission.graph.dependencyEdges,
  );
  const completions = new Map<CheckerTargetId, BuildTargetCompletion>();
  const admissionIntervals: MeasuredPhaseInterval[] = [];
  await options.admission.withReadOnlyValidation(() =>
    runComponentTargets({
      plan,
      concurrency: resolveCheckerTypecheckConcurrency({
        config: options.context.options.config,
        itemCount: options.targets.length,
      }),
      run: async (target) => {
        let result: BuildTargetCompletion | undefined;
        try {
          try {
            taskFlow.start(target);
          } catch (error) {
            result = rejectedBeforeLaunch(target, error);
          }
          result ??= await executeAuthorizedTypecheck(
            {
              admission: options.admission,
              onAdmissionInterval: (interval) => {
                admissionIntervals.push(interval);
              },
              progress: taskFlow.progress(target),
              signal: options.context.options.signal,
            },
            target,
            runner,
          );
        } catch (error) {
          result = normalizeTargetError(target, error);
        }
        completions.set(target.id, result);
        taskFlow.complete(target, result);
      },
    }),
  );
  if (admissionIntervals.length > 0) {
    options.phases.push(
      createPhaseItemStats({
        durationMs: measureUnionDurationMs(admissionIntervals),
        name: 'verify build inputs',
        status: admissionIntervals.some((interval) => interval.failed)
          ? 'failed'
          : 'passed',
      }),
    );
  }
  return options.targets.map((target) => completions.get(target.id)!);
}

function createContext(
  options: RunCheckerTypecheckOptions,
  graph: GeneratedTsconfigGraphResult,
): CheckerTypecheckContext {
  return {
    checkers: getExecutionCheckers({
      checkers: graph.checkers,
      executionKind: 'typecheck',
    }),
    cwd: path.resolve(options.cwd ?? process.cwd()),
    flowDepth: options.flowDepth ?? 0,
    options,
    projectRootDir: normalizeAbsolutePath(options.config.rootDir),
    rootConfigPaths: [],
  };
}

async function runConfiguredTypecheck(
  options: RunCheckerTypecheckOptions,
  preflight: ReturnType<typeof resolvePreflight>,
): Promise<RunCheckerTypecheckResult> {
  const phases: ExecutionPhaseItemSnapshot[] = [];
  const existingGraph = preflight.getMaterializedGraph();
  const { graph } =
    existingGraph === undefined
      ? await measureGraphMaterialization({
          onPhase: (phase) => {
            phases.push(phase);
          },
          progress: options.progress,
          purpose: 'complete',
          materialize: (onAccess) =>
            preflight.ensureGeneratedArtifactsMaterialized(onAccess),
        })
      : { graph: existingGraph };
  const context = createContext(options, graph);
  const targets = createTypecheckTargets({
    context,
    generatedGraph: graph,
  });
  if (targets.length === 0)
    return createNoTypecheckCheckerResult({
      projectRootDir: context.projectRootDir,
      request: context.options,
    });
  return runMaterializedTypecheck(
    context,
    targets,
    new ExecutionAdmission(preflight, graph, targets, {
      enforceReferencePolicy: options.enforceReferencePolicy,
    }),
    phases,
  );
}

type MissingCheckerPeers = ReturnType<
  typeof collectCheckerPeerDependencyDetails
>;

function formatConfiguredPeerProblems(
  peerDependencies: MissingCheckerPeers,
): string[] {
  return peerDependencies.length === 0
    ? []
    : [formatMissingCheckerPeerDependencies(peerDependencies)];
}

function collectCheckerNames(
  peerDependencies: MissingCheckerPeers,
  frameworkFailures: readonly FrameworkTargetPreflightFailure[],
): string[] {
  return [
    ...new Set([
      ...peerDependencies.flatMap((dependency) => dependency.checkerNames),
      ...frameworkFailures.map((failure) => failure.checkerName),
    ]),
  ].sort((left, right) => Number(left > right) - Number(left < right));
}

function collectTypecheckPeerFailure(options: {
  checkerPackageResolver?: CheckerPackageResolver;
  checkers: ResolvedCheckerConfig[];
  flowDepth: number;
  projectRootDir: string;
  request: RunCheckerTypecheckOptions;
  targets: readonly TypecheckTarget[];
}): RunCheckerTypecheckResult | undefined {
  const peerDependencies = collectCheckerPeerDependencyDetails({
    checkers: options.checkers,
    projectRootDir: options.projectRootDir,
    resolvePackage: options.checkerPackageResolver,
  });
  const frameworkFailures = collectFrameworkTargetPreflightFailures({
    resolvePackage: options.checkerPackageResolver,
    targets: options.targets,
    workspaceRootDir: options.projectRootDir,
  });
  const problems = [
    ...formatConfiguredPeerProblems(peerDependencies),
    ...frameworkFailures.flatMap((failure) => failure.problems),
  ];
  if (problems.length === 0) return undefined;
  return createTypecheckPeerFailure({
    checkerNames: collectCheckerNames(peerDependencies, frameworkFailures),
    flowDepth: options.flowDepth,
    problems,
    projectRootDir: options.projectRootDir,
    request: options.request,
  });
}

async function runMaterializedTypecheck(
  context: CheckerTypecheckContext,
  targets: TypecheckTarget[],
  admission: ExecutionAdmission,
  phases: ExecutionPhaseItemSnapshot[],
): Promise<RunCheckerTypecheckResult> {
  const peerFailure = await measureTaskProgress(
    context.options.progress,
    'check typecheck prerequisites',
    () =>
      collectTypecheckPeerFailure({
        checkerPackageResolver: context.options.checkerPackageResolver,
        checkers: context.checkers,
        flowDepth: context.flowDepth,
        projectRootDir: context.projectRootDir,
        request: context.options,
        targets,
      }),
    (failure) => failure === undefined,
    (phase) => {
      phases.push(phase);
    },
  );
  if (peerFailure !== undefined)
    return { ...peerFailure, ...(phases.length > 0 && { phases }) };
  logTypecheckStart({ context, targets });
  const completions = await executeTypecheckTargets({
    context,
    phases,
    targets,
    admission,
  });
  const executionResult = createTypecheckExecutionResult({
    completions,
    targets,
    request: context.options,
    projectRootDir: context.projectRootDir,
    rootConfigPaths: context.rootConfigPaths,
  });
  return {
    ...executionResult,
    ...(phases.length > 0 && { phases }),
  };
}

export async function runCheckerTypecheckImpl(
  options: RunCheckerTypecheckOptions,
): Promise<RunCheckerTypecheckResult> {
  const preflight = resolvePreflight(options.config, options);
  await preflight.ensureWorkspaceValidated();
  const requiresDeclarationHandoff = await preflight.hasSvelteCheckProjects();
  if (!requiresDeclarationHandoff)
    return runConfiguredTypecheck(options, preflight);
  const producers = await ensureBuilt({ ...options, preflight });
  if (!producers.hasValidReceipt) {
    const targets = await measureTaskProgress(
      options.progress,
      'discover typecheck targets',
      async () => {
        const plan = await preflight.ensureProducerBuildPlan();
        return Array.from(
          plan.governedSources.get('svelte-check')?.values() ?? [],
          (unit) =>
            createFrameworkCheckerTarget({
              descriptor: {
                family: 'svelte',
                packageRootDir: unit.packageRootDir,
                sourceConfigPath: unit.configPath,
              },
              workspaceRootDir: options.config.rootDir,
            }),
        );
      },
    );
    const blockedBy = producers.result.failedTargets.flatMap((target) =>
      target.id === undefined ? [] : [target.id],
    );
    const taskFlow = createCheckerTargetFlow({
      flow: options.flow,
      flowDepth: options.flowDepth ?? 0,
      prefix: 'checker typecheck',
      progress: options.progress,
      projectRootDir: options.config.rootDir,
      targets,
    });
    const blocked = targets.map((target) => {
      const outcome = { id: target.id, status: 'blocked' as const, blockedBy };
      taskFlow.complete(target, outcome);
      return outcome;
    });
    return {
      ...producers.result,
      disabled: false,
      rootConfigPaths: [
        ...producers.result.rootConfigPaths,
        ...targets.map((target) => target.sourceConfigPath!),
      ],
      failedTargets: [
        ...producers.result.failedTargets,
        ...admissionFailureTargets(targets, blocked),
      ],
      targetOutcomes: [...(producers.result.targetOutcomes ?? []), ...blocked],
    };
  }
  const consumerPhases: ExecutionPhaseItemSnapshot[] = [];
  await measureTaskProgress(
    options.progress,
    'ensure Svelte consumer inputs',
    () => preflight.prepareConsumerPhase(producers.receipt),
    undefined,
    (phase) => {
      consumerPhases.push(phase);
    },
  );
  const result = await runConfiguredTypecheck(options, preflight);
  if (producers.reused) {
    const phases = [
      ...(producers.reusePhase === undefined ? [] : [producers.reusePhase]),
      ...consumerPhases,
      ...(result.phases ?? []),
    ];
    return {
      ...result,
      ...(phases.length > 0 && { phases }),
      reusedTargetResults: producers.result.targetResults,
    };
  }
  const phases = [
    ...(producers.result.phases ?? []),
    ...consumerPhases,
    ...(result.phases ?? []),
  ];
  return {
    ...result,
    ...(phases.length > 0 && { phases }),
    rootConfigPaths: [
      ...new Set([
        ...producers.result.rootConfigPaths,
        ...result.rootConfigPaths,
      ]),
    ],
    targetResults: [...producers.result.targetResults, ...result.targetResults],
    targetOutcomes: [
      ...(producers.result.targetOutcomes ?? []),
      ...(result.targetOutcomes ?? []),
    ],
  };
}
