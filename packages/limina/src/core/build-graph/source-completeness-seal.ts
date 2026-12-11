import { analysisHash } from '#utils/analysis-hash';
import { shadowComparison, workflowMode } from '#utils/workflow-mode';
import type { CoreWorkItem } from '../../domain/analysis/core-collection';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import type {
  ProjectDependencyCaches,
  ProjectSemanticContext,
} from '../project-dependencies/contracts';
import type { ReferenceGraphFacts } from '../project-dependencies/reference-facts';
import type { CheckerOwnershipPlan } from './checker-ownership-types';
import {
  collectionGeneration,
  type CollectionGeneration,
  isCollectionCurrent,
} from './collection-generation';
import {
  type CoreCollectionRun,
  coreCollectionRun,
  coreWorkId,
} from './core-collection-run';
import { type EvidencePage, EvidenceReader } from './evidence-reader';
import {
  nativeAnalysisContexts,
  nativeEvidenceEntries,
  nativeQueries,
} from './native-analysis-payload';
import type { SupplementalAssessment } from './pending-supplemental-assessment';
import { cachedFrameworkCollectionDigest } from './producer-handoff';
import {
  freezeSourceTopology,
  type TopologyManifest,
} from './topology-manifest';
import type { DependencyAnalysisResult } from './types';

interface SourceWorkInventory {
  readonly owner: CollectionGeneration;
  readonly coverageVersion: string | undefined;
  locked?: SourceCompletenessSeal;
  readonly topology: Pick<
    TopologyManifest,
    'sources' | 'entries' | 'solutions'
  >;
  readonly required: ReadonlyMap<string, string | undefined>;
  readonly reader: EvidenceReader;
  readonly observed: Map<string, SourceWork | null>;
  readonly references: Map<string, EvidencePage | undefined | null>;
  readonly supplements: SupplementalAssessment[];
}

export interface SourceCompletenessSeal
  extends CollectionGeneration,
    Pick<SourceWorkInventory, 'topology' | 'reader'> {
  readonly toolchain: string;
  readonly coverageVersion: string | undefined;
  readonly roleByConfig: ReadonlyMap<string, string>;
  readonly work: readonly CoreWorkItem[];
  readonly pages: readonly EvidencePage[];
  readonly pageByContext: ReadonlyMap<string, EvidencePage>;
  readonly framework: ReadonlyMap<string, FrameworkSourceWork>;
  readonly supplements: readonly SupplementalAssessment[];
}

interface FrameworkSourceWork {
  readonly contextId: string;
  readonly requestCount: number;
  readonly obligationCount: number;
  readonly digest: string;
}

const inventories = new WeakMap<CoreCollectionRun, SourceWorkInventory>();
const seals = new WeakMap<DependencyAnalysisResult, SourceCompletenessSeal>();

// Object identity binds the frozen context, counts and digest to this issuance.
const issued = new WeakMap<
  SourceCompletenessSeal,
  {
    owner: CollectionGeneration;
    framework: ReadonlyMap<string, FrameworkSourceWork>;
  }
>();

export function hasCurrentFrameworkWork(
  source: SourceCompletenessSeal,
  scope?: ReadonlySet<string>,
): boolean {
  const binding = issued.get(source);
  if (!binding || !isCollectionCurrent(binding.owner)) return false;
  const expected = binding.framework;
  if (scope === undefined && source.framework.size !== expected.size)
    return false;
  const paths = scope ?? expected.keys();
  for (const path of paths) {
    if (expected.get(path) !== source.framework.get(path)) return false;
  }
  return true;
}

interface SourceWork {
  readonly toolchain: string;
  readonly page?: EvidencePage;
  readonly framework?: FrameworkSourceWork;
}

export function recordSupplementalWork(
  caches: ProjectDependencyCaches,
  assessment: SupplementalAssessment,
): void {
  const inventory = inventories.get(coreCollectionRun(caches));
  if (inventory === undefined) return;
  if (inventory.locked) throw new Error('Source work is already sealed.');
  inventory.supplements.push(assessment);
}

export function hasCurrentSupplementalWork(
  source: SourceCompletenessSeal,
  observed: readonly SupplementalAssessment[] | undefined,
  scope?: ReadonlySet<string>,
): boolean {
  if (observed === undefined) return false;
  const isInScope = (item: SupplementalAssessment) =>
    scope === undefined || scope.has(item.obligation.consumerConfigId);
  const expected = source.supplements.values().filter(isInScope);
  for (const item of observed) {
    if (!isInScope(item)) continue;
    const next = expected.next();
    if (next.done || next.value !== item) return false;
  }
  return expected.next().done === true;
}

export function recordSourceWork(
  caches: ProjectDependencyCaches,
  context: ProjectSemanticContext,
  collection: ReferenceGraphFacts,
  frameworkToolchain?: string,
): void {
  if (workflowMode() === 'legacy') return;
  const inventory = inventories.get(coreCollectionRun(caches));
  if (inventory === undefined) return;
  if (inventory.locked) throw new Error('Source work is already sealed.');
  const id = coreWorkId(context.configPath, 'locked');
  if (inventory.observed.has(id)) {
    inventory.observed.set(id, null);
    return;
  }
  try {
    const native = collection.nativeEvidence;
    const proof = native?.contexts[0];
    if (
      context.generation !== inventory.owner.providerGeneration ||
      (proof === undefined &&
        frameworkToolchain === undefined &&
        workflowMode() === 'active') ||
      (proof !== undefined &&
        (proof.epoch !== inventory.coverageVersion ||
          proof.inputs.config !== context.configPath))
    )
      throw new Error('Source work belongs to another collection.');
    const toolchain = analysisHash([
      proof?.inputs.toolchain,
      proof?.inputs.typescriptVersion,
      proof?.inputs.typescriptImplementation,
      proof?.inputs.hostContract,
      frameworkToolchain,
    ]);
    const page =
      native === undefined ? undefined : inventory.reader.register(id, native);
    const framework =
      context.semanticAuthority.family === 'typescript'
        ? undefined
        : frameworkReceipt(context, collection);
    inventory.observed.set(id, Object.freeze({ page, framework, toolchain }));
  } catch {
    inventory.observed.set(id, null);
  }
}

export function recordReferenceSourceWork(
  caches: ProjectDependencyCaches,
  source: string,
  snapshot: NativeEvidenceSnapshot | undefined,
  archived?: ReferenceGraphFacts['archivedEvidence'],
): void {
  if (workflowMode() === 'legacy') return;
  const inventory = inventories.get(coreCollectionRun(caches));
  if (inventory === undefined) return;
  const id = coreWorkId(source, 'locked');
  const work = inventory.observed.get(id);
  if (work === undefined || work === null) return;
  try {
    const context = snapshot?.contexts[0];
    if (
      snapshot !== undefined &&
      (context?.inputs.config !== source ||
        (context.inputs.sourceConfig ?? source) !== source)
    )
      throw new Error(`Unbound reference source work: ${source}`);
    const locked = work.page;
    const isReplay = locked !== undefined && locked.contextId === context?.id;
    let page: EvidencePage | undefined;
    if (archived !== undefined) {
      if (
        snapshot !== undefined ||
        locked?.endpoint !== source ||
        !inventory.reader.isBound(locked, archived)
      )
        throw new Error(`Unbound archived reference source work: ${source}`);
      page = locked;
    } else if (snapshot !== undefined) {
      const prior = inventory.references.get(source) ?? locked;
      page =
        prior !== undefined && inventory.reader.identifies(prior, snapshot)
          ? prior
          : inventory.reader.register(
              isReplay ? id : JSON.stringify(['reference-source', source]),
              snapshot,
            );
    }
    if (
      isReplay &&
      page !== undefined &&
      (locked.digest !== page.digest ||
        locked.endpoint !== page.endpoint ||
        locked.requestCount !== page.requestCount ||
        locked.obligationCount !== page.obligationCount)
    )
      throw new Error(`Reference replay changes locked source work: ${source}`);
    const prior = inventory.references.get(source);
    if (
      prior === null ||
      (inventory.references.has(source) &&
        (prior?.contextId !== page?.contextId ||
          prior?.digest !== page?.digest))
    )
      throw new Error(`Conflicting reference source work: ${source}`);
    inventory.references.set(source, page);
  } catch {
    inventory.references.set(source, null);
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
    digest: cachedFrameworkCollectionDigest(collection, () =>
      analysisHash([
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
    ),
  });
}

export function captureSourceWorkRequirements(
  caches: ProjectDependencyCaches,
  plan: CheckerOwnershipPlan,
): void {
  if (workflowMode() === 'legacy') return;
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
  const owner = collectionGeneration(caches);
  inventories.set(run, {
    owner,
    coverageVersion: caches.sourceConfigCoverage?.inputVersion,
    topology,
    required,
    reader: new EvidenceReader(owner),
    observed: new Map(),
    references: new Map(),
    supplements: [],
  });
}

// Close the independently scheduled source set before final owners exist.
export function hasSealedSourceWork(
  caches: ProjectDependencyCaches,
  plan: CheckerOwnershipPlan,
): boolean {
  if (workflowMode() === 'legacy') return true;
  const run = coreCollectionRun(caches);
  const inventory = inventories.get(run);
  if (
    inventory !== undefined &&
    run.closed &&
    inventory.owner === collectionGeneration(caches) &&
    inventory.coverageVersion === caches.sourceConfigCoverage?.inputVersion &&
    inventory.topology === freezeSourceTopology(plan)
  ) {
    inventory.locked ??= collectSourceSeal(run, inventory);
    if (
      inventory.locked !== undefined &&
      hasCurrentSupplementalWork(
        inventory.locked,
        caches.supplementalAssessments,
      )
    )
      return true;
  }
  return workflowMode() !== 'active';
}

export function bindSourceCompleteness(
  analysis: DependencyAnalysisResult,
  caches: ProjectDependencyCaches | undefined,
): void {
  if (caches === undefined || workflowMode() === 'legacy') return;
  const run = coreCollectionRun(caches);
  const inventory = inventories.get(run);
  const outcome = analysis.outcome!;
  const isLegacyComplete =
    outcome.core.dispatch === 'completed' &&
    outcome.core.entries.every(isCompleteWork);
  let seal: SourceCompletenessSeal | undefined;
  try {
    if (
      inventory?.locked &&
      hasCurrentSupplementalWork(
        inventory.locked,
        analysis.supplementalAssessments,
      ) &&
      run.closed &&
      inventory.owner === collectionGeneration(caches) &&
      inventory.coverageVersion === caches.sourceConfigCoverage?.inputVersion
    )
      seal = bindSourcePages(analysis, inventory, inventory.locked);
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
  const seal = seals.get(analysis);
  const binding = seal && issued.get(seal);
  return binding && isCollectionCurrent(binding.owner) ? seal : undefined;
}

export function sourceWorkReader(
  caches: ProjectDependencyCaches,
): EvidenceReader | undefined {
  return inventories.get(coreCollectionRun(caches))?.reader;
}

function isCompleteWork(work: CoreWorkItem): boolean {
  return work.eligibility === 'eligible' && work.execution === 'completed';
}

function collectSourceSeal(
  run: CoreCollectionRun,
  inventory: SourceWorkInventory,
): SourceCompletenessSeal | undefined {
  if (run.work.size !== inventory.required.size) return undefined;
  const work: CoreWorkItem[] = [];
  for (const [id, family] of inventory.required) {
    const item = run.work.get(id);
    if (
      item === undefined ||
      item.id !== id ||
      coreWorkId(item.configPath, item.phase) !== id ||
      !isCompleteWork(item) ||
      (family !== undefined && family !== item.family)
    )
      return undefined;
    work.push(Object.freeze({ ...item }));
  }
  const toolchains: [string, string][] = [];
  const { reader } = inventory;
  const expected = new Map<string, EvidencePage>();
  const framework = new Map<string, FrameworkSourceWork>();
  for (const item of work) {
    if (item.phase !== 'locked') continue;
    const receipt = inventory.observed.get(item.id);
    if (!receipt) return undefined;
    toolchains.push([item.id, receipt.toolchain]);
    const { page, framework: adapter } = receipt;
    if (page === undefined && item.family === 'typescript') return undefined;
    if (adapter === undefined && item.family !== 'typescript') return undefined;
    if (page !== undefined) {
      if (page.endpoint !== item.configPath || expected.has(page.contextId))
        return undefined;
      expected.set(page.contextId, page);
    }
    if (adapter !== undefined) framework.set(item.configPath, adapter);
  }
  const roleByConfig = new Map(
    work.map((item) => [item.configPath, item.family]),
  );
  for (const assessment of inventory.supplements)
    if (
      expected.get(assessment.baselineContextId)?.endpoint !==
      assessment.obligation.consumerConfigId
    )
      return undefined;
  const seal = Object.freeze({
    topology: inventory.topology,
    reader,
    ...inventory.owner,
    toolchain: analysisHash(toolchains),
    coverageVersion: inventory.coverageVersion,
    roleByConfig,
    work: Object.freeze(work),
    pages: Object.freeze(expected.values().toArray()),
    pageByContext: expected,
    framework: new Map(framework),
    supplements: Object.freeze(inventory.supplements),
  });
  issued.set(seal, { owner: inventory.owner, framework });
  return seal;
}

// Reference replay may reissue an equivalent page or add a new context.
function bindSourcePages(
  analysis: DependencyAnalysisResult,
  inventory: SourceWorkInventory,
  locked: SourceCompletenessSeal,
): SourceCompletenessSeal | undefined {
  const { roleByConfig, reader } = locked;
  const expected = new Map(locked.pageByContext);
  for (const page of inventory.references.values()) {
    if (page === null) return undefined;
    if (page !== undefined) expected.set(page.contextId, page);
  }
  const observed = new Set<string>();
  const entries = nativeEvidenceEntries(analysis);
  for (const entry of entries) {
    const [context] = nativeAnalysisContexts(entry);
    if (
      context === undefined ||
      !roleByConfig.has(context.inputs.config) ||
      (context.inputs.sourceConfig !== undefined &&
        context.inputs.sourceConfig !== context.inputs.config)
    )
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
  if (observed.size !== expected.size) return undefined;
  const seal = Object.freeze({
    ...locked,
    pages: Object.freeze(expected.values().toArray()),
    pageByContext: expected,
  });
  issued.set(seal, issued.get(locked)!);
  return seal;
}

export function compilationRequestOwners(
  analysis: DependencyAnalysisResult,
  checkOwners: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const owners = new Map<string, string>();
  const inactive = new Set(analysis.inactiveDeclarationRequests);
  if (inactive.size === 0) return owners;
  const entries = nativeEvidenceEntries(analysis);
  for (const entry of entries) {
    const [context] = nativeAnalysisContexts(entry);
    if (context === undefined) continue;
    const sourceConfig = context.inputs.sourceConfig ?? context.inputs.config;
    const source = checkOwners.get(sourceConfig) ?? sourceConfig;
    for (const id of nativeQueries.inactiveRequests(entry, inactive))
      owners.set(id, source);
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
  return analysisHash(requests);
}
