import type { ResolvedLiminaConfig } from '#config/runner';
import {
  isWorkspaceDependencySpecifier,
  type NamedWorkspacePackage,
  type PackageManifest,
} from '#core/workspace/actions';
import path from 'pathe';
import { runPool } from '../../../execution/pool';
import {
  addEdge,
  collectPublishDependencyEntries,
  isLinkDependencySpecifier,
} from '../consistency/dependencies';
import {
  addPackedManifestFinding,
  formatDependencyLocation,
} from '../consistency/findings';
import { resolveReleaseDependencyConcurrency } from '../consistency/shared-cache';
import type {
  PublishDependencyEntry,
  RegistryMetadataResult,
  ReleaseConsistencyState,
} from '../consistency/types';
import { RegistryTarballError } from '../consistency/types';
import {
  loadWorkspacePackageBaselineDiffs,
  type WorkspacePackageRawDiffComparison,
} from '../content-hash/compare';
import { resolveWorkspacePackageOutputDirectory } from '../content-hash/config';
import type { ReleaseFinding } from '../findings/types';
import {
  fetchRegistryPackageMetadata,
  findRegistryDistTagVersion as findRegistryDistributionTagVersion,
  findRegistryVersionMetadata,
  getRegistryTarballUrl,
  resolveRegistryTarballIntegrity,
} from '../registry';
import type { EffectiveRegistryAuthority } from '../registry/authority';
import { resolveRegistryTarballUrl } from '../registry/tarball-url';
import {
  reportWorkspaceComparisonError,
  reportWorkspacePackageRawComparison,
  type WorkspaceComparisonContext,
} from './comparison';
import {
  type ResolvedWorkspaceContentHashPolicy,
  resolveWorkspaceContentHashPolicy,
} from './policy';
import { resolveAuthority } from './registry-authority';
import { resolveWorkspaceRegistryBaselineFromMetadataResult } from './registry-baseline';

interface DependencyTraversalContext {
  config: ResolvedLiminaConfig;
  importerName: string;
  isRoot: boolean;
  manifestPath: string;
  state: ReleaseConsistencyState;
  workspacePackagesByName: Map<string, NamedWorkspacePackage>;
}

interface WorkspaceDependencyEdge {
  importerName: string;
  targetPackage: NamedWorkspacePackage;
}

type PreparedEdgeSlot =
  | {
      readonly kind: 'pre-failed';
      readonly preFindings: readonly ReleaseFinding[];
    }
  | {
      readonly authority: EffectiveRegistryAuthority;
      readonly dependencyName: string;
      readonly importerName: string;
      readonly kind: 'ready';
      readonly localOutDirectory: string;
      readonly policy: ResolvedWorkspaceContentHashPolicy;
      readonly sourceManifestPath: string;
      readonly targetPackage: NamedWorkspacePackage;
      readonly unitKey: string;
    };

type ReadyEdgeSlot = Extract<PreparedEdgeSlot, { kind: 'ready' }>;

interface PrefetchUnit {
  readonly authority: EffectiveRegistryAuthority;
  readonly baselineTag: string;
  readonly dependencyName: string;
  readonly unitKey: string;
  readonly workspacePackage: NamedWorkspacePackage;
}

type PrefetchedUnitResult =
  | {
      readonly kind: 'metadata-only';
      readonly metadataResult: RegistryMetadataResult;
    }
  | {
      readonly error: unknown;
      readonly kind: 'compare-error';
      readonly metadataResult: RegistryMetadataResult;
    }
  | {
      readonly kind: 'compared';
      readonly metadataResult: RegistryMetadataResult;
      readonly rawComparison: WorkspacePackageRawDiffComparison;
    };

function addLinkDependencyFinding(options: {
  context: DependencyTraversalContext;
  entry: PublishDependencyEntry;
}): void {
  addPackedManifestFinding(options.context.state, {
    facts: {
      dependencyName: options.entry.dependencyName,
      importerName: options.context.importerName,
      kind: 'source-link-dependency',
      sectionName: options.entry.sectionName,
      sourceManifestPath: options.context.manifestPath,
      specifier: options.entry.specifier,
    },
    filePath: options.context.manifestPath,
    message: `${formatDependencyLocation({
      dependencyName: options.entry.dependencyName,
      importerName: options.context.importerName,
      sectionName: options.entry.sectionName,
      specifier: options.entry.specifier,
    })}: publishable dependency sections must not use link:`,
    packageManifestPath: options.context.manifestPath,
    packageName: options.context.importerName,
    section: 'source-link',
    sectionTitle: 'Source manifest contains local link: publish dependencies:',
  });
}

function addMissingWorkspaceDependencyFinding(options: {
  context: DependencyTraversalContext;
  entry: PublishDependencyEntry;
}): void {
  addPackedManifestFinding(options.context.state, {
    facts: {
      dependencyName: options.entry.dependencyName,
      importerName: options.context.importerName,
      kind: 'source-workspace-dependency-missing',
      sectionName: options.entry.sectionName,
      sourceManifestPath: options.context.manifestPath,
      specifier: options.entry.specifier,
    },
    filePath: options.context.manifestPath,
    message: `${formatDependencyLocation({
      dependencyName: options.entry.dependencyName,
      importerName: options.context.importerName,
      sectionName: options.entry.sectionName,
      specifier: options.entry.specifier,
    })}: workspace: publish dependency does not match a named workspace package`,
    packageManifestPath: options.context.manifestPath,
    packageName: options.context.importerName,
    section: 'source-workspace',
    sectionTitle:
      'Source manifest has invalid workspace: publish dependencies:',
  });
}

function addPrivateDependencyFinding(options: {
  context: DependencyTraversalContext;
  entry: PublishDependencyEntry;
  targetPackage: NamedWorkspacePackage;
}): void {
  addPackedManifestFinding(options.context.state, {
    facts: {
      dependencyName: options.entry.dependencyName,
      importerName: options.context.importerName,
      kind: 'source-private-dependency',
      sectionName: options.entry.sectionName,
      sourceManifestPath: options.context.manifestPath,
      specifier: options.entry.specifier,
      targetManifestPath: path.join(
        options.targetPackage.directory,
        'package.json',
      ),
    },
    filePath: options.context.manifestPath,
    message: `${formatDependencyLocation({
      dependencyName: options.entry.dependencyName,
      importerName: options.context.importerName,
      sectionName: options.entry.sectionName,
      specifier: options.entry.specifier,
    })}: publishable packages cannot depend on a private workspace package`,
    packageManifestPath: options.context.manifestPath,
    packageName: options.context.importerName,
    section: 'source-private',
    sectionTitle: 'Source manifest depends on private workspace packages:',
  });
}

function resolveWorkspaceTarget(options: {
  context: DependencyTraversalContext;
  entry: PublishDependencyEntry;
}): NamedWorkspacePackage | null {
  const targetPackage = options.context.workspacePackagesByName.get(
    options.entry.dependencyName,
  );
  if (targetPackage === undefined) {
    addMissingWorkspaceDependencyFinding(options);
    return null;
  }
  return targetPackage;
}

function isRejectPrivateWorkspaceTarget(options: {
  context: DependencyTraversalContext;
  entry: PublishDependencyEntry;
  targetPackage: NamedWorkspacePackage;
}): boolean {
  if (options.targetPackage.manifest.private !== true) return false;
  addPrivateDependencyFinding(options);
  return true;
}

function recordWorkspaceDependency(options: {
  context: DependencyTraversalContext;
  entry: PublishDependencyEntry;
  targetPackage: NamedWorkspacePackage;
}): void {
  addEdge(
    options.context.state.edges,
    options.context.importerName,
    options.targetPackage.name,
  );
  if (!options.context.isRoot) return;
  options.context.state.directWorkspaceDependencies.push({
    dependencyName: options.entry.dependencyName,
    sectionName: options.entry.sectionName,
    targetPackage: options.targetPackage,
  });
}

function collectTargetPackageEdges(options: {
  context: DependencyTraversalContext;
  edgesToVerify: WorkspaceDependencyEdge[];
  targetPackage: NamedWorkspacePackage;
}): void {
  options.edgesToVerify.push({
    importerName: options.context.importerName,
    targetPackage: options.targetPackage,
  });
  if (options.context.state.visitedPackages.has(options.targetPackage.name)) {
    return;
  }
  options.context.state.visitedPackages.add(options.targetPackage.name);
  collectDependencyEdges({
    config: options.context.config,
    edgesToVerify: options.edgesToVerify,
    importerName: options.targetPackage.name,
    isRoot: false,
    manifest: options.targetPackage.manifest,
    manifestPath: path.join(options.targetPackage.directory, 'package.json'),
    state: options.context.state,
    workspacePackagesByName: options.context.workspacePackagesByName,
  });
}

function processWorkspaceEntry(options: {
  context: DependencyTraversalContext;
  edgesToVerify: WorkspaceDependencyEdge[];
  entry: PublishDependencyEntry;
}): void {
  const targetPackage = resolveWorkspaceTarget(options);
  if (targetPackage === null) return;
  const targetOptions = { ...options, targetPackage };
  recordWorkspaceDependency(targetOptions);
  if (isRejectPrivateWorkspaceTarget(targetOptions)) return;
  collectTargetPackageEdges({
    context: options.context,
    edgesToVerify: options.edgesToVerify,
    targetPackage,
  });
}

function collectDependencyEdges(options: {
  config: ResolvedLiminaConfig;
  edgesToVerify: WorkspaceDependencyEdge[];
  importerName: string;
  isRoot: boolean;
  manifest: PackageManifest;
  manifestPath: string;
  state: ReleaseConsistencyState;
  workspacePackagesByName: Map<string, NamedWorkspacePackage>;
}): void {
  const context: DependencyTraversalContext = options;
  for (const entry of collectPublishDependencyEntries(options.manifest)) {
    if (isLinkDependencySpecifier(entry.specifier)) {
      addLinkDependencyFinding({ context, entry });
      continue;
    }
    if (!isWorkspaceDependencySpecifier(entry.specifier)) continue;
    processWorkspaceEntry({
      context,
      edgesToVerify: options.edgesToVerify,
      entry,
    });
  }
}

function prepareEdgeSlot(options: {
  config: ResolvedLiminaConfig;
  edge: WorkspaceDependencyEdge;
  state: ReleaseConsistencyState;
}): PreparedEdgeSlot {
  const dependencyName = options.edge.targetPackage.name;
  const sourceManifestPath = path.join(
    options.edge.targetPackage.directory,
    'package.json',
  );
  const preFindings: ReleaseFinding[] = [];
  const bufferedState: ReleaseConsistencyState = {
    ...options.state,
    findings: preFindings,
  };
  const policy = resolveWorkspaceContentHashPolicy({
    args: { dependencyName, importerName: options.edge.importerName },
    config: options.config,
    dependencyName,
    importerName: options.edge.importerName,
    sourceManifestPath,
    state: bufferedState,
  });
  if (policy === null) {
    return { kind: 'pre-failed', preFindings };
  }
  const authority = resolveAuthority({
    baselineTag: policy.baselineTag,
    dependencyName,
    importerName: options.edge.importerName,
    sourceManifestPath,
    state: bufferedState,
  });
  if (authority === null) {
    return { kind: 'pre-failed', preFindings };
  }
  const localOutDirectory = resolveWorkspacePackageOutputDirectory(
    options.config,
    options.edge.targetPackage,
  );
  const unitKey = JSON.stringify([
    authority.baseUrl,
    dependencyName,
    policy.baselineTag,
    localOutDirectory,
  ]);
  return {
    authority,
    dependencyName,
    importerName: options.edge.importerName,
    kind: 'ready',
    localOutDirectory,
    policy,
    sourceManifestPath,
    targetPackage: options.edge.targetPackage,
    unitKey,
  };
}

function collectUniquePrefetchUnits(
  edgeSlots: readonly PreparedEdgeSlot[],
): PrefetchUnit[] {
  const unitsByKey = new Map<string, PrefetchUnit>();
  for (const slot of edgeSlots) {
    if (slot.kind !== 'ready' || unitsByKey.has(slot.unitKey)) continue;
    unitsByKey.set(slot.unitKey, {
      authority: slot.authority,
      baselineTag: slot.policy.baselineTag,
      dependencyName: slot.dependencyName,
      unitKey: slot.unitKey,
      workspacePackage: slot.targetPackage,
    });
  }
  return unitsByKey.values().toArray();
}

function tryResolveTarballUrl(
  rawTarballUrl: string,
  authority: EffectiveRegistryAuthority,
): string | null {
  try {
    return resolveRegistryTarballUrl(rawTarballUrl, authority);
  } catch (error) {
    if (error instanceof RegistryTarballError) return null;
    throw error;
  }
}

async function prefetchUnit(options: {
  concurrency: number;
  config: ResolvedLiminaConfig;
  state: ReleaseConsistencyState;
  unit: PrefetchUnit;
}): Promise<PrefetchedUnitResult> {
  const metadataResult = await fetchRegistryPackageMetadata(
    options.unit.dependencyName,
    options.state,
    options.unit.authority,
    options.concurrency,
  );
  if (metadataResult.kind !== 'found') {
    return { kind: 'metadata-only', metadataResult };
  }
  const baselineVersion = findRegistryDistributionTagVersion(
    metadataResult.metadata,
    options.unit.baselineTag,
  );
  if (baselineVersion === null) {
    return { kind: 'metadata-only', metadataResult };
  }
  const versionMetadata = findRegistryVersionMetadata(
    metadataResult.metadata,
    baselineVersion,
  );
  if (versionMetadata === null) {
    return { kind: 'metadata-only', metadataResult };
  }
  const rawTarballUrl = getRegistryTarballUrl(versionMetadata);
  if (rawTarballUrl === null) {
    return { kind: 'metadata-only', metadataResult };
  }
  const tarballUrl = tryResolveTarballUrl(
    rawTarballUrl,
    options.unit.authority,
  );
  if (tarballUrl === null) {
    return { kind: 'metadata-only', metadataResult };
  }
  const integrityResult = resolveRegistryTarballIntegrity(versionMetadata);
  if (integrityResult.kind !== 'found') {
    return { kind: 'metadata-only', metadataResult };
  }
  try {
    const rawComparison = await loadWorkspacePackageBaselineDiffs({
      authority: options.unit.authority,
      baselineVersion,
      concurrencyLimit: options.concurrency,
      config: options.config,
      dependencyName: options.unit.dependencyName,
      expectedShasum: integrityResult.expectedShasum,
      integrity: integrityResult.integrity,
      packageArtifacts: options.state.packageArtifacts,
      sharedCache: options.state.sharedCache,
      tarballUrl,
      workspacePackage: options.unit.workspacePackage,
    });
    return { kind: 'compared', metadataResult, rawComparison };
  } catch (error) {
    return { error, kind: 'compare-error', metadataResult };
  }
}

function finalizeReadyEdge(options: {
  config: ResolvedLiminaConfig;
  prefetched: PrefetchedUnitResult;
  slot: ReadyEdgeSlot;
  state: ReleaseConsistencyState;
}): void {
  const baseline = resolveWorkspaceRegistryBaselineFromMetadataResult({
    authority: options.slot.authority,
    context: {
      baselineTag: options.slot.policy.baselineTag,
      dependencyName: options.slot.dependencyName,
      importerName: options.slot.importerName,
      sourceManifestPath: options.slot.sourceManifestPath,
      state: options.state,
    },
    result: options.prefetched.metadataResult,
  });
  if (baseline === null) return;
  const comparisonContext: WorkspaceComparisonContext = {
    baseline,
    config: options.config,
    dependencyName: options.slot.dependencyName,
    ignoreRules: options.slot.policy.ignoreRules,
    importerName: options.slot.importerName,
    sourceManifestPath: options.slot.sourceManifestPath,
    state: options.state,
    workspacePackage: options.slot.targetPackage,
  };
  if (options.prefetched.kind === 'compare-error') {
    reportWorkspaceComparisonError(comparisonContext, options.prefetched.error);
    return;
  }
  if (options.prefetched.kind === 'compared') {
    reportWorkspacePackageRawComparison({
      context: comparisonContext,
      rawComparison: options.prefetched.rawComparison,
    });
  }
}

export async function visitWorkspacePackageDependencies(options: {
  config: ResolvedLiminaConfig;
  importerName: string;
  isRoot: boolean;
  manifest: PackageManifest;
  manifestPath: string;
  state: ReleaseConsistencyState;
  workspacePackagesByName: Map<string, NamedWorkspacePackage>;
}): Promise<void> {
  const edgesToVerify: WorkspaceDependencyEdge[] = [];
  collectDependencyEdges({ ...options, edgesToVerify });
  if (edgesToVerify.length === 0) return;

  const edgeSlots = edgesToVerify.map((edge) =>
    prepareEdgeSlot({ config: options.config, edge, state: options.state }),
  );
  const uniqueUnits = collectUniquePrefetchUnits(edgeSlots);
  const prefetchedByKey = new Map<string, PrefetchedUnitResult>();

  if (uniqueUnits.length > 0) {
    const concurrency =
      options.state.dependencyConcurrency ??
      resolveReleaseDependencyConcurrency(options.config);
    const results = await runPool({
      concurrency: Math.min(concurrency, uniqueUnits.length),
      items: uniqueUnits,
      run: (unit) =>
        prefetchUnit({
          concurrency,
          config: options.config,
          state: options.state,
          unit,
        }),
    });
    for (const [index, unit] of uniqueUnits.entries()) {
      prefetchedByKey.set(unit.unitKey, results[index]!);
    }
  }

  for (const slot of edgeSlots) {
    if (slot.kind === 'pre-failed') {
      options.state.findings.push(...slot.preFindings);
      continue;
    }
    const prefetched = prefetchedByKey.get(slot.unitKey);
    if (prefetched === undefined) continue;
    finalizeReadyEdge({
      config: options.config,
      prefetched,
      slot,
      state: options.state,
    });
  }
}
