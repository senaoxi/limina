import type { CheckerName } from 'limina/internal/config/runner';
import {
  isDefaultTsconfigPath,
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
import { validateOutputRoot } from 'limina/internal/core/workspace/validated/outputs/validation';
import { formatErrorMessage } from 'limina/internal/logger';
import { isPlainRecord } from 'limina/internal/utils/values';
import { readFile } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';
import path from 'pathe';
import { protectReferencedAliases } from './automatic-isolation';
import { MigrationInputError, normalizeDeclarations } from './declarations';
import { isExpectedInputFailure } from './discovery';
import {
  assertUnambiguousMigrationText,
  MigrationJsoncParseError,
} from './jsonc-validation';
import { type MigrationPlanningState, planningView } from './planning-state';
import { isInsideOrSameDirectory } from './split-mixed';
import { readMigrationTarget } from './targets';
import { migrateTsconfigObject } from './transform';
import type { MigrationTarget } from './types';

async function capture(
  state: MigrationPlanningState,
  file: string,
): Promise<void> {
  try {
    state.snapshot.set(file, await readFile(file, 'utf8'));
  } catch (error) {
    if (!isExpectedInputFailure(error)) throw error;
    state.failedInputs.set(file, stripVTControlCharacters(error.message));
  }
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

interface DeclarationInventory {
  state: MigrationPlanningState;
  validTargets: Set<string>;
  activatedPackageRoots: readonly string[];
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
}

function outputProblemMessage(problem: {
  reason?: string;
  title: string;
}): string {
  return problem.reason ?? problem.title;
}

async function validateExistingOutput(
  options: DeclarationInventory,
  file: string,
): Promise<void> {
  const config = planningView(options.state);
  const read = readOutputOptions(
    config,
    file,
    options.state.objects.get(file)!,
  );
  if (!read.outputs) return;
  const problem = await validateOutputRoot({
    config,
    activatedPackageRoots: options.activatedPackageRoots,
    declaredAt: file,
    outputRoot: read.outputs.outDir,
  });
  if (problem) throw new MigrationInputError(outputProblemMessage(problem));
}

function normalize(options: DeclarationInventory, file: string): void {
  normalizeDeclarations({
    config: planningView(options.state),
    configPath: file,
    object: options.state.objects.get(file)!,
    validTargets: options.validTargets,
    records: options.state.records,
  });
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
  const inputs = new Set([
    state.config.governanceRoot.manifestPath,
    ...workspaceDescriptorInputs(state),
    ...workspace.packages.map((owner) =>
      path.join(owner.directory, 'package.json'),
    ),
    ...workspace.islands.universe
      .filter((candidate) => candidate.kind !== 'tsconfig')
      .map((candidate) => candidate.path),
  ]);
  for (const input of inputs)
    state.discoveryInputs.set(input, await readFile(input, 'utf8'));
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
  const options = {
    state,
    validTargets,
    activatedPackageRoots: workspace.activatedPackageRoots,
  };
  await captureDiscoveryInputs(state, workspace);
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
    await capture(options.state, file);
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
  const visited = new Set<string>();
  // Named entries establish the parse context for their solution members.
  await visitEntryClosure({
    deferredNamed: named,
    regionConfigs,
    seeds: [...named],
    state,
    visited,
  });
  await visitEntryClosure({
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
