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

function finalizeOccurrences(facts: PreparedDependencyFact[]): void {
  const occurrenceByIdentity = new Map<string, number>();
  facts.sort(
    (left, right) =>
      left.importRecord.locator.sourceStart -
        right.importRecord.locator.sourceStart ||
      left.importRecord.locator.sourceEnd -
        right.importRecord.locator.sourceEnd,
  );
  for (const fact of facts) {
    const identity = JSON.stringify([
      fact.importRecord.kind,
      fact.importRecord.specifier,
    ]);
    const occurrence = occurrenceByIdentity.get(identity) ?? 0;
    occurrenceByIdentity.set(identity, occurrence + 1);
    fact.importRecord.locator.occurrence = occurrence;
  }
}

function groupByIdentity<T>(
  values: readonly T[],
  getIdentity: (value: T) => string,
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const value of values) {
    const identity = getIdentity(value);
    const group = grouped.get(identity);
    if (group === undefined) grouped.set(identity, [value]);
    else group.push(value);
  }
  return grouped;
}

function directOccurrenceIdentity(record: ImportRecord): string {
  return JSON.stringify([
    normalizeAbsolutePathIdentity(record.filePath),
    record.locator.sourceStart,
    record.locator.sourceEnd,
  ]);
}

function mergeDirectGroup(
  group: readonly ImportRecord[],
): ImportRecord | PreparedDependencyMergeFailure {
  const identities = new Set(
    group.map((record) =>
      JSON.stringify([record.kind, record.specifier, record.domain]),
    ),
  );
  if (identities.size !== 1) {
    return {
      kind: 'unsupported',
      reason:
        'Framework service scripts did not agree on one TypeScript source-directive identity for the same source occurrence.',
      stage: 'source-map-mismatch',
    };
  }
  const first = group[0]!;
  return { ...first, locator: { ...first.locator } };
}

function mergeDirectGroups(
  grouped: ReadonlyMap<string, ImportRecord[]>,
): PreparedDirectSourceMergeResult {
  const records: ImportRecord[] = [];
  for (const group of grouped.values()) {
    const merged = mergeDirectGroup(group);
    if ('stage' in merged) return merged;
    records.push(merged);
  }
  return { kind: 'supported', records };
}

function finalizeDirectOccurrences(records: ImportRecord[]): void {
  records.sort(
    (left, right) =>
      left.locator.sourceStart - right.locator.sourceStart ||
      left.locator.sourceEnd - right.locator.sourceEnd,
  );
  const occurrences = new Map<string, number>();
  for (const record of records) {
    const identity = JSON.stringify([record.kind, record.specifier]);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    record.locator.occurrence = occurrence;
  }
}

export function mergePreparedDirectSourceRecords(
  records: readonly ImportRecord[],
): PreparedDirectSourceMergeResult {
  const result = mergeDirectGroups(
    groupByIdentity(records, directOccurrenceIdentity),
  );
  if (result.kind === 'unsupported') return result;
  finalizeDirectOccurrences(result.records);
  return result;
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

function mergePreparedGroup(options: {
  framework: FrameworkSemanticKind;
  group: readonly PreparedDependencyFact[];
}): PreparedDependencyFact | PreparedDependencyMergeFailure {
  const identities = new Set(options.group.map(semanticIdentity));
  if (identities.size !== 1) {
    return {
      kind: 'unsupported',
      reason: `${options.framework} service scripts did not agree on one semantic target, mode, request kind and reference redirect for the same source occurrence.`,
      stage: 'source-map-mismatch',
    };
  }
  const fact = clonePreparedFact(options.group[0]!);
  const locations = new Set(
    options.group.map((item) =>
      JSON.stringify([
        item.importRecord.locator.sourceStart,
        item.importRecord.locator.sourceEnd,
      ]),
    ),
  );
  if (fact.importRecord.compilerRequest !== undefined && locations.size > 1) {
    fact.provenance = 'compiler-request';
    fact.importRecord.line = 0;
    fact.importRecord.locator.sourceStart = -1;
    fact.importRecord.locator.sourceEnd = -1;
  }
  return fact;
}

function mergePreparedGroups(options: {
  framework: FrameworkSemanticKind;
  grouped: ReadonlyMap<string, PreparedDependencyFact[]>;
}): PreparedDependencyMergeResult {
  const facts: PreparedDependencyFact[] = [];
  for (const group of options.grouped.values()) {
    const merged = mergePreparedGroup({ framework: options.framework, group });
    if ('stage' in merged) return merged;
    facts.push(merged);
  }
  return { facts, kind: 'supported' };
}

export function mergePreparedRuntimeFacts(
  framework: FrameworkSemanticKind,
  facts: readonly PreparedDependencyFact[],
): PreparedDependencyMergeResult {
  const merged = mergePreparedGroups({
    framework,
    grouped: groupByIdentity(facts, occurrenceIdentity),
  });
  if (merged.kind === 'supported') finalizeOccurrences(merged.facts);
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
  const rawFacts = options.resolved.map((resolved) =>
    createPreparedFact({
      ...options,
      resolved,
      program: undefined,
      managedOutputLookup: options.managedOutputLookup,
    }),
  );
  const raw = mergePreparedGroups({
    framework: options.framework,
    grouped: groupByIdentity(rawFacts, occurrenceIdentity),
  });
  return raw.kind === 'unsupported' ? raw : observePreparedCandidates(options);
}
function observePreparedCandidates(
  options: Parameters<typeof prepareResolvedFrameworkCandidates>[0],
): PreparedDependencyMergeResult {
  const program = evidenceProgram(options);
  const facts = options.resolved.map((resolved) =>
    createPreparedFact({
      checkerName: options.checkerName,
      managedOutputLookup: options.managedOutputLookup,
      program,
      resolved,
      tsModule: options.tsModule,
    }),
  );
  const result = mergePreparedGroups({
    framework: options.framework,
    grouped: groupByIdentity(facts, occurrenceIdentity),
  });
  if (result.kind === 'unsupported') return result;
  finalizeOccurrences(result.facts);
  return result;
}

function evidenceProgram(
  options: Parameters<typeof prepareResolvedFrameworkCandidates>[0],
) {
  return options.getProgram === undefined
    ? options.program
    : options.getProgram();
}
