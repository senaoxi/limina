import type { ResolvedCheckerModuleName } from '#checkers';
import { normalizeAbsolutePathIdentity } from '#utils/path';
import type ts from 'typescript';
import type { ImportRecord } from '../import-analysis/records';
import type { ManagedOutputDeclarationLookup } from '../import-graph/managed-output-provider';
import type {
  FrameworkSemanticDependencyPreparation,
  FrameworkSemanticKind,
  PreparedDependencyFact,
} from './contracts';
import {
  cloneTypeEvidence,
  createPreparedFact,
  type ResolvedFrameworkCandidate,
} from './prepared-type-evidence';

export {
  canonicalTypeEvidenceIdentity,
  cloneTypeEvidence,
} from './prepared-type-evidence';

export function createPreparationFailure(
  reason: string,
  stage: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'unsupported' }
  >['stage'],
): Extract<FrameworkSemanticDependencyPreparation, { kind: 'unsupported' }> {
  return { kind: 'unsupported', reason, stage };
}

export interface PreparedDependencyMergeFailure {
  kind: 'unsupported';
  reason: string;
  stage: 'source-map-mismatch' | 'toolchain-compatibility';
}

export type PreparedDependencyMergeResult =
  | PreparedDependencyMergeFailure
  | { facts: PreparedDependencyFact[]; kind: 'supported' };

export type PreparedDirectSourceMergeResult =
  | PreparedDependencyMergeFailure
  | { kind: 'supported'; records: ImportRecord[] };

function occurrenceIdentity(fact: PreparedDependencyFact): string {
  return JSON.stringify([
    normalizeAbsolutePathIdentity(fact.importRecord.filePath),
    fact.importRecord.compilerRequest === undefined
      ? null
      : [
          fact.importRecord.compilerRequest,
          fact.importRecord.kind,
          fact.importRecord.specifier,
        ],
    fact.importRecord.compilerRequest === undefined
      ? fact.importRecord.locator.sourceStart
      : null,
    fact.importRecord.compilerRequest === undefined
      ? fact.importRecord.locator.sourceEnd
      : null,
  ]);
}

function targetIdentity(target: ResolvedCheckerModuleName | null): unknown {
  return target === null
    ? null
    : [
        normalizeAbsolutePathIdentity(target.resolvedFileName),
        target.resolvedBy,
        target.resolutionOrigin,
      ];
}

function semanticIdentity(fact: PreparedDependencyFact): string {
  return JSON.stringify([
    fact.semanticSpecifier,
    fact.resolutionMode,
    targetIdentity(fact.target),
    fact.importRecord.kind,
    fact.redirect,
    fact.compilationObligation?.state,
    fact.compilationObligation?.reason,
  ]);
}

function finalizeOccurrences<T>(
  items: T[],
  getRecord: (item: T) => ImportRecord,
): void {
  items.sort((left, right) => {
    const a = getRecord(left).locator;
    const b = getRecord(right).locator;
    return a.sourceStart - b.sourceStart || a.sourceEnd - b.sourceEnd;
  });
  const occurrences = new Map<string, number>();
  for (const item of items) {
    const { kind, specifier, locator } = getRecord(item);
    const identity = JSON.stringify([kind, specifier]);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    locator.occurrence = occurrence;
  }
}

function directOccurrenceIdentity(record: ImportRecord): string {
  return JSON.stringify([
    normalizeAbsolutePathIdentity(record.filePath),
    record.locator.sourceStart,
    record.locator.sourceEnd,
  ]);
}

export function mergePreparedDirectSourceRecords(
  input: readonly ImportRecord[],
): PreparedDirectSourceMergeResult {
  const records: ImportRecord[] = [];
  for (const group of Map.groupBy(input, directOccurrenceIdentity).values()) {
    const first = group[0]!;
    if (
      group.some(
        (record) =>
          record.kind !== first.kind ||
          record.specifier !== first.specifier ||
          record.domain !== first.domain,
      )
    ) {
      return {
        kind: 'unsupported',
        reason:
          'Framework service scripts did not agree on one TypeScript source-directive identity for the same source occurrence.',
        stage: 'source-map-mismatch',
      };
    }
    records.push({ ...first, locator: { ...first.locator } });
  }
  finalizeOccurrences(records, (record) => record);
  return { kind: 'supported', records };
}

function clonePreparedFact(
  fact: PreparedDependencyFact,
): PreparedDependencyFact {
  return {
    ...fact,
    compilationObligation:
      fact.compilationObligation === undefined
        ? undefined
        : structuredClone(fact.compilationObligation),
    importRecord: {
      ...fact.importRecord,
      compilerRequest:
        fact.importRecord.compilerRequest === undefined
          ? undefined
          : { ...fact.importRecord.compilerRequest },
      locator: { ...fact.importRecord.locator },
    },
    target: fact.target === null ? null : { ...fact.target },
    typeEvidence: cloneTypeEvidence(fact.typeEvidence),
    typeEvidenceOrigin:
      fact.typeEvidenceOrigin === undefined
        ? undefined
        : { ...fact.typeEvidenceOrigin },
  };
}

function mergePreparedGroups(
  framework: FrameworkSemanticKind,
  input: readonly PreparedDependencyFact[],
): PreparedDependencyMergeResult {
  const facts: PreparedDependencyFact[] = [];
  for (const group of Map.groupBy(input, occurrenceIdentity).values()) {
    if (group.length > 1 && new Set(group.map(semanticIdentity)).size !== 1) {
      return {
        kind: 'unsupported',
        reason: `${framework} service scripts did not agree on one semantic target, mode, request kind and reference redirect for the same source occurrence.`,
        stage: 'source-map-mismatch',
      };
    }
    const fact = clonePreparedFact(group[0]!);
    const { compilerRequest, locator } = fact.importRecord;
    if (
      compilerRequest !== undefined &&
      group.some(
        ({ importRecord }) =>
          importRecord.locator.sourceStart !== locator.sourceStart ||
          importRecord.locator.sourceEnd !== locator.sourceEnd,
      )
    ) {
      fact.provenance = 'compiler-request';
      fact.importRecord.line = 0;
      locator.sourceStart = -1;
      locator.sourceEnd = -1;
    }
    facts.push(fact);
  }
  return { facts, kind: 'supported' };
}

export function mergePreparedRuntimeFacts(
  framework: FrameworkSemanticKind,
  facts: readonly PreparedDependencyFact[],
): PreparedDependencyMergeResult {
  const merged = mergePreparedGroups(framework, facts);
  if (merged.kind === 'supported')
    finalizeOccurrences(merged.facts, (fact) => fact.importRecord);
  return merged;
}

export function prepareResolvedFrameworkCandidates(options: {
  checkerName: string;
  framework: FrameworkSemanticKind;
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  program?: ts.Program;
  getProgram?: () => ts.Program | undefined;
  resolved: readonly ResolvedFrameworkCandidate[];
  tsModule: typeof ts;
}): PreparedDependencyMergeResult {
  const { checkerName, managedOutputLookup, tsModule, framework } = options;
  const prepare = (program: ts.Program | undefined) =>
    mergePreparedGroups(
      framework,
      options.resolved.map((resolved) =>
        createPreparedFact({
          checkerName,
          managedOutputLookup,
          program,
          resolved,
          tsModule,
        }),
      ),
    );
  const raw = prepare(undefined);
  if (raw.kind === 'unsupported') return raw;
  const program =
    options.getProgram === undefined ? options.program : options.getProgram();
  const merged = program === undefined ? raw : prepare(program);
  if (merged.kind === 'supported')
    finalizeOccurrences(merged.facts, (fact) => fact.importRecord);
  return merged;
}
