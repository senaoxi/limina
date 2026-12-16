import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { effectiveConfigVersion } from '../config/analysis-version';
import {
  EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import { assertObservedGraphInputsStable } from '../core/analysis-cache/execution-inputs';
import { visitGraphProjectDependencies } from '../core/facts/graph-projects';
import { collectSourceProjectFacts } from '../core/facts/source-projects';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import { createFileOwnerLookup } from '../core/import-graph/project-lookup';
import { graphFactDigest } from '../governance/graph-inputs';
import type {
  GovernanceExecutionPlan,
  PlanMetrics,
  PlanRequest,
} from '../governance/plan';
import {
  projectSourceImports,
  sourceImportDigest,
} from '../governance/source-imports';
import {
  readVerdictCache,
  verdictCacheRevision,
} from '../governance/verdict-cache';
import { prepareGraphPlan } from '../graph-check/plan';
import { prepareProofPlan } from '../proof/plan';
import { prepareSourcePlan } from '../source-check/plan';
import type { ComputedSnapshot } from './compute-service';
import {
  type GovernanceFactsResponse,
  sanitizeSourceProjectEntry,
} from './compute-snapshot';
import { GovernanceEvidence, type ProjectFacts } from './governance-evidence';
import type { WorkspaceSession } from './session';

type Validate = (
  except?: ReadonlySet<string>,
  replay?: EpochInputReplay,
) => Promise<void>;

// The live plan is scoped to one socket-owned snapshot. Only detached
// signatures and read descriptors can outlive it.
export class LiveGovernancePlan {
  readonly #snapshot: ComputedSnapshot;
  readonly #rows: ProjectFacts[];
  #offset = 0;
  #state: 'reading' | 'validating' | 'completed' | 'committed' = 'reading';

  readonly plan: GovernanceExecutionPlan;
  readonly validate: Validate;
  constructor(
    snapshot: ComputedSnapshot,
    plan: GovernanceExecutionPlan,
    validate: Validate,
    rows: ProjectFacts[] = [],
  ) {
    this.#snapshot = snapshot;
    this.plan = plan;
    this.#rows = rows;
    this.validate = validate;
  }

  read(offset: number): GovernanceFactsResponse {
    if (
      this.#state !== 'reading' ||
      offset !== this.#offset ||
      offset >= this.#rows.length
    )
      throw new Error('Invalid governance input reference.');
    const batch = this.#rows.slice(offset, offset + 8);
    this.#offset += batch.length;
    return {
      graphFacts: batch.filter((row) => 'declaration' in row),
      sourceFacts: batch.filter((row) => 'imports' in row),
    };
  }

  async complete(): Promise<void> {
    if (this.#state !== 'reading' || this.#offset !== this.#rows.length)
      throw new Error('Incomplete or repeated governance publication.');
    this.#state = 'validating';
    const replay = new EpochInputReplay();
    this.#snapshot.preflight.assertExecutionConfigurationStable();
    await this.validate(undefined, replay);
    await assertObservedGraphInputsStable(this.#snapshot.graph, replay);
    this.#state = 'completed';
  }

  commit(revision: string): boolean {
    if (this.#state !== 'completed') return false;
    this.#state = 'committed';
    const { config, preflight } = this.#snapshot;
    const scope = {
      config,
      enabled: true,
      namespace: preflight.artifactNamespace,
    };
    return (
      readVerdictCache(scope, this.plan.domain) !== undefined &&
      verdictCacheRevision(scope, this.plan.domain) === revision
    );
  }
}

function elapsedUs(start: number): number {
  return Math.round(1000 * (performance.now() - start));
}

export class GovernancePlanner {
  readonly #session: WorkspaceSession;
  readonly #stats = {
    plans: 0,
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
    for (const domain of ['graph', 'source', 'proof'] as const) {
      if (!capabilities.includes(`${domain}:check`)) continue;
      await setImmediate(undefined, { signal });
      const live = await this.prepare(
        snapshot,
        {
          configVersion: effectiveConfigVersion(snapshot.config),
          domain,
          generation: snapshot.generation,
          snapshotId: randomUUID(),
        },
        signal,
        true,
      );
      if (domain === 'proof') await live.validate();
      signal.throwIfAborted();
      this.#stats.precomputed += live.plan.metrics.collected;
    }
  }

  async prepare(
    snapshot: ComputedSnapshot,
    request: PlanRequest,
    signal: AbortSignal,
    isBackground = false,
  ): Promise<LiveGovernancePlan> {
    signal.throwIfAborted();
    const start = performance.now();
    const { config, graph, preflight } = snapshot;
    const { domain, configVersion, generation, snapshotId } = request;
    if (
      graph.purpose !== 'complete' ||
      !snapshot.capabilities.includes(`${domain}:check`)
    )
      throw new Error('Unsubscribed governance capability.');
    const binding = {
      configVersion,
      generation,
      snapshotId,
      changeVersion: this.#session.changes.version,
      planId: randomUUID(),
    };
    if (domain === 'proof') {
      const inputs = new EpochInputs(
        preflight.getAnalysisCache()?.cache.inputs,
      );
      const proof = await prepareProofPlan(preflight, inputs);
      const validationUs = elapsedUs(start);
      const planningStart = performance.now();
      const metrics = {
        visited: 1,
        collected: 0,
        reused: Number(proof.mode === 'reuse'),
        adopted: 0,
        validationUs,
        planningUs: elapsedUs(planningStart),
      };
      return new LiveGovernancePlan(
        snapshot,
        { ...binding, domain, proof, revision: proof.revision, metrics },
        async (except, replay) => {
          await snapshot.proofInputs?.assertStable(except, replay);
          await inputs.assertStable(except, replay);
        },
      );
    }

    const providers = preflight.providers;
    const workspaceLookup = await preflight.ensureWorkspaceLookupIndex();
    const context =
      domain === 'graph'
        ? { domain, ...(await prepareGraphPlan(preflight)) }
        : { domain, ...(await prepareSourcePlan(preflight)) };
    const isSameRevision =
      isBackground || context.revision === request.revision;
    const known = isSameRevision ? context.known : new Map<string, string>();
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
    const evidence = new GovernanceEvidence(
      this.#session,
      snapshot,
      domain,
      boundary,
      isBackground,
      factContext,
    );
    await evidence.select(known);
    signal.throwIfAborted();
    const validationUs = elapsedUs(start);
    const planningStart = performance.now();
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
            { ...common, managedOutputLookup, projects, targetPaths },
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
        const graphRoute =
          snapshot.graphRoute ??
          (await preflight.ensureSourceGraphProjectExtensions());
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
    evidence.adopt(known);
    const validate: Validate = async (
      except,
      replay = new EpochInputReplay(),
    ) => {
      await evidence.reads.assertStable(except, replay);
      if (context.domain === 'graph')
        await context.inputs.assertStable(except, replay);
      else await context.assertStable(replay, except);
    };
    const revision = context.revision;
    const rows = evidence.work.values().toArray();
    const work = rows.map(({ projectPath }) => ({
      projectPath,
      reason: known.has(projectPath)
        ? ('changed' as const)
        : ('unproven' as const),
    }));
    const isReusable =
      isSameRevision &&
      revision !== undefined &&
      work.length === 0 &&
      (context.domain === 'graph'
        ? context.graphCycleDigest !== undefined
        : Boolean(context.compactEvidence));
    const matches = isReusable
      ? []
      : [...evidence.matches].map(([projectPath, matchedDigest]) => ({
          projectPath,
          matchedDigest,
        }));
    const mode = isReusable
      ? 'reuse'
      : matches.length > 0
        ? 'incremental'
        : 'full';
    const metrics: PlanMetrics = {
      visited: boundary.length,
      collected: evidence.targets.size,
      reused: evidence.matches.size,
      adopted: evidence.adopted,
      validationUs,
      planningUs: elapsedUs(planningStart),
    };
    const common = {
      ...binding,
      matches,
      metrics,
      mode,
      revision,
      work,
    } as const;
    const plan: GovernanceExecutionPlan =
      context.domain === 'graph'
        ? {
            ...common,
            domain: 'graph',
            graphCycleDigest: context.graphCycleDigest,
          }
        : {
            ...common,
            domain: 'source',
            sourceEvidence: isReusable
              ? context.compactEvidence!
              : context.evidence,
            sourceEntries: isReusable
              ? undefined
              : context.entries.map(sanitizeSourceProjectEntry),
          };
    if (isBackground) await validate();
    signal.throwIfAborted();
    evidence.retain();
    if (!isBackground) {
      this.#stats.plans++;
      this.#stats.collected += metrics.collected;
      this.#stats.reused += metrics.reused;
      this.#stats.adopted += metrics.adopted;
    }
    return new LiveGovernancePlan(snapshot, plan, validate, rows);
  }
}
