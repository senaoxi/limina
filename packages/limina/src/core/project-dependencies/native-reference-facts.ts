import { resolveCheckerSourceModuleName } from '#checkers';
import { analysisHash } from '#utils/analysis-hash';
import { workflowMode } from '#utils/workflow-mode';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import {
  canProject,
  residentProjection,
} from '../analysis-cache/resident-projection';
import { hasQualifiedNativeContext } from '../analysis-cache/restored-context';
import { nativeDeclarationEvidence } from '../declaration-governance/evidence';
import type { ImportRecord } from '../import-analysis/records';
import { classifyImportRuntimeEvidence } from '../import-analysis/runtime-evidence';
import { isTypeScriptJsonSourcePath } from '../import-analysis/typescript-imports';
import { getResolvedTargetKind } from '../import-graph/declaration-classifier';
import type { TypeScriptSemanticDependencyContext } from '../typescript-semantic/contracts';
import {
  nativeFileRequest,
  type NativeFileRequest,
} from '../typescript-semantic/native-file-requests';
import type { ProjectSemanticContext } from './contracts';
import type {
  ReferenceDependency,
  ReferenceGraphFacts,
} from './reference-facts';
import { retainReferencePurposeIndexes } from './reference-purpose-index';
import {
  isNativeProjectDependencyTarget,
  isTypeScriptSemanticSource,
} from './source-evidence';

type NativeReferenceProject = Pick<
  ProjectSemanticContext,
  'fileNames' | 'compilerOptions' | 'extensions' | 'analysisChecker'
>;

/** Current parsed roots prove membership. Only a compiler-bound SourceFile
 * with inventoried requests is an entry for the graph reader. */
function graphRoots(
  context: TypeScriptSemanticDependencyContext,
  fileNames: readonly string[],
  sources: ReadonlySet<string>,
) {
  const inventory = context.nativeInventory!;
  const bindings = new Map(
    inventory.roots.map((entry) => [entry.root, entry.source]),
  );
  if (bindings.size !== fileNames.length) return null;
  const active = new Set<string>();
  for (const file of fileNames) {
    const source = bindings.get(file);
    if (source === undefined) return null;
    if (isTypeScriptSemanticSource(file)) {
      if (sources.has(source)) active.add(source);
      continue;
    }
    // A JSON root remains a compiler member and can be an import target.
    // It can only be skipped as an importer when that membership is observed.
    if (
      !isTypeScriptJsonSourcePath(file) ||
      !isTypeScriptJsonSourcePath(source) ||
      !context.hasSourceFile(source) ||
      sources.has(source)
    )
      return null;
  }
  return active;
}

function graphEntries(
  context: TypeScriptSemanticDependencyContext,
  snapshot: NativeEvidenceSnapshot,
) {
  const sources = new Set(
    snapshot.requests.flatMap((request) =>
      request.sourceFile ? [request.sourceFile.lexicalPath] : [],
    ),
  );
  const loads = new Map(
    context.nativeInventory!.loads.map((load) => [load.requestId, load.source]),
  );
  const resolutions = new Map(
    snapshot.resolutions.map((resolution) => [
      resolution.requestId,
      resolution,
    ]),
  );
  const environment = snapshot.requests.flatMap((request) => {
    if (request.sourceFile !== null) return [];
    const file =
      loads.get(request.id) ?? resolutions.get(request.id)?.target?.lexicalPath;
    return file !== undefined && sources.has(file) ? [file] : [];
  });
  return { sources, loads, environment };
}

interface ImporterPlan {
  readonly file: string;
  readonly signature: string;
  readonly dependencies: number[];
  readonly unresolved: number[];
}

interface ProjectedRequests {
  direct: ReferenceDependency[];
  support: ReferenceDependency[];
  missing: NativeFileRequest[];
}

function isDependency(row: NativeFileRequest): boolean {
  return (
    Boolean(row.target) &&
    isNativeProjectDependencyTarget(row.target!) &&
    !(row.typeEvidence?.kind === 'ambient' && row.referenceRequirement === null)
  );
}

// Keep reachability and occurrence positions. Rebind every selected
// occurrence to current compiler evidence, including unresolved imports.
function traversalSignature(rows: readonly NativeFileRequest[]): string {
  return analysisHash(
    rows.map((row) => [
      row.evidence.requestId,
      row.expansion,
      row.target,
      row.typeEvidence?.kind,
      row.referenceRequirement === null,
    ]),
  );
}

function bindImporters(
  context: TypeScriptSemanticDependencyContext,
  roots: ReadonlySet<string>,
  plans: ImporterPlan[],
): ProjectedRequests | undefined {
  const selected: ProjectedRequests = { direct: [], support: [], missing: [] };
  for (const plan of plans) {
    const rows = context.getNativeFileRequests!(plan.file, 'borrow-owned');
    if (traversalSignature(rows) !== plan.signature) return undefined;
    const target = roots.has(plan.file) ? selected.direct : selected.support;
    for (const index of plan.dependencies)
      target.push(graphDependency(rows[index]!));
    for (const index of plan.unresolved) selected.missing.push(rows[index]!);
  }
  return selected;
}

function selectRequests(
  importers: ReadonlyMap<string, readonly NativeFileRequest[]>,
  roots: ReadonlySet<string>,
  plans?: ImporterPlan[],
): ProjectedRequests {
  const result: ProjectedRequests = { direct: [], support: [], missing: [] };
  const files = [
    ...roots,
    ...importers.keys().filter((file) => !roots.has(file)),
  ];
  for (const file of files) {
    const rows = importers.get(file)!;
    const selected = roots.has(file) ? result.direct : result.support;
    const dependencies: number[] = [];
    const unresolved: number[] = [];
    for (const [index, row] of rows.entries()) {
      if (row.target === undefined) {
        result.missing.push(row);
        if (plans) unresolved.push(index);
      } else if (isDependency(row)) {
        selected.push(graphDependency(row));
        if (plans) dependencies.push(index);
      }
    }
    plans?.push({
      file,
      signature: traversalSignature(rows),
      dependencies,
      unresolved,
    });
  }
  return result;
}

/** Project only current request-bearing sources. A stopped or cyclic path
 * cannot add a new entry. Compiler load aliases identify the SourceFile
 * supplying occurrences, independently of the lexical target of an edge. */
function reachableRequests(
  context: TypeScriptSemanticDependencyContext,
  snapshot: NativeEvidenceSnapshot,
  fileNames: readonly string[],
  analysis?: NativeAnalysisCache,
) {
  const { sources, loads, environment } = graphEntries(context, snapshot);
  const roots = graphRoots(context, fileNames, sources);
  if (roots === null) return null;
  const stops = new Set(
    snapshot.completeness
      .filter((partition) => partition.state === 'proven-stop')
      .map((partition) => partition.entryId),
  );
  const collect = () => {
    const importers = new Map<string, readonly NativeFileRequest[]>();
    for (const entry of [...roots, ...environment]) {
      const pending = [entry];
      while (pending.length > 0) {
        const file = pending.pop()!;
        if (importers.has(file)) continue;
        const occurrences = context.getNativeFileRequests!(
          file,
          'borrow-owned',
        );
        importers.set(file, occurrences);
        for (const row of occurrences) {
          const source = loads.get(row.evidence.requestId);
          if (
            source !== undefined &&
            sources.has(source) &&
            row.expansion &&
            !stops.has(row.evidence.requestId)
          )
            pending.push(source);
        }
      }
    }
    return importers;
  };
  if (!canProject(analysis)) return selectRequests(collect(), roots);
  const candidate = residentProjection<ImporterPlan[]>(
    analysis,
    'native-dependencies',
    snapshot.contexts[0]!.inputs.config,
  );
  const fingerprint = analysisHash([
    [...roots],
    environment,
    [...sources],
    [...loads],
    [...stops],
  ]);
  const previous = candidate.read(fingerprint);
  const current = previous && bindImporters(context, roots, previous);
  if (current) {
    candidate.hit();
    return current;
  }
  const plan: ImporterPlan[] = [];
  const selected = selectRequests(collect(), roots, plan);
  candidate.retain(fingerprint, plan);
  return selected;
}

function isMissingRequest(
  record: ImportRecord,
  project: NativeReferenceProject,
): boolean {
  // A physically present resource or checker-only extension affects a missing
  // diagnostic. Its presence cannot establish a compiler reference.
  const input = {
    compilerOptions: project.compilerOptions,
    containingFile: record.filePath,
    extensions: [...project.extensions],
    specifier: record.specifier,
  };
  const supplemental = resolveCheckerSourceModuleName(input);
  return (
    supplemental === null &&
    classifyImportRuntimeEvidence({
      ...input,
      oxcResolvedFilePath: null,
      typeScriptResolution: null,
    }).classification !== 'resource'
  );
}

function graphDependency(row: NativeFileRequest): ReferenceDependency {
  return {
    importRecord: row.record,
    nativeFact: { nativeEvidence: row.evidence },
    referenceRequirement: row.referenceRequirement,
    typeEvidence: row.typeEvidence,
    resolvedFilePath: row.target!,
    targetKind: getResolvedTargetKind(row.target!),
  };
}

export function completedNativeEvidence(
  context: TypeScriptSemanticDependencyContext,
): NativeEvidenceSnapshot | undefined {
  const snapshot = context.nativeEvidence;
  return snapshot?.run === 'completed' &&
    snapshot.failures.length === 0 &&
    snapshot.completeness.every((partition) => partition.state !== 'gap') &&
    snapshot.contexts[0]?.authority.phase === 'locked' &&
    hasQualifiedNativeContext(context)
    ? snapshot
    : undefined;
}

export function projectNativeReferenceFacts(
  context: TypeScriptSemanticDependencyContext,
  project: NativeReferenceProject,
  analysis?: NativeAnalysisCache,
): ReferenceGraphFacts | undefined {
  const snapshot = completedNativeEvidence(context);
  if (!snapshot || !context.getNativeFileRequests) return undefined;
  const requests = reachableRequests(
    context,
    snapshot,
    project.fileNames,
    analysis,
  );
  return requests === null
    ? undefined
    : referenceFacts(project, snapshot, requests);
}

export function rebindNativeReferenceFacts(
  context: TypeScriptSemanticDependencyContext,
  project: NativeReferenceProject,
  snapshot: NativeEvidenceSnapshot,
  prior: ReferenceGraphFacts,
): ReferenceGraphFacts | undefined {
  if (
    !context.nativeInventory ||
    !context.readDependencyFact ||
    prior.observations.some((observation) => observation.kind !== 'missing')
  )
    return undefined;
  const roots = new Set(
    context.nativeInventory.roots.map(({ source }) => source),
  );
  const selected: ProjectedRequests = { direct: [], support: [], missing: [] };
  for (const { importRecord, resolvedFilePath } of prior.dependencies) {
    const fact = context.readDependencyFact(importRecord);
    if (
      !fact.nativeEvidence ||
      fact.resolution.target?.resolvedFileName !== resolvedFilePath
    )
      return undefined;
    const target = roots.has(importRecord.filePath)
      ? selected.direct
      : selected.support;
    target.push(
      graphDependency(nativeFileRequest(importRecord, fact, 'borrow-owned')),
    );
  }
  // Unresolved occurrences can still describe resources. Bind each one to
  // the current compiler evidence and recheck its supplemental inputs below.
  for (const { record, evidence } of prior.unresolvedNativeRecords) {
    const fact = context.readDependencyFact(record);
    if (!evidence || !fact.nativeEvidence || fact.resolution.target)
      return undefined;
    selected.missing.push(nativeFileRequest(record, fact, 'borrow-owned'));
  }
  return referenceFacts(project, snapshot, selected);
}

function referenceFacts(
  project: NativeReferenceProject,
  snapshot: NativeEvidenceSnapshot,
  requests: ProjectedRequests,
): ReferenceGraphFacts {
  const { direct: rootDependencies, support: supportDependencies } = requests;
  const isRequired = (row: ReferenceDependency) =>
    row.referenceRequirement !== null;
  const requiredSupport = supportDependencies.filter(isRequired);
  const unresolvedNativeRecords = requests.missing.map(
    ({ record, evidence }) => ({ record, evidence }),
  );
  const facts: ReferenceGraphFacts = {
    dependencies: [...rootDependencies, ...supportDependencies],
    referenceInputs: [
      ...rootDependencies.filter(isRequired),
      ...requiredSupport,
    ],
    ownershipInputs: [...rootDependencies, ...requiredSupport],
    failures: [],
    observations: unresolvedNativeRecords
      .filter(({ record }) => isMissingRequest(record, project))
      .map(({ record }) => ({ kind: 'missing', importRecord: record })),
    unresolvedNativeRecords,
    nativeEvidence: snapshot,
    declarationEvidence: nativeDeclarationEvidence(
      snapshot,
      project.analysisChecker,
    ),
  };
  if (workflowMode() !== 'legacy') {
    const { id, inputs } = snapshot.contexts[0]!;
    retainReferencePurposeIndexes(facts, inputs.config, {
      kind: 'native',
      contextId: id,
      rootDependencyCount: rootDependencies.length,
    });
  }
  return facts;
}
