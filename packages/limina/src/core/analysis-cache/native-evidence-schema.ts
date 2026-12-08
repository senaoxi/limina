import { isPlainRecord } from '#utils/values';
import { z } from 'zod';
import {
  nativeCollectionStatus,
  type NativeCollectionStatus,
} from '../../domain/analysis/native-collection';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { NATIVE_EVIDENCE_VERSION } from '../../domain/analysis/native-evidence';
import { freezeNativeData } from '../../domain/analysis/native-evidence-freeze';
import { projectNativeReferences } from '../../domain/analysis/native-reference-projection';
import type { LegacyNativeAnalysisEvidence } from '../build-graph/native-analysis-evidence';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import { immutableNativeSchema, parseImmutableFast } from './immutable-schema';
import { nativeObligationSchema } from './native-obligation-schema';
import {
  nativeContextProofSchema,
  nativeCoverageIndexSchema,
  nativeCoverageSchema,
  nativeFileIdentitySchema,
  nativeOriginSchema,
} from './native-proof-schema';

const text = z.string();
const texts = z.array(text);
const channel = z.enum([
  'module',
  'type-directive',
  'path-directive',
  'library',
  'ambient',
  'implicit',
]);
const entry = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('source'),
    file: nativeFileIdentitySchema,
    position: z.number(),
  }),
  z.object({ kind: z.literal('config'), configId: text, field: text }),
  z.object({ kind: z.literal('compiler'), reason: text }),
]);
const request = z.object({
  id: text,
  consumerContextId: text,
  origin: nativeOriginSchema,
  channel,
  sourceFile: nativeFileIdentitySchema.nullable(),
  entry,
  specifier: text,
  resolutionMode: text.nullable(),
  predecessorId: text.nullable(),
});
const pathCandidate = z.object({
  lexicalPath: text,
  physicalPath: text,
  present: z.boolean(),
});
const pathSelection = z.object({
  state: z.enum(['selected', 'missing', 'disabled', 'unavailable']),
  lexicalPath: text,
  logicalTarget: text.nullable(),
  candidates: z.array(pathCandidate),
  rule: text,
  reason: text.optional(),
});
const packageIdentity = z.object({
  name: text,
  subModuleName: text,
  version: text,
  peerDependencies: text.optional(),
});
const resolution = z.object({
  pathSelection: pathSelection.optional(),
  requestId: text,
  state: z.enum(['resolved', 'unresolved', 'ambient', 'unavailable']),
  target: nativeFileIdentitySchema.nullable(),
  rawRedirectEvidenceIds: texts,
  externalLibrary: z.boolean().nullable(),
  packageId: packageIdentity.optional(),
  compilerLoad: z.enum(['loaded', 'attempted', 'not-observed', 'unknown']),
  evidenceIds: texts,
});
const relation = z.union([
  z.object({
    kind: z.literal('resolved-project-use'),
    consumerContextId: text,
    targetConfigId: text,
    coverageEvidenceId: text,
    requestIds: texts,
  }),
  z.object({
    kind: z.literal('compiler-reference-obligation'),
    obligationId: text,
  }),
  z.object({
    kind: z.literal('declaration-consumption'),
    consumerContextId: text,
    file: nativeFileIdentitySchema,
    requestIds: texts,
  }),
  z.object({
    kind: z.enum(['explicit-reference', 'framework-schedule', 'runtime-use']),
    consumerContextId: text,
    targetConfigId: text.nullable(),
    evidenceIds: texts,
  }),
]);
const scope = { contextId: text, entryId: text, channel, evidenceIds: texts };
const partition = z.union([
  z.object({ ...scope, state: z.enum(['observed', 'restored']) }),
  z.object({
    ...scope,
    state: z.literal('proven-stop'),
    stopReason: z.enum([
      'uncovered',
      'coverage-unavailable',
      'ambiguous-implementation',
      'foreign-implementation',
      'declaration-context-boundary',
      'same-owner-non-root',
      'unresolved',
      'observation-unavailable',
      'resolution-disabled',
    ]),
  }),
  z.object({
    ...scope,
    state: z.literal('gap'),
    failureId: text,
    cause: z.enum([
      'unavailable',
      'input-drift',
      'unsupported',
      'internal-failure',
    ]),
  }),
]);
const affected = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('universe'), universeId: text }),
  z.object({ kind: z.literal('contexts'), contextIds: texts }),
  z.object({ kind: z.literal('entries'), contextId: text, entryIds: texts }),
]);
const failure = z.object({
  id: text,
  detail: text,
  kind: z.enum([
    'config-parse',
    'file-read',
    'compiler-initialization',
    'identity',
    'unsupported',
    'input-drift',
    'internal',
  ]),
  evidenceIds: texts,
  affected,
});
const nativeEvidenceSchemaShape = z.object({
  version: z.literal(NATIVE_EVIDENCE_VERSION),
  run: z.enum(['completed', 'unavailable', 'interrupted', 'failed']),
  contexts: z.array(nativeContextProofSchema),
  coverageIndexes: z.array(nativeCoverageIndexSchema),
  coverage: z.array(nativeCoverageSchema),
  requests: z.array(request),
  traversal: z.array(
    z.object({
      requestId: text,
      parentRequestIds: texts,
      rootFileNames: texts,
    }),
  ),
  resolutions: z.array(resolution),
  relations: z.array(relation),
  obligations: z.array(nativeObligationSchema),
  completeness: z.array(partition),
  failures: z.array(failure),
});
const NATIVE_RUNS = new Set([
  'completed',
  'unavailable',
  'interrupted',
  'failed',
]);
const NATIVE_CHANNELS = new Set([
  'module',
  'type-directive',
  'path-directive',
  'library',
  'ambient',
  'implicit',
]);
const PATH_SELECTION_STATES = new Set([
  'selected',
  'missing',
  'disabled',
  'unavailable',
]);
const RESOLUTION_STATES = new Set([
  'resolved',
  'unresolved',
  'ambient',
  'unavailable',
]);
const COMPILER_LOADS = new Set([
  'loaded',
  'attempted',
  'not-observed',
  'unknown',
]);
const SIMPLE_RELATION_KINDS = new Set([
  'explicit-reference',
  'framework-schedule',
  'runtime-use',
]);
const STOP_REASONS = new Set([
  'uncovered',
  'coverage-unavailable',
  'ambiguous-implementation',
  'foreign-implementation',
  'declaration-context-boundary',
  'same-owner-non-root',
  'unresolved',
  'observation-unavailable',
  'resolution-disabled',
]);
const GAP_CAUSES = new Set([
  'unavailable',
  'input-drift',
  'unsupported',
  'internal-failure',
]);
const FAILURE_KINDS = new Set([
  'config-parse',
  'file-read',
  'compiler-initialization',
  'identity',
  'unsupported',
  'input-drift',
  'internal',
]);

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const item of value) {
    if (typeof item !== 'string') return false;
  }
  return true;
}

function fastParseImmutableArray<T>(
  schema: z.ZodType<T>,
  value: unknown,
): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: T[] = [];
  for (const item of value) {
    const parsed = parseImmutableFast(schema, item);
    if (parsed === undefined) return undefined;
    result.push(parsed);
  }
  return result;
}

function fastParseRequest(
  value: unknown,
): NativeEvidenceSnapshot['requests'][number] | undefined {
  if (
    !isPlainRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.consumerContextId !== 'string' ||
    typeof value.channel !== 'string' ||
    !NATIVE_CHANNELS.has(value.channel) ||
    typeof value.specifier !== 'string' ||
    (value.resolutionMode !== null &&
      typeof value.resolutionMode !== 'string') ||
    (value.predecessorId !== null && typeof value.predecessorId !== 'string')
  )
    return undefined;
  const parsedOrigin = parseImmutableFast(nativeOriginSchema, value.origin);
  if (parsedOrigin === undefined) return undefined;
  const parsedSourceFile =
    value.sourceFile === null
      ? null
      : parseImmutableFast(nativeFileIdentitySchema, value.sourceFile);
  if (parsedSourceFile === undefined) return undefined;
  const rawEntry = value.entry;
  if (!isPlainRecord(rawEntry)) return undefined;
  let parsedEntry: NativeEvidenceSnapshot['requests'][number]['entry'];
  switch (rawEntry.kind) {
    case 'source': {
      if (
        typeof rawEntry.position !== 'number' ||
        !Number.isFinite(rawEntry.position)
      )
        return undefined;
      const file = parseImmutableFast(nativeFileIdentitySchema, rawEntry.file);
      if (file === undefined) return undefined;
      parsedEntry = { kind: 'source', file, position: rawEntry.position };
      break;
    }
    case 'config': {
      if (
        typeof rawEntry.configId !== 'string' ||
        typeof rawEntry.field !== 'string'
      )
        return undefined;
      parsedEntry = {
        kind: 'config',
        configId: rawEntry.configId,
        field: rawEntry.field,
      };
      break;
    }
    case 'compiler': {
      if (typeof rawEntry.reason !== 'string') return undefined;
      parsedEntry = { kind: 'compiler', reason: rawEntry.reason };
      break;
    }
    default: {
      return undefined;
    }
  }
  return {
    id: value.id,
    consumerContextId: value.consumerContextId,
    origin: parsedOrigin,
    channel:
      value.channel as NativeEvidenceSnapshot['requests'][number]['channel'],
    sourceFile: parsedSourceFile,
    entry: parsedEntry,
    specifier: value.specifier,
    resolutionMode: value.resolutionMode,
    predecessorId: value.predecessorId,
  };
}

function fastParsePathSelection(
  value: unknown,
):
  | NonNullable<NativeEvidenceSnapshot['resolutions'][number]['pathSelection']>
  | undefined {
  if (
    !isPlainRecord(value) ||
    typeof value.state !== 'string' ||
    !PATH_SELECTION_STATES.has(value.state) ||
    typeof value.lexicalPath !== 'string' ||
    (value.logicalTarget !== null && typeof value.logicalTarget !== 'string') ||
    typeof value.rule !== 'string' ||
    (value.reason !== undefined && typeof value.reason !== 'string') ||
    !Array.isArray(value.candidates)
  )
    return undefined;
  const candidates: NonNullable<
    NativeEvidenceSnapshot['resolutions'][number]['pathSelection']
  >['candidates'][number][] = [];
  for (const candidate of value.candidates) {
    if (
      !isPlainRecord(candidate) ||
      typeof candidate.lexicalPath !== 'string' ||
      typeof candidate.physicalPath !== 'string' ||
      typeof candidate.present !== 'boolean'
    )
      return undefined;
    candidates.push({
      lexicalPath: candidate.lexicalPath,
      physicalPath: candidate.physicalPath,
      present: candidate.present,
    });
  }
  return {
    state: value.state as NonNullable<
      NativeEvidenceSnapshot['resolutions'][number]['pathSelection']
    >['state'],
    lexicalPath: value.lexicalPath,
    logicalTarget: value.logicalTarget,
    candidates,
    rule: value.rule,
    ...(value.reason !== undefined && { reason: value.reason }),
  };
}

function fastParseResolution(
  value: unknown,
): NativeEvidenceSnapshot['resolutions'][number] | undefined {
  if (
    !isPlainRecord(value) ||
    typeof value.requestId !== 'string' ||
    typeof value.state !== 'string' ||
    !RESOLUTION_STATES.has(value.state) ||
    !isStringArray(value.rawRedirectEvidenceIds) ||
    (value.externalLibrary !== null &&
      typeof value.externalLibrary !== 'boolean') ||
    typeof value.compilerLoad !== 'string' ||
    !COMPILER_LOADS.has(value.compilerLoad) ||
    !isStringArray(value.evidenceIds)
  )
    return undefined;
  const parsedTarget =
    value.target === null
      ? null
      : parseImmutableFast(nativeFileIdentitySchema, value.target);
  if (parsedTarget === undefined) return undefined;
  let parsedPathSelection:
    | NativeEvidenceSnapshot['resolutions'][number]['pathSelection']
    | undefined;
  if (value.pathSelection !== undefined) {
    parsedPathSelection = fastParsePathSelection(value.pathSelection);
    if (parsedPathSelection === undefined) return undefined;
  }
  let parsedPackageId:
    | NativeEvidenceSnapshot['resolutions'][number]['packageId']
    | undefined;
  if (value.packageId !== undefined) {
    const packageRecord = value.packageId;
    if (
      !isPlainRecord(packageRecord) ||
      typeof packageRecord.name !== 'string' ||
      typeof packageRecord.subModuleName !== 'string' ||
      typeof packageRecord.version !== 'string' ||
      (packageRecord.peerDependencies !== undefined &&
        typeof packageRecord.peerDependencies !== 'string')
    )
      return undefined;
    parsedPackageId = {
      name: packageRecord.name,
      subModuleName: packageRecord.subModuleName,
      version: packageRecord.version,
      ...(packageRecord.peerDependencies !== undefined && {
        peerDependencies: packageRecord.peerDependencies,
      }),
    };
  }
  return {
    ...(parsedPathSelection !== undefined && {
      pathSelection: parsedPathSelection,
    }),
    requestId: value.requestId,
    state:
      value.state as NativeEvidenceSnapshot['resolutions'][number]['state'],
    target: parsedTarget,
    rawRedirectEvidenceIds: [...value.rawRedirectEvidenceIds],
    externalLibrary: value.externalLibrary,
    ...(parsedPackageId !== undefined && { packageId: parsedPackageId }),
    compilerLoad:
      value.compilerLoad as NativeEvidenceSnapshot['resolutions'][number]['compilerLoad'],
    evidenceIds: [...value.evidenceIds],
  };
}

function fastParseRelation(
  value: unknown,
): NativeEvidenceSnapshot['relations'][number] | undefined {
  if (!isPlainRecord(value) || typeof value.kind !== 'string') return undefined;
  if (value.kind === 'resolved-project-use') {
    if (
      typeof value.consumerContextId !== 'string' ||
      typeof value.targetConfigId !== 'string' ||
      typeof value.coverageEvidenceId !== 'string' ||
      !isStringArray(value.requestIds)
    )
      return undefined;
    return {
      kind: 'resolved-project-use',
      consumerContextId: value.consumerContextId,
      targetConfigId: value.targetConfigId,
      coverageEvidenceId: value.coverageEvidenceId,
      requestIds: [...value.requestIds],
    };
  }
  if (value.kind === 'compiler-reference-obligation') {
    if (typeof value.obligationId !== 'string') return undefined;
    return {
      kind: 'compiler-reference-obligation',
      obligationId: value.obligationId,
    };
  }
  if (value.kind === 'declaration-consumption') {
    if (
      typeof value.consumerContextId !== 'string' ||
      !isStringArray(value.requestIds)
    )
      return undefined;
    const file = parseImmutableFast(nativeFileIdentitySchema, value.file);
    if (file === undefined) return undefined;
    return {
      kind: 'declaration-consumption',
      consumerContextId: value.consumerContextId,
      file,
      requestIds: [...value.requestIds],
    };
  }
  if (SIMPLE_RELATION_KINDS.has(value.kind)) {
    if (
      typeof value.consumerContextId !== 'string' ||
      (value.targetConfigId !== null &&
        typeof value.targetConfigId !== 'string') ||
      !isStringArray(value.evidenceIds)
    )
      return undefined;
    return {
      kind: value.kind as
        | 'explicit-reference'
        | 'framework-schedule'
        | 'runtime-use',
      consumerContextId: value.consumerContextId,
      targetConfigId: value.targetConfigId,
      evidenceIds: [...value.evidenceIds],
    };
  }
  return undefined;
}

function fastParsePartition(
  value: unknown,
): NativeEvidenceSnapshot['completeness'][number] | undefined {
  if (
    !isPlainRecord(value) ||
    typeof value.contextId !== 'string' ||
    typeof value.entryId !== 'string' ||
    typeof value.channel !== 'string' ||
    !NATIVE_CHANNELS.has(value.channel) ||
    !isStringArray(value.evidenceIds)
  )
    return undefined;
  const base = {
    contextId: value.contextId,
    entryId: value.entryId,
    channel:
      value.channel as NativeEvidenceSnapshot['completeness'][number]['channel'],
    evidenceIds: [...value.evidenceIds],
  };
  if (value.state === 'observed' || value.state === 'restored') {
    return { ...base, state: value.state };
  }
  if (value.state === 'proven-stop') {
    if (
      typeof value.stopReason !== 'string' ||
      !STOP_REASONS.has(value.stopReason)
    )
      return undefined;
    return {
      ...base,
      state: 'proven-stop',
      stopReason: value.stopReason as Extract<
        NativeEvidenceSnapshot['completeness'][number],
        { state: 'proven-stop' }
      >['stopReason'],
    };
  }
  if (value.state === 'gap') {
    if (
      typeof value.failureId !== 'string' ||
      typeof value.cause !== 'string' ||
      !GAP_CAUSES.has(value.cause)
    )
      return undefined;
    return {
      ...base,
      state: 'gap',
      failureId: value.failureId,
      cause: value.cause as Extract<
        NativeEvidenceSnapshot['completeness'][number],
        { state: 'gap' }
      >['cause'],
    };
  }
  return undefined;
}

function fastParseFailure(
  value: unknown,
): NativeEvidenceSnapshot['failures'][number] | undefined {
  if (
    !isPlainRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.detail !== 'string' ||
    typeof value.kind !== 'string' ||
    !FAILURE_KINDS.has(value.kind) ||
    !isStringArray(value.evidenceIds) ||
    !isPlainRecord(value.affected)
  )
    return undefined;
  const rawAffected = value.affected;
  let parsedAffected: NativeEvidenceSnapshot['failures'][number]['affected'];
  switch (rawAffected.kind) {
    case 'universe': {
      if (typeof rawAffected.universeId !== 'string') return undefined;
      parsedAffected = { kind: 'universe', universeId: rawAffected.universeId };
      break;
    }
    case 'contexts': {
      if (!isStringArray(rawAffected.contextIds)) return undefined;
      parsedAffected = {
        kind: 'contexts',
        contextIds: [...rawAffected.contextIds],
      };
      break;
    }
    case 'entries': {
      if (
        typeof rawAffected.contextId !== 'string' ||
        !isStringArray(rawAffected.entryIds)
      )
        return undefined;
      parsedAffected = {
        kind: 'entries',
        contextId: rawAffected.contextId,
        entryIds: [...rawAffected.entryIds],
      };
      break;
    }
    default: {
      return undefined;
    }
  }
  return {
    id: value.id,
    detail: value.detail,
    kind: value.kind as NativeEvidenceSnapshot['failures'][number]['kind'],
    evidenceIds: [...value.evidenceIds],
    affected: parsedAffected,
  };
}

function fastParseNativeEvidence(
  value: unknown,
): NativeEvidenceSnapshot | undefined {
  if (
    !isPlainRecord(value) ||
    value.version !== NATIVE_EVIDENCE_VERSION ||
    typeof value.run !== 'string' ||
    !NATIVE_RUNS.has(value.run) ||
    !Array.isArray(value.requests) ||
    !Array.isArray(value.traversal) ||
    !Array.isArray(value.resolutions) ||
    !Array.isArray(value.relations) ||
    !Array.isArray(value.completeness) ||
    !Array.isArray(value.failures)
  )
    return undefined;
  const contexts = fastParseImmutableArray(
    nativeContextProofSchema,
    value.contexts,
  );
  if (contexts === undefined) return undefined;
  const coverageIndexes = fastParseImmutableArray(
    nativeCoverageIndexSchema,
    value.coverageIndexes,
  );
  if (coverageIndexes === undefined) return undefined;
  const coverage = fastParseImmutableArray(
    nativeCoverageSchema,
    value.coverage,
  );
  if (coverage === undefined) return undefined;
  const obligations = fastParseImmutableArray(
    nativeObligationSchema,
    value.obligations,
  );
  if (obligations === undefined) return undefined;
  const requests: NativeEvidenceSnapshot['requests'][number][] = [];
  for (const item of value.requests) {
    const parsed = fastParseRequest(item);
    if (parsed === undefined) return undefined;
    requests.push(parsed);
  }
  const traversal: NativeEvidenceSnapshot['traversal'][number][] = [];
  for (const item of value.traversal) {
    if (
      !isPlainRecord(item) ||
      typeof item.requestId !== 'string' ||
      !isStringArray(item.parentRequestIds) ||
      !isStringArray(item.rootFileNames)
    )
      return undefined;
    traversal.push({
      requestId: item.requestId,
      parentRequestIds: [...item.parentRequestIds],
      rootFileNames: [...item.rootFileNames],
    });
  }
  const resolutions: NativeEvidenceSnapshot['resolutions'][number][] = [];
  for (const item of value.resolutions) {
    const parsed = fastParseResolution(item);
    if (parsed === undefined) return undefined;
    resolutions.push(parsed);
  }
  const relations: NativeEvidenceSnapshot['relations'][number][] = [];
  for (const item of value.relations) {
    const parsed = fastParseRelation(item);
    if (parsed === undefined) return undefined;
    relations.push(parsed);
  }
  const completeness: NativeEvidenceSnapshot['completeness'][number][] = [];
  for (const item of value.completeness) {
    const parsed = fastParsePartition(item);
    if (parsed === undefined) return undefined;
    completeness.push(parsed);
  }
  const failures: NativeEvidenceSnapshot['failures'][number][] = [];
  for (const item of value.failures) {
    const parsed = fastParseFailure(item);
    if (parsed === undefined) return undefined;
    failures.push(parsed);
  }
  return {
    version: NATIVE_EVIDENCE_VERSION,
    run: value.run as NativeEvidenceSnapshot['run'],
    contexts,
    coverageIndexes,
    coverage,
    requests,
    traversal,
    resolutions,
    relations,
    obligations,
    completeness,
    failures,
  };
}

export const nativeEvidenceSchema: z.ZodType<NativeEvidenceSnapshot> =
  immutableNativeSchema(nativeEvidenceSchemaShape, fastParseNativeEvidence);

export const nativeCollectionStatusSchema: z.ZodType<NativeCollectionStatus> =
  z.object({
    execution: z.enum(['completed', 'partial', 'failed']),
    traversal: z.enum(['complete-within-boundary', 'incomplete']),
    compilationRelations: z.enum(['determined', 'undetermined']),
    failureIds: texts,
    undeterminedObligationIds: texts,
    relationBoundaryIds: texts,
  });
const projectedRelation = z.object({
  obligation: nativeObligationSchema,
  summary: z.enum(['required', 'already-satisfied', 'not-required', 'unknown']),
});
const referenceProjection = z.object({
  observedRelations: z.array(relation),
  relations: z.array(projectedRelation),
  completeness: z.enum(['determined', 'undetermined']),
  unresolvedObligationIds: texts,
  collectionFailureIds: texts,
  relationBoundaryIds: texts,
});
export const nativeAnalysisEvidenceSchema: z.ZodType<LegacyNativeAnalysisEvidence> =
  z
    .object({
      snapshot: nativeEvidenceSchema,
      collection: nativeCollectionStatusSchema,
      referenceProjection,
    })
    .refine(hasConsistentNativeAssessment)
    .transform(freezeNativeData);

function hasConsistentNativeAssessment(
  value: LegacyNativeAnalysisEvidence,
): boolean {
  return [
    nativeFingerprint(value.collection) ===
      nativeFingerprint(nativeCollectionStatus(value.snapshot)),
    nativeFingerprint(value.referenceProjection) ===
      nativeFingerprint(projectNativeReferences(value.snapshot)),
  ].every(Boolean);
}
