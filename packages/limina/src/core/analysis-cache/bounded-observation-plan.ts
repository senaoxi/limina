import { isNativeTypeScriptProjectInput } from '#checkers';
import ts from 'typescript';
import type { NativeRequest } from '../../domain/analysis/native-evidence';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import { nativeCompilerPathPolicy } from '../typescript-semantic/compiler-path-key';
import type { TypeScriptSemanticProject } from '../typescript-semantic/contracts';
import {
  hasSameNativeFileBinding,
  nativeFingerprint,
} from '../typescript-semantic/native-file-identity';
import { NativeProgramFrontier } from '../typescript-semantic/native-program-frontier';
import { readAnalysisRecord } from './analysis-record-origin';
import { hasValidBoundedContext } from './bounded-context-validity';
import { hasCurrentTypeEnvironment } from './context-environment';
import { hasCurrentBoundary, hasCurrentStagedOutput } from './context-shape';
import type {
  AnalysisSnapshot,
  DiscoveryRecord,
  InputDependency,
  NativeContextRecord,
} from './contracts';
import { type EpochInputReplay, EpochInputs } from './epoch-inputs';
import { nativeContextId } from './identity';
import { isCompleteImporter } from './importer-facts';
import type { NativeAnalysisCache } from './native-cache';
import {
  hasSameCoverageSemantics,
  hasSameOwnerList,
  queryTargetOwners,
} from './native-context-rebind';
import { hasResolutionReceipt } from './resolution-queries';
import { hasStoredNativeBindings } from './snapshot-schema';

type BoundedRecord = NativeContextRecord & {
  native: NonNullable<NativeContextRecord['native']>;
};
type Inclusions = NonNullable<
  BoundedRecord['native']['inventory']['inclusions']
>;

export interface BoundedObservationPlan {
  record: BoundedRecord;
  observationRoots: string[];
  dirtySources: ReadonlySet<string>;
  reusableFiles: ReadonlySet<string>;
  cleanQueryIds: ReadonlySet<string>;
  priorDiscovery: EpochInputs;
}

interface PreviousContext {
  previous: AnalysisSnapshot;
  record: BoundedRecord;
  inclusions: Inclusions;
  roots: string[];
  previousRoots: string[];
  addedRoots: string[];
  removedRoots: string[];
  removedRootKeys: ReadonlySet<string>;
  removedSourceKeys: ReadonlySet<string>;
  frontier: NativeProgramFrontier;
  configs: Set<string>;
}

function hasCompleteBoundedRecord(
  record: NativeContextRecord | undefined,
): record is BoundedRecord {
  return record?.complete === true && record.native !== undefined;
}

function hasSameCompilerInputs(
  project: TypeScriptSemanticProject,
  record: BoundedRecord,
): boolean {
  const inputs = record.native.snapshot.contexts[0]?.inputs;
  return (
    inputs !== undefined &&
    project.workspaceSourceBoundary.sourceConfigCoverage !== undefined &&
    hasCurrentStagedOutput(project, record) &&
    hasCurrentBoundary(project, record) &&
    [
      inputs.config === project.configPath,
      inputs.sourceConfig === (project.sourceConfigPath ?? project.configPath),
      inputs.options ===
        nativeFingerprint(effectiveCompilerOptions(project.options)),
      inputs.rawReferences ===
        nativeFingerprint(project.projectReferences ?? []),
      inputs.compilationScope ===
        (project.compilationObligationScope ?? 'source-options'),
      nativeFingerprint([record.project.analysisBinding]) ===
        nativeFingerprint([project.analysisBinding]),
    ].every(Boolean)
  );
}

function hasValidDependencies(
  cache: NativeAnalysisCache,
  dependencies: readonly InputDependency[],
): boolean {
  return dependencies.every((dependency) => cache.inputs.valid(dependency));
}

function rootDiff(
  roots: readonly string[],
  record: BoundedRecord,
  fileKey: (file: string) => string,
) {
  const previousRoots = record.project.fileNames.filter(
    isNativeTypeScriptProjectInput,
  );
  const currentSet = new Set(roots);
  const previousSet = new Set(previousRoots);
  const addedRoots = roots.filter((root) => !previousSet.has(root));
  const removedRoots = previousRoots.filter((root) => !currentSet.has(root));
  const currentKeys = new Set(roots.map(fileKey));
  const removedRootKeys = new Set(removedRoots.map(fileKey));
  const removedSourceKeys = new Set<string>(removedRootKeys);
  for (const { root, source } of record.native.inventory.roots) {
    if (removedRootKeys.has(fileKey(root)) && !currentKeys.has(fileKey(source)))
      removedSourceKeys.add(fileKey(source));
  }
  return {
    previousRoots,
    addedRoots,
    removedRoots,
    removedRootKeys,
    removedSourceKeys,
  };
}

function qualifiedPrevious(
  cache: NativeAnalysisCache,
  project: TypeScriptSemanticProject,
): PreviousContext | undefined {
  if (
    project.admissionMode !== 'coverage-bounded' ||
    cache.previous === undefined ||
    cache.inputs.toolchainChanged ||
    !cache.supports(project, ts) ||
    !cache.hasReusableFacts(project)
  )
    return undefined;
  const previous = cache.previous;
  const contextId = nativeContextId(project);
  const record = readAnalysisRecord(previous.contexts, contextId);
  const state = readAnalysisRecord(previous.projects, contextId);
  if (
    state === undefined ||
    !hasCompleteBoundedRecord(record) ||
    cache.invalidation.contextDirty.has(contextId)
  )
    return undefined;
  const inclusions = record.native.inventory.inclusions;
  const owner = project.sourceConfigPath ?? project.configPath;
  const closure = cache.configClosures.get(owner);
  const roots = project.fileNames.filter(isNativeTypeScriptProjectInput);
  const coverage = project.workspaceSourceBoundary.sourceConfigCoverage;
  if (
    coverage === undefined ||
    inclusions === undefined ||
    closure === undefined ||
    roots.length === 0 ||
    !cache.inputs.configCurrent(closure) ||
    !hasSameCompilerInputs(project, record) ||
    (!hasStoredNativeBindings(previous) &&
      !hasValidBoundedContext(record, previous.importers, {
        project: state,
        contextId,
        queries: previous.queries,
      })) ||
    !hasCurrentTypeEnvironment(cache, project, { record, state }) ||
    !hasValidDependencies(cache, record.dependencies) ||
    !hasValidDependencies(cache, record.sharedEnvironment.dependencies) ||
    cache.invalidation.contextDirty.has(contextId) ||
    cache.inputs.toolchainChanged
  )
    return undefined;
  const fileKey = nativeCompilerPathPolicy().key;
  const diff = rootDiff(roots, record, fileKey);
  const frontier = new NativeProgramFrontier(
    owner,
    roots,
    coverage,
    project.declarationContextValidation,
    fileKey,
  );
  return {
    record,
    previous,
    inclusions,
    roots,
    ...diff,
    frontier,
    configs: new Set(closure),
  };
}

type Source = string | null;

function addTo<K, V>(values: Map<K, Set<V>>, key: K, value: V): void {
  const entries = values.get(key) ?? new Set<V>();
  entries.add(value);
  values.set(key, entries);
}

function requestSource(request: NativeRequest): Source {
  return request.sourceFile?.lexicalPath ?? null;
}

function observedPaths(
  resolution: BoundedRecord['native']['snapshot']['resolutions'][number],
): string[] {
  const { target, pathSelection } = resolution;
  const paths = target === null ? [] : [target.lexicalPath];
  if (pathSelection !== undefined) {
    paths.push(pathSelection.lexicalPath);
    if (pathSelection.logicalTarget !== null)
      paths.push(pathSelection.logicalTarget);
    for (const candidate of pathSelection.candidates)
      paths.push(candidate.lexicalPath, candidate.physicalPath);
  }
  return paths;
}

function isContentRead(kind: DiscoveryRecord['descriptor']['kind']): boolean {
  return [
    'content',
    'typescript-content',
    'source-digest',
    'file-digest',
    'file-size',
  ].includes(kind);
}

function isRemovableRootRead(
  kind: DiscoveryRecord['descriptor']['kind'],
): boolean {
  return (
    isContentRead(kind) ||
    ['file', 'file-binding', 'file-identity', 'realpath'].includes(kind)
  );
}

/**
 * A local view of the already observed source, request, and load relationships.
 * Compiler path keys join aliases without widening membership by physical identity.
 */
class ObservationSources {
  readonly #key = nativeCompilerPathPolicy().key;
  readonly #files: Map<string, string[]>;
  readonly #targetReads = new Map<string, Set<Source>>();
  readonly #includedBy = new Map<string, Set<Source>>();
  readonly #roots = new Map<string, Set<string>>();
  readonly #removedSourceKeys: ReadonlySet<string>;
  #environmentDirty = false;
  readonly dirty = new Set<string>();

  constructor({
    record,
    roots,
    inclusions,
    removedSourceKeys,
  }: PreviousContext) {
    const { inventory, snapshot } = record.native;
    this.#removedSourceKeys = removedSourceKeys;
    this.#files = Map.groupBy(Object.keys(record.sources), this.#key);
    const requests = new Map(
      snapshot.requests.map((request) => [request.id, request]),
    );
    const currentRoots = new Set(roots);
    for (const { root, source } of inventory.roots)
      if (currentRoots.has(root)) addTo(this.#roots, source, root);
    for (const resolution of snapshot.resolutions) {
      const source = requestSource(requests.get(resolution.requestId)!);
      for (const file of observedPaths(resolution))
        addTo(this.#targetReads, this.#key(file), source);
    }
    for (const load of inventory.loads)
      addTo(this.#targetReads, this.#key(load.target), load.source);
    for (const entry of inclusions.requests)
      addTo(
        this.#includedBy,
        entry.source,
        requestSource(requests.get(entry.requestId)!),
      );
    for (const source of inclusions.projectReferences)
      addTo(this.#includedBy, source, null);
  }

  #mark(source: Source): void {
    if (source === null) this.#environmentDirty = true;
    else this.dirty.add(source);
  }

  #trace(source: string, roots: Set<string>): boolean {
    const pending: Source[] = [source];
    const visited = new Set<Source>();
    let hasSeed = false;
    let isPruned = false;
    for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
      if (visited.has(file)) continue;
      visited.add(file);
      if (file === null) {
        this.#environmentDirty = true;
        hasSeed = true;
        continue;
      }
      if (this.#removedSourceKeys.has(this.#key(file))) {
        isPruned = true;
        continue;
      }
      const direct = this.#roots.get(file);
      if (direct === undefined) {
        const parents = this.#includedBy.get(file) ?? [];
        for (const parent of parents) pending.push(parent);
      } else {
        for (const root of direct) roots.add(root);
        hasSeed = true;
      }
    }
    return hasSeed || isPruned;
  }

  markFile(file: string): boolean {
    const sources = this.#files.get(this.#key(file));
    if (sources === undefined) return false;
    for (const source of sources) this.#mark(source);
    return true;
  }

  markTargetReaders(file: string): void {
    const targets = this.#targetReads.get(this.#key(file));
    if (targets === undefined) return;
    for (const target of targets) this.#mark(target);
  }

  markRead(read: DiscoveryRecord): boolean {
    const { descriptor, path } = read;
    if (!('path' in descriptor) || descriptor.path !== path) return false;
    // Even a loaded JSON member can also determine the module format of
    // other sources through the compiler's package scope.
    if (this.#key(path).endsWith('/package.json')) return false;
    const { kind } = descriptor;
    const isContent = isContentRead(kind);
    if (!isRemovableRootRead(kind)) return false;
    // A source text edit needs fresh evidence for that source. A changed
    // binding or selection may also change which source a request includes.
    const hasSource = this.markFile(path);
    if (hasSource && isContent) return true;
    const targets = this.#targetReads.get(this.#key(path));
    if (targets === undefined) return hasSource;
    for (const target of targets) this.#mark(target);
    return true;
  }

  observationRoots(
    roots: readonly string[],
    addedRoots: readonly string[],
    hasRemovedRoots: boolean,
    canPrune: boolean,
  ): string[] | undefined {
    const selected = new Set<string>(addedRoots);
    if (this.dirty.values().some((source) => !this.#trace(source, selected)))
      return undefined;
    if (
      canPrune &&
      !this.#environmentDirty &&
      this.dirty.size === 0 &&
      selected.size === 0
    )
      return [];
    if (
      (hasRemovedRoots || this.#environmentDirty) &&
      selected.size === 0 &&
      roots[0] !== undefined
    )
      selected.add(roots[0]);
    return selected.size === 0
      ? undefined
      : roots.filter((root) => selected.has(root));
  }
}

function currentQueries(
  cache: NativeAnalysisCache,
  candidate: PreviousContext,
  sources: ObservationSources,
): Set<string> | undefined {
  const fileKey = candidate.frontier.fileKey;
  const clean = new Set<string>();
  for (const id of candidate.record.queryIds) {
    const query = readAnalysisRecord(candidate.previous.queries, id);
    if (query === undefined) return undefined;
    if (candidate.removedSourceKeys.has(fileKey(query.file))) continue;
    const hasCurrentOwners = hasSameOwnerList(
      query.targetOwners,
      queryTargetOwners(query.result, candidate.frontier),
    );
    if (
      hasCurrentOwners &&
      query.coverage === 'complete' &&
      hasResolutionReceipt(query) &&
      !cache.invalidation.resolutionDirty.has(id) &&
      hasValidDependencies(cache, query.dependencies)
    )
      clean.add(id);
    else if (!sources.markFile(query.file)) return undefined;
  }
  return clean;
}

function markCoverageChanges(
  candidate: PreviousContext,
  sources: ObservationSources,
): void {
  const { frontier, removedRootKeys, removedSourceKeys } = candidate;
  const fileKey = frontier.fileKey;
  const currentRoots = new Set(candidate.roots);
  const previousRoots = new Set(candidate.previousRoots);
  for (const prior of candidate.record.native.snapshot.coverage) {
    const file = prior.target.lexicalPath;
    const key = fileKey(file);
    if (removedRootKeys.has(key) || removedSourceKeys.has(key)) {
      sources.markTargetReaders(file);
      continue;
    }
    const current = frontier.inspect(file);
    if (
      hasSameNativeFileBinding(prior.target, current.file) &&
      hasSameCoverageSemantics(prior, current.coverage) &&
      previousRoots.has(file) === currentRoots.has(file)
    )
      continue;
    sources.markFile(file);
    sources.markTargetReaders(file);
  }
  for (const removed of candidate.removedRoots)
    sources.markTargetReaders(removed);
  for (const added of candidate.addedRoots) {
    sources.markFile(added);
    sources.markTargetReaders(added);
  }
}

function validatePriorDiscovery(
  candidate: PreviousContext,
  cache: NativeAnalysisCache,
  replay: EpochInputReplay,
): { priorDiscovery: EpochInputs; staleReads: DiscoveryRecord[] } {
  const priorDiscovery = new EpochInputs(cache.inputs);
  const staleReads: DiscoveryRecord[] = [];
  const fileKey = candidate.frontier.fileKey;
  for (const receipt of candidate.record.native.discovery) {
    const key = fileKey(receipt.path);
    const isRemovedPath =
      (candidate.removedRootKeys.has(key) ||
        candidate.removedSourceKeys.has(key)) &&
      isRemovableRootRead(receipt.descriptor.kind);
    if (isRemovedPath) continue;
    if (
      !priorDiscovery.validateSynchronous([receipt], replay, candidate.configs)
    )
      staleReads.push(receipt);
  }
  return { priorDiscovery, staleReads };
}

export function planBoundedObservation(
  cache: NativeAnalysisCache,
  project: TypeScriptSemanticProject,
  replay: EpochInputReplay = cache.configReads.replay(),
): BoundedObservationPlan | undefined {
  const candidate = qualifiedPrevious(cache, project);
  if (candidate === undefined) return undefined;
  const { record, previous } = candidate;
  const { priorDiscovery, staleReads } = validatePriorDiscovery(
    candidate,
    cache,
    replay,
  );
  const sources = new ObservationSources(candidate);
  if (staleReads.some((receipt) => !sources.markRead(receipt)))
    return undefined;
  markCoverageChanges(candidate, sources);
  const cleanQueryIds = currentQueries(cache, candidate, sources);
  if (cleanQueryIds === undefined) return undefined;
  const fileKey = candidate.frontier.fileKey;
  for (const [file, id] of Object.entries(record.sources)) {
    if (candidate.removedSourceKeys.has(fileKey(file))) continue;
    const importer =
      id === null ? undefined : readAnalysisRecord(previous.importers, id);
    if (
      importer === undefined ||
      cache.invalidation.syntaxDirty.has(id!) ||
      cache.invalidation.semanticDirty.has(id!) ||
      !isCompleteImporter(importer) ||
      !hasValidDependencies(cache, importer.dependencies)
    )
      sources.dirty.add(file);
  }
  // Only a closed set of directly observed roots with an unchanged implicit
  // environment can shrink without asking the compiler for a new seed.
  const previousRoots =
    candidate.removedRoots.length > 0
      ? new Set(candidate.previousRoots)
      : undefined;
  const canPrune =
    previousRoots !== undefined &&
    candidate.addedRoots.length === 0 &&
    !project.projectReferences?.length &&
    !record.native.inventory.inclusions?.projectReferences.length &&
    record.native.inventory.members.every((file) => previousRoots.has(file)) &&
    record.native.snapshot.requests.every(
      (request) => request.sourceFile != null || request.channel === 'library',
    ) &&
    candidate.removedRoots.every((file) => {
      const facts = cache.previousFileSyntax(project, file);
      return facts && !facts.noDefaultLib && facts.libraries.length === 0;
    });
  const observationRoots = sources.observationRoots(
    candidate.roots,
    candidate.addedRoots,
    candidate.removedRoots.length > 0,
    canPrune,
  );
  return observationRoots === undefined
    ? undefined
    : {
        record,
        observationRoots,
        dirtySources: sources.dirty,
        reusableFiles: new Set(
          Object.keys(record.sources).filter(
            (file) =>
              !sources.dirty.has(file) &&
              !candidate.removedSourceKeys.has(fileKey(file)),
          ),
        ),
        cleanQueryIds,
        priorDiscovery,
      };
}
