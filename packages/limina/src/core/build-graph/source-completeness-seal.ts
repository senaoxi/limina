import { analysisHash } from '#utils/analysis-hash';
import { shadowComparison, workflowMode } from '#utils/workflow-mode';
import type { CoreWorkItem } from '../../domain/analysis/core-collection';
import type {
  ProjectDependencyCaches,
  ProjectSemanticContext,
} from '../project-dependencies/contracts';
import type { ReferenceGraphFacts } from '../project-dependencies/reference-facts';
import type { CheckerOwnershipPlan } from './checker-ownership-types';
import {
  type CoreCollectionRun,
  coreCollectionRun,
  coreWorkId,
} from './core-collection-run';
import { type EvidencePage, EvidenceReader } from './evidence-reader';
import {
  nativeAnalysisContexts,
  readNativeAnalysisSnapshot,
} from './native-analysis-payload';
import {
  freezeSourceTopology,
  type TopologyManifest,
} from './topology-manifest';
import type { DependencyAnalysisResult } from './types';

interface SourceWorkInventory {
  readonly topology: Pick<
    TopologyManifest,
    'sources' | 'entries' | 'solutions'
  >;
  readonly required: ReadonlyMap<string, string | undefined>;
  readonly reader: EvidenceReader;
  readonly observed: Map<string, SourceWork | null>;
}

export interface SourceCompletenessSeal
  extends Omit<SourceWorkInventory, 'observed' | 'required'> {
  readonly coverageVersion: string | undefined;
  readonly roleByConfig: ReadonlyMap<string, string>;
  readonly work: readonly CoreWorkItem[];
  readonly pages: readonly EvidencePage[];
  readonly framework: ReadonlyMap<string, FrameworkSourceWork>;
}

interface FrameworkSourceWork {
  readonly contextId: string;
  readonly requestCount: number;
  readonly obligationCount: number;
  readonly digest: string;
}

const inventories = new WeakMap<CoreCollectionRun, SourceWorkInventory>();
const seals = new WeakMap<DependencyAnalysisResult, SourceCompletenessSeal>();

interface SourceWork {
  readonly page?: EvidencePage;
  readonly framework?: FrameworkSourceWork;
}

export function recordSourceWork(
  caches: ProjectDependencyCaches,
  context: ProjectSemanticContext,
  collection: ReferenceGraphFacts,
): void {
  if (workflowMode() !== 'shadow') return;
  const inventory = inventories.get(coreCollectionRun(caches));
  if (inventory === undefined) return;
  const id = coreWorkId(context.configPath, 'locked');
  if (inventory.observed.has(id)) {
    inventory.observed.set(id, null);
    return;
  }
  try {
    const native = collection.nativeEvidence;
    const page =
      native === undefined ? undefined : inventory.reader.register(id, native);
    const framework =
      context.semanticAuthority.family === 'typescript'
        ? undefined
        : frameworkReceipt(context, collection);
    inventory.observed.set(id, Object.freeze({ page, framework }));
  } catch {
    inventory.observed.set(id, null);
  }
}

function frameworkReceipt(
  context: ProjectSemanticContext,
  collection: ReferenceGraphFacts,
): FrameworkSourceWork {
  return Object.freeze({
    contextId: analysisHash([
      context.configPath,
      context.resolverConfigPath,
      context.generation,
      context.semanticAuthority,
      context.fileNames,
    ]),
    requestCount:
      collection.dependencies.length + collection.observations.length,
    obligationCount: collection.referenceInputs.length,
    digest: analysisHash([
      collection.dependencies.map((row) => [
        row.importRecord,
        row.resolvedFilePath,
        row.evidence?.resolutionMode,
        row.evidence?.context.identity,
        row.evidence?.checker,
        row.referenceRequirement,
      ]),
      collection.observations.map((row) =>
        'evidence' in row
          ? [
              row.kind,
              row.evidence.context.identity,
              row.evidence.occurrence,
              row.evidence.checker,
            ]
          : [row.kind, row.importRecord],
      ),
      collection.failures.map(({ identity, stage, reason, importRecord }) => [
        identity,
        stage,
        reason,
        importRecord,
      ]),
    ]),
  });
}

export function captureSourceWorkRequirements(
  caches: ProjectDependencyCaches,
  plan: CheckerOwnershipPlan,
): void {
  if (workflowMode() !== 'shadow') return;
  const run = coreCollectionRun(caches);
  let topology: SourceWorkInventory['topology'];
  try {
    topology = freezeSourceTopology(plan);
  } catch {
    return;
  }
  const required = new Map(
    run.work
      .values()
      .map((item) => [item.id, undefined] as [string, string | undefined]),
  );
  for (const source of topology.sources)
    required.set(
      coreWorkId(source.configPath, 'locked'),
      source.semanticFamily,
    );
  inventories.set(run, {
    topology,
    required,
    reader: new EvidenceReader(),
    observed: new Map(),
  });
}

export function sealSourceCompleteness(
  analysis: DependencyAnalysisResult,
  caches: ProjectDependencyCaches | undefined,
): void {
  if (caches === undefined || workflowMode() !== 'shadow') return;
  const run = coreCollectionRun(caches);
  const inventory = inventories.get(run);
  const outcome = analysis.outcome!;
  const isLegacyComplete =
    outcome.core.dispatch === 'completed' &&
    outcome.core.entries.every(isCompleteWork);
  let seal: SourceCompletenessSeal | undefined;
  try {
    if (inventory !== undefined && run.closed)
      seal = collectSourceSeal(
        analysis,
        run,
        inventory,
        caches.sourceConfigCoverage?.inputVersion,
      );
  } catch {
    seal = undefined;
  }
  if (seal === undefined) seals.delete(analysis);
  else seals.set(analysis, seal);
  shadowComparison('source-seal', isLegacyComplete === (seal !== undefined));
}

export function sourceCompletenessSeal(
  analysis: DependencyAnalysisResult,
): SourceCompletenessSeal | undefined {
  return seals.get(analysis);
}

function isCompleteWork(work: CoreWorkItem): boolean {
  return work.eligibility === 'eligible' && work.execution === 'completed';
}

function collectSourceSeal(
  analysis: DependencyAnalysisResult,
  run: CoreCollectionRun,
  inventory: SourceWorkInventory,
  coverageVersion: string | undefined,
): SourceCompletenessSeal | undefined {
  const work = [...inventory.required].map(([id, family]) => {
    const item = run.work.get(id);
    if (
      item === undefined ||
      !isCompleteWork(item) ||
      (family !== undefined && family !== item.family)
    )
      throw new Error(`Incomplete source work ${id}`);
    return Object.freeze({ ...item });
  });
  const { reader } = inventory;
  const pages = [] as EvidencePage[];
  const framework = new Map<string, FrameworkSourceWork>();
  for (const item of work) {
    if (item.phase !== 'locked') continue;
    const receipt = inventory.observed.get(item.id);
    if (!receipt) return undefined;
    const { page, framework: adapter } = receipt;
    if (page === undefined && item.family === 'typescript') return undefined;
    if (adapter === undefined && item.family !== 'typescript') return undefined;
    if (page !== undefined) pages.push(page);
    if (adapter !== undefined) framework.set(item.configPath, adapter);
  }
  const expected = new Map(pages.map((page) => [page.contextId, page]));
  const observed = new Set<string>();
  const roleByConfig = new Map(
    work.map((item) => [item.configPath, item.family]),
  );
  const entries = analysis.nativeEvidence ?? [];
  for (const entry of entries) {
    const [context] = nativeAnalysisContexts(entry);
    if (context === undefined || !roleByConfig.has(context.inputs.config))
      continue;
    const page = expected.get(context.id);
    if (
      page === undefined ||
      observed.has(context.id) ||
      !reader.isBound(page, entry)
    )
      return undefined;
    observed.add(context.id);
  }
  if (observed.size !== pages.length) return undefined;
  return Object.freeze({
    topology: inventory.topology,
    reader,
    coverageVersion,
    roleByConfig,
    work: Object.freeze(work),
    pages: Object.freeze(pages),
    framework,
  });
}

export function compilationRequestOwners(
  analysis: DependencyAnalysisResult,
): ReadonlyMap<string, string> {
  const owners = new Map<string, string>();
  const inactive = new Set(analysis.inactiveDeclarationRequests);
  if (inactive.size === 0) return owners;
  const entries = analysis.nativeEvidence ?? [];
  for (const entry of entries) {
    const [context] = nativeAnalysisContexts(entry);
    if (context === undefined) continue;
    const source = context.inputs.sourceConfig ?? context.inputs.config;
    for (const request of readNativeAnalysisSnapshot(entry).requests)
      if (inactive.has(request.id)) owners.set(request.id, source);
  }
  return owners;
}

export function compilationActivityDigest(
  analysis: DependencyAnalysisResult,
  owners: ReadonlyMap<string, string>,
  config: string,
): string {
  const requests = (analysis.inactiveDeclarationRequests ?? []).filter(
    (id) => owners.get(id) === config,
  );
  const supplements = (analysis.supplementalAssessments ?? []).filter(
    (assessment) => config === assessment.obligation.consumerConfigId,
  );
  return analysisHash([requests, supplements]);
}
