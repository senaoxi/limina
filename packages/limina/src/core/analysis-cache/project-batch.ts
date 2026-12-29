import { analysisHash } from '#utils/analysis-hash';
import {
  readReplayStat,
  resolvePhysicalPath,
} from '#utils/physical-file-identity';
import { isPlainRecord } from '#utils/values';
import { currentDaemonGovernanceCollector } from '../../application/analysis/daemon-governance-profile';
import {
  currentIncrementalTrace,
  type IncrementalTrace,
} from '../../application/analysis/incremental-trace';
import type {
  OwnershipChange,
  ProjectEdgeChange,
  ProjectPlanReason,
} from '../../profiling/incremental-core';
import type { CheckerOwnershipDiscovery } from '../build-graph/checker-ownership-discovery';
import type {
  AnalyzedTsconfigGraph,
  GeneratedDependencyEdge,
} from '../build-graph/types';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import { nativeCompilerPathPolicy } from '../typescript-semantic/compiler-path-key';
import { observeBatch } from './batch-observation';
import type { EpochInputs } from './epoch-inputs';
import { peekFrameworkExecutionInputs } from './framework-execution-inputs';
import type { NativeAnalysisCache } from './native-cache';
import { packageLocation } from './package-inputs';
import { peekVueExecutionInputs } from './vue-execution-inputs';
import { decodeVueModuleResult } from './vue-module-result';

const lockedRowIdentities = new WeakMap<object, symbol>();

interface ProjectDefinition {
  lockedRow?: symbol;
  readonly environment: string;
  readonly roots: ReadonlyMap<string, string>;
  readonly native: boolean;
}

interface ProjectSnapshot extends ProjectDefinition {
  readonly paths: ReadonlySet<string>;
  readonly reads: ReadonlySet<string>;
  readonly complete: boolean;
  readonly frameworkReceipts?: ReadonlyMap<string, readonly FrameworkReceipt[]>;
}

export interface ProjectVersion {
  readonly projects: ReadonlyMap<string, ProjectSnapshot>;
  readonly owners: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface ProjectBatchSummary {
  discoveries: number;
  lookups: number;
  programs: number;
  fallbacks: number;
  full: number;
  incremental: number;
  reused: number;
  removed: number;
}

export interface BatchChanges {
  readonly files: readonly string[];
  readonly directories?: readonly string[];
  readonly contentOnly: boolean;
  readonly overflow: boolean;
}

interface FrameworkRequest {
  readonly kind: 'module' | 'type';
  readonly name: string;
  readonly start?: number;
  readonly mode?: number;
}

interface ResolutionPaths {
  readonly resolvedFileName?: string;
  readonly originalPath?: string;
  readonly failedLookupLocations?: readonly string[];
  readonly affectingLocations?: readonly string[];
}

type FrameworkReceipt = FrameworkRequest & ResolutionPaths;

// A path set is an index over the qualified, per-importer cache records. Do
// not retain a Program, host, transient decoded row, or a second copy of them.
class LookupPaths {
  readonly key = nativeCompilerPathPolicy().key;
  readonly paths = new Set<string>();
  readonly reads = new Set<string>();
  complete = true;
  hasInputs = false;
  readonly receipts = new Map<string, FrameworkReceipt[]>();

  #locations(value: unknown): readonly string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) {
      this.complete = false;
      return undefined;
    }
    for (const path of value) {
      if (typeof path !== 'string') {
        this.complete = false;
        return undefined;
      }
      this.paths.add(this.key(path));
    }
    return value;
  }

  add(result: unknown, shouldCapture = false): ResolutionPaths | undefined {
    if (!isPlainRecord(result)) {
      this.complete = false;
      return undefined;
    }
    const target =
      result.resolvedModule ?? result.resolvedTypeReferenceDirective;
    if (isPlainRecord(target)) {
      for (const path of [target.resolvedFileName, target.originalPath])
        if (typeof path === 'string') this.paths.add(this.key(path));
    }
    const failed = this.#locations(result.failedLookupLocations);
    const affecting = this.#locations(result.affectingLocations);
    // Compiler resolution objects can refer to host caches. Keep the paths
    // and positional request only, never the compiler or its syntax nodes.
    return shouldCapture
      ? {
          resolvedFileName:
            isPlainRecord(target) && typeof target.resolvedFileName === 'string'
              ? target.resolvedFileName
              : undefined,
          originalPath:
            isPlainRecord(target) && typeof target.originalPath === 'string'
              ? target.originalPath
              : undefined,
          failedLookupLocations: failed?.slice(),
          affectingLocations: affecting?.slice(),
        }
      : undefined;
  }

  // Keep both spellings of linked packages, including missing children. A
  // restored checker may report a physical manifest instead of its alias.
  linkPackageInputs(packages: Map<string, string | null>): void {
    for (const paths of [this.paths, this.reads]) {
      const aliases: string[] = [];
      for (const file of paths) {
        if (!file.includes('/node_modules/')) continue;
        const location = packageLocation(file);
        if (!location) continue;
        let physical = packages.get(location);
        if (physical === undefined) {
          try {
            const target = readReplayStat(location)?.isDirectory()
              ? resolvePhysicalPath(location)
              : undefined;
            physical = target ? this.key(target) : null;
            if (physical === location) physical = null;
            packages.set(location, physical);
          } catch {
            this.complete = false;
            continue;
          }
        }
        if (physical) aliases.push(physical + file.slice(location.length));
      }
      for (const alias of aliases) paths.add(alias);
    }
  }

  native(cache: NativeAnalysisCache, config: string, isPrimary: boolean): void {
    const rows = cache.currentScopeRecords(config);
    const queries = new Set<string>();
    const contexts = Object.values(rows.contexts);
    if (isPrimary && contexts.length === 0) this.complete = false;
    for (const context of contexts) {
      // A framework project can restore its nested TypeScript context. Its
      // host probes then reach the epoch without a fresh framework callback.
      if (!isPrimary) {
        const probes = context.native?.discovery ?? [];
        for (const read of probes) {
          const path = this.key(read.path);
          this.paths.add(path);
          if (read.descriptor.kind === 'typescript-content')
            this.reads.add(path);
        }
      }
      if (!context.complete) this.complete = false;
      for (const [file, id] of Object.entries(context.sources)) {
        this.reads.add(this.key(file));
        const importer = id === null ? undefined : rows.importers[id];
        if (!importer || importer.coverage !== 'complete') {
          this.complete = false;
          continue;
        }
        for (const query of importer.queryIds) queries.add(query);
      }
      for (const id of context.queryIds) queries.add(id);
      for (const id of context.sharedEnvironment.queryIds) queries.add(id);
      const resolutions = context.native?.snapshot.resolutions ?? [];
      for (const resolution of resolutions) {
        if (resolution.target)
          this.paths.add(this.key(resolution.target.lexicalPath));
        const selection = resolution.pathSelection;
        if (!selection) continue;
        this.paths.add(this.key(selection.lexicalPath));
        if (selection.logicalTarget)
          this.paths.add(this.key(selection.logicalTarget));
        for (const candidate of selection.candidates) {
          this.paths.add(this.key(candidate.lexicalPath));
          this.paths.add(this.key(candidate.physicalPath));
        }
      }
    }
    for (const id of queries) {
      const query = rows.queries[id];
      if (query?.coverage !== 'complete') this.complete = false;
      this.add(query?.result);
    }
  }

  framework(inputs: EpochInputs): void {
    this.hasInputs ||= inputs.hasReads;
    for (const path of inputs.paths) this.paths.add(this.key(path));
    for (const path of inputs.contentPaths()) this.reads.add(this.key(path));
  }
}

type Action = 'full' | 'incremental' | 'reused' | 'removed';

// The host may fold case or otherwise canonicalize an input. Keep the
// spelling that introduced each probe and its position before deduplication.
// The keys used for invalidation remain the compiler's own keys.
function planInputs(
  trace: IncrementalTrace,
  changes: BatchChanges,
  keys: readonly string[],
) {
  const first = new Map<string, number>();
  for (const [index, key] of keys.entries())
    if (!first.has(key)) first.set(key, index);
  const inputIndices =
    changes.contentOnly || first.size === keys.length
      ? undefined
      : first.values().toArray();
  if (inputIndices && inputIndices.length > 256) {
    trace.truncate();
    inputIndices.length = 256;
  }
  const ownership: OwnershipChange[] = [];
  function display(file: string) {
    const index = first.get(file);
    return trace.path(index === undefined ? file : changes.files[index]!);
  }
  // Ownership adds probes even if the file itself never changed on disk.
  // Keep overlaps with the journal here. The lookup Set removes them.
  function ownerChange(
    file: string,
    previous: ReadonlySet<string> | undefined,
    current: ReadonlySet<string> | undefined,
  ) {
    if (ownership.length >= 256) {
      trace.truncate();
      return;
    }
    ownership.push({
      path: display(file),
      previous: trace.paths(previous ?? []),
      current: trace.paths(current ?? []),
    });
  }
  return { trace, display, ownerChange, ownership, inputIndices };
}

class PlanEvidence {
  readonly #inputs?: ReturnType<typeof planInputs>;
  readonly #onFile?: (reason: ProjectPlanReason, file: string) => void;
  readonly reasons = new Set<ProjectPlanReason>();
  lookup?: { candidates: number; checked: number };
  readonly paths: { reason: ProjectPlanReason; path: string }[] = [];

  constructor(
    inputs?: ReturnType<typeof planInputs>,
    onFile?: (reason: ProjectPlanReason, file: string) => void,
  ) {
    this.#inputs = inputs;
    this.#onFile = onFile;
  }

  add(reason: ProjectPlanReason, path?: string): void {
    this.reasons.add(reason);
    if (path === undefined) return;
    this.#onFile?.(reason, path);
    if (!this.#inputs) return;
    if (this.paths.length < 256)
      this.paths.push({ reason, path: this.#inputs.display(path) });
    else this.#inputs.trace.truncate();
  }
}

type ProjectGraph = Pick<AnalyzedTsconfigGraph, 'purpose' | 'dependencyEdges'>;

// Project relations can have many import occurrences. Moving an occurrence
// within a file does not remove and recreate the project relation.
function projectEdges(graph: ProjectGraph) {
  const edges = new Map<string, GeneratedDependencyEdge>();
  for (const edge of graph.dependencyEdges)
    edges.set(
      JSON.stringify([edge.kind, edge.fromConfigPath, edge.toConfigPath]),
      edge,
    );
  return edges;
}

export function traceProjectEdges(
  previous: ProjectGraph | undefined,
  current: ProjectGraph,
): void {
  const trace = currentIncrementalTrace();
  if (!trace) return;
  const next = projectEdges(current);
  const purpose = current.purpose;
  if (!previous || previous.purpose !== purpose) {
    trace.emit({
      kind: 'project-edges',
      purpose,
      total: next.size,
      baseline: 'unavailable',
    });
    return;
  }
  const prior = projectEdges(previous);
  const changes: ProjectEdgeChange[] = [];
  const difference = (
    source: typeof next,
    other: typeof next,
    action: ProjectEdgeChange['action'],
  ) => {
    let count = 0;
    for (const [key, edge] of source) {
      if (other.has(key)) continue;
      count++;
      if (changes.length < 256)
        changes.push({
          action,
          relation: edge.kind,
          from: trace.path(edge.fromConfigPath),
          to: trace.path(edge.toConfigPath),
        });
    }
    return count;
  };
  const added = difference(next, prior, 'added');
  const removed = difference(prior, next, 'removed');
  if (added + removed > changes.length)
    trace.truncate(added + removed - changes.length);
  trace.emit({
    kind: 'project-edges',
    purpose,
    total: next.size,
    baseline: 'available',
    added,
    removed,
    changes,
  });
}

export class ProjectBatch {
  readonly #key = nativeCompilerPathPolicy().key;
  readonly #previous: ProjectVersion | undefined;
  readonly #changes: BatchChanges;
  readonly #definitions = new Map<string, ProjectDefinition>();
  readonly #framework = new Map<string, LookupPaths>();
  readonly #owners = new Map<string, Set<string>>();
  readonly #actions = new Map<string, Action>();
  readonly #plannedActions = new Map<string, Action>();
  readonly #counts = { discoveries: 0, lookups: 0, programs: 0, fallbacks: 0 };

  constructor(previous: ProjectVersion | undefined, changes: BatchChanges) {
    this.#previous = previous;
    this.#changes = changes;
  }

  #frameworkLookup(config: string): LookupPaths {
    const lookup = this.#framework.get(config) ?? new LookupPaths();
    this.#framework.set(config, lookup);
    return lookup;
  }

  #hasLookupChange(
    paths: ReadonlySet<string>,
    probes: ReadonlySet<string>,
    evidence?: PlanEvidence,
  ): boolean {
    const start = this.#counts.lookups;
    for (const file of probes) {
      this.#counts.lookups++;
      if (paths.has(file)) {
        if (evidence) {
          evidence.add('lookup', file);
          evidence.lookup = {
            candidates: probes.size,
            checked: this.#counts.lookups - start,
          };
        }
        return true;
      }
    }
    if (evidence)
      evidence.lookup = { candidates: probes.size, checked: probes.size };
    return false;
  }

  async run<T>(execute: () => Promise<T>): Promise<T> {
    const scope = {
      current: this as ProjectBatch | undefined,
      counts: this.#counts,
    };
    try {
      return await observeBatch(scope, execute);
    } finally {
      scope.current = undefined;
    }
  }

  frameworkInputs(
    config: string,
    inputs: EpochInputs | undefined,
    dependencies: readonly { resolvedFilePath: string }[],
  ): void {
    const lookup = this.#frameworkLookup(config);
    if (inputs) lookup.framework(inputs);
    for (const dependency of dependencies)
      lookup.paths.add(this.#key(dependency.resolvedFilePath));
  }

  frameworkResolution(
    config: string,
    source: string,
    request: FrameworkRequest,
    raw: unknown,
  ): void {
    const lookup = this.#frameworkLookup(config);
    const paths = lookup.add(raw, true);
    if (!paths) return;
    const file = this.#key(source);
    const rows = lookup.receipts.get(file) ?? [];
    rows.push({ ...request, ...paths });
    lookup.receipts.set(file, rows);
  }

  // Compare both sides before dropping anything. An unchanged file can move
  // between owners when a Solution reference or an include pattern changes.
  plan(
    discovery: CheckerOwnershipDiscovery,
    cache?: NativeAnalysisCache,
  ): void {
    if (this.#counts.discoveries > 0) this.#framework.clear();
    this.#counts.discoveries++;
    this.#definitions.clear();
    this.#owners.clear();
    this.#actions.clear();
    this.#plannedActions.clear();
    const trace = currentIncrementalTrace();
    const collector = currentDaemonGovernanceCollector();
    const previous = this.#previous;
    const directories =
      this.#changes.directories?.map((file) => `${this.#key(file)}/`) ?? [];
    const isInsideDirectory = (file: string) =>
      directories.some((prefix) => file.startsWith(prefix));
    const keys = this.#changes.files.map(this.#key);
    const changed = new Set(keys);
    // Journal spelling takes precedence over the compiler's case-folded keys.
    const displayPaths =
      collector &&
      new Map(keys.map((key, index) => [key, this.#changes.files[index]!]));

    const inputs = trace && planInputs(trace, this.#changes, keys);
    const probes = this.#changes.contentOnly
      ? new Set<string>()
      : new Set(changed);
    for (const config of discovery.plan.typeConfigs.keys()) {
      const frozen = discovery.frozenProjectsByConfigPath.get(config);
      if (!frozen) continue;
      const { project, authority } = frozen;
      const roots = new Map<string, string>();
      for (const file of project.fileNames) {
        const path = this.#key(file);
        if (
          displayPaths &&
          previous &&
          !previous.owners.has(path) &&
          !displayPaths.has(path)
        )
          displayPaths.set(path, file);
        roots.set(
          path,
          project.packageRootByFileName.get(file) ?? project.packageRootDir,
        );
        const owners = this.#owners.get(path) ?? new Set<string>();
        owners.add(config);
        this.#owners.set(path, owners);
      }
      const scope = cache?.packageScopes.configs[config]?.scope;
      const environment = analysisHash([
        authority,
        scope,
        scope && cache?.packageScopes.manifests[scope],
        project.context.checkerPresets,
        project.context.extensions,
        project.context.vueSemanticIdentity?.id,
        effectiveCompilerOptions(project.options),
        project.references,
        project.svelteOptions,
        project.packageRootDir,
        project.configClosure,
      ]);
      this.#definitions.set(config, {
        roots,
        environment,
        native: authority.family === 'typescript',
      });
    }
    collector?.recordRegionInventory(
      this.#definitions.size,
      this.#owners.size,
      previous?.projects.size,
      previous?.owners.size,
    );
    if (previous) {
      for (const config of previous.projects.keys())
        if (!this.#definitions.has(config)) {
          this.#actions.set(config, 'removed');
          this.#plannedActions.set(config, 'removed');
          collector?.recordProjectBatchPlan(config, 'removed', ['removed']);
          trace?.emit({
            kind: 'project-plan',
            discovery: this.#counts.discoveries,
            config: trace.path(config),
            action: 'removed',
            priorComplete: previous.projects.get(config)?.complete,
            reasons: ['removed'],
            evidence: [],
          });
        }
      for (const [file, owners] of previous.owners) {
        const current = this.#owners.get(file);
        if (
          current &&
          owners.size === current.size &&
          owners.isSubsetOf(current)
        )
          continue;
        probes.add(file);
        inputs?.ownerChange(file, owners, current);
        collector?.recordRegionChange(
          displayPaths?.get(file) ?? file,
          current ? 'reassigned' : 'removed',
        );
      }
      for (const file of this.#owners.keys())
        if (!previous.owners.has(file)) {
          probes.add(file);
          inputs?.ownerChange(file, undefined, this.#owners.get(file));
          collector?.recordRegionChange(
            displayPaths?.get(file) ?? file,
            'added',
          );
        }
    }
    if (inputs)
      inputs.trace.emit({
        kind: 'project-probes',
        discovery: this.#counts.discoveries,
        candidates: probes.size,
        inputIndices: inputs.inputIndices,
        ownership: inputs.ownership,
      });
    const invalidated: string[] = [];
    for (const [config, definition] of this.#definitions) {
      const prior = previous?.projects.get(config);
      const evidence =
        (inputs || collector) &&
        new PlanEvidence(
          inputs,
          collector &&
            ((reason, file) =>
              collector.recordConfigTrigger(
                config,
                reason,
                displayPaths?.get(file) ?? file,
              )),
        );
      let shouldInvalidate =
        !prior ||
        this.#changes.overflow ||
        prior.environment !== definition.environment;
      if (shouldInvalidate && evidence) {
        if (!prior) evidence.add(previous ? 'added' : 'initial');
        if (this.#changes.overflow) evidence.add('overflow');
        if (prior && prior.environment !== definition.environment) {
          evidence.add('environment');
          const project =
            discovery.frozenProjectsByConfigPath.get(config)!.project;
          const source = this.#key(config);
          if (changed.has(source)) evidence.add('config', source);
          for (const { filePath } of project.configClosure) {
            const key = this.#key(filePath);
            if (key !== source && changed.has(key))
              evidence.add('extends', key);
          }
        }
      }
      let isDirty = false;
      let hasLookup = false;
      if (prior && !shouldInvalidate) {
        const roots = definition.roots;
        isDirty = roots.size !== prior.roots.size;
        if (evidence)
          for (const file of prior.roots.keys())
            if (!roots.has(file)) evidence?.add('root-removed', file);
        for (const [file, scope] of roots) {
          const priorScope = prior.roots.get(file);
          if (priorScope === undefined || changed.has(file)) {
            isDirty = true;
            evidence?.add(
              priorScope === undefined ? 'root-added' : 'root-changed',
              file,
            );
          }
          if (priorScope === undefined || priorScope === scope) continue;
          shouldInvalidate = true;
          evidence?.add('root-scope', file);
        }
        for (const file of changed) {
          if (
            !prior.reads.has(file) ||
            roots.has(file) ||
            prior.roots.has(file)
          )
            continue;
          shouldInvalidate = true;
          evidence?.add('prior-read', file);
        }
        if (
          !prior.complete &&
          (isDirty || changed.size > 0 || probes.size > 0)
        ) {
          shouldInvalidate = true;
          evidence?.add('incomplete');
        }
        if (directories.length > 0) {
          const matched = isInsideDirectory(this.#key(config))
            ? config
            : (prior.paths.values().find(isInsideDirectory) ??
              prior.reads.values().find(isInsideDirectory));
          if (matched !== undefined) {
            shouldInvalidate = true;
            evidence?.add('directory', matched);
          }
        }
        if (!shouldInvalidate) {
          hasLookup = this.#hasLookupChange(prior.paths, probes, evidence);
        }
      }
      // A lookup hit schedules the consumer. For complete Native projects the
      // same root diff, input versions, target owners and query receipts as a
      // disk restore decide which importers need another observation.
      const action: Action =
        shouldInvalidate || hasLookup
          ? 'full'
          : isDirty
            ? 'incremental'
            : 'reused';
      this.#actions.set(config, action);
      this.#plannedActions.set(config, action);
      if (collector) {
        collector.recordProjectBatchPlan(config, action, [
          ...(evidence?.reasons ?? []),
        ]);
      }
      if (trace && evidence)
        trace.emit({
          kind: 'project-plan',
          discovery: this.#counts.discoveries,
          config: trace.path(config),
          action,
          priorComplete: prior?.complete,
          reasons: [...evidence.reasons],
          lookup: evidence.lookup,
          evidence: evidence.paths,
        });
      if (previous && (shouldInvalidate || (hasLookup && !definition.native)))
        invalidated.push(config);
    }
    if (invalidated.length > 0) cache?.invalidateSourceConfigs(invalidated);
  }

  requiresWork(config: string): boolean {
    return this.#actions.get(config) !== 'reused';
  }

  bindLockedRow(config: string, row: object): void {
    const definition = this.#definitions.get(config);
    if (!definition) return;
    let identity = lockedRowIdentities.get(row);
    if (!identity) {
      identity = Symbol();
      lockedRowIdentities.set(row, identity);
    }
    definition.lockedRow = identity;
  }

  lockedRow(config: string): symbol | undefined {
    return this.#definitions.get(config)?.lockedRow;
  }

  classifiedConfigs(): {
    readonly incremental: readonly string[];
    readonly invalidated: readonly string[];
  } {
    const incremental: string[] = [];
    const invalidated: string[] = [];
    // Report the planned invalidation impact rather than post-collection
    // capability widenings (e.g. `source` -> `complete`), which re-collect an
    // unchanged project without any input or config change.
    for (const [config, action] of this.#plannedActions) {
      if (action === 'full' || action === 'removed') invalidated.push(config);
      else if (action === 'incremental') incremental.push(config);
    }
    return { incremental, invalidated };
  }

  collected(config: string): void {
    if (this.#actions.get(config) === 'reused')
      this.#actions.set(config, 'incremental');
  }

  finish(
    cache: NativeAnalysisCache | undefined,
    graph: AnalyzedTsconfigGraph,
  ): ProjectVersion {
    const projects = new Map<string, ProjectSnapshot>();
    const updated = new Map<string, LookupPaths>();
    for (const [config, definition] of this.#definitions) {
      const prior = this.#previous?.projects.get(config);
      if (prior && !this.requiresWork(config)) {
        projects.set(config, prior);
        continue;
      }
      const lookup = this.#framework.get(config) ?? new LookupPaths();
      if (cache) lookup.native(cache, config, definition.native);
      else if (definition.native) lookup.complete = false;
      updated.set(config, lookup);
    }
    const vueRecords = Object.values(cache?.vue.records ?? {});
    for (const record of vueRecords) {
      const lookup = updated.get(
        record.project.sourceConfigPath ?? record.project.configPath,
      );
      if (!lookup) continue;
      if (!record.complete) lookup.complete = false;
      for (const module of Object.values(record.moduleResolutions))
        lookup.add(decodeVueModuleResult(module.result));
    }
    for (const units of graph.governedSources.values()) {
      for (const [config, unit] of units) {
        const lookup = updated.get(config);
        if (!lookup || this.#definitions.get(config)?.native) continue;
        const vue = peekVueExecutionInputs(unit.context.vueSemanticIdentity);
        const framework = peekFrameworkExecutionInputs(unit);
        if (vue) lookup.framework(vue);
        if (framework) lookup.framework(framework);
      }
    }
    const packages = new Map<string, string | null>();
    for (const [config, lookup] of updated) {
      lookup.linkPackageInputs(packages);
      const { paths, reads, complete, receipts, hasInputs } = lookup;
      const definition = this.#definitions.get(config)!;
      projects.set(config, {
        ...definition,
        paths,
        reads,
        complete: complete && (definition.native || hasInputs),
        ...(receipts.size > 0 && { frameworkReceipts: receipts }),
      });
    }
    const trace = currentIncrementalTrace();
    currentDaemonGovernanceCollector()?.recordProjectBatchFinish(this.#actions);
    if (trace)
      for (const [config, action] of this.#actions) {
        const next = projects.get(config);
        const isSameSnapshot =
          next !== undefined && next === this.#previous?.projects.get(config);
        trace.emit({
          kind: 'project-result',
          discovery: this.#counts.discoveries,
          config: trace.path(config),
          purpose: graph.purpose,
          action,
          planned: this.#plannedActions.get(config)!,
          sameSnapshot: isSameSnapshot,
          producer: next && trace.snapshotProducer(next, isSameSnapshot),
          complete: next?.complete,
        });
      }
    return { projects, owners: this.#owners };
  }

  sourceSummary(affected: ReadonlySet<string>): ProjectBatchSummary {
    return {
      ...this.#counts,
      full: 0,
      incremental: affected.size,
      reused: this.#previous!.projects.size - affected.size,
      removed: 0,
    };
  }

  summary(): ProjectBatchSummary {
    const result = {
      ...this.#counts,
      full: 0,
      incremental: 0,
      reused: 0,
      removed: 0,
    };
    for (const action of this.#actions.values()) result[action]++;
    return result;
  }
}
