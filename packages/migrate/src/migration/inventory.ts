import type {
  CheckerName,
  ResolvedLiminaInputs,
} from 'limina/internal/config/runner';
import {
  isDefaultTsconfigPath,
  readOutputDeclaration,
  readOutputOptions,
} from 'limina/internal/core/build-graph/generated/config-readers';
import {
  readAutoInputEntries,
  readNamedInputEntries,
} from 'limina/internal/core/build-graph/input-topology';
import {
  collectReferencePathInfosFromConfigObject,
  resolveReferencePath,
  validateUserMaintainedLiminaTsconfigMetadata,
} from 'limina/internal/core/tsconfig/actions';
import { collectRawWorkspacePackages } from 'limina/internal/core/workspace/actions';
import { collectWorkspaceInputSnapshot } from 'limina/internal/core/workspace/validated-context';
import { createConfigAliasGuard } from 'limina/internal/core/workspace/validated/descriptors/stability';
import {
  createOutputRootValidator,
  type OutputRootValidator,
} from 'limina/internal/core/workspace/validated/outputs/validation';
import { formatErrorMessage } from 'limina/internal/logger';
import { normalizeAbsolutePath } from 'limina/internal/utils/path';
import { isPlainRecord } from 'limina/internal/utils/values';
import { readFile } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';
import path from 'pathe';
import { protectReferencedAliases } from './automatic-isolation';
import { mapBounded, MIGRATION_IO_CONCURRENCY } from './concurrency';
import { MigrationInputError, normalizeDeclarations } from './declarations';
import { isExpectedInputFailure } from './discovery';
import {
  assertUnambiguousMigrationText,
  MigrationJsoncParseError,
} from './jsonc-validation';
import { type MigrationPlanningState, planningView } from './planning-state';
import { isInsideOrSameDirectory } from './split-mixed';
import { readMigrationTarget } from './targets';
import { migrateTsconfigObject, relativeConfigPath } from './transform';
import type { MigrationTarget } from './types';

type PrefetchedFileResult =
  | { content: string; ok: true }
  | { error: unknown; ok: false };

async function capture(
  state: MigrationPlanningState,
  file: string,
  prefetched?: ReadonlyMap<string, PrefetchedFileResult>,
): Promise<void> {
  try {
    const cached = prefetched?.get(file);
    if (cached !== undefined) {
      if (!cached.ok) throw cached.error;
      state.snapshot.set(file, cached.content);
      return;
    }
    state.snapshot.set(file, await readFile(file, 'utf8'));
  } catch (error) {
    if (!isExpectedInputFailure(error)) throw error;
    state.failedInputs.set(file, stripVTControlCharacters(error.message));
  }
}

async function prefetchSeedFiles(
  files: readonly string[],
): Promise<Map<string, PrefetchedFileResult>> {
  const results = await mapBounded(
    files,
    MIGRATION_IO_CONCURRENCY,
    async (file): Promise<PrefetchedFileResult> => {
      try {
        return { content: await readFile(file, 'utf8'), ok: true };
      } catch (error) {
        return { error, ok: false };
      }
    },
  );
  const map = new Map<string, PrefetchedFileResult>();
  for (const [index, file] of files.entries()) {
    map.set(file, results[index]!);
  }
  return map;
}

function isReadableMigrationText(
  state: MigrationPlanningState,
  target: MigrationTarget,
): boolean {
  try {
    assertUnambiguousMigrationText(target.originalContent);
    return true;
  } catch (error) {
    if (error instanceof MigrationJsoncParseError) {
      state.failedInputs.set(target.configPath, error.message);
      return false;
    }
    state.blockedTargets.add(target.configPath);
    state.incomplete = true;
    state.records.push({
      configPath: target.configPath,
      kind: 'ambiguous-input',
      message: formatErrorMessage(error),
    });
    return true;
  }
}

function register(
  state: MigrationPlanningState,
  target: MigrationTarget,
): void {
  if (!isReadableMigrationText(state, target)) return;
  validateUserMaintainedLiminaTsconfigMetadata({
    ...target,
    rootDir: state.config.rootDir,
  });
  state.targets.set(target.configPath, target);
  state.objects.set(
    target.configPath,
    migrateTsconfigObject({
      ...target,
      isLiminaSolution: target.isTypeScriptSolution,
      rootDir: state.config.rootDir,
    }),
  );
  state.records.push({
    configPath: target.configPath,
    kind: 'parsed',
    original: target.configObject,
    message: target.isTypeScriptSolution
      ? 'solution; compiler options retained'
      : 'source; compiler options retained',
  });
}

async function parseTarget(
  state: MigrationPlanningState,
  file: string,
  checkerName?: CheckerName,
): Promise<void> {
  try {
    register(
      state,
      await readMigrationTarget({
        config: state.config,
        configPath: file,
        checkerName,
        planningVirtualFiles: state.snapshot,
      }),
    );
  } catch (error) {
    if (!isExpectedInputFailure(error)) throw error;
    state.failedInputs.set(file, stripVTControlCharacters(error.message));
  }
}

type PrevalidatedOutputResult =
  | {
      ok: true;
      outputRoot: string;
      problem: Awaited<ReturnType<OutputRootValidator>>;
    }
  | { error: unknown; ok: false; outputRoot: string };

interface DeclarationInventory {
  prevalidatedOutputs: ReadonlyMap<string, PrevalidatedOutputResult>;
  state: MigrationPlanningState;
  validateOutput: OutputRootValidator;
  validTargets: Set<string>;
  view: ResolvedLiminaInputs;
  virtualFiles: Map<string, string>;
}

function preserveFailedSolution(
  state: MigrationPlanningState,
  file: string,
  error: Error,
): void {
  state.incomplete = true;
  state.records.push({
    configPath: file,
    kind: 'unresolved-solution-declaration',
    original: state.targets.get(file)!.configObject,
    message: error.message,
  });
}

function isolateDeclaration(
  options: DeclarationInventory,
  file: string,
  error: Error,
): void {
  if (options.state.targets.get(file)!.isTypeScriptSolution) {
    preserveFailedSolution(options.state, file, error);
    return;
  }
  options.state.failedInputs.set(file, stripVTControlCharacters(error.message));
  options.state.objects.delete(file);
  options.validTargets.delete(file);
  const original = options.state.snapshot.get(file);
  if (original === undefined) {
    options.virtualFiles.delete(file);
    return;
  }
  options.virtualFiles.set(file, original);
}

function outputProblemMessage(problem: {
  reason?: string;
  title: string;
}): string {
  return problem.reason ?? problem.title;
}

function candidateExistingOutputRoot(
  view: ResolvedLiminaInputs,
  file: string,
  object: Record<string, unknown>,
): string | undefined {
  const metadata = object.liminaOptions;
  if (!isPlainRecord(metadata) || !isPlainRecord(metadata.outputs))
    return undefined;
  const outputs = { ...metadata.outputs };
  for (const field of ['outDir', 'rootDir'] as const) {
    const value = outputs[field];
    if (typeof value === 'string' && path.isAbsolute(value)) {
      outputs[field] = relativeConfigPath(file, value);
    }
  }
  const read = readOutputDeclaration(view, file, {
    ...object,
    liminaOptions: { ...metadata, outputs },
  });
  return read.outputs
    ? normalizeAbsolutePath(
        path.resolve(
          path.dirname(file),
          read.outputs.values.outDir ?? './dist',
        ),
      )
    : undefined;
}

async function prevalidateExistingOutputs(
  state: MigrationPlanningState,
  view: ResolvedLiminaInputs,
  validateOutput: OutputRootValidator,
): Promise<Map<string, PrevalidatedOutputResult>> {
  const candidates: { file: string; outputRoot: string }[] = [];
  for (const [file, object] of state.objects) {
    const outputRoot = candidateExistingOutputRoot(view, file, object);
    if (outputRoot !== undefined) candidates.push({ file, outputRoot });
  }
  const results = await mapBounded(
    candidates,
    MIGRATION_IO_CONCURRENCY,
    async ({ file, outputRoot }): Promise<PrevalidatedOutputResult> => {
      try {
        return {
          ok: true,
          outputRoot,
          problem: await validateOutput(file, outputRoot),
        };
      } catch (error) {
        return { error, ok: false, outputRoot };
      }
    },
  );
  const prevalidated = new Map<string, PrevalidatedOutputResult>();
  for (const [index, candidate] of candidates.entries()) {
    prevalidated.set(candidate.file, results[index]!);
  }
  return prevalidated;
}

async function validateExistingOutput(
  options: DeclarationInventory,
  file: string,
): Promise<void> {
  const object = options.state.objects.get(file)!;
  if (object.liminaOptions === undefined) return;
  const read = readOutputOptions(options.view, file, object);
  if (!read.outputs) return;
  const prevalidated = options.prevalidatedOutputs.get(file);
  let problem: Awaited<ReturnType<OutputRootValidator>>;
  if (
    prevalidated !== undefined &&
    prevalidated.outputRoot === read.outputs.outDir
  ) {
    if (!prevalidated.ok) throw prevalidated.error;
    problem = prevalidated.problem;
  } else {
    problem = await options.validateOutput(file, read.outputs.outDir);
  }
  if (problem) throw new MigrationInputError(outputProblemMessage(problem));
}

function normalize(options: DeclarationInventory, file: string): void {
  const object = options.state.objects.get(file)!;
  if (object.liminaOptions === undefined) return;
  normalizeDeclarations({
    config: options.view,
    configPath: file,
    object,
    validTargets: options.validTargets,
    records: options.state.records,
  });
  options.virtualFiles.set(file, JSON.stringify(object));
}

async function normalizeTarget(
  options: DeclarationInventory,
  file: string,
): Promise<void> {
  try {
    normalize(options, file);
    await validateExistingOutput(options, file);
  } catch (error) {
    if (!isExpectedInputFailure(error)) throw error;
    isolateDeclaration(options, file, error);
  }
}

function workspaceDescriptorInputs(state: MigrationPlanningState): string[] {
  const root = state.config.governanceRoot;
  return root.kind === 'workspace' ? [root.descriptor.path] : [];
}
async function captureDiscoveryInputs(
  state: MigrationPlanningState,
  workspace: Awaited<ReturnType<typeof collectWorkspaceInputSnapshot>>,
): Promise<void> {
  const inputs = [
    ...new Set([
      state.config.governanceRoot.manifestPath,
      ...workspaceDescriptorInputs(state),
      ...workspace.packages.map((owner) =>
        path.join(owner.directory, 'package.json'),
      ),
      ...workspace.islands.universe
        .filter((candidate) => candidate.kind !== 'tsconfig')
        .map((candidate) => candidate.path),
    ]),
  ];
  const contents = await mapBounded(inputs, MIGRATION_IO_CONCURRENCY, (input) =>
    readFile(input, 'utf8'),
  );
  for (const [index, input] of inputs.entries()) {
    state.discoveryInputs.set(input, contents[index]!);
  }
}

// The descriptor walker intentionally skips links. Compare unlisted references
// only within an activated package, without reading a target as an input.
function unlistedReferences(
  state: MigrationPlanningState,
  workspace: Awaited<ReturnType<typeof collectWorkspaceInputSnapshot>>,
): string[] {
  const visited = new Set(state.paths);
  const inRegion = createConfigAliasGuard({
    activatedPackageRoots: workspace.activatedPackageRoots,
    boundaries: workspace.islands.boundaries,
  });
  return state.referencedBy
    .keys()
    .filter((file) => !visited.has(file) && inRegion(file))
    .toArray();
}

async function inventoryDeclarations(
  state: MigrationPlanningState,
): Promise<void> {
  const workspace = await collectWorkspaceInputSnapshot({
    config: state.config,
    rawPackages: await collectRawWorkspacePackages(state.config),
  });
  const validTargets = new Set(
    state.targets
      .values()
      .filter((target) => !target.isTypeScriptSolution)
      .map((target) => target.configPath),
  );
  const initialView = planningView(state);
  const virtualFiles = new Map(initialView.virtualFiles);
  const view: ResolvedLiminaInputs = { ...initialView, virtualFiles };
  const validateOutput = createOutputRootValidator(
    view,
    workspace.activatedPackageRoots,
  );
  const [, prevalidatedOutputs] = await Promise.all([
    captureDiscoveryInputs(state, workspace),
    prevalidateExistingOutputs(state, view, validateOutput),
  ]);
  const options: DeclarationInventory = {
    prevalidatedOutputs,
    state,
    validateOutput,
    validTargets,
    view,
    virtualFiles,
  };
  for (const file of state.objects.keys()) await normalizeTarget(options, file);
  if (state.failedInputs.size > 0)
    await protectReferencedAliases(state, unlistedReferences(state, workspace));
  const sourceFiles = state.objects
    .keys()
    .filter((file) => !state.targets.get(file)!.isTypeScriptSolution)
    .toArray();
  // All failures are known before pruning remaining incoming declarations.
  for (const file of sourceFiles) normalize(options, file);
}

function collectImplicitReferenceTargets(
  configPath: string,
  configObject: Record<string, unknown>,
): string[] {
  const metadata = configObject.liminaOptions;
  if (!isPlainRecord(metadata)) return [];
  const entries = Array.isArray(metadata.implicitRefs)
    ? metadata.implicitRefs
    : isPlainRecord(metadata.implicitRefs)
      ? [metadata.implicitRefs]
      : [];
  return entries.flatMap((entry) =>
    isPlainRecord(entry) &&
    typeof entry.path === 'string' &&
    entry.path.trim() !== ''
      ? [resolveReferencePath(configPath, entry.path.trim())]
      : [],
  );
}

async function visitEntryClosure(options: {
  deferredNamed?: ReadonlyMap<string, CheckerName>;
  prefetched: ReadonlyMap<string, PrefetchedFileResult>;
  regionConfigs: ReadonlySet<string>;
  seeds: readonly [string, CheckerName | undefined][];
  state: MigrationPlanningState;
  visited: Set<string>;
}): Promise<void> {
  const pending = [...options.seeds].toReversed();
  while (pending.length > 0) {
    const [file, checkerName] = pending.pop()!;
    if (!options.regionConfigs.has(file) || options.visited.has(file)) continue;
    options.visited.add(file);
    await capture(options.state, file, options.prefetched);
    if (options.state.failedInputs.has(file)) continue;
    await parseTarget(options.state, file, checkerName);
    const target = options.state.targets.get(file);
    if (!target) continue;
    const { references } = collectReferencePathInfosFromConfigObject(
      options.state.config.rootDir,
      file,
      target.configObject,
    );
    const baseDirectory = path.dirname(file);
    const isDefaultConfig = isDefaultTsconfigPath(file);
    const nextTargets: [string, CheckerName | undefined][] = [
      ...references.map(
        ({ resolvedPath }): [string, CheckerName | undefined] => [
          resolvedPath,
          target.isTypeScriptSolution ||
          (isDefaultConfig &&
            isInsideOrSameDirectory(baseDirectory, path.dirname(resolvedPath)))
            ? checkerName
            : undefined,
        ],
      ),
      ...collectImplicitReferenceTargets(file, target.configObject).map(
        (resolvedPath): [string, CheckerName | undefined] => [
          resolvedPath,
          undefined,
        ],
      ),
    ];
    for (const [resolvedPath, nextChecker] of nextTargets.toReversed()) {
      if (resolvedPath !== file) {
        const parents =
          options.state.referencedBy.get(resolvedPath) ?? new Set<string>();
        parents.add(file);
        options.state.referencedBy.set(resolvedPath, parents);
      }
      if (
        !options.regionConfigs.has(resolvedPath) ||
        options.visited.has(resolvedPath) ||
        options.deferredNamed?.has(resolvedPath)
      )
        continue;
      pending.push([resolvedPath, nextChecker]);
    }
  }
}

export interface MigrationEntries {
  owners: ReadonlyMap<string, string>;
  named: ReadonlyMap<string, CheckerName>;
  automatic: readonly string[];
}

export async function inventory(
  state: MigrationPlanningState,
  owners: ReadonlyMap<string, string>,
): Promise<MigrationEntries> {
  await captureConfig(state);
  const paths = owners
    .keys()
    .toArray()
    .sort((a, b) => Number(a > b) - Number(a < b));
  const regionConfigs = new Set(paths);
  const named = await readNamedInputEntries(state.config, paths);
  const automatic = await readAutoInputEntries(state.config, paths, (file) =>
    owners.get(file),
  );
  const seedFiles = [
    ...new Set([
      ...named.keys().filter((file) => regionConfigs.has(file)),
      ...automatic.filter((file) => regionConfigs.has(file)),
    ]),
  ];
  const prefetched = await prefetchSeedFiles(seedFiles);
  const visited = new Set<string>();
  // Named entries establish the parse context for their solution members.
  await visitEntryClosure({
    deferredNamed: named,
    prefetched,
    regionConfigs,
    seeds: [...named],
    state,
    visited,
  });
  await visitEntryClosure({
    prefetched,
    regionConfigs,
    seeds: automatic
      .filter((file) => !visited.has(file))
      .map((file) => [file, undefined]),
    state,
    visited,
  });
  state.paths = [...visited].sort(
    (left, right) => Number(left > right) - Number(left < right),
  );
  await inventoryDeclarations(state);
  return { owners, named, automatic };
}

async function captureConfig(state: MigrationPlanningState): Promise<void> {
  if (state.config.configPath !== undefined)
    state.snapshot.set(
      state.config.configPath,
      await readFile(state.config.configPath, 'utf8'),
    );
}
