import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import { compareCodeUnits } from '#utils/collections';
import { digestFile } from '#utils/file-digest';
import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import {
  canonicalProjectedPathSync,
  readPhysicalDirectoryListing,
  readReplayLstat,
} from '#utils/physical-file-identity';
import { createHash } from 'node:crypto';
import {
  type BigIntStats,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'pathe';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import { effectiveConfigVersion } from '../config/analysis-version';
import {
  type EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import type { SourceImportMove } from '../core/analysis-cache/source-impact';
import { directorySegmentPattern } from '../core/discovery-patterns';
import { prepareSourceProjectEntries } from '../core/facts/source-projects';
import type { WorkspaceDependencyDeclaration } from '../core/packages/authority';
import { createUnitByProjectPath } from '../core/project-dependencies/project-alignment';
import { nativeFingerprint } from '../core/typescript-semantic/native-file-identity';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import { getPackageOwnerIdentity } from '../core/workspace/owner-identity';
import {
  isIgnoredWatchPath,
  type WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import {
  hashGovernanceInput,
  packageScopeVersion,
} from '../governance/digests';
import {
  collectProofInputs,
  type ProofInputs,
} from '../governance/proof-inputs';
import {
  sourceImportDigest,
  type SourceImportInput,
} from '../governance/source-imports';
import {
  computeSourceImportPolicyDigests,
  createGeneratedGraphPathAliases,
  sourceConfigPaths,
} from '../governance/source-inputs';
import { createSourcePackageReads } from '../governance/source-package-reads';
import type { GovernanceInput } from '../governance/subscriptions';
import type { LiminaPreflightManager } from '../preflight';
import {
  collectPackageManifestEntryTargets,
  normalizeManifestTargetPath,
} from '../source-check/knip/manifest-entries';
import { getRootKnipConfigPath } from '../source-check/knip/root-config';
import {
  collectKnipConfigClosure,
  createKnipConfigReader,
} from '../source-check/knip/routing';
import {
  collectOwnerSourceModuleSets,
  type OwnerSourceModuleSet,
} from '../source-check/knip/unused';
import { sourceOwnershipInput } from '../source-check/source-projects';
import type { SourceProjectEntry } from '../source-check/source-types';
import { collectTsconfigGovernance } from '../source-check/tsconfig-governance-collection';
import type { ComputedSnapshot } from './compute-service';
import type { PrepareResponse } from './compute-snapshot';
import type { FactMetrics, SourceFactDecisions } from './fact-manifest';
import { snapshotWorkspaceDigest } from './governance-context';
import type {
  SourceImportPolicyData,
  SourceProjectManifestEntry,
  SourceProjectsManifestData,
  SourceRoutesData,
} from './protocol';
import { type SnapshotFacts, takePrewarmedSource } from './snapshot-facts';

const installedDependency = directorySegmentPattern(['node_modules']);
const transientLiminaSegments = new Set([
  '.state',
  'cache',
  'check',
  'profiles',
  'source-check',
  'tsbuildinfo',
]);

export interface CachedSourceProjectFacts {
  readonly digest: string;
  readonly imports: readonly SourceImportInput[];
}

// The projected fact order can differ from source order (dependencies precede
// observations). Join by the complete, old occurrence, including its ordinal.
// Any unmatched or duplicated position requires a normal collection.
export function relocateSourceFacts(
  previous: CachedSourceProjectFacts,
  moves: readonly SourceImportMove[],
): CachedSourceProjectFacts | undefined {
  const moved = new Map(
    moves.map((move) => [nativeFingerprint(move.previous), move.current]),
  );
  if (moved.size !== moves.length) return undefined;
  const imports: SourceImportInput[] = [];
  const seen = new Set<string>();
  for (const row of previous.imports) {
    const key = nativeFingerprint(row.importRecord);
    const current = moved.get(key);
    if (!current) {
      imports.push(row);
      continue;
    }
    if (seen.has(key)) return undefined;
    seen.add(key);
    imports.push({ ...row, importRecord: current });
  }
  return seen.size === moved.size
    ? { imports, digest: sourceImportDigest(imports) }
    : undefined;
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
    if (!isIgnoredWatchPath(relative)) {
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

function directoryEntriesDigest(
  directory: string,
  canReuseReplay = false,
): string {
  const replayListing = canReuseReplay
    ? readPhysicalDirectoryListing(directory, false)
    : undefined;
  const dirents =
    replayListing?.isDir === true && replayListing.dirents !== undefined
      ? replayListing.dirents
      : readdirSync(directory, { withFileTypes: true });
  const entries: string[] = [];
  for (const entry of dirents) {
    if (!isIgnoredWatchPath(entry.name)) {
      entries.push(`${entry.name}\t${directoryEntryKind(entry)}`);
    }
  }
  entries.sort(compareCodeUnits);
  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(entry);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function fileStamp(stat: BigIntStats): string {
  return `f:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function liveLstat(file: string): BigIntStats | undefined {
  return lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

export function statStamp(
  filePath: string,
  previous?: string,
  readLstat: typeof liveLstat = liveLstat,
): string {
  try {
    const stat = readLstat(filePath);
    if (stat === undefined) return 'missing';
    if (stat.isDirectory()) {
      const prefix = `d:${stat.dev}:${stat.ino}|${stat.mtimeNs}:${stat.ctimeNs}|`;
      return previous?.startsWith(prefix)
        ? previous
        : `${prefix}${directoryEntriesDigest(filePath, readLstat === readReplayLstat)}`;
    }
    if (stat.isSymbolicLink()) {
      const identity = `l:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
      const real = statSync(filePath, { bigint: true, throwIfNoEntry: false });
      return real
        ? `${identity}:${real.dev}:${real.ino}:${real.size}:${real.mtimeNs}:${real.ctimeNs}`
        : `${identity}:dangling:${readlinkSync(filePath)}`;
    }
    return stat.isFile() && previous?.startsWith('b:')
      ? `b:${stat.dev}:${stat.ino}`
      : fileStamp(stat);
  } catch {
    return 'missing';
  }
}

export function captureStamps(
  files: Iterable<string>,
  previous?: ReadonlyMap<string, string>,
  readLstat: typeof liveLstat = liveLstat,
  sharedDirectoryStamps?: Map<string, string>,
): Map<string, string> {
  const stamps = new Map<string, string>();
  for (const file of files) {
    const normalized = normalizeAbsolutePath(file);
    if (stamps.has(normalized)) continue;
    const prior =
      previous?.get(normalized) ?? sharedDirectoryStamps?.get(normalized);
    const stamp = statStamp(
      normalized,
      prior?.startsWith('d:') ? prior : undefined,
      readLstat,
    );
    stamps.set(normalized, stamp);
    if (sharedDirectoryStamps !== undefined && stamp.startsWith('d:')) {
      sharedDirectoryStamps.set(normalized, stamp);
    }
  }
  return stamps;
}

// Native traversal through a symlink followed by ".." can reach a different
// target than lexical normalization. Hard links can also share a file stamp.
function aliasStamp(file: string): string | undefined {
  let stat: BigIntStats | undefined;
  try {
    stat = liveLstat(file);
    if (stat === undefined) return 'a:missing';
    const target = realpathSync.native(file);
    const stamp = statStamp(file, undefined, () => stat);
    if (stamp === 'missing') return undefined;
    if (stamp.startsWith('d:')) {
      const [id, , digest] = stamp.split('|', 3);
      return `a:${JSON.stringify([target, id, digest])}`;
    }
    return `a:${JSON.stringify([target, stamp])}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A dangling symlink is a different binding than a missing leaf.
    return stat === undefined && (code === 'ENOENT' || code === 'ENOTDIR')
      ? 'a:missing'
      : undefined;
  }
}

const validationStamps = new WeakMap<EpochInputReplay, Map<string, string>>();

export async function validateWithStamps(
  files: ReadonlySet<string> | undefined,
  root: string,
  replay: EpochInputReplay,
  validate: () => Promise<void>,
  directoryStamps?: Map<string, string>,
): Promise<Map<string, string> | undefined> {
  if (files === undefined) {
    await validate();
    return undefined;
  }
  const inputs = new Set<string>();
  const aliases = new Set<string>();
  for (const raw of files) {
    const file = normalizeAbsolutePath(raw);
    inputs.add(file);
    if (raw !== file) aliases.add(raw);
  }
  const sharedDirectoryStamps = directoryStamps ?? new Map<string, string>();
  const parents = addObservedParentDirectories(inputs, root).difference(inputs);
  const stamps = captureStamps(
    parents,
    undefined,
    undefined,
    sharedDirectoryStamps,
  );
  for (const raw of aliases) {
    const binding = aliasStamp(raw);
    if (binding === undefined) {
      await validate();
      return undefined;
    }
    stamps.set(raw, binding);
    const file = normalizeAbsolutePath(raw);
    if (!inputs.delete(file)) continue;
    const prior = sharedDirectoryStamps.get(file);
    const stamp = statStamp(file, prior?.startsWith('d:') ? prior : undefined);
    stamps.set(file, stamp);
    if (stamp.startsWith('d:')) sharedDirectoryStamps.set(file, stamp);
  }
  let observed = validationStamps.get(replay);
  if (observed === undefined) {
    observed = new Map();
    validationStamps.set(replay, observed);
  }
  await replay.observeBeforeInputRead((file, canShareLstat) => {
    if (!inputs.has(file) || observed.has(file)) return;
    const prior = sharedDirectoryStamps.get(file);
    const stamp = statStamp(
      file,
      prior?.startsWith('d:') ? prior : undefined,
      canShareLstat ? readReplayLstat : liveLstat,
    );
    observed.set(file, stamp);
    if (stamp.startsWith('d:')) sharedDirectoryStamps.set(file, stamp);
  }, validate);
  for (const file of inputs) {
    const stamp = observed.get(file);
    if (stamp === undefined) return undefined;
    stamps.set(file, stamp);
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
  verified?: ReadonlyMap<string, string>,
  hasSameContent?: (file: string) => boolean,
  onStale?: (file: string) => void,
): boolean {
  return areEntriesCurrent(stamps, stamps, verified, hasSameContent, onStale);
}

export function areExecutionStampsCurrent(
  stamps: Map<string, string>,
): boolean {
  const trace = currentIncrementalTrace();
  if (!trace) return areStampsCurrent(stamps);
  const started = trace.now();
  let visited = 0;
  const entries = stamps.entries().map((entry) => {
    visited++;
    return entry;
  });
  const isCurrent = areEntriesCurrent(stamps, entries);
  trace.emit({
    kind: 'checkpoint-validation',
    stamps: stamps.size,
    visited,
    hit: isCurrent,
    durationUs: trace.elapsed(started),
  });
  return isCurrent;
}

function areEntriesCurrent(
  stamps: Map<string, string>,
  entries: Iterable<[string, string]>,
  verified?: ReadonlyMap<string, string>,
  hasSameContent?: (file: string) => boolean,
  onStale?: (file: string) => void,
): boolean {
  for (const [file, expected] of entries) {
    if (verified?.get(file) === expected) continue;
    if (expected.startsWith('d:')) {
      if (!isDirectoryStampCurrent(file, expected, stamps)) {
        onStale?.(file);
        return false;
      }
      continue;
    }
    if (expected.startsWith('a:')) {
      if (aliasStamp(file) === expected) continue;
      onStale?.(file);
      return false;
    }
    const current = statStamp(file, expected);
    if (current === expected) continue;
    if (
      !expected.startsWith('f:') ||
      !current.startsWith('f:') ||
      !hasSameContent?.(file) ||
      statStamp(file) !== current
    ) {
      onStale?.(file);
      return false;
    }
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

export function isIgnoredGovernanceInput(
  file: string,
  index: WorkspaceRegionPathIndex,
): boolean {
  return (
    index.ignoresWatchName(file) &&
    (installedDependency.test(file) || isTransientLiminaPath(file))
  );
}

function observeInputs(index: WorkspaceRegionPathIndex, target: Set<string>) {
  return (rawPath: string) => {
    const file = normalizeAbsolutePath(rawPath);
    if (!isIgnoredGovernanceInput(file, index)) target.add(file);
  };
}

export async function buildProofCoverageEntry(options: {
  readonly preflight: LiminaPreflightManager;
  readonly root: string;
  readonly snapshot?: ComputedSnapshot;
  readonly previous?: ReadonlyMap<string, string>;
  readonly directoryStamps?: Map<string, string>;
  readonly baseline?: ProofInputs['membership'];
  readonly canReuseConfigReads?: boolean;
}): Promise<{
  readonly membership: ProofInputs['membership'];
  readonly changes: ProofInputs['changes'];
  readonly slices: GovernanceInput[];
  readonly stamps: Map<string, string>;
}> {
  const { preflight, root, snapshot } = options;
  const inputs = new EpochInputs(preflight.getAnalysisCache()?.cache.inputs);
  const graph =
    snapshot?.graph.purpose === 'complete' ? snapshot.graph : undefined;
  const { coverage, ancestors, membership, changes } = await inputs.collect(
    () =>
      collectProofInputs(
        preflight.config,
        preflight,
        graph,
        undefined,
        options.baseline,
        options.canReuseConfigReads ? 'invocation-memory' : undefined,
      ),
  );
  const context = await preflight.ensureWorkspaceValidated();
  const observed = new Set([
    root,
    preflight.config.configPath,
    ...context.sourceConfigPaths,
  ]);
  // Stamp the visited directories, including empty ones. A path missing from
  // all Checker roots can appear in any of them, even without a watch event.
  const descriptors = context.descriptorStamps?.keys() ?? [];
  const observe = observeInputs(
    await preflight.ensureWorkspacePathIndex(),
    observed,
  );
  for (const file of descriptors) observe(file);
  for (const file of inputs.paths)
    if (!isTransientLiminaPath(file)) observed.add(file);
  for (const candidate of context.descriptorCandidates)
    observed.add(candidate.path);
  const stamps = captureStamps(
    addObservedParentDirectories(observed, root),
    options.previous,
    undefined,
    options.directoryStamps,
  );
  // Direct membership does not consume source text. Retain inode checks
  // (including atomic replacement) without invalidating on an in-place edit.
  for (const [file, identity] of inputs.bindingOnlyFiles()) {
    if (
      Object.hasOwn(membership.counts, file) &&
      stamps.get(file)?.startsWith(`f:${identity}:`)
    )
      stamps.set(file, `b:${identity}`);
  }
  await inputs.assertStable();
  return {
    stamps,
    membership,
    changes,
    slices: [
      {
        kind: 'proof-coverage',
        payload: coverage,
        dataVersion: hashGovernanceInput(coverage),
      },
      {
        kind: 'proof-ancestor-entry',
        payload: ancestors,
        dataVersion: hashGovernanceInput(
          ancestors.map(({ configPath, commonDirectory, entries }) => [
            configPath,
            commonDirectory,
            entries,
          ]),
        ),
      },
    ],
  };
}

export interface SourceDirectory {
  loaded: number;
  readonly manifest: SourceProjectsManifestData;
  readonly byTarget: ReadonlyMap<string, SourceProjectManifestEntry>;
}

export interface SourcePreparation {
  readonly workspaceVersion: string;
  readonly packageVersion: ReturnType<typeof createSourcePackageReads>;
  readonly snapshot: ComputedSnapshot;
  readonly entries: readonly SourceProjectEntry[];
  readonly inputs: EpochInputs;
}

export async function buildSourceDirectory(options: {
  readonly activeSnapshot: ComputedSnapshot;
  readonly baseObservedPaths: ReadonlySet<string>;
  readonly diagnostics: SourceRoutesData['diagnostics'];
  readonly directoryStamps?: Map<string, string>;
  readonly graphVersion: number;
  readonly graphRoute: NonNullable<PrepareResponse['graphRoute']>;
  readonly previous?: ReadonlyMap<string, string>;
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
    diagnostics,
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
  if (graph.purpose === 'producer-build')
    throw new Error('A producer plan cannot provide Source inputs.');
  const inputs = new EpochInputs(preflight.getAnalysisCache()?.cache.inputs);
  const entries =
    takePrewarmedSource(snapshot, inputs) ??
    (await inputs.run(() =>
      prepareSourceProjectEntries({
        generatedGraph: graph,
        graphRoute,
        pathIndex: workspacePathIndex,
        providers: preflight.providers,
        rootDir: config.rootDir,
        workspaceLookup,
      }),
    ));
  const configPaths = sourceConfigPaths(graph);
  const scopeOptions = {
    config,
    configPaths,
    generatedGraph: graph,
    projectConfigCache: preflight.providers.projectConfigs,
    workspaceLookup,
  };
  const collection = collectTsconfigGovernance(scopeOptions);
  const routes: SourceRoutesData = {
    diagnostics,
    projectCount: graphRoute.projectExtensionsByPath.size,
  };
  const slices: GovernanceInput[] = [
    {
      kind: 'source-routes',
      dataVersion: hashGovernanceInput(routes),
      payload: routes,
    },
  ];
  for (const scope of collection.scopes) {
    slices.push({
      kind: 'source-tsconfig-scope',
      target: scope.configPath,
      payload: scope,
      dataVersion: hashGovernanceInput(scope),
    });
  }
  const policyInputs: SourceImportPolicyData = {
    pathAliases: createGeneratedGraphPathAliases(graph),
    solutionConfigPaths: graph.ownershipPlan.solutions
      .keys()
      .map(normalizeAbsolutePath)
      .toArray()
      .sort(compareCodeUnits),
    sourceConfigPaths: graph.ownershipPlan.typeConfigs.keys().toArray(),
    packageOwners,
    workspaceContext,
    workspacePackages,
  };
  const workspaceVersion = await inputs.run(() =>
    snapshotWorkspaceDigest(snapshot),
  );
  const { policy, imports, contexts } = computeSourceImportPolicyDigests({
    config,
    ...policyInputs,
    entries,
    scopeVersion: packageScopeVersion(workspaceContext),
  });
  slices.push({
    kind: 'source-import-policy',
    dataVersion: policy,
    payload: policyInputs,
  });

  const observed = new Set(baseObservedPaths);
  const observe = observeInputs(workspacePathIndex, observed);
  observe(root);
  for (const file of configPaths) observe(file);
  for (const file of inputs.paths) observe(file);
  const units = createUnitByProjectPath(graph);
  const governed = new Set(configPaths);
  const byTarget = new Map<string, SourceProjectManifestEntry>();
  for (const entry of entries) {
    const { project, fileNames, checkerNames, companionFileNames } = entry;
    const { configPath, resolverConfigPath } = project;
    const target = units.get(configPath)?.configPath ?? resolverConfigPath;
    if (!governed.has(target) || byTarget.has(target)) {
      throw new Error(`Invalid or ambiguous source graph node ${target}.`);
    }
    const context = { checkerNames, configPath, resolverConfigPath };
    const contextVersion = contexts.get(configPath)!;
    byTarget.set(target, {
      ...context,
      target,
      policyDigest: imports.get(configPath)!,
    });
    const { owners, digest } = inputs.run(() =>
      sourceOwnershipInput(config, entry, workspaceLookup),
    );
    slices.push(
      { kind: 'source-project-context', target, dataVersion: contextVersion },
      {
        kind: 'source-project-ownership',
        target,
        payload: owners,
        dataVersion: digest,
      },
    );
    observe(configPath);
    observe(resolverConfigPath);
    for (const file of fileNames) observe(file);
    for (const file of companionFileNames) observe(file);
  }
  const manifest = {
    graphVersion,
    configPaths,
    projects: byTarget.values().toArray(),
  };
  return {
    directory: { manifest, byTarget, loaded: 0 },
    preparation: {
      snapshot,
      entries,
      inputs,
      workspaceVersion,
      packageVersion: createSourcePackageReads({
        root: config.rootDir,
        packages: workspacePackages,
        lookup: workspaceLookup,
      }),
    },
    slices,
    stamps: captureStamps(
      addObservedParentDirectories(observed, root),
      options.previous,
      undefined,
      options.directoryStamps,
    ),
  };
}

// Only the selected paths are collected. The original entry set still defines
// the workspace boundary, including projects with no requested payload.
export async function collectSourceRows(options: {
  readonly decisions?: SourceFactDecisions;
  readonly preparation: SourcePreparation;
  readonly targetPaths: ReadonlySet<string>;
  readonly cache: ReadonlyMap<string, CachedSourceProjectFacts>;
  readonly snapshotFacts: SnapshotFacts;
  readonly snapshotId: string;
  readonly signal: AbortSignal;
}): Promise<{
  rows: Map<string, CachedSourceProjectFacts>;
  metrics: FactMetrics;
  observed: Set<string>;
}> {
  const { preparation, targetPaths, cache, snapshotFacts, snapshotId, signal } =
    options;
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
    { entries, inputs, targetPaths, decisions: options.decisions },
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
  const observe = observeInputs(
    await snapshot.preflight.ensureWorkspacePathIndex(),
    observed,
  );
  for (const file of live.observedPaths()) observe(file);
  return {
    rows,
    metrics: live.manifest.metrics,
    observed,
  };
}

export interface SourceKnipPackageEntry {
  readonly generatedFiles: ReadonlyMap<string, string>;
  readonly generatedKnipConfig?: GeneratedTsconfigGraphResult['generatedKnipConfigs'][number];
  readonly membersDigest: string;
  readonly ownerModuleSet?: OwnerSourceModuleSet;
  readonly packageDirectory: string;
  readonly structureDigest: string;
}

export interface SourceKnipRegistry {
  readonly missingProbeOwners: ReadonlyMap<string, string>;
  readonly byDirectory: ReadonlyMap<string, SourceKnipPackageEntry>;
  readonly generatedKnipDiagnostics: GeneratedTsconfigGraphResult['generatedKnipDiagnostics'];
  readonly ownerModuleSets: readonly OwnerSourceModuleSet[];
  readonly pathIndex: WorkspaceRegionPathIndex;
  readonly sourceConfigPaths: readonly string[];
  readonly workspaceContext: ComputedSnapshot['workspaceContext'];
  readonly workspaceDependencyDeclarations: readonly WorkspaceDependencyDeclaration[];
  readonly workspacePackages: readonly WorkspacePackage[];
}

function safeConfigDigest(filePath: string): string | null {
  try {
    return digestFile(filePath).hash;
  } catch {
    return null;
  }
}

export async function buildSourceKnipPlanEntry(options: {
  readonly activeSnapshot: ComputedSnapshot;
  readonly directoryStamps?: Map<string, string>;
  readonly graphOnly: ReadonlySet<string>;
  readonly baseObservedPaths: ReadonlySet<string>;
  readonly entries?: readonly SourceProjectEntry[];
  readonly graphRoute: NonNullable<PrepareResponse['graphRoute']>;
  readonly previous?: ReadonlyMap<string, string>;
  readonly root: string;
  readonly workspaceLookup: WorkspaceLookupIndex;
  readonly workspacePathIndex: WorkspaceRegionPathIndex;
}): Promise<{
  readonly payload: SourceKnipRegistry;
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
  if (graph.purpose === 'producer-build') {
    throw new Error('A producer plan cannot provide a Source Knip plan.');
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
  const ownerByDirectory = new Map(
    ownerModuleSets.map((set) => [
      normalizeAbsolutePath(set.owner.directory),
      set,
    ]),
  );
  const generatedByDirectory = new Map(
    generatedKnipConfigs.map((entry) => [
      normalizeAbsolutePath(entry.packageDirectory),
      entry,
    ]),
  );
  const declarationsByImporter = Map.groupBy(
    workspaceDependencyDeclarations,
    (declaration) => declaration.importerIdentity,
  );
  const configDigests = new Map<string, string | null>();
  const digestConfig = (filePath: string): string | null => {
    const normalized = normalizeAbsolutePath(filePath);
    if (configDigests.has(normalized)) return configDigests.get(normalized)!;
    const digest = safeConfigDigest(normalized);
    configDigests.set(normalized, digest);
    return digest;
  };

  const byDirectory = new Map<string, SourceKnipPackageEntry>();
  const allClosure = new Set<string>();
  const readConfig = createKnipConfigReader(generatedFiles);
  for (const workspacePackage of workspacePackages) {
    const packageDirectory = normalizeAbsolutePath(workspacePackage.directory);
    const ownerIdentity = getPackageOwnerIdentity(
      workspaceContext,
      packageDirectory,
    );
    const ownerModuleSet = ownerByDirectory.get(packageDirectory);
    const generatedKnipConfig = generatedByDirectory.get(packageDirectory);
    const packageGeneratedFiles = new Map<string, string>();
    const packageClosure = generatedKnipConfig
      ? collectKnipConfigClosure(generatedKnipConfig.references, readConfig)
      : [];
    for (const file of packageClosure) {
      allClosure.add(file);
      const content = generatedFiles.get(file);
      if (content !== undefined) {
        packageGeneratedFiles.set(file, content);
      }
    }
    const declarations = (declarationsByImporter.get(ownerIdentity) ?? []).map(
      (declaration) => [
        declaration.dependencyName,
        declaration.sectionName,
        declaration.specifier,
      ],
    );
    const projectStructures = (ownerModuleSet?.projects ?? []).map(
      (project) => [
        project.configPath,
        digestConfig(project.configPath),
        project.configClosure.map((file) => [file, digestConfig(file)]),
        project.paths,
        project.rootDir,
        project.outDir,
        project.checkers,
      ],
    );
    const structureDigest = hashGovernanceInput([
      ownerIdentity,
      workspacePackage.name,
      workspacePackage.manifest,
      declarations,
      projectStructures,
      generatedKnipConfig?.configPath,
      generatedKnipConfig?.references,
      Array.from(packageGeneratedFiles),
    ]);
    const membersDigest = hashGovernanceInput(ownerModuleSet?.files ?? []);
    byDirectory.set(packageDirectory, {
      generatedFiles: packageGeneratedFiles,
      ...(generatedKnipConfig !== undefined && { generatedKnipConfig }),
      membersDigest,
      ...(ownerModuleSet !== undefined && { ownerModuleSet }),
      packageDirectory,
      structureDigest,
    });
  }

  const rootKnipPath = getRootKnipConfigPath(config);
  const sourceConfigPaths = sourceProjectEntries
    .map((entry) => entry.sourceConfigPath ?? entry.project.resolverConfigPath)
    .sort(compareCodeUnits);

  const observed = new Set<string>();
  const observe = observeInputs(workspacePathIndex, observed);
  observe(root);
  observe(config.governanceRoot.rootDir);
  observe(rootKnipPath);
  for (const file of allClosure) observe(file);
  for (const { project, fileNames } of sourceProjectEntries) {
    observe(project.configPath);
    observe(project.resolverConfigPath);
    for (const item of project.configClosure) observe(item.filePath);
    for (const file of fileNames) observe(file);
  }
  for (const entry of workspaceContext.descriptorCandidates)
    observe(entry.path);
  for (const workspacePackage of workspacePackages) {
    observe(path.join(workspacePackage.directory, 'package.json'));
    for (const rawTarget of collectPackageManifestEntryTargets(
      workspacePackage.manifest,
    )) {
      const relative = normalizeManifestTargetPath(rawTarget);
      if (relative !== null) {
        observe(path.join(workspacePackage.directory, relative));
      }
    }
  }

  const missingProbes = new Set<string>();
  const stamps = captureStamps(
    addObservedParentDirectories(baseObservedPaths.union(observed), root),
    options.previous,
    (file) => {
      const stat = liveLstat(file);
      if (!stat && options.graphOnly.has(file) && !observed.has(file))
        missingProbes.add(file);
      return stat;
    },
    options.directoryStamps,
  );
  const trace = currentIncrementalTrace();
  const started = trace?.now();
  const missingProbeOwners = new Map<string, string>();
  const directories = new Map<string, string>();
  for (const file of missingProbes) {
    const parent = path.dirname(file);
    let directory = directories.get(parent);
    if (directory === undefined) {
      directory = canonicalProjectedPathSync(parent);
      directories.set(parent, directory);
    }
    const projected =
      directory === parent ? file : path.join(directory, path.basename(file));
    const owner = workspacePathIndex.classifyPhysicalPath(
      projected,
      file,
    ).package;
    if (owner)
      missingProbeOwners.set(file, normalizeAbsolutePath(owner.directory));
  }
  trace?.emit({
    kind: 'knip-probe-capture',
    visited: missingProbes.size,
    directories: directories.size,
    retained: missingProbeOwners.size,
    durationUs: trace.elapsed(started),
  });
  return {
    payload: {
      missingProbeOwners,
      byDirectory,
      generatedKnipDiagnostics,
      ownerModuleSets,
      pathIndex: workspacePathIndex,
      sourceConfigPaths,
      workspaceContext,
      workspaceDependencyDeclarations,
      workspacePackages,
    },
    stamps,
  };
}
