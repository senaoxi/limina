import { shadowComparison, workflowMode } from '#utils/workflow-mode';
import { isDeepStrictEqual } from 'node:util';
import type { DeclarationCompilationEvidence } from '../../domain/analysis/declaration-governance';
import { freezeNativeData } from '../../domain/analysis/native-evidence-freeze';
import {
  compressedEvidencePage,
  type CompressedEvidencePage,
  decodeEvidencePage,
} from '../analysis-cache/compressed-evidence-page';
import { currentEvidenceSpool } from '../analysis-cache/evidence-scope';
import type { ArchivedOwnershipFact } from '../build-graph/checker-ownership-pages';
import { coreWorkId } from '../build-graph/core-collection-run';
import type { NativeAnalysisEvidence } from '../build-graph/native-analysis-evidence';
import { restoreArchivedFact } from '../build-graph/native-archive-facts';
import { nativeDeclarationObservations } from '../declaration-governance/evidence';
import { createImportRecordIdentity } from '../typescript-semantic/import-record';
import type { ProjectDependencyCollection } from './contracts';
import type {
  ReferenceDependency,
  ReferenceGraphFacts,
} from './reference-facts';

export interface ReferenceOccurrenceKey {
  readonly workId: string;
  readonly contextId: string;
  readonly requestId: string;
  readonly originalSeq: number;
  readonly provenance: string;
}

interface IndexedOccurrence<T> {
  readonly key: ReferenceOccurrenceKey;
  readonly value: T;
}

type DependencyRow = IndexedOccurrence<ReferenceDependency>;
type Observation = ReferenceGraphFacts['observations'][number];
type Unresolved = ReferenceGraphFacts['unresolvedNativeRecords'][number];

interface ReferencePurposeIndexes {
  readonly promotion: readonly DependencyRow[];
  readonly buildColoring: readonly DependencyRow[];
  readonly declarationReference: readonly DependencyRow[];
  readonly scheduleCandidate: {
    readonly sourceProjection: readonly DependencyRow[];
    readonly consumerView: readonly DependencyRow[];
  };
  readonly audit: {
    readonly dependencies: readonly DependencyRow[];
    readonly observations: readonly IndexedOccurrence<Observation>[];
    readonly unresolved: readonly IndexedOccurrence<Unresolved>[];
  };
}

type IndexSource =
  | {
      readonly kind: 'native';
      readonly contextId: string;
      readonly rootDependencyCount: number;
    }
  | {
      readonly kind: 'adapter';
      readonly contextId: string;
      readonly roots: ReadonlySet<string>;
      readonly closure: ProjectDependencyCollection['declarationClosure'];
    };

const purposeIndexes = new WeakMap<
  ReferenceGraphFacts,
  ReferencePurposeIndexes
>();

function occurrence<T>(
  value: T,
  workId: string,
  originalSeq: number,
  binding: Omit<ReferenceOccurrenceKey, 'workId' | 'originalSeq'>,
): IndexedOccurrence<T> {
  return Object.freeze({
    key: Object.freeze({ ...binding, workId, originalSeq }),
    value,
  });
}

type RequestBinding = Pick<
  ReferenceOccurrenceKey,
  'contextId' | 'requestId' | 'provenance'
>;

function nativeBinding(
  evidence: NonNullable<Unresolved['evidence']>,
): RequestBinding {
  return {
    contextId: evidence.origin.context.id,
    requestId: evidence.requestId,
    provenance: evidence.origin.source,
  };
}

function dependencyBinding(
  dependency: ReferenceDependency,
  contextId: string,
): RequestBinding {
  const native = dependency.nativeFact?.nativeEvidence;
  if (native !== undefined) return nativeBinding(native);
  return {
    contextId: dependency.evidence?.context.identity ?? contextId,
    provenance:
      'provenance' in dependency ? dependency.provenance : 'unavailable',
    requestId: JSON.stringify([
      createImportRecordIdentity(dependency.importRecord),
      'resolutionMode' in dependency ? dependency.resolutionMode : null,
    ]),
  };
}

function inputPredicates(
  facts: ReferenceGraphFacts,
  source: IndexSource,
): {
  isBuildColoringInput: (row: DependencyRow) => boolean;
  isDeclarationReferenceInput: (row: DependencyRow) => boolean;
} {
  if (source.kind === 'native')
    return {
      isBuildColoringInput: (row) =>
        row.key.originalSeq < source.rootDependencyCount ||
        row.value.referenceRequirement !== null,
      isDeclarationReferenceInput: (row) =>
        row.value.referenceRequirement !== null,
    };
  const requirements = source.closure?.requirements.map((requirement) =>
    createImportRecordIdentity(requirement.occurrence),
  );
  const closure =
    requirements === undefined ? undefined : new Set(requirements);
  const isDeclarationReferenceInput = ({ value }: DependencyRow) =>
    value.referenceRequirement !== null &&
    (closure === undefined ||
      closure.has(createImportRecordIdentity(value.importRecord)));
  return {
    isDeclarationReferenceInput,
    isBuildColoringInput:
      facts.nativeEvidence === undefined
        ? isDeclarationReferenceInput
        : ({ value }) =>
            source.roots.has(value.importRecord.filePath) ||
            value.referenceRequirement !== null,
  };
}

function buildAuditIndex(
  facts: ReferenceGraphFacts,
  dependencies: readonly DependencyRow[],
  workId: string,
  contextId: string,
): ReferencePurposeIndexes['audit'] {
  let originalSeq = dependencies.length;
  const unresolvedByRecord = new Map(
    facts.unresolvedNativeRecords.map((entry) => [
      entry.record,
      entry.evidence,
    ]),
  );
  const unresolved = facts.unresolvedNativeRecords.map((entry) =>
    occurrence(
      entry,
      workId,
      originalSeq++,
      entry.evidence === undefined
        ? {
            contextId,
            requestId: createImportRecordIdentity(entry.record),
            provenance: 'unresolved-adapter',
          }
        : nativeBinding(entry.evidence),
    ),
  );
  const observations = facts.observations.map((entry) => {
    const native =
      'importRecord' in entry
        ? unresolvedByRecord.get(entry.importRecord)
        : undefined;
    const adapter = 'evidence' in entry ? entry.evidence : undefined;
    return occurrence(
      entry,
      workId,
      originalSeq++,
      native === undefined
        ? {
            contextId: adapter?.context.identity ?? contextId,
            requestId: JSON.stringify(
              'importRecord' in entry
                ? [
                    createImportRecordIdentity(entry.importRecord),
                    'resolutionMode' in entry ? entry.resolutionMode : null,
                  ]
                : [entry.generatedFilePath, entry.semanticSpecifier],
            ),
            provenance: adapter?.checker.kind ?? entry.kind,
          }
        : nativeBinding(native),
    );
  });
  return Object.freeze({
    dependencies,
    observations: Object.freeze(observations),
    unresolved: Object.freeze(unresolved),
  });
}

function projectReferencePurposeIndexes(
  facts: ReferenceGraphFacts,
  configPath: string,
  source: IndexSource,
): ReferencePurposeIndexes {
  const workId = coreWorkId(configPath, 'locked');
  const { contextId } = source;
  const dependencies = Object.freeze(
    facts.dependencies.map((dependency, originalSeq) =>
      occurrence(
        dependency,
        workId,
        originalSeq,
        dependencyBinding(dependency, contextId),
      ),
    ),
  );
  const rules = inputPredicates(facts, source);
  const promotion = dependencies.filter(
    (row) =>
      row.value.referenceRequirement !== null &&
      rules.isBuildColoringInput(row),
  );
  const buildColoring = dependencies.filter(rules.isBuildColoringInput);
  const declarationReference = Object.freeze(
    dependencies.filter(rules.isDeclarationReferenceInput),
  );
  const scheduleCandidate = Object.freeze({
    sourceProjection: declarationReference,
    consumerView: dependencies,
  });
  return Object.freeze({
    promotion: Object.freeze(promotion),
    buildColoring: Object.freeze(buildColoring),
    declarationReference,
    scheduleCandidate,
    audit: buildAuditIndex(facts, dependencies, workId, contextId),
  });
}

export function retainReferencePurposeIndexes(
  facts: ReferenceGraphFacts,
  configPath: string,
  source: IndexSource,
): void {
  try {
    const indexes = projectReferencePurposeIndexes(facts, configPath, source);
    purposeIndexes.set(facts, indexes);
  } catch {
    if (workflowMode() === 'active')
      throw new Error(
        `Reference purpose indexes could not be built for ${configPath}.`,
      );
    shadowComparison('reference-purpose-index', false);
  }
}

type SupportRows = Pick<
  ReferencePurposeIndexes['audit'],
  'dependencies' | 'unresolved'
>;

interface StoredSupport extends SupportRows {
  readonly coloring: readonly number[];
  readonly ownership: readonly ArchivedOwnershipFact[];
  readonly origins?: DeclarationCompilationEvidence['requestOrigins'];
}

type Declarations = DeclarationCompilationEvidence['declarations'];
const decisionInputs = new WeakMap<
  DeclarationCompilationEvidence,
  Declarations
>();

export function declarationDecisionInputs(
  evidence: DeclarationCompilationEvidence,
): Declarations {
  return decisionInputs.get(evidence) ?? evidence.declarations;
}

function deferredInventory(
  evidence: DeclarationCompilationEvidence,
  page: CompressedEvidencePage,
  entry: NativeAnalysisEvidence,
  eligible?: Declarations,
): DeclarationCompilationEvidence {
  let origins: DeclarationCompilationEvidence['requestOrigins'] | undefined;
  let declarations = eligible ? undefined : evidence.declarations;
  const archived = Object.freeze({
    ...evidence,
    get declarations() {
      return (declarations ??= freezeNativeData(
        nativeDeclarationObservations(entry.snapshot),
      ));
    },
    get requestOrigins() {
      if (origins === undefined) {
        const data = decodeEvidencePage<StoredSupport>(page);
        if (data.origins === undefined)
          throw new Error('Missing archived declaration request inventory.');
        origins = freezeNativeData(data.origins);
      }
      return origins;
    },
  });
  if (eligible) decisionInputs.set(archived, eligible);
  return archived;
}

export function archiveReferenceIndexes(
  source: ReferenceGraphFacts,
  target: ReferenceGraphFacts,
  ownership: readonly ArchivedOwnershipFact[],
  eligible?: Declarations,
): {
  readonly facts: ReferenceGraphFacts;
  readOwnership?: () => readonly ArchivedOwnershipFact[];
} {
  const indexes = activeReferencePurposeIndexes(source)!;
  const { promotion, buildColoring, declarationReference, audit } = indexes;
  if (
    currentEvidenceSpool() === undefined ||
    (eligible === undefined &&
      audit.dependencies.length === promotion.length &&
      ownership.length === 0 &&
      audit.unresolved.length === 0)
  ) {
    purposeIndexes.set(target, indexes);
    return { facts: target };
  }
  const owned = new Set(promotion);
  const support: StoredSupport = {
    coloring: buildColoring.map((row) => row.key.originalSeq),
    ownership,
    origins: target.declarationEvidence?.requestOrigins,
    dependencies: audit.dependencies.filter((row) => !owned.has(row)),
    unresolved: audit.unresolved,
  };
  const page = compressedEvidencePage(support);
  const observations = audit.observations;
  const retained = {
    archivedEvidence: target.archivedEvidence,
    declarationEvidence:
      target.declarationEvidence &&
      deferredInventory(
        target.declarationEvidence,
        page,
        target.archivedEvidence!,
        eligible,
      ),
    failures: target.failures,
    referenceInputs: target.referenceInputs,
    observations: target.observations,
  };
  return {
    readOwnership: ownership.length === 0 ? undefined : ownershipReader(page),
    get facts() {
      let complete: ReturnType<typeof readSupportRows> | undefined;
      const read = () => (complete ??= readSupportRows(page, promotion));
      const facts: ReferenceGraphFacts = {
        ...retained,
        get ownershipInputs() {
          return read().buildColoring.map((row) => row.value);
        },
        get dependencies() {
          return read().dependencies.map((row) => row.value);
        },
        get unresolvedNativeRecords() {
          return read().unresolved.map((row) => row.value);
        },
      };
      purposeIndexes.set(
        facts,
        Object.freeze({
          promotion,
          get buildColoring() {
            return read().buildColoring;
          },
          declarationReference,
          scheduleCandidate: Object.freeze({
            sourceProjection: declarationReference,
            get consumerView() {
              return read().dependencies;
            },
          }),
          audit: Object.freeze({
            observations,
            get unresolved() {
              return read().unresolved;
            },
            get dependencies() {
              return read().dependencies;
            },
          }),
        }),
      );
      return facts;
    },
  };
}

function ownershipReader(page: CompressedEvidencePage) {
  return () => decodeEvidencePage<StoredSupport>(page).ownership;
}

function readSupportRows(
  page: CompressedEvidencePage,
  owned: readonly DependencyRow[],
) {
  const data = decodeEvidencePage<StoredSupport>(page);
  const support = restoreArchivedFact(
    { dependencies: data.dependencies, unresolved: data.unresolved },
    new WeakMap(),
  );
  const dependencies: DependencyRow[] = [];
  for (const rows of [owned, support.dependencies])
    for (const row of rows) dependencies[row.key.originalSeq] = row;
  return {
    dependencies: Object.freeze(dependencies),
    unresolved: support.unresolved,
    buildColoring: Object.freeze(
      data.coloring.map((position) => dependencies[position]!),
    ),
  };
}

export function activeReferencePurposeIndexes(
  facts: ReferenceGraphFacts,
): ReferencePurposeIndexes | undefined {
  if (workflowMode() !== 'active') return undefined;
  const indexes = purposeIndexes.get(facts);
  if (indexes === undefined)
    throw new Error(
      'Reference purpose indexes are unavailable for the current graph facts.',
    );
  return indexes;
}

export function observeReferencePurposeParity(
  facts: ReferenceGraphFacts,
  observe: (indexes: ReferencePurposeIndexes) => void,
): void {
  if (workflowMode() !== 'shadow') return;
  const indexes = purposeIndexes.get(facts);
  if (indexes === undefined) {
    shadowComparison('reference-purpose-index', false);
    return;
  }
  try {
    observe(indexes);
  } catch {
    shadowComparison('reference-purpose-comparison', false);
  }
}

export function compareIndexedOccurrences<T>(
  name: string,
  actual: readonly T[],
  expected: readonly IndexedOccurrence<T>[],
  isEligible: (entry: T) => boolean,
): void {
  shadowComparison(
    name,
    isDeepStrictEqual(
      actual,
      expected.map((row) => row.value).filter(isEligible),
    ),
  );
}

function referenceInput(dependency: ReferenceDependency) {
  const adapter = 'provenance' in dependency ? dependency : undefined;
  return {
    importRecord: dependency.importRecord,
    nativeFact: dependency.nativeFact,
    referenceRequirement: dependency.referenceRequirement,
    resolvedFilePath: dependency.resolvedFilePath,
    targetKind: dependency.targetKind,
    typeEvidence: dependency.typeEvidence,
    evidence: adapter?.evidence,
    framework:
      adapter && 'framework' in adapter ? adapter.framework : undefined,
    provenance: adapter?.provenance,
    resolutionMode: adapter?.resolutionMode,
    supplementalAssessment: adapter?.supplementalAssessment,
  };
}

export function compareIndexedDependencies(
  name: string,
  actual: readonly ReferenceDependency[],
  expected: readonly DependencyRow[],
  isEligible: (entry: ReferenceDependency) => boolean,
): void {
  const projected = expected.map((row) => row.value).filter(isEligible);
  shadowComparison(
    name,
    actual.length === projected.length &&
      actual.every(
        (dependency, index) =>
          dependency === projected[index] ||
          isDeepStrictEqual(
            referenceInput(dependency),
            referenceInput(projected[index]!),
          ),
      ),
  );
}
