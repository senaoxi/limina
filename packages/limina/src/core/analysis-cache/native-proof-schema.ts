import { isPlainRecord } from '#utils/values';
import { z } from 'zod';
import type {
  NativeEvidenceContext,
  NativeEvidenceOrigin,
} from '../../domain/analysis/native-context';
import type {
  NativeCoverage,
  NativeFileIdentity,
  SourceConfigCoverageIndex,
} from '../../domain/analysis/native-coverage';
import { immutableNativeSchema, parseImmutableFast } from './immutable-schema';

const text = z.string();
const texts = z.array(text);
const authority = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('pending'), baseline: z.literal('typescript') }),
  z.object({
    phase: z.literal('locked'),
    family: z.enum(['typescript', 'vue', 'astro', 'svelte']),
    selectionEvidenceIds: texts,
  }),
]);
const nativeContextProofSchemaShape = z.object({
  id: text,
  epoch: text,
  collectionId: text,
  inputs: z.object({
    typescriptVersion: text,
    typescriptImplementation: text,
    toolchain: text,
    hostContract: text,
    config: text,
    sourceConfig: text.optional(),
    roots: text,
    options: text,
    rawReferences: text,
    coverage: text,
    sourceVersion: text,
    compilationScope: text,
  }),
  authority,
});
export const nativeContextProofSchema: z.ZodType<NativeEvidenceContext> =
  immutableNativeSchema(nativeContextProofSchemaShape);
const nativeOriginSchemaShape = z.union([
  z.object({
    context: nativeContextProofSchema,
    source: z.literal('typescript-observation'),
    family: z.literal('typescript'),
  }),
  z.object({
    context: nativeContextProofSchema,
    source: z.enum(['framework-candidate', 'framework-semantic']),
    family: z.enum(['vue', 'astro', 'svelte']),
  }),
]);
export const nativeOriginSchema: z.ZodType<NativeEvidenceOrigin> =
  immutableNativeSchema(nativeOriginSchemaShape);
const physical = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('verified'),
    canonicalId: text,
    evidenceId: text,
    inputVersion: text,
  }),
  z.object({ state: z.literal('unavailable'), reason: text }),
]);
const nativeFileIdentitySchemaShape = z.object({
  lexicalPath: text,
  physical,
});
function isStringList(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const item of value) {
    if (typeof item !== 'string') return false;
  }
  return true;
}

function fastParseFileIdentity(value: unknown): NativeFileIdentity | undefined {
  if (!isPlainRecord(value) || typeof value.lexicalPath !== 'string')
    return undefined;
  const p = value.physical;
  if (!isPlainRecord(p)) return undefined;
  if (p.state === 'verified') {
    if (
      typeof p.canonicalId !== 'string' ||
      typeof p.evidenceId !== 'string' ||
      typeof p.inputVersion !== 'string'
    )
      return undefined;
    return {
      lexicalPath: value.lexicalPath,
      physical: {
        state: 'verified',
        canonicalId: p.canonicalId,
        evidenceId: p.evidenceId,
        inputVersion: p.inputVersion,
      },
    };
  }
  if (p.state === 'unavailable' && typeof p.reason === 'string') {
    return {
      lexicalPath: value.lexicalPath,
      physical: { state: 'unavailable', reason: p.reason },
    };
  }
  return undefined;
}

export const nativeFileIdentitySchema: z.ZodType<NativeFileIdentity> =
  immutableNativeSchema(nativeFileIdentitySchemaShape, fastParseFileIdentity);
const impact = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('unbounded') }),
  z.object({
    kind: z.literal('proven-exclusion'),
    evidenceId: text,
    excludedCanonicalIds: texts,
  }),
]);
const enumeration = z.discriminatedUnion('state', [
  z.object({
    configId: text,
    inputVersion: text,
    state: z.literal('enumerated'),
    evidenceId: text,
    complete: z.boolean(),
    members: z.array(nativeFileIdentitySchema),
  }),
  z.object({
    configId: text,
    inputVersion: text,
    state: z.literal('failed'),
    failureId: text,
    impact,
  }),
]);
const nativeCoverageIndexSchemaShape = z.object({
  inputVersion: text,
  universe: z.object({
    id: text,
    revision: text,
    inputVersion: text,
    selectionEvidenceId: text,
    scopeFingerprint: text,
    sourceConfigIds: texts,
    discovery: z.enum(['closed', 'open']),
  }),
  configurations: z.array(enumeration),
});
export const nativeCoverageIndexSchema: z.ZodType<SourceConfigCoverageIndex> =
  immutableNativeSchema(nativeCoverageIndexSchemaShape);
const member = z.object({
  configId: text,
  membershipEvidenceId: text,
  match: z.literal('lexical'),
});
const nativeCoverageSchemaShape = z.object({
  universeId: text,
  indexRevision: text,
  inputVersion: text,
  target: nativeFileIdentitySchema,
  members: z.array(member),
  completeness: z.enum(['complete', 'incomplete']),
  gaps: texts,
  state: z.enum(['uncovered', 'unavailable', 'unique', 'ambiguous']),
});
function fastParseCoverage(value: unknown): NativeCoverage | undefined {
  if (
    !isPlainRecord(value) ||
    typeof value.universeId !== 'string' ||
    typeof value.indexRevision !== 'string' ||
    typeof value.inputVersion !== 'string' ||
    (value.completeness !== 'complete' &&
      value.completeness !== 'incomplete') ||
    !isStringList(value.gaps) ||
    (value.state !== 'uncovered' &&
      value.state !== 'unavailable' &&
      value.state !== 'unique' &&
      value.state !== 'ambiguous') ||
    !Array.isArray(value.members)
  )
    return undefined;
  const target = parseImmutableFast(nativeFileIdentitySchema, value.target);
  if (target === undefined) return undefined;
  const members: NativeCoverage['members'][number][] = [];
  for (const item of value.members) {
    if (
      !isPlainRecord(item) ||
      typeof item.configId !== 'string' ||
      typeof item.membershipEvidenceId !== 'string' ||
      item.match !== 'lexical'
    )
      return undefined;
    members.push({
      configId: item.configId,
      membershipEvidenceId: item.membershipEvidenceId,
      match: 'lexical',
    });
  }
  return {
    universeId: value.universeId,
    indexRevision: value.indexRevision,
    inputVersion: value.inputVersion,
    target,
    members,
    completeness: value.completeness,
    gaps: [...value.gaps],
    state: value.state,
  };
}

export const nativeCoverageSchema: z.ZodType<NativeCoverage> =
  immutableNativeSchema(nativeCoverageSchemaShape, fastParseCoverage);
