import { isPlainRecord } from '#utils/values';
import { z } from 'zod';
import type { NativeCompilationObligation } from '../../domain/analysis/native-obligation';
import type { NativeDependencyFact } from '../typescript-semantic/dependency-fact';
import { immutableNativeSchema, parseImmutableFast } from './immutable-schema';
import {
  nativeCoverageSchema,
  nativeOriginSchema,
} from './native-proof-schema';

const text = z.string();
const texts = z.array(text);
const proof = z.object({
  kind: z.enum(['compiler-observation', 'audited-rule']),
  evidenceId: text,
  contextId: text,
  ruleOrObservation: text,
});
const unknown = z.object({
  state: z.enum(['unknown', 'not-applicable']),
  reason: text,
});
const existence = z.union([
  z.object({ state: z.enum(['present', 'absent']), proof }),
  z.object({ state: z.literal('unknown'), gapIds: texts }),
]);
const mapping = z.object({
  consumerConfigId: text,
  targetConfigId: text,
  redirectEvidenceIds: texts,
});
const structure = z.union([
  z.object({
    state: z.enum(['satisfied', 'unsatisfied']),
    evidenceId: text,
    contextId: text,
    rawReferenceFingerprint: text,
    mapping,
  }),
  unknown,
]);
const artifact = z.union([
  z.object({
    state: z.literal('available'),
    evidenceId: text,
    producerInputFingerprint: text,
    outputFingerprint: text,
    validatedMappingId: text,
  }),
  z.object({ state: z.enum(['missing', 'stale']), evidenceId: text }),
  unknown,
]);
function isStringList(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const item of value) {
    if (typeof item !== 'string') return false;
  }
  return true;
}

function fastParseObligation(
  value: unknown,
): NativeCompilationObligation | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (
    typeof value.id !== 'string' ||
    !isStringList(value.requestIds) ||
    typeof value.consumerContextId !== 'string' ||
    typeof value.consumerConfigId !== 'string' ||
    typeof value.rawReferenceFingerprint !== 'string' ||
    (value.targetConfigId !== null && typeof value.targetConfigId !== 'string')
  )
    return undefined;
  const ex = value.existence;
  if (!isPlainRecord(ex)) return undefined;
  let parsedExistence: NativeCompilationObligation['existence'];
  if (ex.state === 'present' || ex.state === 'absent') {
    const p = ex.proof;
    if (
      !isPlainRecord(p) ||
      (p.kind !== 'compiler-observation' && p.kind !== 'audited-rule') ||
      typeof p.evidenceId !== 'string' ||
      typeof p.contextId !== 'string' ||
      typeof p.ruleOrObservation !== 'string'
    )
      return undefined;
    parsedExistence = {
      state: ex.state,
      proof: {
        kind: p.kind,
        evidenceId: p.evidenceId,
        contextId: p.contextId,
        ruleOrObservation: p.ruleOrObservation,
      },
    };
  } else if (ex.state === 'unknown' && isStringList(ex.gapIds)) {
    parsedExistence = { state: 'unknown', gapIds: [...ex.gapIds] };
  } else {
    return undefined;
  }
  const st = value.structure;
  if (!isPlainRecord(st)) return undefined;
  let parsedStructure: NativeCompilationObligation['structure'];
  if (st.state === 'satisfied' || st.state === 'unsatisfied') {
    const m = st.mapping;
    if (
      typeof st.evidenceId !== 'string' ||
      typeof st.contextId !== 'string' ||
      typeof st.rawReferenceFingerprint !== 'string' ||
      !isPlainRecord(m) ||
      typeof m.consumerConfigId !== 'string' ||
      typeof m.targetConfigId !== 'string' ||
      !isStringList(m.redirectEvidenceIds)
    )
      return undefined;
    parsedStructure = {
      state: st.state,
      evidenceId: st.evidenceId,
      contextId: st.contextId,
      rawReferenceFingerprint: st.rawReferenceFingerprint,
      mapping: {
        consumerConfigId: m.consumerConfigId,
        targetConfigId: m.targetConfigId,
        redirectEvidenceIds: [...m.redirectEvidenceIds],
      },
    };
  } else if (
    (st.state === 'unknown' || st.state === 'not-applicable') &&
    typeof st.reason === 'string'
  ) {
    parsedStructure = { state: st.state, reason: st.reason };
  } else {
    return undefined;
  }
  const art = value.artifact;
  if (!isPlainRecord(art)) return undefined;
  let parsedArtifact: NativeCompilationObligation['artifact'];
  if (art.state === 'available') {
    if (
      typeof art.evidenceId !== 'string' ||
      typeof art.producerInputFingerprint !== 'string' ||
      typeof art.outputFingerprint !== 'string' ||
      typeof art.validatedMappingId !== 'string'
    )
      return undefined;
    parsedArtifact = {
      state: 'available',
      evidenceId: art.evidenceId,
      producerInputFingerprint: art.producerInputFingerprint,
      outputFingerprint: art.outputFingerprint,
      validatedMappingId: art.validatedMappingId,
    };
  } else if (
    (art.state === 'missing' || art.state === 'stale') &&
    typeof art.evidenceId === 'string'
  ) {
    parsedArtifact = { state: art.state, evidenceId: art.evidenceId };
  } else if (
    (art.state === 'unknown' || art.state === 'not-applicable') &&
    typeof art.reason === 'string'
  ) {
    parsedArtifact = { state: art.state, reason: art.reason };
  } else {
    return undefined;
  }
  return {
    id: value.id,
    requestIds: [...value.requestIds],
    consumerContextId: value.consumerContextId,
    consumerConfigId: value.consumerConfigId,
    rawReferenceFingerprint: value.rawReferenceFingerprint,
    targetConfigId: value.targetConfigId,
    existence: parsedExistence,
    structure: parsedStructure,
    artifact: parsedArtifact,
  };
}

function fastParseFactEvidence(
  value: unknown,
): NonNullable<NativeDependencyFact['nativeEvidence']> | undefined {
  if (!isPlainRecord(value) || typeof value.requestId !== 'string')
    return undefined;
  const parsedOrigin = parseImmutableFast(nativeOriginSchema, value.origin);
  if (parsedOrigin === undefined) return undefined;
  const parsedCoverage =
    value.coverage === null
      ? null
      : parseImmutableFast(nativeCoverageSchema, value.coverage);
  if (parsedCoverage === undefined) return undefined;
  const parsedObligation =
    value.obligation === null
      ? null
      : parseImmutableFast(nativeObligationSchema, value.obligation);
  if (parsedObligation === undefined) return undefined;
  return {
    requestId: value.requestId,
    origin: parsedOrigin,
    coverage: parsedCoverage,
    obligation: parsedObligation,
  };
}

export const nativeObligationSchema: z.ZodType<NativeCompilationObligation> =
  immutableNativeSchema(
    z.object({
      id: text,
      requestIds: texts,
      consumerContextId: text,
      consumerConfigId: text,
      rawReferenceFingerprint: text,
      targetConfigId: text.nullable(),
      existence,
      structure,
      artifact,
    }),
    fastParseObligation,
  );
export const nativeFactEvidenceSchema: z.ZodType<
  NonNullable<NativeDependencyFact['nativeEvidence']>
> = immutableNativeSchema(
  z.object({
    requestId: text,
    origin: nativeOriginSchema,
    coverage: nativeCoverageSchema.nullable(),
    obligation: nativeObligationSchema.nullable(),
  }),
  fastParseFactEvidence,
);
