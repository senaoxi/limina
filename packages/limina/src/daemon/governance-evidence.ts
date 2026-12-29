import { deserialize, serialize } from 'node:v8';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import { effectiveConfigVersion } from '../config/analysis-version';
import type {
  AnalysisInput,
  DiscoveryRecord,
} from '../core/analysis-cache/contracts';
import {
  EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import type { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { getDependencyCheckerTarget } from '../core/project-dependencies/evidence';
import { hashGovernanceInput } from '../governance/digests';
import type { GraphFactContext } from '../governance/graph-inputs';
import {
  affectedConsumers,
  affectedProjects,
  type FactSignature,
  hasSameTargets,
  type ImpactIndex,
  indexConsumers,
  type ProjectBoundary,
} from '../governance/impact';
import type {
  FactProjectAction,
  FactTraceScope,
  FactWaveStop,
} from '../profiling/incremental-facts';
import type { ComputedSnapshot } from './compute-service';
import type {
  SerializedGraphProjectFacts,
  SerializedSourceProjectFacts,
} from './compute-snapshot';
import type { SourceFactDecisions } from './fact-manifest';
import {
  GovernanceContext,
  type GovernanceProject,
} from './governance-context';
import type { WorkspaceSession } from './session';

export type ProjectFacts =
  | SerializedGraphProjectFacts
  | SerializedSourceProjectFacts;

interface FactObservation {
  readonly scope: FactTraceScope;
  readonly counts: Record<FactProjectAction, number>;
  readonly units: ReadonlyMap<string, { readonly configPath: string }>;
}

function waveStop(
  isPartial: boolean,
  next: ReadonlySet<string> | undefined,
  impact: { changed: number; consumers: number },
): FactWaveStop {
  if (isPartial) return 'partial';
  if (!next) return 'no-baseline';
  if (next.size > 0) return 'propagate';
  if (impact.changed === 0) return 'unchanged';
  return impact.consumers === 0 ? 'no-consumers' : 'already-collected';
}

interface Candidate {
  readonly version: number;
  readonly context: string;
  readonly projects: ReadonlyMap<string, string>;
  readonly projectReads: ReadonlyMap<string, readonly DiscoveryRecord[]>;
  readonly bindings: ReadonlyMap<string, string>;
  readonly records: ReadonlyMap<string, AnalysisInput>;
  readonly reads: readonly DiscoveryRecord[];
  readonly signatures: ReadonlyMap<string, FactSignature>;
  readonly index: ImpactIndex;
  readonly prewarmed?: ReadonlyMap<string, Uint8Array>;
}

function signature(
  facts: ProjectFacts,
  context: GovernanceContext | undefined,
): FactSignature {
  const targets = new Set<string>();
  const outgoing: unknown[] = [];
  const resources = new Set<string>();
  const local = (file: string) =>
    context?.implementations.has(file) &&
    context.members.get(file)?.size === 1 &&
    context.members.get(file)?.has(facts.projectPath);
  if ('imports' in facts) {
    for (const input of facts.imports) {
      if (input.resolvedFilePath) targets.add(input.resolvedFilePath);
      const physicalInputs = input.resources ?? [];
      if (
        !input.resolvedFilePath ||
        !local(input.resolvedFilePath) ||
        physicalInputs.length > 0
      )
        outgoing.push(input);
      for (const { physical } of physicalInputs) {
        if (physical.kind !== 'file') continue;
        targets.add(physical.filePath);
        resources.add(physical.filePath);
      }
    }
  } else {
    for (const collection of [facts.declaration, facts.runtime]) {
      for (const dependency of collection.dependencies) {
        targets.add(dependency.resolvedFilePath);
        const checker = getDependencyCheckerTarget(dependency.evidence);
        if (checker) targets.add(checker.resolvedFileName);
        if (
          !local(dependency.resolvedFilePath) ||
          (checker && !local(checker.resolvedFileName))
        )
          outgoing.push([
            dependency.importRecord,
            dependency.evidence.checker.kind,
            dependency.resolvedFilePath,
            checker?.resolvedFileName,
            dependency.referenceRequirement !== null,
          ]);
      }
    }
    for (const observation of facts.runtime.observations) {
      if (!('importRecord' in observation)) continue;
      const checker = getDependencyCheckerTarget(observation.evidence);
      outgoing.push([
        observation.importRecord,
        observation.kind,
        observation.evidence.checker.kind,
        checker?.resolvedFileName,
      ]);
      if (checker) targets.add(checker.resolvedFileName);
    }
  }
  return {
    digest: facts.digest!,
    targets: [...targets],
    resources: resources.size > 0 ? [...resources] : undefined,
    outgoing: context?.implementations.size
      ? hashGovernanceInput(outgoing)
      : undefined,
  };
}

// A fact signature is neither a successful verdict nor an execution receipt.
// Qualify the current physical evidence before consulting it, including paths
// from the old generation which the new graph has not needed to read yet.
function changedInputs(
  cache: NativeAnalysisCache,
  candidate: Candidate,
  context: GovernanceContext,
  affected: Set<string>,
): Set<string> | undefined {
  const changed = new Set<string>();
  const { inputs } = cache;
  for (const [id, record] of candidate.records) {
    const version =
      inputs.records[id]?.version ??
      inputs.observe(record.path, record.kind).expectedVersion;
    if (record.version === version) continue;
    if (record.kind === 'config-mtime') {
      const subscribers = context.configs.get(record.path);
      if (!subscribers) return undefined;
      for (const project of subscribers) affected.add(project);
      continue;
    }
    // A changed binding, membership or failed lookup may redirect a request
    // that has no positive edge to this path in the previous generation.
    if (record.kind !== 'content' && record.kind !== 'bytes') return undefined;
    changed.add(record.path);
  }
  return changed;
}

export class GovernanceEvidence {
  readonly #session: WorkspaceSession;
  readonly #cache?: NativeAnalysisCache;
  readonly #key: string;
  readonly #projects: readonly ProjectBoundary[];
  readonly #version: number;
  readonly #context?: GovernanceContext;
  readonly #shared: EpochInputs;
  readonly #projectReads = new Map<string, EpochInputs>();
  readonly #isBackground: boolean;
  readonly #observation?: FactObservation;
  readonly #signatures = new Map<string, FactSignature>();
  readonly #prewarmed = new Map<string, Uint8Array>();
  #candidate?: Candidate;
  #alreadyRetained = false;
  readonly reads: EpochInputs;
  readonly targets: Set<string> = new Set<string>();
  readonly matches: Map<string, string> = new Map<string, string>();
  readonly work: Map<string, ProjectFacts> = new Map<string, ProjectFacts>();
  adopted = 0;

  constructor(
    session: WorkspaceSession,
    snapshot: ComputedSnapshot,
    domain: 'graph' | 'source',
    projects: readonly GovernanceProject[],
    isBackground: boolean,
    factContext?: GraphFactContext,
    observation?: FactObservation,
  ) {
    this.#observation = observation;
    this.#session = session;
    this.#projects = projects;
    this.#version = session.changes.version;
    this.#isBackground = isBackground;
    const { config, preflight } = snapshot;
    const cache = preflight.getAnalysisCache()?.cache;
    this.#shared = new EpochInputs(cache?.inputs);
    this.reads = new EpochInputs(cache?.inputs);
    if (
      cache &&
      config.cache !== false &&
      !preflight.isForcedAnalysis &&
      !preflight.isUsingCustomProviders &&
      effectiveConfigVersion(config) !== undefined
    ) {
      this.#cache = cache;
    }
    this.#key = JSON.stringify([
      'governance',
      domain,
      config.configPath,
      cache?.identity,
      cache?.configVersion,
    ]);
    if (this.#cache)
      this.#context = new GovernanceContext(
        snapshot,
        projects,
        isBackground,
        factContext,
      );
  }

  async #qualify(
    cache: NativeAnalysisCache,
    candidate: Candidate,
  ): Promise<
    | Set<string>
    | 'journal-overflow'
    | 'unqualified-input'
    | 'unknown-consumer'
    | 'shared-reads'
  > {
    const changes = this.#session.changes.since(candidate.version);
    if (changes.overflow) return 'journal-overflow';
    const context = this.#context!;
    const affected = new Set<string>();
    const changed = changedInputs(cache, candidate, context, affected);
    if (!changed) return 'unqualified-input';
    const ordered = changes.files.filter((path) => changed.has(path));
    const touched = affectedProjects(candidate.index, [...ordered, ...changed]);
    if (!touched) return 'unknown-consumer';
    for (const path of touched) affected.add(path);
    const replay = new EpochInputReplay({ physicalInputs: cache.inputs });
    const shared = new EpochInputs(cache.inputs);
    if (!(await shared.validate(candidate.reads, replay)))
      return 'shared-reads';
    this.#shared.append(shared);
    for (const [path, digest] of context.projects)
      if (candidate.projects.get(path) !== digest) affected.add(path);
    const hasChangedBoundary = affected.size > 0;
    for (const [path, row] of candidate.signatures) {
      if (affected.has(path)) continue;
      if (
        hasChangedBoundary &&
        context.bindings(path, row.targets) !== candidate.bindings.get(path)
      ) {
        affected.add(path);
        continue;
      }
      const prior = new EpochInputs(cache.inputs);
      if (!(await prior.validate(candidate.projectReads.get(path)!, replay))) {
        affected.add(path);
        continue;
      }
      this.#projectReads.set(path, prior);
    }
    this.#alreadyRetained =
      candidate.version === this.#version &&
      !this.#isBackground &&
      !candidate.prewarmed &&
      affected.size === 0;
    return affected;
  }

  #observeProject(
    config: string,
    action: FactProjectAction,
    current?: FactSignature,
  ): void {
    const trace = currentIncrementalTrace();
    if (!trace || !this.#observation) return;
    const { scope, counts, units } = this.#observation;
    counts[action]++;
    const source = units.get(config)?.configPath;
    const prior = this.#candidate?.signatures.get(config);
    const before = current && prior && new Set(prior.targets);
    const after = current && prior && new Set(current.targets);
    trace.emit({
      kind: 'facts-project',
      ...scope,
      config: trace.path(config),
      sourceConfig: source === undefined ? undefined : trace.path(source),
      action,
      matched: this.matches.has(config),
      digestChanged: current && prior && current.digest !== prior.digest,
      outgoingChanged:
        current?.outgoing !== undefined && prior?.outgoing !== undefined
          ? current.outgoing !== prior.outgoing
          : undefined,
      targetsChanged: current && prior && !hasSameTargets(prior, current),
      addedTargets: before && after && trace.paths(after.difference(before)),
      removedTargets: before && after && trace.paths(before.difference(after)),
    });
  }

  projectInputs(path: string): EpochInputs {
    const reads = new EpochInputs(this.#cache?.inputs);
    this.#projectReads.set(path, reads);
    return reads;
  }

  async select(known: ReadonlyMap<string, string>): Promise<void> {
    const trace = this.#observation && currentIncrementalTrace();
    const started = trace?.now();
    const cache = this.#cache;
    const candidate = cache && this.#session.cache.borrow<Candidate>(this.#key);
    const affected =
      cache && candidate && candidate.context === this.#context?.shared
        ? await this.#qualify(cache, candidate)
        : cache
          ? candidate
            ? 'context-changed'
            : 'no-candidate'
          : 'cache-unavailable';
    if (!candidate || typeof affected === 'string') {
      for (const project of this.#projects) this.targets.add(project.path);
    } else {
      this.#candidate = candidate;
      for (const [path, row] of candidate.signatures) {
        if (
          affected.has(path) ||
          (!this.#isBackground &&
            known.get(path) !== row.digest &&
            !candidate.prewarmed?.has(path))
        )
          this.targets.add(path);
      }
    }
    if (trace && this.#observation)
      trace.emit({
        kind: 'facts-selection',
        ...this.#observation.scope,
        durationUs: trace.elapsed(started),
        reason: typeof affected === 'string' ? affected : 'qualified',
        direct:
          typeof affected === 'string' ? undefined : trace.paths(affected),
        selected: trace.paths(this.targets),
      });
  }

  async collect(
    visit: (batch: ReadonlySet<string>) => Promise<void>,
  ): Promise<void> {
    const candidate = this.#candidate;
    const trace = this.#observation && currentIncrementalTrace();
    let wave = 0;
    let batch = this.targets;
    while (batch.size > 0) {
      const started = trace?.now();
      const current = batch;
      await this.#shared.collect(() => visit(current));
      const impact = trace && { changed: 0, consumers: 0 };
      const next =
        candidate &&
        affectedConsumers(
          candidate.index,
          batch,
          candidate.signatures,
          this.#signatures,
          impact,
        );
      if (trace && impact && this.#observation) {
        const { scope } = this.#observation;
        trace.emit({
          kind: 'facts-wave',
          ...scope,
          durationUs: trace.elapsed(started),
          wave: ++wave,
          from: trace.paths(current),
          to: next ? trace.paths(next) : [],
          stop: waveStop(scope.partial, next, impact),
        });
      }
      if (!next) break;
      batch = next;
      for (const path of batch) this.targets.add(path);
    }
  }

  // Do not deserialize or count a prewarmed row until all incoming changes
  // have stopped propagating. Only freshly collected facts break cycles.
  adopt(
    known: ReadonlyMap<string, string>,
    decisions?: SourceFactDecisions,
  ): void {
    this.reads.append(this.#shared);
    for (const inputs of this.#projectReads.values()) this.reads.append(inputs);
    const candidate = this.#candidate;
    if (!candidate) return;
    for (const [path, row] of candidate.signatures) {
      if (this.targets.has(path)) continue;
      const bytes = candidate.prewarmed?.get(path);
      if (this.#isBackground) {
        // Carry qualified signatures through idle passes without consulting
        // verdicts. A foreground reader can request any missing payload.
        if (bytes) this.#prewarmed.set(path, bytes);
      } else if (known.get(path) === row.digest)
        this.matches.set(path, row.digest);
      else {
        if (!bytes) throw new Error('Missing prewarmed project facts.');
        this.work.set(path, deserialize(bytes) as ProjectFacts);
      }
      this.#signatures.set(path, row);
      if (bytes && !this.#isBackground) {
        this.adopted++;
        decisions?.set(path, 'adopted');
      }
      if (this.#observation)
        this.#observeProject(
          path,
          this.#isBackground
            ? 'retained'
            : this.matches.has(path)
              ? 'reused'
              : 'adopted',
        );
    }
  }

  record(facts: ProjectFacts, known: ReadonlyMap<string, string>): void {
    const path = facts.projectPath;
    const row = signature(facts, this.#context);
    this.#signatures.set(path, row);
    if (known.get(path) === row.digest) this.matches.set(path, row.digest);
    else {
      this.work.set(path, facts);
      if (this.#isBackground) this.#prewarmed.set(path, serialize(facts));
    }
    if (this.#observation) this.#observeProject(path, 'collected', row);
  }

  retain(): void {
    if (this.#signatures.size !== this.#projects.length)
      throw new Error('Incomplete governance fact collection.');
    if (
      (this.#alreadyRetained && this.targets.size === 0) ||
      !this.#cache ||
      this.#version !== this.#session.changes.version ||
      this.#cache.hasIncompleteNativeCollection
    )
      return;
    const context = this.#context!;
    const projectReads = new Map<string, readonly DiscoveryRecord[]>();
    const bindings = new Map<string, string>();
    const distinct = new Set<DiscoveryRecord>();
    let bytes = 0;
    for (const [path, row] of this.#signatures) {
      const inputs = this.#projectReads.get(path)!;
      const reads = inputs.snapshot({
        physicalOnly: true,
        sharePhysicalRecords: true,
      });
      if (!reads) return;
      projectReads.set(path, reads);
      bindings.set(path, context.bindings(path, row.targets));
      for (const read of reads) distinct.add(read);
      bytes += 384 + reads.length * 8;
    }
    const reads = this.#shared.snapshot({ physicalOnly: true });
    if (!reads) return;
    const records = new Map<string, AnalysisInput>();
    for (const [id, { kind, path, version }] of Object.entries(
      this.#cache.inputs.records,
    )) {
      records.set(id, { kind, path, version });
      bytes += 192 + 2 * (id.length + path.length + version.length);
    }
    for (const [path, row] of this.#signatures)
      bytes +=
        256 +
        path.length * 2 +
        row.targets.reduce((n, file) => n + 64 + file.length * 2, 0);
    for (const payload of this.#prewarmed.values())
      bytes += payload.byteLength + 128;
    // Keep the detached descriptors directly. Serializing the entire set
    // solely to measure it would put a second copy on the request path.
    for (const read of reads) distinct.add(read);
    for (const read of distinct)
      bytes +=
        256 +
        2 *
          (read.key.length +
            read.path.length +
            read.version.length +
            read.binding.length);
    const previous = this.#candidate;
    const index =
      previous &&
      context.projects
        .entries()
        .every(([path, digest]) => previous.projects.get(path) === digest) &&
      this.targets
        .values()
        .every((path) =>
          hasSameTargets(
            previous.signatures.get(path),
            this.#signatures.get(path)!,
          ),
        )
        ? previous.index
        : indexConsumers(
            this.#projects,
            this.#signatures,
            context.implementations,
          );
    for (const reverse of [index.consumers, index.dependents])
      for (const group of reverse.values()) bytes += 192 + group.size * 32;
    const candidate: Candidate = {
      index,
      context: context.shared,
      projects: context.projects,
      bindings,
      projectReads,
      records,
      reads,
      signatures: this.#signatures,
      version: this.#version,
      prewarmed: this.#isBackground ? this.#prewarmed : undefined,
    };
    this.#session.cache.retain(this.#key, candidate, bytes, [], 'index');
  }
}
