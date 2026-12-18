import { isSourceKnipEnabled } from '#config/runner';
import {
  collectGeneratedSourceConfigPaths,
  collectGovernedSourceConfigPaths,
  type GeneratedTsconfigGraphResult,
} from '#core/build-graph/runner';
import {
  compareCodeUnits,
  uniqueCodeUnitSortedStrings as uniqueSortedStrings,
} from '#utils/collections';
import { digestFile } from '#utils/file-digest';
import {
  isInsideNodeModules,
  isPathInsideDirectory,
  normalizeAbsolutePath,
} from '#utils/path';
import { preparePhysicalPathBatch } from '#utils/physical-file-identity';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, statSync } from 'node:fs';
import path from 'pathe';
import { effectiveConfigVersion } from '../config/analysis-version';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { prepareSourceProjectEntries } from '../core/facts/source-projects';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import { createCheckCounter } from '../execution/stats';
import {
  computeWorkspaceDigest,
  hashGovernanceInput,
} from '../governance/digests';
import {
  sourceImportDigest,
  type SourceImportInput,
} from '../governance/source-imports';
import { collectProofCoverageData } from '../proof/daemon-proof-check';
import type { SourceFinding } from '../source-check/findings';
import {
  getRootKnipConfigPath,
  readRootKnipConfigDigest,
} from '../source-check/knip/root-config';
import { collectKnipConfigClosure } from '../source-check/knip/routing';
import { collectOwnerSourceModuleSets } from '../source-check/knip/unused';
import { addSourceProjectOwnerProblems } from '../source-check/source-projects';
import type { SourceProjectEntry } from '../source-check/source-types';
import { addTsconfigGovernanceProblems } from '../source-check/tsconfig-governance';
import type { ComputedSnapshot } from './compute-service';
import type { PrepareResponse } from './compute-snapshot';
import type { FactMetrics } from './fact-manifest';
import type {
  ProofCoverageData,
  SourceKnipPlanData,
  SourceProjectManifestEntry,
  SourceProjectsManifestData,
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

export interface CachedFileDigest {
  readonly hash: string | undefined;
  readonly stamp: string;
}

export interface CachedSourceProjectFacts {
  readonly digest: string;
  readonly imports: readonly SourceImportInput[];
}

export interface SourceProjectFactsRecord extends CachedSourceProjectFacts {
  readonly configPath: string;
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

export function statStamp(filePath: string): string {
  try {
    const stat = lstatSync(filePath, { bigint: true });
    if (stat.isDirectory()) {
      return `d:${stat.dev}:${stat.ino}|${stat.mtimeNs}:${stat.ctimeNs}|${directoryEntriesDigest(filePath)}`;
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

export function captureStamps(files: Iterable<string>): Map<string, string> {
  const stamps = new Map<string, string>();
  for (const file of files) {
    const normalized = normalizeAbsolutePath(file);
    if (!stamps.has(normalized)) {
      stamps.set(normalized, statStamp(normalized));
    }
  }
  return stamps;
}

export function areStampsCurrent(stamps: Map<string, string>): boolean {
  for (const [file, expected] of stamps) {
    if (expected.startsWith('d:')) {
      let stat;
      try {
        stat = lstatSync(file, { bigint: true });
      } catch {
        return false;
      }
      if (!stat.isDirectory()) return false;
      const [expectedId, expectedTimes, expectedDigest] = expected.split(
        '|',
        3,
      );
      const currentId = `d:${stat.dev}:${stat.ino}`;
      if (expectedId !== currentId) return false;
      const currentTimes = `${stat.mtimeNs}:${stat.ctimeNs}`;
      if (expectedTimes === currentTimes) continue;
      let currentDigest;
      try {
        currentDigest = directoryEntriesDigest(file);
      } catch {
        return false;
      }
      if (currentDigest !== expectedDigest) return false;
      // Only ignored entries (e.g. `.tsbuild` or `.limina`) updated mtime/ctime;
      // refresh the fast-path timestamp while keeping the same directory digest.
      stamps.set(file, `${currentId}|${currentTimes}|${currentDigest}`);
      continue;
    }
    if (statStamp(file) !== expected) return false;
  }
  return true;
}

function addFilteredPath(target: Set<string>, rawPath: string): void {
  const normalized = normalizeAbsolutePath(rawPath);
  if (!isTransientLiminaPath(normalized) && !isInsideNodeModules(normalized)) {
    target.add(normalized);
  }
}

function readCachedFileDigest(
  file: string,
  cache: Map<string, CachedFileDigest>,
): string | undefined {
  const normalized = normalizeAbsolutePath(file);
  const stamp = statStamp(normalized);
  if (stamp === 'missing' || stamp.startsWith('d:')) {
    cache.delete(normalized);
    return undefined;
  }
  const existing = cache.get(normalized);
  if (existing !== undefined && existing.stamp === stamp) {
    return existing.hash;
  }
  let hash: string | undefined;
  try {
    hash = digestFile(normalized).hash;
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      ['ENOENT', 'ENOTDIR'].includes(String(error.code))
    ) {
      cache.delete(normalized);
      return undefined;
    }
    throw error;
  }
  cache.set(normalized, { hash, stamp });
  return hash;
}

function computeSourceMembershipDigest(
  checkers: unknown,
  entries: readonly SourceProjectEntry[],
): string {
  return hashGovernanceInput({
    checkers,
    projects: entries.map(
      ({ project, fileNames, companionFileNames, checkerNames }) => [
        project.configPath,
        project.resolverConfigPath,
        project.configClosure,
        project.fileNames,
        project.ownedFileNames,
        fileNames,
        companionFileNames,
        checkerNames,
      ],
    ),
  });
}

export async function buildProofCoverageEntry(options: {
  readonly activeSnapshot: ComputedSnapshot;
  readonly allowlistPaths: readonly string[];
  readonly baseObservedPaths: ReadonlySet<string>;
  readonly root: string;
  readonly workspaceLookup: WorkspaceLookupIndex;
}): Promise<{
  readonly allowlistPaths: readonly string[];
  readonly payload: ProofCoverageData;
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

  const payload = collectProofCoverageData({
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
    payload,
    stamps: captureStamps(addObservedParentDirectories(observed, root)),
  };
}

function collectSourceConfigPaths(
  graph: GeneratedTsconfigGraphResult,
): string[] {
  return [
    ...new Set([
      ...collectGeneratedSourceConfigPaths(graph),
      ...collectGovernedSourceConfigPaths(graph),
    ]),
  ];
}

function collectSourceToDtsAliases(
  graph: GeneratedTsconfigGraphResult,
): Map<string, string> {
  return new Map(
    graph.sourceToDts.values().flatMap((sourceToDts) => [...sourceToDts]),
  );
}

export async function buildSourceProjectsEntries(options: {
  readonly activeSnapshot: ComputedSnapshot;
  readonly baseObservedPaths: ReadonlySet<string>;
  readonly derivedGraphVersion: string;
  readonly graphRoute: NonNullable<PrepareResponse['graphRoute']>;
  readonly root: string;
  readonly signal: AbortSignal;
  readonly snapshotFacts: SnapshotFacts;
  readonly snapshotId: string;
  readonly sourceProjectFactsCache: Map<string, CachedSourceProjectFacts>;
  readonly workspaceLookup: WorkspaceLookupIndex;
  readonly workspacePathIndex: WorkspaceRegionPathIndex;
}): Promise<{
  readonly factsMap: Map<string, SourceProjectFactsRecord>;
  readonly factsMetrics: FactMetrics;
  readonly manifest: SourceProjectsManifestData;
  readonly stamps: Map<string, string>;
}> {
  const {
    activeSnapshot,
    baseObservedPaths,
    derivedGraphVersion,
    graphRoute,
    root,
    signal,
    snapshotFacts,
    snapshotId,
    sourceProjectFactsCache,
    workspaceLookup,
    workspacePathIndex,
  } = options;
  const {
    config,
    graph,
    packageOwners,
    preflight,
    workspaceContext,
    workspaceDependencyDeclarations,
    workspacePackages,
  } = activeSnapshot;
  if (graph.purpose !== 'complete') {
    throw new Error('Source projects manifest requires a complete graph.');
  }
  const configVersion = effectiveConfigVersion(config);
  if (configVersion === undefined) {
    throw new Error('Missing effective config version for source governance.');
  }

  const sourceProjectEntries = await prepareSourceProjectEntries({
    generatedGraph: graph,
    graphRoute,
    pathIndex: workspacePathIndex,
    providers: preflight.providers,
    rootDir: config.rootDir,
    workspaceLookup,
  });

  const known = new Map<string, string>();
  for (const [projectPath, cached] of sourceProjectFactsCache) {
    known.set(projectPath, cached.digest);
  }
  const liveFactSet = await snapshotFacts.prepare(
    activeSnapshot,
    {
      configVersion,
      domain: 'source',
      generation: activeSnapshot.generation,
      known,
      snapshotId,
    },
    signal,
  );

  const factsMap = new Map<string, SourceProjectFactsRecord>();
  for (const { projectPath, matchedDigest } of liveFactSet.manifest.matches) {
    const cached = sourceProjectFactsCache.get(projectPath);
    if (cached === undefined || cached.digest !== matchedDigest) {
      throw new Error('Missing cached daemon source project facts.');
    }
    factsMap.set(projectPath, {
      configPath: projectPath,
      digest: cached.digest,
      imports: cached.imports,
    });
  }
  let offset = 0;
  while (offset < liveFactSet.manifest.projects.length) {
    const page = liveFactSet.read(offset);
    const pageCount = page.graphFacts.length + page.sourceFacts.length;
    if (pageCount === 0) break;
    offset += pageCount;
    for (const row of page.sourceFacts) {
      if (!('imports' in row)) {
        const cached = sourceProjectFactsCache.get(row.projectPath);
        if (cached === undefined || cached.digest !== row.matchedDigest) {
          throw new Error('Missing cached daemon source project facts.');
        }
        factsMap.set(row.projectPath, {
          configPath: row.projectPath,
          digest: cached.digest,
          imports: cached.imports,
        });
        continue;
      }
      const digest = row.digest ?? sourceImportDigest(row.imports);
      sourceProjectFactsCache.set(row.projectPath, {
        digest,
        imports: row.imports,
      });
      factsMap.set(row.projectPath, {
        configPath: row.projectPath,
        digest,
        imports: row.imports,
      });
    }
  }
  await liveFactSet.complete();
  for (const projectPath of sourceProjectFactsCache.keys()) {
    if (!factsMap.has(projectPath)) {
      sourceProjectFactsCache.delete(projectPath);
    }
  }

  const tsconfigFindings: SourceFinding[] = [];
  const tsconfigChecks = createCheckCounter();
  const configPaths = collectSourceConfigPaths(graph);
  await addTsconfigGovernanceProblems({
    checks: tsconfigChecks,
    config,
    configPaths,
    findings: tsconfigFindings,
    generatedGraph: graph,
    projectConfigCache: preflight.providers.projectConfigs,
    workspaceLookup,
  });
  const tsconfigDigest = hashGovernanceInput([
    'daemon-tsconfig-governance-v1',
    tsconfigChecks.value,
    tsconfigFindings,
  ]);

  const projects: SourceProjectManifestEntry[] = [];
  for (const entry of sourceProjectEntries) {
    const configPath = entry.project.configPath;
    const facts = factsMap.get(configPath);
    if (facts === undefined) {
      throw new Error(`Missing daemon source facts for ${configPath}.`);
    }
    const ownershipFindings: SourceFinding[] = [];
    const ownershipChecks = createCheckCounter();
    addSourceProjectOwnerProblems({
      checks: ownershipChecks,
      config,
      findings: ownershipFindings,
      sourceProjectEntries: [entry],
      workspaceLookup,
    });
    projects.push({
      checkerNames: [...entry.checkerNames],
      configPath,
      factsDigest: facts.digest,
      ownershipChecks: ownershipChecks.value,
      ownershipFindings,
      resolverConfigPath: entry.project.resolverConfigPath,
    });
  }

  const pathAliases = [...collectSourceToDtsAliases(graph)].sort(
    ([left], [right]) => compareCodeUnits(left, right),
  );
  const manifestSourceConfigPaths = graph.ownershipPlan.typeConfigs
    .keys()
    .toArray()
    .sort(compareCodeUnits);
  const routeProjectCount = graphRoute.projectExtensionsByPath.size;
  const workspaceDigest = computeWorkspaceDigest({
    packageOwners,
    workspaceContext,
    workspaceDependencyDeclarations,
    workspacePackages,
  });
  const dataVersion = hashGovernanceInput([
    'source-projects-manifest-v1',
    config.rootDir,
    derivedGraphVersion,
    routeProjectCount,
    manifestSourceConfigPaths,
    pathAliases,
    tsconfigDigest,
    projects,
    workspaceDigest,
  ]);

  const observed = new Set(baseObservedPaths);
  addFilteredPath(observed, root);
  for (const file of liveFactSet.observedPaths()) {
    addFilteredPath(observed, file);
  }
  for (const file of configPaths) addFilteredPath(observed, file);
  for (const entry of sourceProjectEntries) {
    addFilteredPath(observed, entry.project.configPath);
    addFilteredPath(observed, entry.project.resolverConfigPath);
    for (const file of entry.fileNames) addFilteredPath(observed, file);
    for (const file of entry.companionFileNames) {
      addFilteredPath(observed, file);
    }
  }

  const manifest: SourceProjectsManifestData = {
    dataVersion,
    derivedGraphVersion,
    factsMetrics: liveFactSet.manifest.metrics,
    packageOwners,
    pathAliases,
    projects,
    rootDir: config.rootDir,
    routeProjectCount,
    sourceConfigPaths: manifestSourceConfigPaths,
    tsconfigGovernance: {
      checks: tsconfigChecks.value,
      digest: tsconfigDigest,
      findings: tsconfigFindings,
    },
    workspaceContext,
    workspaceDependencyDeclarations,
    workspacePackages,
  };
  return {
    factsMap,
    factsMetrics: liveFactSet.manifest.metrics,
    manifest,
    stamps: captureStamps(addObservedParentDirectories(observed, root)),
  };
}

export async function buildSourceKnipPlanEntry(options: {
  readonly activeSnapshot: ComputedSnapshot;
  readonly baseObservedPaths: ReadonlySet<string>;
  readonly fileDigestCache: Map<string, CachedFileDigest>;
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
    fileDigestCache,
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
    workspaceDependencyDeclarations,
    workspacePackages,
  } = activeSnapshot;
  if (graph.purpose !== 'complete') {
    throw new Error('Source Knip plan requires a complete graph.');
  }
  if (!isSourceKnipEnabled(config)) {
    const payload: SourceKnipPlanData = {
      dataVersion: hashGovernanceInput([
        'source-knip-plan-v1',
        config.rootDir,
        false,
      ]),
      enabled: false,
      generatedFiles: new Map(),
      generatedKnipConfigs: [],
      generatedKnipDiagnostics: [],
      ownerModuleSets: [],
      packageOwners,
      rootDir: config.rootDir,
      workspaceContext,
      workspaceDependencyDeclarations,
      workspacePackages,
    };
    return {
      payload,
      stamps: captureStamps(baseObservedPaths),
    };
  }

  const sourceProjectEntries = await prepareSourceProjectEntries({
    generatedGraph: graph,
    graphRoute,
    pathIndex: workspacePathIndex,
    providers: preflight.providers,
    rootDir: config.rootDir,
    workspaceLookup,
  });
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

  const digestPaths = new Set<string>(
    sourceProjectEntries.flatMap((entry) => [
      entry.project.configPath,
      ...entry.fileNames,
    ]),
  );
  for (const file of closure) digestPaths.add(file);
  preparePhysicalPathBatch(digestPaths);
  const workspaceRoot = workspaceContext.workspaceRootDir;
  for (const entry of workspaceContext.descriptorCandidates) {
    digestPaths.add(entry.path);
  }
  for (const workspacePackage of workspacePackages) {
    digestPaths.add(path.join(workspacePackage.directory, 'package.json'));
  }
  for (const lockfile of lockfileNames) {
    digestPaths.add(path.join(workspaceRoot, lockfile));
  }
  const observedDigests = [...digestPaths]
    .sort(compareCodeUnits)
    .map(
      (file) =>
        [
          file,
          generatedFiles.get(file) ??
            readCachedFileDigest(file, fileDigestCache),
        ] as const,
    );
  const membership = computeSourceMembershipDigest(
    graph.checkers,
    sourceProjectEntries,
  );
  const workspaceDigest = computeWorkspaceDigest({
    packageOwners,
    workspaceContext,
    workspaceDependencyDeclarations,
    workspacePackages,
  });
  const rootKnipConfigPath = getRootKnipConfigPath(config);
  const rootKnipConfigDigest = readRootKnipConfigDigest(rootKnipConfigPath);
  const dataVersion = hashGovernanceInput([
    'source-knip-plan-v1',
    config.rootDir,
    true,
    generatedKnipConfigs,
    generatedKnipDiagnostics,
    rootKnipConfigDigest,
    membership,
    workspaceDigest,
    observedDigests,
  ]);

  const observed = new Set(baseObservedPaths);
  addFilteredPath(observed, root);
  addFilteredPath(observed, config.governanceRoot.rootDir);
  addFilteredPath(observed, rootKnipConfigPath);
  for (const file of digestPaths) addFilteredPath(observed, file);
  for (const entry of sourceProjectEntries) {
    addFilteredPath(observed, entry.project.resolverConfigPath);
  }

  return {
    payload: {
      dataVersion,
      enabled: true,
      generatedFiles: generatedFilesSlice,
      generatedKnipConfigs,
      generatedKnipDiagnostics,
      ownerModuleSets,
      packageOwners,
      rootDir: config.rootDir,
      workspaceContext,
      workspaceDependencyDeclarations,
      workspacePackages,
    },
    stamps: captureStamps(addObservedParentDirectories(observed, root)),
  };
}
