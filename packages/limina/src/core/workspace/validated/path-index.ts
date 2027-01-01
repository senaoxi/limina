import {
  isInsideNodeModules,
  isPathInsideDirectory,
  normalizeAbsolutePath,
  normalizedParentDirectory,
} from '#utils/path';
import {
  type CanonicalProjectedPathCache,
  createCanonicalProjectedPathCache,
  projectNormalizedPathSync,
} from '#utils/physical-file-identity';
import { skippedDirectory } from '../../discovery-patterns';
import type { WorkspacePackage } from '../actions';
import type { WorkspaceRegionBoundary } from '../regions';
import {
  classifyGovernancePath,
  findCoveringRoot,
  isActivationRoot,
  isSkippedDiscoveryPath,
} from './governance-trie';
import { RegionPackageScopes } from './package-scopes';
import {
  createWorkspacePathIndexState,
  type WorkspacePathIndexState,
} from './path-index-build';
import type {
  ValidatedWorkspaceContext,
  WorkspaceIndexMetricsRecorder,
  WorkspacePathClassification,
} from './types';
import {
  buildRegionWatchPlan,
  ignoredWatchDirectory,
  type RegionWatchPlan,
} from './watch-plan';

interface CachedClassification {
  readonly location: WorkspacePathClassification;
  readonly insideActivatedRegion: boolean;
}

interface WorkspaceMetricMeasurement {
  count?: number;
  kind: string;
  name: Parameters<WorkspaceIndexMetricsRecorder['record']>[0]['name'];
  provider: string;
}

function recordMetric(
  metrics: WorkspaceIndexMetricsRecorder | undefined,
  measurement: WorkspaceMetricMeasurement,
): void {
  if (metrics === undefined) return;
  metrics.record(measurement);
}

function getClassificationMetricName(
  state: 'hit' | 'miss',
): 'workspace-path-classification-hit' | 'workspace-path-classification-miss' {
  return state === 'hit'
    ? 'workspace-path-classification-hit'
    : 'workspace-path-classification-miss';
}

function getCacheMetricName(
  state: 'hit' | 'miss',
): 'provider-cache-hit' | 'provider-cache-miss' {
  return state === 'hit' ? 'provider-cache-hit' : 'provider-cache-miss';
}

function isNegativeClassification(
  classification: WorkspacePathClassification,
): boolean {
  return classification.package === null && classification.boundary === null;
}

export class WorkspaceRegionPathIndex {
  readonly #canonicalCache: CanonicalProjectedPathCache =
    createCanonicalProjectedPathCache();

  readonly #canonicalPathCache = new Map<string, string>();

  readonly #classificationCache = new Map<string, CachedClassification>();

  readonly #metrics: WorkspaceIndexMetricsRecorder | undefined;

  readonly #state: WorkspacePathIndexState;

  readonly packages: readonly WorkspacePackage[];

  readonly rootDir: string;
  readonly packageScopes: RegionPackageScopes;

  constructor(
    context: ValidatedWorkspaceContext,
    metrics?: WorkspaceIndexMetricsRecorder,
  ) {
    this.#metrics = metrics;
    for (const identity of context.packageIdentities) {
      const { canonicalDirectory } = identity;
      const directory = normalizeAbsolutePath(identity.package.directory);
      this.#canonicalCache.existing.set(directory, canonicalDirectory);
      if (directory !== canonicalDirectory)
        this.#canonicalCache.existing.set(
          canonicalDirectory,
          canonicalDirectory,
        );
    }
    for (const candidate of context.descriptorCandidates) {
      if (candidate.kind !== 'tsconfig') continue;
      const normalized = normalizeAbsolutePath(candidate.path);
      this.#canonicalCache.existing.set(normalized, candidate.canonicalPath);
      const parent = normalizedParentDirectory(normalized);
      if (parent !== normalized && !this.#canonicalCache.existing.has(parent)) {
        this.#canonicalCache.existing.set(
          parent,
          normalizedParentDirectory(candidate.canonicalPath),
        );
      }
    }
    this.#state = createWorkspacePathIndexState(context, (filePath) =>
      this.#canonicalProjectedPath(filePath),
    );
    this.packageScopes = new RegionPackageScopes(context, (file) =>
      this.#projectNormalizedPath(file),
    );
    this.packages = this.#state.packages;
    this.rootDir = this.#state.rootDir;
    this.#recordIndexSize('package', this.#state.packageEntryCount);
    this.#recordIndexSize('boundary', this.#state.boundaryEntryCount);
  }

  #canonicalProjectedPath(targetPath: string): string {
    return this.#projectNormalizedPath(normalizeAbsolutePath(targetPath));
  }

  #projectNormalizedPath(normalizedTarget: string): string {
    const cached = this.#canonicalPathCache.get(normalizedTarget);
    if (cached !== undefined) {
      this.#recordCanonicalCache('canonical-path-cache-hit');
      return cached;
    }
    this.#recordCanonicalCache('canonical-path-cache-miss');
    const canonicalPath = projectNormalizedPathSync(
      normalizedTarget,
      this.#canonicalCache,
    );
    recordMetric(this.#metrics, {
      kind: 'projected-path',
      name: 'canonical-path',
      provider: 'workspace-path-index',
    });
    this.#canonicalPathCache.set(normalizedTarget, canonicalPath);
    return canonicalPath;
  }

  #recordCanonicalCache(
    name: 'canonical-path-cache-hit' | 'canonical-path-cache-miss',
  ): void {
    recordMetric(this.#metrics, {
      kind: 'projected-path',
      name,
      provider: 'workspace-path-index',
    });
  }

  #recordClassification(
    state: 'hit' | 'miss',
    classification: WorkspacePathClassification,
  ): void {
    recordMetric(this.#metrics, {
      kind: 'package-boundary',
      name: getClassificationMetricName(state),
      provider: 'workspace-path-index',
    });
    recordMetric(this.#metrics, {
      kind: 'package-boundary',
      name: getCacheMetricName(state),
      provider: 'workspace-path-index',
    });
    if (!isNegativeClassification(classification)) return;
    recordMetric(this.#metrics, {
      kind: 'package-boundary',
      name: 'workspace-negative-lookup',
      provider: 'workspace-path-index',
    });
  }

  #recordIndexSize(kind: 'boundary' | 'package', count: number): void {
    recordMetric(this.#metrics, {
      count,
      kind,
      name: 'workspace-directory-index-entry',
      provider: 'workspace-path-index',
    });
  }

  #isIgnoredName(
    file: string,
    ignored: RegExp,
    workspaceRoot?: string,
  ): boolean {
    return (
      ignored.test(file) &&
      findCoveringRoot(
        file,
        ignored,
        (directory) =>
          directory === workspaceRoot ||
          isActivationRoot(
            this.#state.root,
            directory,
            this.#canonicalCache.existing,
            this.#metrics,
          ),
      ) === undefined
    );
  }

  #isMember(
    normalized: string,
    location: WorkspacePathClassification,
  ): boolean {
    const { canonicalPath } = location;
    return (
      location.package !== null &&
      location.output === undefined &&
      !isSkippedDiscoveryPath(
        this.#state.root,
        canonicalPath,
        this.#canonicalCache.existing.get(location.package.directory),
        this.#metrics,
      ) &&
      (normalized === canonicalPath ||
        !this.#isIgnoredName(normalized, skippedDirectory))
    );
  }

  #classifyNormalizedPath(file: string): CachedClassification {
    const cached = this.#classificationCache.get(file);
    if (cached !== undefined) {
      this.#recordClassification('hit', cached.location);
      return cached;
    }
    const location = this.classifyPhysicalPath(
      this.#projectNormalizedPath(file),
      file,
    );
    const entry = {
      location,
      insideActivatedRegion: this.#isMember(file, location),
    };
    this.#classificationCache.set(file, entry);
    this.#recordClassification('miss', location);
    return entry;
  }

  ignoresWatchName(file: string): boolean {
    return this.#isIgnoredName(file, ignoredWatchDirectory, this.rootDir);
  }

  buildWatchPlan(
    outputs: readonly string[],
    active: ReadonlyMap<string, string>,
    membershipDirectories: readonly string[],
  ): RegionWatchPlan {
    // insertOutputs has already projected every output for this trie.
    const paths = new Set(outputs);
    for (const output of outputs)
      paths.add(this.#canonicalProjectedPath(output));
    return buildRegionWatchPlan(
      this.#state.root,
      active,
      paths,
      membershipDirectories,
    );
  }

  // Watch events may describe a different binding at a previously cached
  // path. The caller supplies a fresh physical projection or the retired one.
  classifyPhysicalPath(
    canonicalPath: string,
    compilerPath: string = canonicalPath,
  ): WorkspacePathClassification {
    return classifyGovernancePath({
      canonicalPath,
      compilerPath: this.#state.hasOutputs ? compilerPath : undefined,
      metrics: this.#metrics,
      root: this.#state.root,
    });
  }

  classifyPath(filePath: string): WorkspacePathClassification {
    return this.#classifyNormalizedPath(normalizeAbsolutePath(filePath))
      .location;
  }

  // Owned roots have already passed source package admission in this index.
  // A graph restored from a mirror can be the first reader in this generation.
  sourceAlias(file: string): WorkspacePathClassification | undefined {
    const location =
      this.#classificationCache.get(file)?.location ?? this.classifyPath(file);
    return location.canonicalPath === file ? undefined : location;
  }

  packageScopeForFile(file: string): string | undefined {
    const location = this.classifyPath(file);
    return location.package === null
      ? undefined
      : this.packageScopes.forFile(location.canonicalPath);
  }

  compilerPackageScopeForFile(file: string): string | undefined {
    const normalized = normalizeAbsolutePath(file);
    const { location } = this.#classifyNormalizedPath(normalized);
    if (location.package === null) return undefined;
    if (normalized === location.canonicalPath)
      return this.packageScopes.forFile(location.canonicalPath);
    return this.packageScopes.forCompilerFile(normalized, (directory) => {
      const parent = this.classifyPath(directory);
      return parent.package === null ? undefined : parent.canonicalPath;
    });
  }

  findPackageForPath(filePath: string): WorkspacePackage | null {
    return this.classifyPath(filePath).package;
  }

  findBoundaryForPath(filePath: string): WorkspaceRegionBoundary | null {
    return this.classifyPath(filePath).boundary;
  }

  isUnownedLocalPath(filePath: string): boolean {
    const normalized = normalizeAbsolutePath(filePath);
    return (
      isPathInsideDirectory(normalized, this.rootDir) &&
      !isInsideNodeModules(normalized) &&
      this.#classifyNormalizedPath(normalized).location.package === null
    );
  }

  isInsideActivatedRegion(
    filePath: string,
    location?: WorkspacePathClassification,
  ): boolean {
    const file =
      filePath === location?.canonicalPath
        ? filePath
        : normalizeAbsolutePath(filePath);
    // A supplied physical binding may be newer than this index's lexical snapshot.
    return location === undefined
      ? this.#classifyNormalizedPath(file).insideActivatedRegion
      : this.#isMember(file, location);
  }

  isInsideDeclarationRegion(filePath: string): boolean {
    const location = this.classifyPath(filePath);
    if (location.package === null) return false;
    const installed = location.canonicalPath.lastIndexOf('/node_modules/');
    return (
      installed === -1 ||
      installed <
        this.#canonicalProjectedPath(location.package.directory).length
    );
  }

  isSourceConfigPath(filePath: string): boolean {
    const file = normalizeAbsolutePath(filePath);
    const entry = this.#classifyNormalizedPath(file);
    return (
      entry.insideActivatedRegion &&
      this.#state.sourceConfigIdentities.has(entry.location.canonicalPath)
    );
  }
}
