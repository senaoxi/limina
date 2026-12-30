import { normalizeAbsolutePath, normalizedParentDirectory } from '#utils/path';
import {
  type CanonicalProjectedPathCache,
  createCanonicalProjectedPathCache,
} from '#utils/physical-file-identity';
import type { WorkspacePackage } from '../actions';
import type { WorkspaceRegionBoundary } from '../regions';
import { classifyGovernancePath } from './governance-trie';
import { RegionPackageScopes } from './package-scopes';
import {
  createWorkspacePathIndexState,
  type WorkspacePathIndexState,
} from './path-index-build';
import { canonicalProjectedPathSync } from './shared';
import type {
  ValidatedWorkspaceContext,
  WorkspaceIndexMetricsRecorder,
  WorkspacePathClassification,
} from './types';
import { buildRegionWatchPlan, type RegionWatchPlan } from './watch-plan';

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

  readonly #classificationCache = new Map<
    string,
    WorkspacePathClassification
  >();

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
    const canonicalByPackageDirectory = new Map<string, string>();
    for (const identity of context.packageIdentities) {
      canonicalByPackageDirectory.set(
        normalizeAbsolutePath(identity.package.directory),
        identity.canonicalDirectory,
      );
    }
    for (const candidate of context.descriptorCandidates) {
      if (candidate.kind === 'package-json') {
        const rootDirectory = normalizeAbsolutePath(candidate.rootDir);
        const canonicalDirectory =
          canonicalByPackageDirectory.get(rootDirectory);
        if (canonicalDirectory !== undefined) {
          this.#canonicalCache.existing.set(rootDirectory, canonicalDirectory);
        }
        continue;
      }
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
      this.#canonicalProjectedPath(file),
    );
    this.packages = this.#state.packages;
    this.rootDir = this.#state.rootDir;
    this.#recordIndexSize('package', this.#state.packageEntryCount);
    this.#recordIndexSize('boundary', this.#state.boundaryEntryCount);
  }

  #canonicalProjectedPath(targetPath: string): string {
    const normalizedTarget = normalizeAbsolutePath(targetPath);
    const cached = this.#canonicalPathCache.get(normalizedTarget);
    if (cached !== undefined) {
      this.#recordCanonicalCache('canonical-path-cache-hit');
      return cached;
    }
    this.#recordCanonicalCache('canonical-path-cache-miss');
    const canonicalPath = canonicalProjectedPathSync(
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
    const normalizedFilePath = normalizeAbsolutePath(filePath);
    const cached = this.#classificationCache.get(normalizedFilePath);
    if (cached !== undefined) {
      this.#recordClassification('hit', cached);
      return cached;
    }
    const classification = this.classifyPhysicalPath(
      this.#canonicalProjectedPath(normalizedFilePath),
      normalizedFilePath,
    );
    this.#classificationCache.set(normalizedFilePath, classification);
    this.#recordClassification('miss', classification);
    return classification;
  }

  // Owned roots have already passed source package admission in this index.
  // A graph restored from a mirror can be the first reader in this generation.
  sourceAlias(file: string): WorkspacePathClassification | undefined {
    const location =
      this.#classificationCache.get(file) ?? this.classifyPath(file);
    return location.canonicalPath === file ? undefined : location;
  }

  packageScopeForFile(file: string): string | undefined {
    const location = this.classifyPath(file);
    return location.package === null
      ? undefined
      : this.packageScopes.forFile(location.canonicalPath);
  }

  compilerPackageScopeForFile(file: string): string | undefined {
    const location = this.classifyPath(file);
    if (location.package === null) return undefined;
    const normalized = normalizeAbsolutePath(file);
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

  isInsideActivatedRegion(filePath: string): boolean {
    return this.findPackageForPath(filePath) !== null;
  }

  /** Workspace discovery skips installed trees beneath each package. Resolve
   * links first so a workspace dependency keeps its actual region. */
  isInsideSourceRegion(filePath: string): boolean {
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
    const location = this.classifyPath(filePath);
    return (
      location.package !== null &&
      location.output === undefined &&
      this.#state.sourceConfigIdentities.has(location.canonicalPath)
    );
  }
}

export function classifyPathWithinContext(options: {
  context: ValidatedWorkspaceContext;
  filePath: string;
  metrics?: WorkspaceIndexMetricsRecorder;
}): WorkspacePathClassification {
  return new WorkspaceRegionPathIndex(
    options.context,
    options.metrics,
  ).classifyPath(options.filePath);
}

export function isPathInsideValidatedPackage(options: {
  context: ValidatedWorkspaceContext;
  filePath: string;
  metrics?: WorkspaceIndexMetricsRecorder;
}): boolean {
  return classifyPathWithinContext(options).package !== null;
}
