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
import {
  computeGraphTopologyDigest,
  computeWorkspaceDigest,
  hashGovernanceInput,
} from '../governance/digests';
import {
  affectedProjects,
  type FactSignature,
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
    }
  } else {
    for (const collection of [facts.declaration, facts.runtime])
      for (const dependency of collection.dependencies)
        targets.add(dependency.resolvedFilePath);
  }
  return { digest: facts.digest!, targets: [...targets] };
}

// A fact signature is neither a successful verdict nor an execution receipt.
// Qualify the current physical evidence before consulting it, including paths
// from the old generation which the new graph has not needed to read yet.
function changedInputs(
  cache: NativeAnalysisCache,
  candidate: Candidate,
): Set<string> {
  const changed = new Set<string>();
  const { inputs } = cache;
  for (const [id, record] of candidate.records) {
    const version =
      inputs.records[id]?.version ??
      inputs.observe(record.path, record.kind).expectedVersion;
    if (record.version !== version) changed.add(record.path);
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

  async select(known: ReadonlyMap<string, string>): Promise<void> {
    const candidate =
      this.#cache && this.#session.cache.borrow<Candidate>(this.#key);
    if (this.#cache && candidate?.context === this.#context) {
      const changes = this.#session.changes.since(candidate.version);
      const changed = changedInputs(this.#cache, candidate);
      // A hint only changes the order of qualification. Equal content after
      // duplicate events or a save-and-revert needs no dependency collection.
      const ordered = changes.files.filter((path) => changed.has(path));
      const affected =
        changed.size > 0
          ? affectedProjects(
              indexConsumers(this.#projects, candidate.signatures),
              [...ordered, ...changed],
            )
          : new Set<string>();
      if (affected && !changes.overflow) {
        const prior = new EpochInputs(this.#cache.inputs);
        const reads =
          changed.size > 0
            ? candidate.reads.filter((read) => !changed.has(read.path))
            : candidate.reads;
        if (
          await prior.validate(
            reads,
            new EpochInputReplay({ physicalInputs: this.#cache.inputs }),
          )
        ) {
          this.reads.append(prior);
          this.#alreadyRetained =
            candidate.version === this.#version &&
            !this.#isBackground &&
            !candidate.prewarmed &&
            changed.size === 0;
          for (const project of this.#projects) {
            const path = project.path;
            const row = candidate.signatures.get(path);
            if (!row || affected.has(path)) continue;
            const bytes = candidate.prewarmed?.get(path);
            if (known.get(path) === row.digest) {
              this.matches.set(path, row.digest);
            } else if (bytes && !this.#isBackground) {
              this.work.set(path, deserialize(bytes) as ProjectFacts);
            } else continue;
            this.#signatures.set(path, row);
            if (candidate.prewarmed && !this.#isBackground) this.adopted++;
          }
        }
      }
    }
    for (const project of this.#projects)
      if (!this.#signatures.has(project.path)) this.targets.add(project.path);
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
    const candidate: Candidate = {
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
