import { readJsonConfig } from '#core/tsconfig/actions';
import {
  compareCodeUnits,
  uniqueCodeUnitSortedStrings as uniqueSortedStrings,
} from '#utils/collections';
import {
  isInsideNodeModules,
  isPathInsideDirectory,
  normalizeAbsolutePath,
} from '#utils/path';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs';
import path from 'pathe';
import { effectiveConfigVersion } from '../config/analysis-version';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { prepareSourceProjectEntries } from '../core/facts/source-projects';
import { createUnitByProjectPath } from '../core/project-dependencies/project-alignment';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import {
  computeWorkspaceDigest,
  hashGovernanceInput,
} from '../governance/digests';
import {
  sourceImportDigest,
  type SourceImportInput,
} from '../governance/source-imports';
import {
  computeSourceImportPolicyDigests,
  createGeneratedGraphPathAliases,
  sourceConfigPaths,
} from '../governance/source-inputs';
import type { GovernanceInput } from '../governance/subscriptions';
import { collectProofCoverageData } from '../proof/daemon-proof-check';
import { collectTsconfigOverlap } from '../source-check/governance-overlap-findings';
import { getRootKnipConfigPath } from '../source-check/knip/root-config';
import { collectKnipConfigClosure } from '../source-check/knip/routing';
import { collectOwnerSourceModuleSets } from '../source-check/knip/unused';
import { collectSourceProjectOwners } from '../source-check/source-projects';
import type { SourceProjectEntry } from '../source-check/source-types';
import { collectTsconfigGovernance } from '../source-check/tsconfig-governance-collection';
import type { ComputedSnapshot } from './compute-service';
import type { PrepareResponse } from './compute-snapshot';
import type { FactMetrics } from './fact-manifest';
import type {
  DerivedReferenceGraphData,
  SourceImportPolicyData,
  SourceKnipPlanData,
  SourceProjectManifestEntry,
  SourceProjectsManifestData,
  SourceRoutesData,
} from './protocol';
import type { SnapshotFacts } from './snapshot-facts';

const transientLiminaSegments = new Set([
  '.state',
  'cache',
  'check',
  'profiles',
  'source-check',
  'tsbuildinfo',
]);
const ignoredStampDirectories = new Set([
  '.git',
  '.limina',
  '.tsbuild',
  'node_modules',
]);
const lockfileNames = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
] as const;

export interface CachedSourceProjectFacts {
  readonly digest: string;
  readonly imports: readonly SourceImportInput[];
}

export function isTransientLiminaPath(normalized: string): boolean {
  const segments = normalized.split('/');
  const index = segments.indexOf('.limina');
  if (index === -1) return false;
  const child = segments[index + 1];
  return child === undefined || transientLiminaSegments.has(child);
}

function collectDirectoryAncestors(
  startDirectory: string,
  normalizedRoot: string,
  observed: Set<string>,
  shouldIncludeAncestors: boolean,
): void {
  let directory = startDirectory;
  for (;;) {
    if (directory === normalizedRoot) {
      observed.add(directory);
      return;
    }
    if (
      observed.has(directory) ||
      !isPathInsideDirectory(directory, normalizedRoot)
    ) {
      return;
    }
    const relative = path.relative(normalizedRoot, directory);
    if (
      relative === '' ||
      relative
        .split('/')
        .every((segment) => !ignoredStampDirectories.has(segment))
    ) {
      observed.add(directory);
    }
    if (!shouldIncludeAncestors) return;
    const parent = path.dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

export function addObservedParentDirectories(
  files: ReadonlySet<string>,
  root: string,
  shouldIncludeAncestors = false,
): Set<string> {
  const normalizedRoot = normalizeAbsolutePath(root);
  const observed = new Set(files);
  for (const file of files) {
    if (file === normalizedRoot || !isPathInsideDirectory(file, normalizedRoot))
      continue;
    collectDirectoryAncestors(
      path.dirname(file),
      normalizedRoot,
      observed,
      shouldIncludeAncestors,
    );
  }
  return observed;
}

function directoryEntryKind(entry: {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}): string {
  if (entry.isDirectory()) return 'd';
  if (entry.isSymbolicLink()) return 'l';
  return entry.isFile() ? 'f' : 'o';
}

function directoryEntriesDigest(directory: string): string {
  const entries = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => !ignoredStampDirectories.has(entry.name))
    .map((entry) => `${entry.name}\t${directoryEntryKind(entry)}`)
    .sort(compareCodeUnits);
  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(entry);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function statStamp(filePath: string, previous?: string): string {
  try {
    const stat = lstatSync(filePath, { bigint: true });
    if (stat.isDirectory()) {
      const prefix = `d:${stat.dev}:${stat.ino}|${stat.mtimeNs}:${stat.ctimeNs}|`;
      return previous?.startsWith(prefix)
        ? previous
        : `${prefix}${directoryEntriesDigest(filePath)}`;
    }
    if (stat.isSymbolicLink()) {
      const real = statSync(filePath, { bigint: true });
      return `l:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${real.dev}:${real.ino}:${real.size}:${real.mtimeNs}:${real.ctimeNs}`;
    }
    return `f:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return 'missing';
  }
}

export function captureStamps(
  files: Iterable<string>,
  previous?: ReadonlyMap<string, string>,
): Map<string, string> {
  const stamps = new Map<string, string>();
  for (const file of files) {
    const normalized = normalizeAbsolutePath(file);
    if (!stamps.has(normalized)) {
      stamps.set(normalized, statStamp(normalized, previous?.get(normalized)));
    }
  }
  return stamps;
}

function isDirectoryStampCurrent(
  directoryPath: string,
  expected: string,
  stamps: Map<string, string>,
): boolean {
  let stat;
  try {
    stat = lstatSync(directoryPath, { bigint: true });
  } catch {
    return false;
  }
  if (!stat.isDirectory()) return false;
  const [expectedId, expectedTimes, expectedDigest] = expected.split('|', 3);
  const currentId = `d:${stat.dev}:${stat.ino}`;
  if (expectedId !== currentId) return false;
  const currentTimes = `${stat.mtimeNs}:${stat.ctimeNs}`;
  if (expectedTimes === currentTimes) return true;
  let currentDigest;
  try {
    currentDigest = directoryEntriesDigest(directoryPath);
  } catch {
    return false;
  }
  if (currentDigest !== expectedDigest) return false;
  // Only ignored entries (e.g. `.tsbuild` or `.limina`) updated mtime/ctime;
  // refresh the fast-path timestamp while keeping the same directory digest.
  stamps.set(directoryPath, `${currentId}|${currentTimes}|${currentDigest}`);
  return true;
}

export function areStampsCurrent(
  stamps: Map<string, string>,
  excluded?: ReadonlySet<string>,
  hasSameContent?: (file: string) => boolean,
): boolean {
  for (const [file, expected] of stamps) {
    if (excluded?.has(file)) continue;
    if (expected.startsWith('d:')) {
      if (!isDirectoryStampCurrent(file, expected, stamps)) return false;
      continue;
    }
    const current = statStamp(file);
    if (current === expected) continue;
    if (
      !expected.startsWith('f:') ||
      !current.startsWith('f:') ||
      !hasSameContent?.(file) ||
      statStamp(file) !== current
    )
      return false;
    stamps.set(file, current);
  }
  return true;
}

export function collectStaleFileStamps(
  stamps: Map<string, string>,
  isEligibleFile: (filePath: string) => boolean,
  maxChangedFiles: number,
): Map<string, string> | undefined {
  const changed = new Map<string, string>();
  for (const [file, expected] of stamps) {
    if (expected.startsWith('d:')) {
      if (!isDirectoryStampCurrent(file, expected, stamps)) return undefined;
      continue;
    }
    const current = statStamp(file);
    if (current === expected) continue;
    if (!isEligibleFile(file) || !current.startsWith('f:')) return undefined;
    changed.set(file, current);
    if (changed.size > maxChangedFiles) return undefined;
  }
  return changed;
}

function addFilteredPath(target: Set<string>, rawPath: string): void {
  const normalized = normalizeAbsolutePath(rawPath);
  if (!isTransientLiminaPath(normalized) && !isInsideNodeModules(normalized)) {
    target.add(normalized);
  }
}

export async function buildProofCoverageEntry(options: {
  readonly allowlistPaths: readonly string[];
  readonly activeSnapshot: ComputedSnapshot;
  readonly baseObservedPaths: ReadonlySet<string>;
  readonly root: string;
  readonly workspaceLookup: WorkspaceLookupIndex;
}): Promise<{
  readonly allowlistPaths: readonly string[];
  readonly slices: GovernanceInput[];
  readonly stamps: Map<string, string>;
}> {
  const { activeSnapshot, baseObservedPaths, root, workspaceLookup } = options;
  const { config, graph, preflight, workspaceContext } = activeSnapshot;
  if (graph.purpose !== 'complete') {
    throw new Error('Proof coverage requires a complete prepared graph.');
  }
  const allowlistPaths = uniqueSortedStrings(options.allowlistPaths);
  const extraInputs =
    activeSnapshot.graphRoutes === undefined ||
    activeSnapshot.entryRoutes === undefined ||
    activeSnapshot.expectedSourceFiles === undefined
      ? new EpochInputs(preflight.getAnalysisCache()?.cache.inputs)
      : undefined;
  const loadRoutes = async () => {
    const [graphCollection, entryCollection, expected] = await Promise.all([
      activeSnapshot.graphRoutes ?? preflight.ensureGraphProjectRoutes(),
      activeSnapshot.entryRoutes ?? preflight.ensureCheckerEntryProjectRoutes(),
      activeSnapshot.expectedSourceFiles === undefined
        ? (async () =>
            [...(await preflight.ensureExpectedSourceFiles())].sort(
              compareCodeUnits,
            ))()
        : Promise.resolve(activeSnapshot.expectedSourceFiles),
    ]);
    return { entryCollection, expected, graphCollection };
  };
  const { entryCollection, expected, graphCollection } =
    extraInputs === undefined
      ? await loadRoutes()
      : await extraInputs.collect(loadRoutes);

  const slices = collectProofCoverageData({
    allowlistPaths,
    config,
    entryCollection,
    expectedSourceFiles: expected,
    generatedGraph: graph,
    graphCollection,
    projectConfigCache: preflight.providers.projectConfigs,
    workspaceContext,
    workspaceLookup,
  });

  const observed = new Set(baseObservedPaths);
  addFilteredPath(observed, root);
  for (const file of expected) addFilteredPath(observed, file);
  for (const file of allowlistPaths) addFilteredPath(observed, file);
  if (activeSnapshot.proofInputs !== undefined) {
    for (const file of activeSnapshot.proofInputs.paths) {
      addFilteredPath(observed, file);
    }
  }
  if (extraInputs !== undefined) {
    for (const file of extraInputs.paths) addFilteredPath(observed, file);
  }
  return {
    allowlistPaths,
    slices,
    stamps: captureStamps(addObservedParentDirectories(observed, root)),
  };
}

export interface SourceDirectory {
  readonly manifest: SourceProjectsManifestData;
  readonly byTarget: ReadonlyMap<string, SourceProjectManifestEntry>;
}

export interface SourcePreparation {
  readonly snapshot: ComputedSnapshot;
  readonly entries: readonly SourceProjectEntry[];
  readonly inputs: EpochInputs;
}

export async function buildSourceDirectory(options: {
  readonly activeSnapshot: ComputedSnapshot;
  readonly baseObservedPaths: ReadonlySet<string>;
  readonly derived: DerivedReferenceGraphData;
  readonly graphVersion: number;
  readonly graphRoute: NonNullable<PrepareResponse['graphRoute']>;
  readonly root: string;
  readonly workspaceLookup: WorkspaceLookupIndex;
  readonly workspacePathIndex: WorkspaceRegionPathIndex;
}): Promise<{
  directory: SourceDirectory;
  preparation: SourcePreparation;
  slices: GovernanceInput[];
  stamps: Map<string, string>;
}> {
  const {
    activeSnapshot: snapshot,
    baseObservedPaths,
    derived,
    graphVersion,
    graphRoute,
    root,
    workspaceLookup,
    workspacePathIndex,
  } = options;
  const {
    config,
    graph,
    packageOwners,
    preflight,
    workspaceContext,
    workspacePackages,
  } = snapshot;
  if (graph.purpose !== 'complete')
    throw new Error('Source requires a complete graph.');
  const inputs = new EpochInputs(preflight.getAnalysisCache()?.cache.inputs);
  const entries = await inputs.run(() =>
    prepareSourceProjectEntries({
      generatedGraph: graph,
      graphRoute,
      pathIndex: workspacePathIndex,
      providers: preflight.providers,
      rootDir: config.rootDir,
      workspaceLookup,
    }),
  );
  const configPaths = sourceConfigPaths(graph);
  const scopeOptions = {
    config,
    configPaths,
    generatedGraph: graph,
    projectConfigCache: preflight.providers.projectConfigs,
    workspaceLookup,
  };
  const collection = collectTsconfigGovernance(scopeOptions);
  const overlap = collectTsconfigOverlap({ ...scopeOptions, ...collection });
  const routes: SourceRoutesData = {
    diagnostics: derived.routeDiagnostics ?? [],
    projectCount: graphRoute.projectExtensionsByPath.size,
  };
  const slices: GovernanceInput[] = [
    {
      kind: 'source-routes',
      dataVersion: hashGovernanceInput(routes),
      payload: routes,
    },
    {
      kind: 'source-tsconfig-overlap',
      dataVersion: hashGovernanceInput(overlap),
      payload: overlap,
    },
  ];
  for (const scope of collection.scopes) {
    slices.push({
      kind: 'source-tsconfig-scope',
      target: scope.configPath,
      payload: scope,
      dataVersion: hashGovernanceInput([
        collection.context,
        readJsonConfig(config, scope.configPath),
        scope,
      ]),
    });
  }
  const policyInputs: SourceImportPolicyData = {
    pathAliases: createGeneratedGraphPathAliases(graph),
    solutionConfigPaths: derived.solutionNodes ?? [],
    sourceConfigPaths: graph.ownershipPlan.typeConfigs.keys().toArray(),
    packageOwners,
    workspaceContext,
    workspacePackages,
  };
  const { policy, imports, contexts } = computeSourceImportPolicyDigests({
    config,
    ...policyInputs,
    entries,
    workspaceDigest: computeWorkspaceDigest(snapshot),
  });
  slices.push({
    kind: 'source-import-policy',
    dataVersion: policy,
    payload: policyInputs,
  });

  const observed = new Set(baseObservedPaths);
  addFilteredPath(observed, root);
  for (const file of configPaths) addFilteredPath(observed, file);
  for (const file of inputs.paths) addFilteredPath(observed, file);
  const units = createUnitByProjectPath(graph);
  const byTarget = new Map<string, SourceProjectManifestEntry>();
  for (const entry of entries) {
    const { project, companionFileNames, fileNames, checkerNames } = entry;
    const { configPath, resolverConfigPath } = project;
    const target = units.get(configPath)?.configPath ?? resolverConfigPath;
    if (!Object.hasOwn(derived.nodeCheckers, target) || byTarget.has(target)) {
      throw new Error(`Invalid or ambiguous source graph node ${target}.`);
    }
    const context = { checkerNames, configPath, resolverConfigPath };
    const contextVersion = contexts.get(configPath)!;
    byTarget.set(target, {
      ...context,
      target,
      policyDigest: imports.get(configPath)!,
    });
    const hasCompanion = existsSync(resolverConfigPath);
    const owners = collectSourceProjectOwners(
      config,
      entry,
      workspaceLookup,
      hasCompanion,
    );
    slices.push(
      { kind: 'source-project-context', target, dataVersion: contextVersion },
      {
        kind: 'source-project-ownership',
        target,
        payload: owners,
        dataVersion: hashGovernanceInput([
          context,
          hasCompanion,
          project.ownedFileNames,
          companionFileNames,
          owners,
        ]),
      },
    );
    addFilteredPath(observed, configPath);
    addFilteredPath(observed, resolverConfigPath);
    for (const file of fileNames) addFilteredPath(observed, file);
    for (const file of companionFileNames) addFilteredPath(observed, file);
  }
  const manifest = {
    graphVersion,
    configPaths,
    projects: byTarget.values().toArray(),
  };
  return {
    directory: { manifest, byTarget },
    preparation: { snapshot, entries, inputs },
    slices,
    stamps: captureStamps(addObservedParentDirectories(observed, root)),
  };
}

// Only the selected paths are collected. The original entry set still defines
// the workspace boundary, including projects with no requested payload.
export async function collectSourceRows(options: {
  readonly preparation: SourcePreparation;
  readonly targetPaths: ReadonlySet<string>;
  readonly cache: ReadonlyMap<string, CachedSourceProjectFacts>;
  readonly snapshotFacts: SnapshotFacts;
  readonly snapshotId: string;
  readonly signal: AbortSignal;
  readonly root: string;
}): Promise<{
  rows: Map<string, CachedSourceProjectFacts>;
  metrics: FactMetrics;
  observed: Set<string>;
}> {
  const {
    preparation,
    targetPaths,
    cache,
    snapshotFacts,
    snapshotId,
    signal,
    root,
  } = options;
  const { snapshot, entries, inputs } = preparation;
  const known = new Map<string, string>();
  for (const path of targetPaths) {
    const row = cache.get(path);
    if (row) known.set(path, row.digest);
  }
  const live = await snapshotFacts.prepare(
    snapshot,
    {
      configVersion: effectiveConfigVersion(snapshot.config),
      domain: 'source',
      generation: snapshot.generation,
      known,
      snapshotId,
    },
    signal,
    false,
    { entries, inputs, targetPaths },
  );
  const rows = new Map<string, CachedSourceProjectFacts>();
  const reuse = (path: string, digest: string) => {
    const cached = cache.get(path);
    if (cached?.digest !== digest)
      throw new Error('Missing cached daemon source project facts.');
    rows.set(path, cached);
  };
  for (const match of live.manifest.matches)
    reuse(match.projectPath, match.matchedDigest);
  let offset = 0;
  while (offset < live.manifest.projects.length) {
    const { sourceFacts } = live.read(offset);
    if (sourceFacts.length === 0)
      throw new Error('Incomplete source fact page.');
    offset += sourceFacts.length;
    for (const row of sourceFacts) {
      if ('imports' in row)
        rows.set(row.projectPath, {
          digest: row.digest ?? sourceImportDigest(row.imports),
          imports: row.imports,
        });
      else reuse(row.projectPath, row.matchedDigest);
    }
  }
  await live.complete();
  const observed = new Set<string>();
  for (const file of live.observedPaths()) addFilteredPath(observed, file);
  return {
    rows,
    metrics: live.manifest.metrics,
    observed: addObservedParentDirectories(observed, root),
  };
}

export async function buildSourceKnipPlanEntry(options: {
  readonly activeSnapshot: ComputedSnapshot;
  readonly baseObservedPaths: ReadonlySet<string>;
  readonly entries?: readonly SourceProjectEntry[];
  readonly graphRoute: NonNullable<PrepareResponse['graphRoute']>;
  readonly root: string;
  readonly workspaceLookup: WorkspaceLookupIndex;
  readonly workspacePathIndex: WorkspaceRegionPathIndex;
}): Promise<{
  readonly payload: SourceKnipPlanData;
  readonly stamps: Map<string, string>;
}> {
  const {
    activeSnapshot,
    baseObservedPaths,
    graphRoute,
    root,
    workspaceLookup,
    workspacePathIndex,
  } = options;
  const {
    config,
    graph,
    preflight,
    workspaceContext,
    workspaceDependencyDeclarations,
    workspacePackages,
  } = activeSnapshot;
  if (graph.purpose !== 'complete') {
    throw new Error('Source Knip plan requires a complete graph.');
  }
  const sourceProjectEntries =
    options.entries ??
    (await prepareSourceProjectEntries({
      generatedGraph: graph,
      graphRoute,
      pathIndex: workspacePathIndex,
      providers: preflight.providers,
      rootDir: config.rootDir,
      workspaceLookup,
    }));
  const ownerModuleSets = collectOwnerSourceModuleSets({
    pathIndex: workspacePathIndex,
    sourceProjectEntries,
    workspaceContext,
    workspaceLookup,
  });
  const { generatedFiles, generatedKnipConfigs, generatedKnipDiagnostics } =
    graph;
  const closure = collectKnipConfigClosure(
    generatedKnipConfigs.flatMap((entry) => entry.references),
    generatedFiles,
  );
  const generatedFilesSlice = new Map<string, string>();
  for (const file of closure) {
    const content = generatedFiles.get(file);
    if (content !== undefined) {
      generatedFilesSlice.set(file, content);
    }
  }

  // External plugins can read additional workspace files. The client runs
  // Knip on every check. Only retain the inputs needed to reuse its plan.
  const observed = new Set(baseObservedPaths);
  addFilteredPath(observed, root);
  addFilteredPath(observed, config.governanceRoot.rootDir);
  addFilteredPath(observed, getRootKnipConfigPath(config));
  for (const file of closure) addFilteredPath(observed, file);
  for (const { project, fileNames } of sourceProjectEntries) {
    addFilteredPath(observed, project.configPath);
    addFilteredPath(observed, project.resolverConfigPath);
    for (const file of fileNames) addFilteredPath(observed, file);
  }
  for (const entry of workspaceContext.descriptorCandidates)
    addFilteredPath(observed, entry.path);
  for (const workspacePackage of workspacePackages)
    addFilteredPath(
      observed,
      path.join(workspacePackage.directory, 'package.json'),
    );
  for (const lockfile of lockfileNames)
    addFilteredPath(
      observed,
      path.join(workspaceContext.workspaceRootDir, lockfile),
    );

  return {
    payload: {
      generatedFiles: generatedFilesSlice,
      generatedKnipConfigs,
      generatedKnipDiagnostics,
      ownerModuleSets,
      workspaceContext,
      workspaceDependencyDeclarations,
      workspacePackages,
    },
    stamps: captureStamps(addObservedParentDirectories(observed, root)),
  };
}
