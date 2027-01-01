import {
  ReplacementDriftError,
  RetryableReplacementValidationIoError,
  TerminalReplacementValidationError,
} from 'limina/internal/check-reporting/atomic-writer';
import {
  configContextPath,
  type ResolvedLiminaInputs,
} from 'limina/internal/config/runner';
import type { DependencyAnalysisResult } from 'limina/internal/core/build-graph/types';
import type { LiminaArtifactNamespace } from 'limina/internal/domain/artifacts/namespace';
import { formatErrorMessage, MigrationLogger } from 'limina/internal/logger';
import { readFile } from 'node:fs/promises';
import path from 'pathe';
import { mapBounded, MIGRATION_IO_CONCURRENCY } from './concurrency';
import type { MigrationRecord } from './declarations';
import { isExpectedInputFailure } from './discovery';
import { collectMigrationWorktreeRoots } from './git';
import {
  confirmDirtyWorkspaceChanges,
  decideHardlinkPolicy,
  type MigrationTask,
} from './interactions';
import { createFrozenMigrationPlan, type FrozenMigrationPlan } from './planner';
import { publishFailure, publishReport } from './report';
import {
  assertMigrationScopeUnchanged,
  governanceBinding,
  type MigrationConfigSource,
  migrationInputSource,
} from './scope';
import {
  executePreparedMigrationPlan,
  MigrationTransactionError,
  type MigrationTransactionExecutionResult,
  type PreparedMigrationPlan,
  prepareMigrationWritePlan,
} from './transaction';
import { assertUniquePhysicalTargets } from './transaction/cleanup';
import type {
  RunMigrationImplResult,
  RunMigrationOptions,
  RunMigrationResult,
} from './types';
import {
  type MigrationDiskVerification,
  verifyMigrationFromDisk,
} from './verification';
import { showWriteDecisions, showWritePlan } from './write-plan';

interface MigrationExecutionState {
  records: MigrationRecord[];
  incompleteFiles: string[];
  execution: MigrationTransactionExecutionResult;
}

function createExecutionState(
  plan: FrozenMigrationPlan,
): MigrationExecutionState {
  return {
    records: plan.records,
    incompleteFiles: [],
    execution: {
      cleanupWarnings: [],
      hardlinkRewrittenFiles: [],
      hardlinkSkippedFiles: [],
      modifiedFiles: [],
      skippedFiles: [],
    },
  };
}

type GroupPrepareOutcome =
  | { kind: 'prepared'; plan: PreparedMigrationPlan }
  | { error: unknown; kind: 'recoverable-error' }
  | { error: unknown; kind: 'fatal-error' };

async function prepareGroupSnapshot(options: {
  group: FrozenMigrationPlan['groups'][number];
  roots: string[];
}): Promise<GroupPrepareOutcome> {
  try {
    return {
      kind: 'prepared',
      plan: await prepareMigrationWritePlan(options.roots, options.group),
    };
  } catch (error) {
    return {
      error,
      kind: isRecoverablePreflight(error) ? 'recoverable-error' : 'fatal-error',
    };
  }
}

async function prepareGroups(options: {
  plan: FrozenMigrationPlan;
  roots: string[];
  state: MigrationExecutionState;
}): Promise<PreparedMigrationPlan[]> {
  const outcomes = await mapBounded(
    options.plan.groups,
    MIGRATION_IO_CONCURRENCY,
    (group) => prepareGroupSnapshot({ group, roots: options.roots }),
  );
  const prepared: PreparedMigrationPlan[] = [];
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.kind === 'fatal-error') throw outcome.error;
    if (outcome.kind === 'recoverable-error') {
      const paths = options.plan.groups[index]!.map((item) => item.configPath);
      options.state.incompleteFiles.push(...paths);
      options.state.records.push({
        configPath: paths[0]!,
        kind: 'write-preflight-failed',
        message: formatErrorMessage(outcome.error),
        details: paths,
      });
      continue;
    }
    prepared.push(outcome.plan);
  }
  return prepared;
}

function groupPaths(group: PreparedMigrationPlan): string[] {
  return [
    ...group.createSnapshots,
    ...group.atomicSnapshots,
    ...group.hardlinkSnapshots,
  ].map((snapshot) => snapshot.item.configPath);
}

function skipGroup(
  group: PreparedMigrationPlan,
  state: MigrationExecutionState,
): void {
  const paths = groupPaths(group);
  state.incompleteFiles.push(...paths);
  state.execution.hardlinkSkippedFiles.push(
    ...group.hardlinkSnapshots.map((snapshot) => snapshot.item.configPath),
  );
  state.execution.skippedFiles.push(...paths, ...group.skippedFiles);
  state.records.push({
    configPath: paths[0]!,
    kind: 'write-group-skipped',
    message: 'Hardlink policy skipped the entire consistency group.',
    details: paths,
  });
}

function recordCompleted(
  completed: MigrationTransactionExecutionResult,
  state: MigrationExecutionState,
): void {
  state.execution.cleanupWarnings.push(...completed.cleanupWarnings);
  state.execution.hardlinkRewrittenFiles.push(
    ...completed.hardlinkRewrittenFiles,
  );
  state.execution.hardlinkSkippedFiles.push(...completed.hardlinkSkippedFiles);
  state.execution.modifiedFiles.push(...completed.modifiedFiles);
  state.execution.skippedFiles.push(...completed.skippedFiles);
  for (const file of completed.modifiedFiles)
    state.records.push({
      configPath: file,
      kind: 'written',
      message: 'Committed and verified.',
    });
}

function recordRestored(
  error: unknown,
  group: PreparedMigrationPlan,
  state: MigrationExecutionState,
): void {
  if (!(error instanceof MigrationTransactionError)) throw error;
  if (error.rollbackFailures.length > 0) throw error;
  const paths = groupPaths(group);
  state.incompleteFiles.push(...paths);
  state.records.push({
    configPath: paths[0]!,
    kind: 'write-group-restored',
    message: error.message,
    details: paths,
  });
}

async function executeGroup(options: {
  group: PreparedMigrationPlan;
  hardlinkPolicy: 'skip' | 'rewrite';
  state: MigrationExecutionState;
}): Promise<void> {
  try {
    recordCompleted(
      await executePreparedMigrationPlan(options.group, {
        hardlinkPolicy: options.hardlinkPolicy,
      }),
      options.state,
    );
  } catch (error) {
    recordRestored(error, options.group, options.state);
  }
}

function shouldSkip(group: PreparedMigrationPlan, policy: string): boolean {
  return policy === 'skip' && group.hardlinkSnapshots.length > 0;
}

function isIndependentSingleAtomicGroup(
  group: PreparedMigrationPlan,
  hardlinkPolicy: 'skip' | 'rewrite',
): boolean {
  return (
    !shouldSkip(group, hardlinkPolicy) &&
    group.createSnapshots.length === 0 &&
    group.hardlinkSnapshots.length === 0 &&
    group.atomicSnapshots.length === 1
  );
}

type GroupExecuteOutcome =
  | { kind: 'completed'; result: MigrationTransactionExecutionResult }
  | { error: unknown; kind: 'failed' };

async function runAtomicBatch(options: {
  batch: readonly PreparedMigrationPlan[];
  hardlinkPolicy: 'skip' | 'rewrite';
  state: MigrationExecutionState;
}): Promise<void> {
  const outcomes = await mapBounded(
    options.batch,
    MIGRATION_IO_CONCURRENCY,
    async (group): Promise<GroupExecuteOutcome> => {
      try {
        return {
          kind: 'completed',
          result: await executePreparedMigrationPlan(group, {
            hardlinkPolicy: options.hardlinkPolicy,
          }),
        };
      } catch (error) {
        return { error, kind: 'failed' };
      }
    },
  );
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.kind === 'completed')
      recordCompleted(outcome.result, options.state);
    else recordRestored(outcome.error, options.batch[index]!, options.state);
  }
}

async function executeGroups(options: {
  prepared: PreparedMigrationPlan[];
  hardlinkPolicy: 'skip' | 'rewrite';
  state: MigrationExecutionState;
}): Promise<void> {
  let atomicBatch: PreparedMigrationPlan[] = [];
  async function flushAtomicBatch(): Promise<void> {
    if (atomicBatch.length === 0) return;
    const batch = atomicBatch;
    atomicBatch = [];
    await runAtomicBatch({
      batch,
      hardlinkPolicy: options.hardlinkPolicy,
      state: options.state,
    });
  }
  for (const group of options.prepared) {
    if (isIndependentSingleAtomicGroup(group, options.hardlinkPolicy)) {
      atomicBatch.push(group);
      continue;
    }
    await flushAtomicBatch();
    if (shouldSkip(group, options.hardlinkPolicy))
      skipGroup(group, options.state);
    else await executeGroup({ ...options, group });
  }
  await flushAtomicBatch();
}

function isRecoverablePreflight(error: unknown): boolean {
  return (
    [
      ReplacementDriftError,
      RetryableReplacementValidationIoError,
      TerminalReplacementValidationError,
    ].some((Type) => error instanceof Type) || isExpectedInputFailure(error)
  );
}

async function assertPlanningInputsUnchanged(
  plan: FrozenMigrationPlan,
): Promise<void> {
  const entries = [...plan.inputs];
  const changedFlags = await mapBounded(
    entries,
    MIGRATION_IO_CONCURRENCY,
    async ([file, content]) => (await readFile(file, 'utf8')) !== content,
  );
  for (const [index, [file]] of entries.entries()) {
    if (changedFlags[index])
      throw new Error(
        `Migration planning input changed before writing: ${file}`,
      );
  }
}
function previewStatus(
  plan: FrozenMigrationPlan,
  isDryRun: boolean | undefined,
): Pick<RunMigrationResult, 'outcome' | 'previewComplete'> {
  if (!isDryRun) return { outcome: 'applied' };
  return {
    outcome: 'preview',
    previewComplete: !plan.incomplete && plan.topology.sources.length > 0,
  };
}
function createResult(options: {
  config: ResolvedLiminaInputs;
  plan: FrozenMigrationPlan;
  state: MigrationExecutionState;
  verification: MigrationDiskVerification;
  source: MigrationConfigSource;
  verificationSource?: MigrationConfigSource;
  dryRun?: boolean;
}): RunMigrationResult {
  const { config, plan, state, verification } = options;
  const analysis = readAnalysis(plan.records);
  if (plan.incomplete) state.incompleteFiles.push(configContextPath(config));
  for (const record of plan.records)
    if (record.kind === 'isolation-blocked')
      state.incompleteFiles.push(record.configPath);
  return {
    ...previewStatus(plan, options.dryRun),
    inputSource: options.source,
    verificationSource: options.verificationSource,
    checkerEntryCount: plan.topology.entries.length,
    hardlinkRewrittenFiles: state.execution.hardlinkRewrittenFiles,
    hardlinkSkippedFiles: state.execution.hardlinkSkippedFiles,
    modifiedFiles: state.execution.modifiedFiles,
    recursiveReferenceCount: Math.max(
      0,
      plan.topology.sources.length +
        plan.topology.solutions.length -
        plan.topology.entries.length,
    ),
    rootDir: config.rootDir,
    skippedFiles: state.execution.skippedFiles,
    processingComplete: true,
    inputConsumable:
      verification.consumable && state.incompleteFiles.length === 0,
    incompleteFiles: [...new Set(state.incompleteFiles)],
    comparisonComplete: analysis.complete,
    analysisDiagnostics: analysis.diagnostics,
    isolatedFiles: plan.records
      .filter((record) => record.kind === 'isolated')
      .map((record) => record.configPath),
    outsideReferenceCount: plan.records.filter(
      (record) =>
        record.kind === 'removed-native-reference' &&
        record.message === 'outside activated config topology',
    ).length,
    failedGroups: plan.records.filter((record) =>
      [
        'write-preflight-failed',
        'write-group-restored',
        'write-group-skipped',
      ].includes(record.kind),
    ).length,
  };
}
function readAnalysis(
  records: readonly MigrationRecord[],
): DependencyAnalysisResult {
  const record = records.find((item) => item.kind === 'dependency-analysis');
  return record
    ? (record.details as DependencyAnalysisResult)
    : { complete: false, diagnostics: [], facts: [] };
}
interface ExecutionContext {
  config: ResolvedLiminaInputs;
  namespace: LiminaArtifactNamespace;
  runOptions: RunMigrationOptions;
  task: MigrationTask;
  source: MigrationConfigSource;
  rootBinding: string;
}
function verificationSource(
  config: ResolvedLiminaInputs,
  plan: FrozenMigrationPlan,
  source: MigrationConfigSource,
): MigrationConfigSource {
  if (config.configPath !== undefined) return source;
  const isolationConfigPath = path.join(config.rootDir, 'limina.config.mjs');
  const created = plan.groups
    .flat()
    .find(
      (item) =>
        item.operation === 'create' && item.configPath === isolationConfigPath,
    );
  return created
    ? { kind: 'file', configPath: created.configPath, discovery: 'ancestor' }
    : source;
}
function reportWriteDecisions(
  context: ExecutionContext,
  input: {
    state: MigrationExecutionState;
    prepared: PreparedMigrationPlan[];
    hardlinkPolicy: 'skip' | 'rewrite';
  },
): void {
  const blocked = input.state.records.filter(
    (record) => record.kind === 'write-preflight-failed',
  ).length;
  const skipped =
    input.hardlinkPolicy === 'skip'
      ? input.prepared.filter((group) => group.hardlinkSnapshots.length > 0)
          .length
      : 0;
  const messages: string[] = [];
  if (blocked > 0) messages.push(`blocked consistency groups: ${blocked}`);
  if (skipped > 0)
    messages.push(`skipped consistency groups (hardlink policy): ${skipped}`);
  showWriteDecisions(context.runOptions, messages);
}
async function assertWriteInputs(
  context: ExecutionContext,
  plan: FrozenMigrationPlan,
): Promise<void> {
  if (context.runOptions.scope)
    assertMigrationScopeUnchanged(context.runOptions.scope);
  await assertPlanningInputsUnchanged(plan);
}
async function runApplied(
  context: ExecutionContext,
  plan: FrozenMigrationPlan,
  state: MigrationExecutionState,
): Promise<RunMigrationImplResult> {
  const roots = [
    ...new Set(await collectMigrationWorktreeRoots(plan.groups.flat())),
  ];
  // Freeze physical snapshots before any mutation. Analysis never resumes after writing.
  const prepared = await prepareGroups({ plan, roots, state });
  assertUniquePhysicalTargets(
    prepared.flatMap((group) => [
      ...group.atomicSnapshots,
      ...group.hardlinkSnapshots,
    ]),
  );
  await confirmDirtyWorkspaceChanges({ roots, ...context });
  const hardlinkPolicy = await decideHardlinkPolicy({
    configRootDir: context.config.rootDir,
    hardlinkConfigPaths: prepared.flatMap((group) =>
      group.hardlinkSnapshots.map((snapshot) => snapshot.item.configPath),
    ),
    ...context,
  });
  reportWriteDecisions(context, { prepared, hardlinkPolicy, state });
  await assertWriteInputs(context, plan);
  await executeGroups({ prepared, hardlinkPolicy, state });
  const source = verificationSource(context.config, plan, context.source);
  const verification = await verifyMigrationFromDisk(
    context.config,
    plan.topology,
    {
      ...context.runOptions,
      verificationSource: source,
      excludedConfigs: plan.records
        .filter(({ kind }) => kind === 'isolated')
        .map(({ configPath }) => configPath),
      rootBinding: context.rootBinding,
    },
  );
  const result = createResult({
    ...context,
    plan,
    state,
    verification,
    verificationSource: source,
  });
  await publishReport({ ...context, plan, verification, result });
  for (const diagnostic of verification.diagnostics)
    MigrationLogger.warn(diagnostic);
  return { cleanupWarnings: state.execution.cleanupWarnings, result };
}
function previewResult(
  context: ExecutionContext,
  plan: FrozenMigrationPlan,
  state: MigrationExecutionState,
): RunMigrationImplResult {
  return {
    cleanupWarnings: [],
    result: createResult({
      ...context,
      plan,
      state,
      dryRun: true,
      verification: { consumable: false, diagnostics: [], topologies: [] },
    }),
  };
}
export async function runMigrationImpl(
  config: ResolvedLiminaInputs,
  namespace: LiminaArtifactNamespace,
  options: { runOptions: RunMigrationOptions; task: MigrationTask },
): Promise<RunMigrationImplResult> {
  const context = createExecutionContext(config, namespace, options);
  let plan: FrozenMigrationPlan | undefined;
  try {
    plan = await createFrozenMigrationPlan(config, namespace);
    showWritePlan(plan, config.rootDir, context.runOptions);
    const state = createExecutionState(plan);
    return context.runOptions.dryRun
      ? previewResult(context, plan, state)
      : await runApplied(context, plan, state);
  } catch (error) {
    if (!context.runOptions.dryRun)
      await publishFailure({ ...context, plan, error });
    throw error;
  }
}

function createExecutionContext(
  config: ResolvedLiminaInputs,
  namespace: LiminaArtifactNamespace,
  options: { runOptions: RunMigrationOptions; task: MigrationTask },
): ExecutionContext {
  return {
    config,
    namespace,
    ...options,
    source: options.runOptions.scope?.source ?? migrationInputSource(config),
    rootBinding: governanceBinding(config.governanceRoot),
  };
}
