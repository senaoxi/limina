import { compareCodeUnits } from '#utils/collections';
import ts from 'typescript';
import { currentProfile } from '../../application/analysis/observability';
import type { NativeCompilationObligation } from '../../domain/analysis/native-obligation';
import type { ImportRecord } from '../import-analysis/records';
import type { TypeScriptSemanticProject } from '../typescript-semantic/contracts';
import type {
  FileDependencyFacts,
  FileDependencyFactsReader,
} from '../typescript-semantic/file-dependency-facts';
import { createNativeDependencyContext } from '../typescript-semantic/native-context-factory';
import {
  nativeFingerprint,
  withNativeFingerprintRecords,
} from '../typescript-semantic/native-file-identity';
import type { WorkspaceSourceBoundary } from '../typescript-semantic/workspace-source-boundary';
import type { ImporterRecord, NativeContextRecord } from './contracts';
import { nativeContextId } from './identity';
import type { NativeAnalysisCache } from './native-cache';
import type { ProjectVersion } from './project-batch';
import { importerFact } from './semantic-state';

type Evidence = NonNullable<NativeContextRecord['native']>;

// Only compare Source observables. A collection, its execution receipts and
// the source digest belong to their original invocation, even on equality.
function obligationInput(obligation: NativeCompilationObligation) {
  const { existence, structure } = obligation;
  return [
    obligation.consumerConfigId,
    obligation.rawReferenceFingerprint,
    obligation.targetConfigId,
    existence.state === 'unknown'
      ? existence
      : [
          existence.state,
          existence.proof.kind,
          existence.proof.ruleOrObservation,
        ],
    'mapping' in structure
      ? [structure.state, structure.rawReferenceFingerprint, structure.mapping]
      : structure,
    obligation.artifact,
  ];
}

function compilerInput(
  native: Evidence,
  relocated: ReadonlyMap<string, number>,
): string | undefined {
  const { snapshot, inventory } = native;
  const context = snapshot.contexts[0];
  if (
    !context ||
    snapshot.contexts.length !== 1 ||
    snapshot.run !== 'completed' ||
    snapshot.failures.length > 0 ||
    snapshot.completeness.some((partition) => partition.state === 'gap') ||
    context.authority.phase !== 'locked' ||
    context.authority.family !== 'typescript'
  )
    return undefined;
  const resolutions = new Map(
    snapshot.resolutions.map((item) => [item.requestId, item]),
  );
  const modules = new Map(
    inventory.modules.map((item) => [item.requestId, item]),
  );
  const paths = new Map(inventory.paths.map((item) => [item.requestId, item]));
  const loads = new Map(inventory.loads.map((item) => [item.requestId, item]));
  const obligations = new Map<string, ReturnType<typeof obligationInput>>();
  for (const obligation of snapshot.obligations) {
    const input = obligationInput(obligation);
    for (const id of obligation.requestIds) {
      if (obligations.has(id)) return undefined;
      obligations.set(id, input);
    }
  }
  const requests = new Map<string, string>();
  let paired = 0;
  for (const request of snapshot.requests) {
    const resolution = resolutions.get(request.id);
    if (!resolution || request.predecessorId !== null) return undefined;
    const module = modules.get(request.id);
    const path = paths.get(request.id);
    const load = loads.get(request.id);
    // Match a moved source request by its proven occurrence pair. Keep the
    // original entry (including its position) for every unpaired request.
    const pair = relocated.get(request.id);
    if (pair !== undefined) {
      if (request.entry.kind !== 'source') return undefined;
      paired++;
    }
    requests.set(
      request.id,
      nativeFingerprint([
        request.sourceFile,
        pair === undefined
          ? request.entry
          : { ...request.entry, position: undefined, pair },
        request.channel,
        request.specifier,
        request.resolutionMode,
        { ...resolution, requestId: undefined, evidenceIds: undefined },
        module && {
          ...module,
          requestId: undefined,
          sourceFingerprint: undefined,
        },
        path && { ...path, requestId: undefined },
        load && { ...load, requestId: undefined },
        obligations.get(request.id),
      ]),
    );
  }
  if (paired !== relocated.size) return undefined;
  const relations: string[] = [];
  for (const relation of snapshot.relations) {
    // Obligations were matched to their originating request above.
    if (relation.kind === 'compiler-reference-obligation') continue;
    if (
      relation.kind !== 'resolved-project-use' &&
      relation.kind !== 'declaration-consumption'
    )
      return undefined;
    if (relation.requestIds.some((id) => !requests.has(id))) return undefined;
    relations.push(
      nativeFingerprint([
        relation.kind,
        relation.kind === 'resolved-project-use'
          ? relation.targetConfigId
          : relation.file,
        relation.requestIds
          .map((id) => requests.get(id)!)
          .sort(compareCodeUnits),
      ]),
    );
  }
  // A partial Program may enumerate files in a different order. Import
  // occurrences within each file are compared in order below.
  return nativeFingerprint([
    context.authority,
    context.epoch,
    { ...context.inputs, sourceVersion: undefined },
    native.boundaryIdentity,
    native.queryReceipts,
    inventory.roots.map(nativeFingerprint).sort(compareCodeUnits),
    snapshot.coverage.map(nativeFingerprint).sort(compareCodeUnits),
    requests.values().toArray().sort(compareCodeUnits),
    relations.sort(compareCodeUnits),
    inventory.members.toSorted(compareCodeUnits),
    inventory.inclusions?.projectReferences,
    snapshot.completeness
      .map((partition) =>
        nativeFingerprint([
          requests.get(partition.entryId) ?? partition.entryId,
          partition.channel,
          partition.state === 'proven-stop' ? partition.stopReason : undefined,
        ]),
      )
      .sort(compareCodeUnits),
  ]);
}

export interface SourceImportMove {
  readonly previous: ImportRecord;
  readonly current: ImportRecord;
}

export type SourceImportMoves = ReadonlyMap<
  string,
  readonly SourceImportMove[]
>;

// Positions in generated files, compiler-only occurrences and configuration
// options cannot be rebound to a user edit by matching source syntax.
function occurrenceInput(record: ImportRecord) {
  if (
    record.domain !== 'typescript' ||
    record.compilerRequest ||
    record.configurationSource
  )
    return record;
  return {
    ...record,
    line: undefined,
    locator: { occurrence: record.locator.occurrence },
  };
}

function importerInput(
  row: ImporterRecord,
  isEdited: boolean,
): string | undefined {
  if (row.coverage !== 'complete') return undefined;
  const facts = [];
  for (const occurrence of row.occurrences) {
    const fact = importerFact(row, occurrence);
    if (!fact?.nativeEvidence) return undefined;
    // Resolution.identity incorporates the per-collection context id.
    facts.push([
      isEdited ? occurrenceInput(occurrence) : occurrence,
      {
        ...fact,
        nativeEvidence: undefined,
        resolution: { ...fact.resolution, identity: undefined },
      },
    ]);
  }
  return nativeFingerprint([
    row.contextId,
    row.filePath,
    row.membershipVersion,
    row.environmentVersion,
    facts,
  ]);
}

function syntaxInput(facts: FileDependencyFacts): string {
  return nativeFingerprint({
    ...facts,
    requests: facts.requests.map((request) => ({
      ...request,
      occurrence: occurrenceInput(request.occurrence),
    })),
    sourceVersion: undefined,
    physicalVersion: undefined,
  });
}

// Reject a changed dependency surface before starting a speculative Program.
// Syntax alone can never admit a result. The bounded compiler observation
// below still owns resolution, implicit requests and declaration inputs.
function hasSameSyntax(
  cache: NativeAnalysisCache,
  files: ReadonlySet<string>,
  preview: FileDependencyFactsReader,
): boolean {
  for (const file of files) {
    if (!cache.inputs.changedPaths.has(file)) continue;
    const prior = cache.previous?.files[file];
    const text = ts.sys.readFile(file);
    if (!prior || text === undefined) return false;
    const fresh = preview(file, text);
    if (syntaxInput(prior) !== syntaxInput(fresh)) return false;
  }
  return true;
}

// A new physical read, a changed binding or a newly discovered dependency
// requires a new subscription. Only the edited source text may differ.
function hasSameReads(
  before: Evidence,
  after: Evidence,
  files: ReadonlySet<string>,
): boolean {
  const earlier = new Map(before.discovery.map((read) => [read.key, read]));
  for (const read of after.discovery) {
    const prior = earlier.get(read.key);
    if (
      !prior ||
      prior.path !== read.path ||
      prior.binding !== read.binding ||
      prior.descriptor.kind !== read.descriptor.kind
    )
      return false;
    earlier.delete(read.key);
    if (prior.version === read.version) continue;
    if (
      (read.descriptor.kind !== 'source-digest' &&
        read.descriptor.kind !== 'typescript-content') ||
      !files.has(read.path)
    )
      return false;
  }
  return earlier.size === 0;
}

function projectInput(row: NativeContextRecord): string {
  return nativeFingerprint([
    row.sources,
    row.typeEntries,
    row.environment,
    row.boundary.map(nativeFingerprint).sort(compareCodeUnits),
    row.dependencies.map(nativeFingerprint).sort(compareCodeUnits),
    row.queryIds.toSorted(compareCodeUnits),
    row.sharedEnvironment.queryIds.toSorted(compareCodeUnits),
    row.sharedEnvironment.dependencies
      .map(nativeFingerprint)
      .sort(compareCodeUnits),
  ]);
}

function isProjectEquivalent(
  cache: NativeAnalysisCache,
  project: TypeScriptSemanticProject,
  before: NativeContextRecord,
  files: ReadonlySet<string>,
  moves: SourceImportMove[],
): boolean {
  const context = createNativeDependencyContext(project, cache);
  try {
    const id = nativeContextId(project);
    const rows = cache.currentScopeRecords(project.configPath);
    const after = rows.contexts[id];
    const previous = cache.previous!;
    if (
      !before.native ||
      !after?.native ||
      !after.complete ||
      cache.hasIncompleteNativeCollection ||
      cache.inputs.toolchainChanged ||
      cache.invalidation.contextDirty.has(id) ||
      projectInput(before) !== projectInput(after) ||
      !hasSameReads(before.native, after.native, files)
    )
      return false;
    const earlierPairs = new Map<string, number>();
    const currentPairs = new Map<string, number>();
    for (const [file, importer] of Object.entries(before.sources)) {
      if (!importer) return false;
      const earlier = previous.importers[importer];
      const current = rows.importers[importer];
      if (!earlier || !current) return false;
      const isEdited = earlier.sourceVersion !== current.sourceVersion;
      const input = importerInput(earlier, isEdited);
      if (input === undefined || input !== importerInput(current, isEdited))
        return false;
      if (!isEdited) continue;
      const prior = previous.files[file];
      const fresh = cache.files[file];
      if (
        !prior ||
        !fresh ||
        !files.has(file) ||
        syntaxInput(prior) !== syntaxInput(fresh)
      )
        return false;
      // The ordered syntax and semantic comparisons already agree, including
      // the ordinal of repeated literals. Rebind only verified pairs.
      for (const [index, old] of earlier.occurrences.entries()) {
        const next = current.occurrences[index]!;
        if (
          old.line === next.line &&
          old.locator.sourceStart === next.locator.sourceStart &&
          old.locator.sourceEnd === next.locator.sourceEnd
        )
          continue;
        const left = importerFact(earlier, old)?.nativeEvidence?.requestId;
        const right = importerFact(current, next)?.nativeEvidence?.requestId;
        if (
          !left ||
          !right ||
          earlierPairs.has(left) ||
          currentPairs.has(right)
        )
          return false;
        earlierPairs.set(left, moves.length);
        currentPairs.set(right, moves.length);
        moves.push({ previous: old, current: next });
      }
    }
    const signature = compilerInput(before.native, earlierPairs);
    return (
      signature !== undefined &&
      signature === compilerInput(after.native, currentPairs)
    );
  } finally {
    context.dispose();
  }
}

// Both a validated disk slice and a resident slice go through the regular
// bounded observation plan, importer invalidation and compiler query checks.
// This proof can retain a detached Source result only. It cannot qualify a
// build, an emit surface, a Knip plan or a new compiler execution receipt.
export function compareSourceInputs(
  cache: NativeAnalysisCache,
  boundary: WorkspaceSourceBoundary,
  affected: ReadonlyMap<string, ReadonlySet<string>>,
): SourceImportMoves | undefined {
  const relocations = new Map<string, SourceImportMove[]>();
  const previous = cache.previous;
  if (
    !previous ||
    cache.inputs.toolchainChanged ||
    !boundary.sourceConfigCoverage ||
    cache.invalidation.resolutionDirty.size > 0 ||
    cache.invalidation.runtimeResolutionDirty.size > 0 ||
    cache.invalidation.contextDirty.size > 0
  )
    return undefined;
  const files = new Set(affected.values().flatMap((roots) => roots.values()));
  if (cache.inputs.changedPaths.values().some((file) => !files.has(file)))
    return undefined;
  const remaining = new Set(affected.keys());
  for (const [id, record] of Object.entries(previous.contexts)) {
    const config = record.project.configPath;
    const roots = affected.get(config);
    if (
      !roots ||
      !remaining.delete(config) ||
      !record.native ||
      !record.complete ||
      record.native.stagedOutput ||
      record.project.analysisBinding?.phase !== 'locked' ||
      record.native.boundaryIdentity !== boundary.identity ||
      !cache.inputs.configCurrent(cache.configClosures.get(config) ?? []) ||
      roots
        .values()
        .some(
          (file) =>
            record.sources[file] == null ||
            !record.project.fileNames.includes(file),
        )
    )
      return undefined;
    const project = { ...record.project, workspaceSourceBoundary: boundary };
    if (nativeContextId(project) !== id) return undefined;
    // Restoring the exact bytes of the validated baseline needs no Program.
    if (
      cache.inputs.changedPaths.size === 0 &&
      cache.invalidation.syntaxDirty.size === 0 &&
      cache.invalidation.semanticDirty.size === 0
    ) {
      currentProfile()?.metric(
        'snapshot.source-projects-identical',
        ['invocation'],
        'calls',
        1,
      );
      continue;
    }
    const moves: SourceImportMove[] = [];
    const isEquivalent = cache.withSourcePreviews((preview) => {
      if (!hasSameSyntax(cache, roots, preview)) return false;
      currentProfile()?.metric(
        'snapshot.source-projects-observed',
        ['invocation'],
        'calls',
        1,
      );
      return withNativeFingerprintRecords(() =>
        isProjectEquivalent(cache, project, record, roots, moves),
      );
    });
    if (!isEquivalent) return undefined;
    if (moves.length > 0) relocations.set(config, moves);
  }
  return remaining.size === 0 ? relocations : undefined;
}

// The project map is derived from the successfully admitted graph. Neither
// watcher silence nor a previous rule result can establish current ownership.
export function isolatedOwners(
  version: ProjectVersion,
): ReadonlyMap<string, string> {
  const eligible = new Map<string, string>();
  for (const [path, owners] of version.owners) {
    if (owners.size !== 1) continue;
    const config = owners.values().next().value!;
    const project = version.projects.get(config);
    if (project?.native && project.complete && project.reads.has(path))
      eligible.set(path, config);
  }
  for (const [config, project] of version.projects)
    for (const path of project.reads)
      if (eligible.get(path) !== config) eligible.delete(path);
  return eligible;
}
