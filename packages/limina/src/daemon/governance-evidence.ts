import { deserialize, serialize } from 'node:v8';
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
import {
  computeGraphTopologyDigest,
  computeWorkspaceDigest,
  hashGovernanceInput,
} from '../governance/digests';
import {
  affectedConsumers,
  affectedProjects,
  type FactSignature,
  hasSameTargets,
  type ImpactIndex,
  indexConsumers,
  type ProjectBoundary,
} from '../governance/impact';
import { canUseVerdictCache } from '../governance/verdict-cache';
import type { ComputedSnapshot } from './compute-service';
import type {
  SerializedGraphProjectFacts,
  SerializedSourceProjectFacts,
} from './compute-snapshot';
import type { WorkspaceSession } from './session';

export type ProjectFacts =
  | SerializedGraphProjectFacts
  | SerializedSourceProjectFacts;

interface Candidate {
  readonly version: number;
  readonly context: string;
  readonly records: ReadonlyMap<string, AnalysisInput>;
  readonly reads: readonly DiscoveryRecord[];
  readonly signatures: ReadonlyMap<string, FactSignature>;
  readonly index: ImpactIndex;
  readonly prewarmed?: ReadonlyMap<string, Uint8Array>;
}

const contexts = new WeakMap<ComputedSnapshot, string>();

function contextFor(snapshot: ComputedSnapshot): string {
  let context = contexts.get(snapshot);
  if (context === undefined) {
    const { graph } = snapshot;
    context = hashGovernanceInput([
      computeWorkspaceDigest(snapshot),
      computeGraphTopologyDigest(graph),
      graph.dependencyEdges,
      graph.sourceConfigCoverage,
      snapshot.capabilities,
    ]);
    contexts.set(snapshot, context);
  }
  return context;
}

function signature(facts: ProjectFacts): FactSignature {
  const targets = new Set<string>();
  if ('imports' in facts) {
    for (const input of facts.imports) {
      if (input.resolvedFilePath) targets.add(input.resolvedFilePath);
      const resources = input.resources ?? [];
      for (const { physical } of resources)
        if (physical.kind === 'file') targets.add(physical.filePath);
    }
  } else {
    for (const collection of [facts.declaration, facts.runtime]) {
      for (const dependency of collection.dependencies) {
        targets.add(dependency.resolvedFilePath);
        const checker = getDependencyCheckerTarget(dependency.evidence);
        if (checker) targets.add(checker.resolvedFileName);
      }
    }
    for (const observation of facts.runtime.observations) {
      if (!('importRecord' in observation)) continue;
      const checker = getDependencyCheckerTarget(observation.evidence);
      if (checker) targets.add(checker.resolvedFileName);
    }
  }
  return { digest: facts.digest!, targets: [...targets] };
}

// A fact signature is neither a successful verdict nor an execution receipt.
// Qualify the current physical evidence before consulting it, including paths
// from the old generation which the new graph has not needed to read yet.
function changedInputs(
  cache: NativeAnalysisCache,
  candidate: Candidate,
): Set<string> | undefined {
  const changed = new Set<string>();
  const { inputs } = cache;
  for (const [id, record] of candidate.records) {
    const version =
      inputs.records[id]?.version ??
      inputs.observe(record.path, record.kind).expectedVersion;
    if (record.version === version) continue;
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
  readonly #context: string;
  readonly #isBackground: boolean;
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
    projects: readonly ProjectBoundary[],
    isBackground: boolean,
  ) {
    this.#session = session;
    this.#projects = projects;
    this.#version = session.changes.version;
    this.#isBackground = isBackground;
    const { config, preflight } = snapshot;
    const cache = preflight.getAnalysisCache()?.cache;
    this.reads = new EpochInputs(cache?.inputs);
    if (
      cache &&
      canUseVerdictCache({
        config,
        force: preflight.isForcedAnalysis,
        hasCustomMocks: preflight.isUsingCustomProviders,
      })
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
    this.#context = this.#cache
      ? hashGovernanceInput([contextFor(snapshot), projects])
      : '';
  }

  async #qualify(
    cache: NativeAnalysisCache,
    candidate: Candidate,
  ): Promise<Set<string> | undefined> {
    const changes = this.#session.changes.since(candidate.version);
    if (changes.overflow) return undefined;
    const changed = changedInputs(cache, candidate);
    if (!changed) return undefined;
    // A hint only changes the order of qualification. Equal content after
    // duplicate events or a save-and-revert needs no dependency collection.
    const ordered = changes.files.filter((path) => changed.has(path));
    const affected = affectedProjects(candidate.index, [
      ...ordered,
      ...changed,
    ]);
    if (!affected) return undefined;
    const prior = new EpochInputs(cache.inputs);
    const reads =
      changed.size > 0
        ? candidate.reads.filter((read) => !changed.has(read.path))
        : candidate.reads;
    if (
      !(await prior.validate(
        reads,
        new EpochInputReplay({ physicalInputs: cache.inputs }),
      ))
    )
      return undefined;
    this.reads.append(prior);
    this.#alreadyRetained =
      candidate.version === this.#version &&
      !this.#isBackground &&
      !candidate.prewarmed &&
      changed.size === 0;
    return affected;
  }

  async select(known: ReadonlyMap<string, string>): Promise<void> {
    const cache = this.#cache;
    const candidate = cache && this.#session.cache.borrow<Candidate>(this.#key);
    const affected =
      cache && candidate?.context === this.#context
        ? await this.#qualify(cache, candidate)
        : undefined;
    if (!candidate || !affected) {
      for (const project of this.#projects) this.targets.add(project.path);
      return;
    }
    this.#candidate = candidate;
    for (const [path, row] of candidate.signatures) {
      if (
        affected.has(path) ||
        (known.get(path) !== row.digest && !candidate.prewarmed?.has(path))
      )
        this.targets.add(path);
    }
  }

  async collect(
    visit: (batch: ReadonlySet<string>) => Promise<void>,
  ): Promise<void> {
    const candidate = this.#candidate;
    let batch = this.targets;
    while (batch.size > 0) {
      const current = batch;
      await this.reads.collect(() => visit(current));
      if (!candidate) break;
      batch = affectedConsumers(
        candidate.index,
        batch,
        candidate.signatures,
        this.#signatures,
      );
      for (const path of batch) this.targets.add(path);
    }
  }

  // Do not deserialize or count a prewarmed row until all incoming changes
  // have stopped propagating. Only freshly collected facts break cycles.
  adopt(known: ReadonlyMap<string, string>): void {
    const candidate = this.#candidate;
    if (!candidate) return;
    for (const [path, row] of candidate.signatures) {
      if (this.targets.has(path)) continue;
      if (known.get(path) === row.digest) this.matches.set(path, row.digest);
      else {
        const bytes = candidate.prewarmed?.get(path);
        if (!bytes) throw new Error('Missing prewarmed governance facts.');
        if (this.#isBackground) this.#prewarmed.set(path, bytes);
        this.work.set(path, deserialize(bytes) as ProjectFacts);
      }
      this.#signatures.set(path, row);
      if (candidate.prewarmed && !this.#isBackground) this.adopted++;
    }
  }

  record(facts: ProjectFacts, known: ReadonlyMap<string, string>): void {
    const path = facts.projectPath;
    const row = signature(facts);
    this.#signatures.set(path, row);
    if (known.get(path) === row.digest) this.matches.set(path, row.digest);
    else {
      this.work.set(path, facts);
      if (this.#isBackground) this.#prewarmed.set(path, serialize(facts));
    }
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
    const reads = this.reads.snapshot({ physicalOnly: true });
    if (!reads) return;
    const records = new Map<string, AnalysisInput>();
    let bytes = 0;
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
    for (const read of reads)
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
      this.targets
        .values()
        .every((path) =>
          hasSameTargets(
            previous.signatures.get(path),
            this.#signatures.get(path)!,
          ),
        )
        ? previous.index
        : indexConsumers(this.#projects, this.#signatures);
    for (const reverse of [index.consumers, index.dependents])
      for (const group of reverse.values()) bytes += 192 + group.size * 32;
    const candidate: Candidate = {
      index,
      context: this.#context,
      records,
      reads,
      signatures: this.#signatures,
      version: this.#version,
      prewarmed: this.#isBackground ? this.#prewarmed : undefined,
    };
    this.#session.cache.retain(this.#key, candidate, bytes, [], 'index');
  }
}
