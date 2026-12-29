import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import { effectiveConfigVersion } from '../config/analysis-version';
import {
  EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import { assertObservedGraphInputsStable } from '../core/analysis-cache/execution-inputs';
import { visitGraphProjectDependencies } from '../core/facts/graph-projects';
import type { SourceProjectEntry } from '../core/facts/source-entries';
import {
  collectSourceProjectFacts,
  prepareSourceProjectEntries,
} from '../core/facts/source-projects';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import { createFileOwnerLookup } from '../core/import-graph/project-lookup';
import { createUnitByProjectPath } from '../core/project-dependencies/project-alignment';
import { graphFactDigest } from '../governance/graph-inputs';
import {
  projectSourceImports,
  sourceImportDigest,
} from '../governance/source-imports';
import { sourcePageSize } from '../governance/subscriptions';
import { collectGraphProjects } from '../graph-check/project-inputs';
import type { ComputedSnapshot } from './compute-service';
import type { GovernanceFactsResponse } from './compute-snapshot';
import type {
  FactManifest,
  FactMetrics,
  FactRequest,
  SourceFactDecisions,
} from './fact-manifest';
import { GovernanceEvidence, type ProjectFacts } from './governance-evidence';
import type { WorkspaceSession } from './session';

type Validate = (
  except?: ReadonlySet<string>,
  replay?: EpochInputReplay,
) => Promise<void>;

// The live set is scoped to one socket-owned snapshot. Only detached
// signatures and read descriptors can outlive it.
export class LiveFactSet {
  readonly #snapshot: ComputedSnapshot;
  readonly #rows: ProjectFacts[];
  #offset = 0;
  #state: 'reading' | 'validating' | 'completed' = 'reading';

  readonly manifest: FactManifest;
  readonly validate: Validate;
  readonly observedPaths: () => Iterable<string>;
  validatedChangeVersion = -1;
  constructor(
    snapshot: ComputedSnapshot,
    manifest: FactManifest,
    validate: Validate,
    rows: ProjectFacts[] = [],
    observedPaths: () => Iterable<string> = () => [],
  ) {
    this.#snapshot = snapshot;
    this.manifest = manifest;
    this.#rows = rows;
    this.validate = validate;
    this.observedPaths = observedPaths;
  }

  read(offset: number): GovernanceFactsResponse {
    if (
      this.#state !== 'reading' ||
      offset !== this.#offset ||
      offset >= this.#rows.length
    )
      throw new Error('Invalid fact page.');
    const batch = this.#rows.slice(offset, offset + sourcePageSize);
    this.#offset += batch.length;
    return {
      graphFacts: batch.filter((row) => 'declaration' in row),
      sourceFacts: batch.filter((row) => 'imports' in row),
    };
  }

  async complete(): Promise<void> {
    if (this.#state !== 'reading' || this.#offset !== this.#rows.length)
      throw new Error('Incomplete or repeated fact validation.');
    this.#state = 'validating';
    const replay = new EpochInputReplay();
    this.#snapshot.preflight.assertExecutionConfigurationStable();
    await this.validate(undefined, replay);
    await assertObservedGraphInputsStable(this.#snapshot.graph, replay);
    this.#state = 'completed';
  }
}

function elapsedUs(start: number): number {
  return Math.round(1000 * (performance.now() - start));
}

interface SourceProjectInputs {
  readonly entries: readonly SourceProjectEntry[];
  readonly inputs: EpochInputs;
}

const prewarmedSources = new WeakMap<ComputedSnapshot, SourceProjectInputs>();

export function takePrewarmedSource(
  snapshot: ComputedSnapshot,
  inputs: EpochInputs,
): readonly SourceProjectEntry[] | undefined {
  const source = prewarmedSources.get(snapshot);
  if (!source) return undefined;
  prewarmedSources.delete(snapshot);
  const { generation } = snapshot.preflight.providers.projectConfigs;
  if (
    source.entries.some(
      ({ project }) => project.analysisGeneration !== generation,
    )
  )
    return undefined;
  inputs.append(source.inputs);
  return source.entries;
}

export class SnapshotFacts {
  readonly #session: WorkspaceSession;
  readonly #stats = {
    requests: 0,
    collected: 0,
    precomputed: 0,
    adopted: 0,
    reused: 0,
  };

  constructor(session: WorkspaceSession) {
    this.#session = session;
  }

  status(): Record<string, number> {
    return { ...this.#stats };
  }

  async prewarm(
    snapshot: ComputedSnapshot,
    capabilities: readonly GovernanceCapabilityId[],
    signal: AbortSignal,
  ): Promise<void> {
    // Prewarm analysis only. Source requests still need a qualified project
    // boundary before they can adopt any of the detached rows.
    if (!capabilities.includes('source:check')) return;
    await setImmediate(undefined, { signal });
    const live = await this.prepare(
      snapshot,
      {
        configVersion: effectiveConfigVersion(snapshot.config),
        domain: 'source',
        generation: snapshot.generation,
        snapshotId: randomUUID(),
      },
      signal,
      true,
    );
    signal.throwIfAborted();
    this.#stats.precomputed += live.manifest.metrics.collected;
  }

  async prepare(
    snapshot: ComputedSnapshot,
    request: FactRequest,
    signal: AbortSignal,
    isBackground = false,
    source?: SourceProjectInputs & {
      readonly targetPaths: ReadonlySet<string>;
      readonly decisions?: SourceFactDecisions;
    },
  ): Promise<LiveFactSet> {
    signal.throwIfAborted();
    const trace = currentIncrementalTrace();
    const started = trace?.now();
    const start = performance.now();
    const { config, graph, preflight } = snapshot;
    const { domain, configVersion, generation, snapshotId } = request;
    if (
      graph.purpose === 'producer-build' ||
      (domain !== 'source' && graph.purpose === 'source') ||
      !snapshot.capabilities.includes(`${domain}:check`)
    )
      throw new Error('Unsubscribed governance capability.');
    if (domain === 'proof')
      throw new Error(
        'Proof reads direct membership through the rule subscription.',
      );

    const binding = {
      configVersion,
      generation,
      snapshotId,
      changeVersion: this.#session.changes.version,
      factId: randomUUID(),
    };
    const providers = preflight.providers;
    const workspaceLookup = await preflight.ensureWorkspaceLookupIndex();
    const graphRoute =
      snapshot.graphRoute ??
      (await preflight.ensureSourceGraphProjectExtensions());
    const inputs =
      source?.inputs ??
      new EpochInputs(preflight.getAnalysisCache()?.cache.inputs);
    const context =
      domain === 'graph' && graph.purpose === 'complete'
        ? {
            domain,
            generatedGraph: graph,
            ...(await inputs.run(() =>
              collectGraphProjects({
                config,
                graphRoute,
                generatedGraph: graph,
                providers,
                workspaceLookup,
                hydrated: false,
              }),
            )),
          }
        : {
            domain: 'source' as const,
            entries:
              source?.entries ??
              takePrewarmedSource(snapshot, inputs) ??
              (await inputs.run(async () =>
                prepareSourceProjectEntries({
                  generatedGraph: graph,
                  graphRoute,
                  pathIndex: await preflight.ensureWorkspacePathIndex(),
                  providers,
                  rootDir: config.rootDir,
                  workspaceLookup,
                }),
              )),
          };
    const known = request.known ?? new Map<string, string>();
    const boundary =
      context.domain === 'graph'
        ? context.projects.map((project) => ({
            path: project.configPath,
            files: project.fileNames,
            project,
          }))
        : context.entries.map((entry) => ({
            path: entry.project.configPath,
            files: entry.fileNames,
            project: entry.project,
          }));
    const factContext =
      context.domain === 'graph'
        ? {
            fileOwnerLookup: createFileOwnerLookup(context.projects),
            managedOutputLookup: context.managedOutputLookup,
            projectCheckerNamesByPath: context.projectCheckerNamesByPath,
          }
        : undefined;
    // A partial read uses the complete workspace for resolution but cannot
    // replace a complete impact index. Unrequested rows retain their own
    // checkpoint until a later full qualification.
    const isPartial =
      source !== undefined && source.targetPaths.size < boundary.length;
    // Manifest matches can include freshly collected rows. A prewarmed match
    // suppresses a payload without decoding it. Count those decisions separately.
    const observation = trace && {
      scope: { domain, background: isBackground, partial: isPartial },
      counts: { collected: 0, reused: 0, adopted: 0, retained: 0 },
      units: createUnitByProjectPath(graph),
    };
    const evidence = new GovernanceEvidence(
      this.#session,
      snapshot,
      domain,
      boundary,
      isBackground,
      factContext,
      observation,
    );
    if (isPartial) {
      const selectionStart = trace?.now();
      for (const target of source.targetPaths) evidence.targets.add(target);
      if (trace && observation)
        trace.emit({
          kind: 'facts-selection',
          ...observation.scope,
          durationUs: trace.elapsed(selectionStart),
          reason: 'partial',
          selected: trace.paths(evidence.targets),
        });
    } else {
      await evidence.select(known);
    }
    signal.throwIfAborted();
    const validationUs = elapsedUs(start);
    const collectionStart = performance.now();
    if (evidence.targets.size > 0) {
      const common = {
        generatedGraph: graph,
        providers,
        rootDir: config.rootDir,
        workspaceLookup,
        projectInputs: (path: string) => evidence.projectInputs(path),
      };
      if (context.domain === 'graph') {
        const { managedOutputLookup, projects } = context;
        await evidence.collect((targetPaths) =>
          visitGraphProjectDependencies(
            {
              ...common,
              generatedGraph: context.generatedGraph,
              managedOutputLookup,
              projects,
              targetPaths,
            },
            ({ declaration, project, runtime }) => {
              signal.throwIfAborted();
              const projectPath = project.configPath;
              const digest = graphFactDigest(
                factContext!,
                projectPath,
                declaration,
                runtime,
              );
              evidence.record(
                { declaration, digest, projectPath, runtime },
                known,
              );
            },
          ),
        );
      } else {
        const pathIndex = await preflight.ensureWorkspacePathIndex();
        await evidence.collect((targetPaths) =>
          collectSourceProjectFacts(
            { ...common, graphRoute, pathIndex, targetPaths },
            context.entries,
            (entry, facts) => {
              signal.throwIfAborted();
              const imports = projectSourceImports(facts);
              evidence.record(
                {
                  digest: sourceImportDigest(imports),
                  imports,
                  projectPath: entry.project.configPath,
                },
                known,
              );
            },
          ),
        );
      }
    }
    signal.throwIfAborted();
    evidence.adopt(known, source?.decisions);
    if (source?.decisions) {
      for (const path of evidence.targets)
        source.decisions.set(path, 'collected');
    }
    const validate: Validate = async (
      except,
      replay = new EpochInputReplay(),
    ) => {
      await evidence.reads.assertStable(except, replay);
      await inputs.assertStable(except, replay);
    };
    const rows = evidence.work.values().toArray();
    const metrics: FactMetrics = {
      visited: source?.targetPaths.size ?? boundary.length,
      collected: evidence.targets.size,
      reused: evidence.matches.size,
      adopted: evidence.adopted,
      validationUs,
      collectionUs: elapsedUs(collectionStart),
    };
    const manifest: FactManifest = {
      ...binding,
      domain,
      metrics,
      matches: [...evidence.matches].map(([projectPath, matchedDigest]) => ({
        projectPath,
        matchedDigest,
      })),
      projects: rows.map((row) => row.projectPath),
    };
    if (isBackground) await validate();
    signal.throwIfAborted();
    if (!isPartial) evidence.retain();
    if (
      isBackground &&
      context.domain === 'source' &&
      context.entries.every((entry) => entry.governingProject !== undefined)
    ) {
      prewarmedSources.set(snapshot, { entries: context.entries, inputs });
    }
    if (!isBackground) {
      this.#stats.requests++;
      this.#stats.collected += metrics.collected;
      this.#stats.reused += metrics.reused;
      this.#stats.adopted += metrics.adopted;
    }
    if (trace && observation)
      trace.emit({
        kind: 'facts',
        ...observation.scope,
        ...observation.counts,
        visited: metrics.visited,
        matched: evidence.matches.size,
        payloads: rows.length,
        validationUs,
        collectionUs: metrics.collectionUs,
        durationUs: trace.elapsed(started),
      });
    return new LiveFactSet(snapshot, manifest, validate, rows, function* () {
      yield* evidence.reads.paths;
      yield* inputs.paths;
      for (const entry of boundary) {
        yield entry.path;
        yield entry.project.resolverConfigPath;
      }
    });
  }
}
