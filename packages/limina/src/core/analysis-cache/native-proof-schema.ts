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
import { freezeOwnedNativeData } from '../../domain/analysis/native-evidence-freeze';
import {
  immutableNativeSchema,
  isStringArray,
  parseImmutableFast,
} from './immutable-schema';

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
const LOCKED_FAMILIES = new Set(['typescript', 'vue', 'astro', 'svelte']);
const FRAMEWORK_FAMILIES = new Set(['vue', 'astro', 'svelte']);

function fastParseContextProof(
  value: unknown,
): NativeEvidenceContext | undefined {
  if (
    !isPlainRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.epoch !== 'string' ||
    typeof value.collectionId !== 'string'
  )
    return undefined;
  const inputs = value.inputs;
  if (
    !isPlainRecord(inputs) ||
    typeof inputs.typescriptVersion !== 'string' ||
    typeof inputs.typescriptImplementation !== 'string' ||
    typeof inputs.toolchain !== 'string' ||
    typeof inputs.hostContract !== 'string' ||
    typeof inputs.config !== 'string' ||
    (inputs.sourceConfig !== undefined &&
      typeof inputs.sourceConfig !== 'string') ||
    typeof inputs.roots !== 'string' ||
    typeof inputs.options !== 'string' ||
    typeof inputs.rawReferences !== 'string' ||
    typeof inputs.coverage !== 'string' ||
    typeof inputs.sourceVersion !== 'string' ||
    typeof inputs.compilationScope !== 'string'
  )
    return undefined;
  const rawAuthority = value.authority;
  if (!isPlainRecord(rawAuthority)) return undefined;
  let parsedAuthority: NativeEvidenceContext['authority'];
  if (rawAuthority.phase === 'pending') {
    if (rawAuthority.baseline !== 'typescript') return undefined;
    parsedAuthority = { phase: 'pending', baseline: 'typescript' };
  } else if (rawAuthority.phase === 'locked') {
    if (
      typeof rawAuthority.family !== 'string' ||
      !LOCKED_FAMILIES.has(rawAuthority.family) ||
      !isStringArray(rawAuthority.selectionEvidenceIds)
    )
      return undefined;
    parsedAuthority = {
      phase: 'locked',
      family: rawAuthority.family as 'typescript' | 'vue' | 'astro' | 'svelte',
      selectionEvidenceIds: [...rawAuthority.selectionEvidenceIds],
    };
  } else {
    return undefined;
  }
  const parsedInputs: NativeEvidenceContext['inputs'] = {
    typescriptVersion: inputs.typescriptVersion,
    typescriptImplementation: inputs.typescriptImplementation,
    toolchain: inputs.toolchain,
    hostContract: inputs.hostContract,
    config: inputs.config,
    ...(inputs.sourceConfig !== undefined && {
      sourceConfig: inputs.sourceConfig,
    }),
    roots: inputs.roots,
    options: inputs.options,
    rawReferences: inputs.rawReferences,
    coverage: inputs.coverage,
    sourceVersion: inputs.sourceVersion,
    compilationScope: inputs.compilationScope,
  };
  return {
    id: value.id,
    epoch: value.epoch,
    collectionId: value.collectionId,
    inputs: parsedInputs,
    authority: parsedAuthority,
  };
}

export const nativeContextProofSchema: z.ZodType<NativeEvidenceContext> =
  immutableNativeSchema(nativeContextProofSchemaShape, fastParseContextProof);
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

function fastParseOrigin(value: unknown): NativeEvidenceOrigin | undefined {
  if (!isPlainRecord(value)) return undefined;
  const context = parseImmutableFast(nativeContextProofSchema, value.context);
  if (context === undefined) return undefined;
  if (
    value.source === 'typescript-observation' &&
    value.family === 'typescript'
  ) {
    return {
      context,
      source: 'typescript-observation',
      family: 'typescript',
    };
  }
  if (
    (value.source === 'framework-candidate' ||
      value.source === 'framework-semantic') &&
    typeof value.family === 'string' &&
    FRAMEWORK_FAMILIES.has(value.family)
  ) {
    return {
      context,
      source: value.source,
      family: value.family as 'vue' | 'astro' | 'svelte',
    };
  }
  return undefined;
}

export const nativeOriginSchema: z.ZodType<NativeEvidenceOrigin> =
  immutableNativeSchema(nativeOriginSchemaShape, fastParseOrigin);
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
        canonicalId: p.canonicalId,
        evidenceId: p.evidenceId,
        inputVersion: p.inputVersion,
        state: 'verified',
      },
    };
  }
  if (p.state === 'unavailable' && typeof p.reason === 'string') {
    return {
      lexicalPath: value.lexicalPath,
      physical: { reason: p.reason, state: 'unavailable' },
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
export interface CoverageIndexInternScope {
  readonly byKey: Map<string, SourceConfigCoverageIndex[]>;
  clear(): void;
}

const coverageInternScopes: CoverageIndexInternScope[] = [];

export function createCoverageIndexInternScope(): CoverageIndexInternScope {
  const byKey = new Map<string, SourceConfigCoverageIndex[]>();
  return {
    byKey,
    clear() {
      byKey.clear();
    },
  };
}

export function withCoverageIndexInterning<T>(
  scope: CoverageIndexInternScope,
  operation: () => T,
): T {
  coverageInternScopes.push(scope);
  try {
    return operation();
  } finally {
    coverageInternScopes.pop();
  }
}

function isSameStringList(raw: unknown, expected: readonly string[]): boolean {
  return (
    Array.isArray(raw) &&
    raw.length === expected.length &&
    expected.every((entry, index) => raw[index] === entry)
  );
}

function isMatchingFileIdentity(
  raw: unknown,
  expected: NativeFileIdentity,
): boolean {
  if (!isPlainRecord(raw) || raw.lexicalPath !== expected.lexicalPath)
    return false;
  const physical = raw.physical;
  if (!isPlainRecord(physical) || physical.state !== expected.physical.state)
    return false;
  return expected.physical.state === 'verified'
    ? physical.canonicalId === expected.physical.canonicalId &&
        physical.evidenceId === expected.physical.evidenceId &&
        physical.inputVersion === expected.physical.inputVersion
    : physical.reason === expected.physical.reason;
}

function isMatchingCoverageIndex(
  raw: Record<string, unknown>,
  rawUniverse: Record<string, unknown>,
  rawConfigurations: readonly unknown[],
  expected: SourceConfigCoverageIndex,
): boolean {
  const universe = expected.universe;
  if (
    raw.inputVersion !== expected.inputVersion ||
    rawUniverse.id !== universe.id ||
    rawUniverse.revision !== universe.revision ||
    rawUniverse.inputVersion !== universe.inputVersion ||
    rawUniverse.selectionEvidenceId !== universe.selectionEvidenceId ||
    rawUniverse.scopeFingerprint !== universe.scopeFingerprint ||
    rawUniverse.discovery !== universe.discovery ||
    !isSameStringList(rawUniverse.sourceConfigIds, universe.sourceConfigIds) ||
    rawConfigurations.length !== expected.configurations.length
  )
    return false;
  for (let index = 0; index < expected.configurations.length; index += 1) {
    const item = rawConfigurations[index];
    const target = expected.configurations[index]!;
    if (
      !isPlainRecord(item) ||
      item.configId !== target.configId ||
      item.inputVersion !== target.inputVersion ||
      item.state !== target.state
    )
      return false;
    if (target.state === 'enumerated') {
      if (
        item.evidenceId !== target.evidenceId ||
        item.complete !== target.complete ||
        !Array.isArray(item.members) ||
        item.members.length !== target.members.length
      )
        return false;
      for (
        let memberIndex = 0;
        memberIndex < target.members.length;
        memberIndex += 1
      ) {
        if (
          !isMatchingFileIdentity(
            item.members[memberIndex],
            target.members[memberIndex]!,
          )
        )
          return false;
      }
    } else {
      if (
        item.failureId !== target.failureId ||
        !isPlainRecord(item.impact) ||
        item.impact.kind !== target.impact.kind
      )
        return false;
      if (
        target.impact.kind === 'proven-exclusion' &&
        (item.impact.evidenceId !== target.impact.evidenceId ||
          !isSameStringList(
            item.impact.excludedCanonicalIds,
            target.impact.excludedCanonicalIds,
          ))
      )
        return false;
    }
  }
  return true;
}

function fastParseCoverageIndex(
  value: unknown,
): SourceConfigCoverageIndex | undefined {
  if (!isPlainRecord(value) || typeof value.inputVersion !== 'string')
    return undefined;
  const universe = value.universe;
  if (
    !isPlainRecord(universe) ||
    typeof universe.id !== 'string' ||
    typeof universe.revision !== 'string' ||
    typeof universe.inputVersion !== 'string' ||
    typeof universe.selectionEvidenceId !== 'string' ||
    typeof universe.scopeFingerprint !== 'string' ||
    !Array.isArray(value.configurations)
  )
    return undefined;
  const internScope = coverageInternScopes.at(-1);
  let bucketKey: string | undefined;
  let bucket: SourceConfigCoverageIndex[] | undefined;
  if (internScope !== undefined) {
    bucketKey = `${value.inputVersion}\0${universe.id}\0${universe.revision}\0${universe.scopeFingerprint}\0${value.configurations.length}`;
    bucket = internScope.byKey.get(bucketKey);
    if (bucket !== undefined) {
      for (const candidate of bucket) {
        if (
          isMatchingCoverageIndex(
            value,
            universe,
            value.configurations,
            candidate,
          )
        )
          return candidate;
      }
    }
  }
  if (
    !isStringArray(universe.sourceConfigIds) ||
    (universe.discovery !== 'closed' && universe.discovery !== 'open')
  )
    return undefined;
  const configurations: SourceConfigCoverageIndex['configurations'][number][] =
    [];
  for (const item of value.configurations) {
    if (
      !isPlainRecord(item) ||
      typeof item.configId !== 'string' ||
      typeof item.inputVersion !== 'string'
    )
      return undefined;
    if (item.state === 'enumerated') {
      if (
        typeof item.evidenceId !== 'string' ||
        typeof item.complete !== 'boolean' ||
        !Array.isArray(item.members)
      )
        return undefined;
      const members: NativeFileIdentity[] = [];
      for (const memberItem of item.members) {
        const parsedMember = parseImmutableFast(
          nativeFileIdentitySchema,
          memberItem,
        );
        if (parsedMember === undefined) return undefined;
        members.push(parsedMember);
      }
      configurations.push({
        complete: item.complete,
        configId: item.configId,
        evidenceId: item.evidenceId,
        inputVersion: item.inputVersion,
        members,
        state: 'enumerated',
      });
    } else if (item.state === 'failed') {
      if (typeof item.failureId !== 'string' || !isPlainRecord(item.impact))
        return undefined;
      let parsedImpact: Extract<
        SourceConfigCoverageIndex['configurations'][number],
        { state: 'failed' }
      >['impact'];
      if (item.impact.kind === 'unbounded') {
        parsedImpact = { kind: 'unbounded' };
      } else if (
        item.impact.kind === 'proven-exclusion' &&
        typeof item.impact.evidenceId === 'string' &&
        isStringArray(item.impact.excludedCanonicalIds)
      ) {
        parsedImpact = {
          evidenceId: item.impact.evidenceId,
          excludedCanonicalIds: [...item.impact.excludedCanonicalIds],
          kind: 'proven-exclusion',
        };
      } else {
        return undefined;
      }
      configurations.push({
        configId: item.configId,
        failureId: item.failureId,
        impact: parsedImpact,
        inputVersion: item.inputVersion,
        state: 'failed',
      });
    } else {
      return undefined;
    }
  }
  const parsed: SourceConfigCoverageIndex = {
    configurations,
    inputVersion: value.inputVersion,
    universe: {
      discovery: universe.discovery,
      id: universe.id,
      inputVersion: universe.inputVersion,
      revision: universe.revision,
      scopeFingerprint: universe.scopeFingerprint,
      selectionEvidenceId: universe.selectionEvidenceId,
      sourceConfigIds: [...universe.sourceConfigIds],
    },
  };
  if (internScope !== undefined && bucketKey !== undefined) {
    const frozen = freezeOwnedNativeData(parsed);
    if (bucket === undefined) internScope.byKey.set(bucketKey, [frozen]);
    else bucket.push(frozen);
    return frozen;
  }
  return parsed;
}

export const nativeCoverageIndexSchema: z.ZodType<SourceConfigCoverageIndex> =
  immutableNativeSchema(nativeCoverageIndexSchemaShape, fastParseCoverageIndex);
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
    !isStringArray(value.gaps) ||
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
